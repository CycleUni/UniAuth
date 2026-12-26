/**
 * Standing (docs/11-standing-sync.md): what a product may know about a person right now, filtered for that product.
 * One `db.batch` reads everything (a batch is one transaction and one round trip, so the version and the data in a snapshot
 * belong together). The same function serves `getStanding`, the sign-in results, the write-through RPCs and the events.
 *
 * Privacy rules enforced here, by what is SELECTed (not by what is later left out): no `lock_reason`, no `internal_note`, no
 * campus address, no student number, no other product's roles. test/standing-privacy.test.ts scans the serialized outputs.
 */
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import {
  accountSanctions,
  clients,
  createDb,
  outer,
  platformSettings,
  runBatch,
  schoolVerifications,
  staffRoles,
  type Statement,
  termsVersions,
  userConsents,
  userProducts,
  users,
  userSchools,
} from '../db';
import type { Env } from '../env';
import { shownAvatar } from '../lib/avatar';
import { staffSignInEnforced } from '../lib/environment';
import { now } from '../lib/time';
import type { AuthUser, ConsentDocument, Restriction, Scope, Standing, StandingResult, VerificationSnapshot } from '../rpc/types';
import { hasStrongMethod, roleDef, scopesOf, type Grant, type Product, type ScopeType } from './staff';

export const PRODUCTS = ['unibooks', 'unicou'] as const satisfies readonly Product[];
export const isProduct = (s: string): s is Product => (PRODUCTS as readonly string[]).includes(s);

const DOCUMENTS: readonly ConsentDocument[] = ['cycleuni', 'unibooks', 'unicou'];

interface UserRow {
  id: string;
  email: string;
  email_verified_at: number | null;
  username: string | null;
  display_name: string;
  given_name: string | null;
  family_name: string | null;
  avatar_url: string | null;
  show_avatar: number;
  locale: 'zh-TW' | 'zh-HK' | 'en';
  is_active: number;
  passkey_required: number;
  token_version: number;
  standing_version: number;
  school_prompted_at: number | null;
  updated_at: number;
  deleted_at: number | null;
  has_password: number;
  /** A sign-in method besides the password (services/staff.ts). */
  has_strong_method: number;
  has_open_sanction: number;
}
interface RoleRow {
  role: string;
  scope_type: ScopeType;
  scope_value: string;
}
interface SanctionRow {
  id: string;
  kind: Restriction['kind'];
  reason_code: string;
  public_note: string | null;
  appeal_url: string | null;
  starts_at: number;
  expires_at: number | null;
}
interface TermsRow {
  document: ConsentDocument;
  version: string;
  published_at: number;
  accepted: number;
}
interface DeclaredRow {
  region_code: string;
  school_id: string;
  updated_at: number;
}
interface VerificationRow {
  id: string;
  region_code: string;
  school_id: string;
  method: VerificationSnapshot['method'];
  verified_at: number;
  last_reverified_at: number | null;
  expires_at: number | null;
  is_active: number;
}
export interface ClientTerms {
  id: string;
  consent_document: ConsentDocument;
}

export interface StandingRaw {
  at: number;
  userId: string;
  /** Whether dormancy applies (production only, lib/environment.ts; docs/08 A1). */
  production: boolean;
  user: UserRow | null;
  roles: RoleRow[];
  /** In force at `at` (expired ones are not here). */
  sanctions: SanctionRow[];
  terms: TermsRow[];
  declared: DeclaredRow[];
  verifications: VerificationRow[];
  /** `opts.clientId` only: the calling product's row. */
  client?: ClientTerms | null;
  /** `opts.allClients` only. */
  clients: ClientTerms[];
  /** `opts.recipients` only: products that know the person. */
  products: string[];
}

export interface StandingOptions {
  /** Read this client's row in the same batch (the RPC guard that used to cost its own round trip). */
  clientId?: string;
  /** Read both product clients' rows (events: each product's own terms document). */
  allClients?: boolean;
  /** Read `user_products` (events: who to tell). */
  recipients?: boolean;
}

/** The statements of one standing read and how to read their results; append them to a batch that already runs for another reason. */
export function standingStatements(
  env: Env,
  userId: string,
  at: number,
  opts: StandingOptions = {},
): { statements: Statement[]; parse: (results: readonly unknown[]) => StandingRaw } {
  const db = createDb(env.UNIAUTH_DB);
  const u = users;
  const statements: Statement[] = [
    db
      .select({
        id: u.id,
        email: u.email,
        email_verified_at: u.emailVerifiedAt,
        username: u.username,
        display_name: u.displayName,
        given_name: u.givenName,
        family_name: u.familyName,
        avatar_url: u.avatarUrl,
        show_avatar: u.showAvatar,
        locale: u.locale,
        is_active: u.isActive,
        passkey_required: u.passkeyRequired,
        token_version: u.tokenVersion,
        standing_version: u.standingVersion,
        school_prompted_at: u.schoolPromptedAt,
        updated_at: u.updatedAt,
        deleted_at: u.deletedAt,
        has_password: sql<number>`(${u.passwordHash} IS NOT NULL)::int`,
        has_strong_method: hasStrongMethod(outer(u.id)),
        has_open_sanction: sql<number>`(EXISTS (SELECT 1 FROM ${accountSanctions} WHERE ${accountSanctions.userId} = ${outer(u.id)} AND ${accountSanctions.liftedAt} IS NULL))::int`,
      })
      .from(u)
      .where(eq(u.id, userId)),
    db
      .select({ role: staffRoles.role, scope_type: staffRoles.scopeType, scope_value: staffRoles.scopeValue })
      .from(staffRoles)
      .where(eq(staffRoles.userId, userId))
      .orderBy(staffRoles.createdAt, staffRoles.id),
    // In force now. Never internal_note.
    db
      .select({
        id: accountSanctions.id,
        kind: accountSanctions.kind,
        reason_code: accountSanctions.reasonCode,
        public_note: accountSanctions.publicNote,
        appeal_url: accountSanctions.appealUrl,
        starts_at: accountSanctions.startsAt,
        expires_at: accountSanctions.expiresAt,
      })
      .from(accountSanctions)
      .where(
        and(
          eq(accountSanctions.userId, userId),
          isNull(accountSanctions.liftedAt),
          lte(accountSanctions.startsAt, at),
          or(isNull(accountSanctions.expiresAt), gt(accountSanctions.expiresAt, at)),
        ),
      ),
    // Every document, current version, when it was published, and whether this person holds exactly that version.
    db
      .select({
        document: sql<ConsentDocument>`d.document`,
        version: sql<string>`COALESCE(${platformSettings.value}, '0')`,
        published_at: sql<number>`COALESCE(${termsVersions.publishedAt}, 0)`,
        accepted: sql<number>`(EXISTS (SELECT 1 FROM ${userConsents} WHERE ${userConsents.userId} = ${userId} AND ${userConsents.document} = d.document AND ${userConsents.version} = COALESCE(${platformSettings.value}, '0')))::int`,
      })
      .from(sql`(SELECT 'cycleuni' AS document UNION ALL SELECT 'unibooks' UNION ALL SELECT 'unicou') d`)
      .leftJoin(platformSettings, sql`${platformSettings.key} = 'terms.' || d.document`)
      .leftJoin(
        termsVersions,
        and(sql`${termsVersions.document} = d.document`, sql`${termsVersions.version} = COALESCE(${platformSettings.value}, '0')`),
      ),
    db
      .select({ region_code: userSchools.regionCode, school_id: userSchools.schoolId, updated_at: userSchools.updatedAt })
      .from(userSchools)
      .where(eq(userSchools.userId, userId))
      .orderBy(userSchools.regionCode),
    // No edu_email, no student_number.
    db
      .select({
        id: schoolVerifications.id,
        region_code: schoolVerifications.regionCode,
        school_id: schoolVerifications.schoolId,
        method: schoolVerifications.method,
        verified_at: schoolVerifications.verifiedAt,
        last_reverified_at: schoolVerifications.lastReverifiedAt,
        expires_at: schoolVerifications.expiresAt,
        is_active: schoolVerifications.isActive,
      })
      .from(schoolVerifications)
      .where(eq(schoolVerifications.userId, userId))
      .orderBy(schoolVerifications.regionCode, schoolVerifications.id),
  ];
  const clientColumns = { id: clients.id, consent_document: clients.consentDocument };
  const clientAt = opts.clientId ? statements.push(db.select(clientColumns).from(clients).where(eq(clients.id, opts.clientId))) - 1 : -1;
  const clientsAt = opts.allClients
    ? statements.push(
        db
          .select(clientColumns)
          .from(clients)
          .where(inArray(clients.id, ['unibooks', 'unicou'])),
      ) - 1
    : -1;
  const productsAt = opts.recipients
    ? statements.push(db.select({ client_id: userProducts.clientId }).from(userProducts).where(eq(userProducts.userId, userId))) - 1
    : -1;
  return {
    statements,
    parse(results) {
      const rows = <T>(i: number) => (results[i] ?? []) as T[];
      return {
        at,
        userId,
        production: staffSignInEnforced(env),
        user: rows<UserRow>(0)[0] ?? null,
        roles: rows<RoleRow>(1),
        sanctions: rows<SanctionRow>(2),
        terms: rows<TermsRow>(3),
        declared: rows<DeclaredRow>(4),
        verifications: rows<VerificationRow>(5),
        ...(clientAt >= 0 ? { client: rows<ClientTerms>(clientAt)[0] ?? null } : {}),
        clients: clientsAt >= 0 ? rows<ClientTerms>(clientsAt) : [],
        products: productsAt >= 0 ? rows<{ client_id: string }>(productsAt).map((r) => r.client_id) : [],
      };
    },
  };
}

/** One round trip. */
export async function readStandingRaw(env: Env, userId: string, opts: StandingOptions = {}): Promise<StandingRaw> {
  const { statements, parse } = standingStatements(env, userId, now(), opts);
  return parse(await runBatch(createDb(env.UNIAUTH_DB), statements));
}

const RANK: Record<Restriction['kind'], number> = { ban: 0, suspension: 1, security_lock: 2 };

/**
 * The one restriction a product shows, from every sanction in force: the most severe kind and its reason, and an end only when
 * EVERY sanction in force ends (the latest of them). A suspension next to a security lock therefore has no end: the product must
 * not lift it by its own clock while UniAuth still holds the lock.
 */
export function restrictionOf(
  sanctions: Pick<SanctionRow, 'kind' | 'reason_code' | 'public_note' | 'appeal_url' | 'starts_at' | 'expires_at'>[],
): Restriction | null {
  const top = [...sanctions].sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.starts_at - b.starts_at)[0];
  if (!top) return null;
  const ends = sanctions.map((s) => s.expires_at);
  return {
    kind: top.kind,
    reasonCode: top.reason_code,
    publicNote: top.kind === 'security_lock' ? null : top.public_note,
    expiresAt: ends.some((e) => e === null) ? null : Math.max(...(ends as number[])),
    appealUrl: top.appeal_url,
  };
}

/** What `status` is. Sanctions in force win; an account switched off with no open sanction row at all is a lock from before sanctions existed. */
export function statusOf(raw: StandingRaw): Standing['status'] {
  const u = raw.user;
  if (!u) return 'not_found';
  if (u.deleted_at !== null) return 'deleted';
  if (raw.sanctions.length > 0) return 'locked';
  // is_active = 0 with only expired (not yet settled) sanctions is already fine; with none open it is an old-style lock.
  if (u.is_active !== 1 && u.has_open_sanction !== 1) return 'locked';
  return 'ok';
}

const legacyLock = (): Restriction => ({
  kind: 'security_lock',
  reasonCode: 'security',
  publicNote: null,
  expiresAt: null,
  appealUrl: null,
});

export function authUserOf(u: UserRow): AuthUser {
  return {
    id: u.id,
    email: u.email,
    emailVerified: u.email_verified_at !== null,
    username: u.username,
    displayName: u.display_name,
    givenName: u.given_name,
    familyName: u.family_name,
    avatarUrl: shownAvatar(u),
    locale: u.locale,
    tokenVersion: u.token_version,
    profileVersion: u.updated_at,
    hasPassword: u.has_password === 1,
    passkeyRequired: u.passkey_required === 1,
  };
}

const toVerification = (r: VerificationRow, at: number): VerificationSnapshot => ({
  id: r.id,
  regionCode: r.region_code,
  schoolId: r.school_id,
  method: r.method,
  verifiedAt: r.verified_at,
  lastReverifiedAt: r.last_reverified_at,
  expiresAt: r.expires_at,
  active: r.is_active === 1,
  live: r.is_active === 1 && (r.expires_at === null || r.expires_at > at),
});

/** Pure: the snapshot for one product. `document` is that product's own terms document (`clients.consent_document`). */
export function standingFor(raw: StandingRaw, product: Product, document: ConsentDocument): Standing {
  const u = raw.user;
  const status = statusOf(raw);
  const documents: ConsentDocument[] = [...new Set<ConsentDocument>(['cycleuni', document])].filter((d) => DOCUMENTS.includes(d));
  const accepted: Standing['terms']['accepted'] = {};
  const current: Standing['terms']['current'] = {};
  for (const t of raw.terms) {
    if (!documents.includes(t.document)) continue;
    current[t.document] = { version: t.version, publishedAt: t.published_at };
    accepted[t.document] = t.accepted === 1 ? t.version : null;
  }

  // This product's roles only; dormancy is decided from THIS product's roles, so a person's roles in the other product do not show up here.
  const grants: Grant[] = raw.roles
    .filter((r) => roleDef(r.role)?.product === product)
    .map((r) => ({ id: '', userId: raw.userId, role: r.role, scopeType: r.scope_type, scopeValue: r.scope_value }));
  const dormant = status === 'ok' && grants.length > 0 && raw.production && u?.has_strong_method !== 1;
  const live = status === 'ok' && !dormant;
  const permissions: Record<string, Scope> = live ? Object.fromEntries(scopesOf(grants)) : {};

  return {
    userId: raw.userId,
    version: u?.standing_version ?? 0,
    readAt: raw.at,
    status,
    tokenVersion: u?.token_version ?? 0,
    restriction: status === 'locked' ? (restrictionOf(raw.sanctions) ?? legacyLock()) : null,
    staff: {
      roles: live ? grants.map((g) => ({ role: g.role, scopeType: g.scopeType, scopeValue: g.scopeValue })) : [],
      permissions,
      dormant,
    },
    terms: { accepted, current },
    school:
      status === 'ok'
        ? {
            promptedAt: u?.school_prompted_at ?? null,
            declared: raw.declared.map((d) => ({ regionCode: d.region_code, schoolId: d.school_id, updatedAt: d.updated_at })),
            verifications: raw.verifications.map((v) => toVerification(v, raw.at)),
          }
        : { promptedAt: null, declared: [], verifications: [] },
  };
}

/** The documents a product needs that the person has not accepted at their current version, in required order (as `missingConsents`). */
export const missingTerms = (raw: StandingRaw, document: ConsentDocument): ConsentDocument[] =>
  (['cycleuni', document] satisfies ConsentDocument[]).filter((d) => raw.terms.find((t) => t.document === d)?.accepted !== 1);

/** `getStanding`'s answer: the snapshot plus the profile when the account is fine. */
export function standingResultFor(raw: StandingRaw, product: Product, document: ConsentDocument): StandingResult {
  const s = standingFor(raw, product, document);
  return s.status === 'ok' && raw.user ? { ...s, user: authUserOf(raw.user) } : s;
}

/** Read now, for a product whose `clients` row the caller already holds (write-through answers: one round trip). */
export async function readStanding(env: Env, userId: string, product: Product, document: ConsentDocument): Promise<Standing> {
  return standingFor(await readStandingRaw(env, userId), product, document);
}
