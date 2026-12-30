/**
 * Sign in with the school's account (docs/00-concept.md §5.2, ported from UniCou §22.20): OAuth 2.0 authorization code + PKCE
 * against the school's provider, OpenID Connect when it has one. The flow (state, nonce, PKCE verifier) is bound to the browser
 * that started it by a cookie and can be consumed once. The person is read from a verified ID token and/or the userinfo
 * endpoint; an existing account is matched by e-mail only for the school's own mailbox domains (`school_domains`). The school's
 * servers are not ours: their redirects are not followed and their answers are bounded.
 */
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import * as z from 'zod';
import { createDb, firstRow, outer, runBatch, schools, schoolSso, type Statement, userIdentities, users } from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { flag, readSchoolJson, schoolFetch, UnsafeAnswer, verifyIdToken } from '../lib/oidc';
import { nameColumns } from '../lib/names';
import { s256 } from '../lib/pkce';
import { isCurrentSeal, seal, unseal } from '../lib/seal';
import { MINUTE, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import type { MailLang } from '../mail/types';
import { audit } from './audit';
import { edgePurge, PURGE_SSO } from '../lib/edgeCache';
import { notifyIdentityLinked } from './notices';
import { completeSignIn } from './signin';
import { productOfReturn } from './signin-product';
import { refuseStaffAutoLink } from './staff';
import type { SchoolClaims } from './sessions';
import { claimUnverifiedAccount, findById, findLiveByEmail, refreshFromProvider, type UserRow } from './users';

const FLOW_TTL = 10 * MINUTE;
const PROVIDER_TIMEOUT_MS = 8000;
export const CALLBACK_PATH = '/account/api/sso/callback';

export const claimMap = z.object({
  subject: z.string().min(1).max(60).default('sub'),
  email: z.string().min(1).max(60).default('email'),
  name: z.string().min(1).max(60).default('name'),
  /** The two name fields of the account; a school that sends neither leaves them empty. */
  given_name: z.string().min(1).max(60).default('given_name'),
  family_name: z.string().min(1).max(60).default('family_name'),
  affiliation: z.string().min(1).max(60).optional(),
});
export type ClaimMap = z.infer<typeof claimMap>;

export interface SsoConfig {
  schoolId: string;
  enabled: boolean;
  buttonLabel: string | null;
  issuer: string | null;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string | null;
  jwksUri: string | null;
  clientId: string;
  hasSecret: boolean;
  scopes: string;
  claims: ClaimMap;
  emailDomains: string[];
}

type SsoRow = typeof schoolSso.$inferSelect;

const toConfig = (r: SsoRow): SsoConfig => ({
  schoolId: r.schoolId,
  enabled: r.enabled === 1,
  buttonLabel: r.buttonLabel,
  issuer: r.issuer,
  authorizationEndpoint: r.authorizationEndpoint,
  tokenEndpoint: r.tokenEndpoint,
  userinfoEndpoint: r.userinfoEndpoint,
  jwksUri: r.jwksUri,
  clientId: r.clientId,
  hasSecret: r.clientSecretSealed !== null,
  scopes: r.scopes,
  claims: claimMap.parse(JSON.parse(r.claimsJson)),
  emailDomains: JSON.parse(r.emailDomainsJson) as string[],
});

const loadRow = async (env: Env, schoolId: string) =>
  await createDb(env.UNIAUTH_DB).select().from(schoolSso).where(eq(schoolSso.schoolId, schoolId)).then(firstRow);

export async function getSso(env: Env, schoolId: string): Promise<SsoConfig | null> {
  const row = await loadRow(env, schoolId);
  return row ? toConfig(row) : null;
}

/** Equal to one of `allowed`, or under one of them on a dot boundary. */
export const domainWithin = (domain: string, allowed: readonly string[]): boolean =>
  allowed.some((a) => domain === a || domain.endsWith(`.${a}`));

/** The school's state, its sign-in row and the domains it has now, in one statement. Undefined: no such school. */
async function loadSchool(env: Env, schoolId: string) {
  const row = await createDb(env.UNIAUTH_DB)
    .select({
      is_active: schools.isActive,
      domains: sql<string | null>`(SELECT string_agg(d.domain, ' ') FROM school_domains d WHERE d.school_id = ${outer(schools.id)})`,
      sso: schoolSso,
    })
    .from(schools)
    .leftJoin(schoolSso, eq(schoolSso.schoolId, schools.id))
    .where(eq(schools.id, schoolId))
    .then(firstRow);
  return row && { ...row, domains: row.domains?.split(' ') ?? [] };
}

async function loadEnabled(env: Env, schoolId: string): Promise<{ config: SsoConfig; secret: string | null }> {
  const school = await loadSchool(env, schoolId);
  const row = school?.sso;
  if (!row || row.enabled !== 1 || school.is_active !== 1) throw new AppError('auth.errSchoolSsoUnavailable');
  const config = toConfig(row);
  // Checked again here: a domain saved before the rule, or taken from the school since, stops linking accounts at once.
  config.emailDomains = config.emailDomains.filter((d) => domainWithin(d, school.domains));
  return { config, secret: row.clientSecretSealed ? await unseal(env, row.clientSecretSealed) : null };
}

export function ssoSchoolsStatement(env: Env) {
  return createDb(env.UNIAUTH_DB)
    .select({
      id: schools.id,
      name: schools.name,
      translations: schools.translations,
      region_code: schools.regionCode,
      button_label: schoolSso.buttonLabel,
    })
    .from(schoolSso)
    .innerJoin(schools, eq(schools.id, schoolSso.schoolId))
    .where(and(eq(schoolSso.enabled, 1), eq(schools.isActive, 1)))
    .orderBy(schools.regionCode, schools.code);
}

/** Schools whose sign-in is on: the sign-in page's buttons. */
export async function listSsoSchools(env: Env) {
  return (await ssoSchoolsStatement(env)).map((r) => ({
    id: r.id,
    name: r.name,
    regionCode: r.region_code,
    translations: JSON.parse(r.translations) as Record<string, Record<string, string>>,
    buttonLabel: r.button_label,
  }));
}

// ── admin ──

const url = z
  .url()
  .max(500)
  .refine((u) => u.startsWith('https://'), 'https');
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/);
export const ssoInput = z.object({
  enabled: z.boolean(),
  buttonLabel: z.string().trim().min(1).max(40).nullable().optional(),
  issuer: url.nullable().optional(),
  authorizationEndpoint: url,
  tokenEndpoint: url,
  userinfoEndpoint: url.nullable().optional(),
  jwksUri: url.nullable().optional(),
  clientId: z.string().min(1).max(300),
  /** Write-only: left out keeps the stored one, `null` clears it. */
  clientSecret: z.string().min(1).max(500).nullable().optional(),
  scopes: z.string().min(1).max(200).default('openid email profile'),
  claims: claimMap.prefault({}),
  emailDomains: z.array(domain).max(20).default([]),
});

export async function putSso(env: Env, schoolId: string, input: z.infer<typeof ssoInput>, adminId: string): Promise<SsoConfig> {
  const school = await loadSchool(env, schoolId);
  if (!school) throw new AppError('common.errNotFound');
  const current = school.sso;
  if (!input.emailDomains.every((d) => domainWithin(d, school.domains)))
    throw new AppError('common.errValidation', { emailDomains: 'not a domain of this school' });
  // The stored secret was entered for one server: a token endpoint on another origin does not get it unasked.
  if (
    input.clientSecret === undefined &&
    current?.clientSecretSealed &&
    new URL(input.tokenEndpoint).origin !== new URL(current.tokenEndpoint).origin
  )
    throw new AppError('common.errValidation', { clientSecret: 'required when the token endpoint moves to another origin' });
  if (input.enabled && !input.jwksUri && !input.userinfoEndpoint)
    throw new AppError('common.errValidation', { jwksUri: 'needs jwksUri or userinfoEndpoint' });
  if (input.jwksUri && !input.issuer) throw new AppError('common.errValidation', { issuer: 'required with jwksUri' });
  const secret =
    input.clientSecret === undefined
      ? (current?.clientSecretSealed ?? null)
      : input.clientSecret === null
        ? null
        : await seal(env, input.clientSecret);
  const row = {
    enabled: input.enabled ? 1 : 0,
    buttonLabel: input.buttonLabel ?? null,
    issuer: input.issuer ?? null,
    authorizationEndpoint: input.authorizationEndpoint,
    tokenEndpoint: input.tokenEndpoint,
    userinfoEndpoint: input.userinfoEndpoint ?? null,
    jwksUri: input.jwksUri ?? null,
    clientId: input.clientId,
    clientSecretSealed: secret,
    scopes: input.scopes,
    claimsJson: JSON.stringify(input.claims),
    emailDomainsJson: JSON.stringify(input.emailDomains),
    updatedAt: now(),
    updatedBy: adminId,
  };
  await createDb(env.UNIAUTH_DB)
    .insert(schoolSso)
    .values({ schoolId, ...row })
    .onConflictDoUpdate({ target: schoolSso.schoolId, set: row });
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.school_sso_updated',
    schoolId,
    detail: { schoolId, enabled: input.enabled },
  });
  await edgePurge(env, PURGE_SSO);
  return (await getSso(env, schoolId)) as SsoConfig;
}

export async function deleteSso(env: Env, schoolId: string, adminId: string): Promise<void> {
  await createDb(env.UNIAUTH_DB).delete(schoolSso).where(eq(schoolSso.schoolId, schoolId));
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.school_sso_deleted', schoolId, detail: { schoolId } });
  await edgePurge(env, PURGE_SSO);
}

// ── start / callback ──

interface Flow {
  schoolId: string;
  nonce: string;
  verifier: string;
  bindingHash: string;
  returnTo: string;
  /** The language of the page that started the sign-in; stored when this sign-in creates or claims the account. */
  locale?: MailLang;
}

const flowStub = async (env: Env, state: string) =>
  env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(`sso:${await sha256Hex(state)}`));

/** A path inside the account pages to land on afterwards; anything else becomes the account home. */
export function safeReturnTo(raw: string | undefined): string {
  if (raw === undefined || !raw.startsWith('/account') || raw.startsWith('//') || raw.includes('\\') || raw.includes('\n'))
    return '/account';
  return raw.slice(0, 500);
}

export async function startSchoolSignIn(
  env: Env,
  input: { schoolId: string; returnTo?: string | undefined; locale?: MailLang | undefined },
): Promise<{ location: string; binding: string }> {
  const { config } = await loadEnabled(env, input.schoolId);
  const state = randomToken();
  const nonce = randomToken(16);
  const verifier = randomToken(32);
  const binding = randomToken();
  const flow: Flow = {
    schoolId: input.schoolId,
    nonce,
    verifier,
    bindingHash: await sha256Hex(binding),
    returnTo: safeReturnTo(input.returnTo),
    ...(input.locale ? { locale: input.locale } : {}),
  };
  await (await flowStub(env, state)).put(JSON.stringify(flow), FLOW_TTL);
  const u = new URL(config.authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', config.clientId);
  u.searchParams.set('redirect_uri', env.SITE_ORIGIN + CALLBACK_PATH);
  u.searchParams.set('scope', config.scopes);
  u.searchParams.set('state', state);
  if (config.scopes.split(/\s+/).includes('openid')) u.searchParams.set('nonce', nonce);
  u.searchParams.set('code_challenge', await s256(verifier));
  u.searchParams.set('code_challenge_method', 'S256');
  return { location: u.toString(), binding };
}

const failed = (status?: number) => new AppError(status === 503 ? 'common.errUnavailable' : 'auth.errSchoolSsoFailed');

async function post(endpoint: string, body: URLSearchParams): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await schoolFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch (e) {
    throw failed(e instanceof UnsafeAnswer ? undefined : 503);
  }
  if (!res.ok) throw failed();
  try {
    return await readSchoolJson<Record<string, unknown>>(res);
  } catch {
    throw failed();
  }
}

/** A claim by name; "a.b" reads nested objects (some school APIs wrap the profile). */
export function claimAt(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
const asText = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' ? String(v) : null;

/** Who signed in: the verified ID token's claims merged with the userinfo answer. An ID token is never trusted unverified. */
async function readPerson(config: SsoConfig, tokens: Record<string, unknown>, nonce: string): Promise<Record<string, unknown>> {
  let person: Record<string, unknown> = {};
  let verified = false;
  if (typeof tokens.id_token === 'string' && config.jwksUri && config.issuer) {
    try {
      person = await verifyIdToken(tokens.id_token, {
        certsUrl: config.jwksUri,
        issuers: [config.issuer],
        audiences: [config.clientId],
        fromSchool: true,
      });
    } catch (e) {
      throw e instanceof AppError && e.code === 'common.errUnavailable' ? e : failed();
    }
    if (person.nonce !== nonce) throw failed();
    verified = true;
  }
  if (config.userinfoEndpoint && typeof tokens.access_token === 'string') {
    let info: Record<string, unknown>;
    try {
      const res = await schoolFetch(config.userinfoEndpoint, {
        headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`userinfo HTTP ${res.status}`);
      info = await readSchoolJson<Record<string, unknown>>(res);
    } catch (e) {
      throw failed(e instanceof UnsafeAnswer ? undefined : 503);
    }
    if (verified && info.sub !== undefined && info.sub !== person.sub) throw failed(); // OIDC Core §5.3.2
    person = { ...person, ...info };
    verified = true;
  }
  if (!verified) throw failed();
  return person;
}

interface SchoolProfile {
  subject: string;
  email: string;
  /** The whole name, used only when the school sends neither part (`nameColumns`); null when it sent none. */
  displayName: string | null;
  fallbackName: string;
  givenName: string | null;
  familyName: string | null;
  /** Not read from schools: an avatar already there stays. */
  avatarUrl: null;
  linkByEmail: boolean;
  /** Somebody checked that the person reads this mailbox: the school (its own domain, or it says `email_verified`). */
  emailProven: boolean;
  school: SchoolClaims;
}

function profileOf(config: SsoConfig, person: Record<string, unknown>): SchoolProfile {
  const { claims } = config;
  const sub = asText(claimAt(person, claims.subject));
  const rawEmail = asText(claimAt(person, claims.email));
  if (!sub || !rawEmail?.includes('@')) throw new AppError('auth.errSchoolSsoNoEmail');
  const email = normalizeEmail(rawEmail);
  const linkByEmail = config.emailDomains.includes(email.slice(email.lastIndexOf('@') + 1));
  return {
    subject: `${config.schoolId}:${sub}`.slice(0, 255),
    email,
    displayName: asText(claimAt(person, claims.name))?.replace(/\s+/g, ' ') ?? null,
    fallbackName: email.split('@')[0] || 'User',
    givenName: asText(claimAt(person, claims.given_name)),
    familyName: asText(claimAt(person, claims.family_name)),
    avatarUrl: null,
    linkByEmail,
    // `email_verified` speaks of the standard `email` claim only, not of another field the school's mapping reads.
    emailProven: linkByEmail || (claims.email === 'email' && flag(person.email_verified)),
    school: {
      schoolId: config.schoolId,
      affiliation: claims.affiliation ? (asText(claimAt(person, claims.affiliation))?.slice(0, 40) ?? undefined) : undefined,
    },
  };
}

/** The account for this school identity: the one already linked, else the same-domain e-mail's account, else a new one. */
async function resolveAccount(env: Env, p: SchoolProfile, locale?: MailLang): Promise<{ user: UserRow; created: boolean }> {
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const i = userIdentities;
  const ssoSubject = and(eq(i.provider, 'sso'), eq(i.subject, p.subject));
  const owner = await db.select({ user_id: i.userId }).from(i).where(ssoSubject).then(firstRow);
  if (owner) {
    const user = await findById(env, owner.user_id);
    if (!user || user.deleted_at !== null || user.email_verified_at === null) throw failed();
    await db.update(userIdentities).set({ lastUsedAt: at }).where(ssoSubject);
    // Accounts made before the name parts were read get them now; a value already there stays.
    return { user: await refreshFromProvider(env, user, p), created: false };
  }
  const existing = await findLiveByEmail(env, p.email);
  if (existing) {
    // An address outside the school's own domains proves nothing about who owns the account here.
    if (!p.linkByEmail) throw failed();
    const other =
      existing.email_verified_at === null
        ? undefined // identities of a never-confirmed account are the pre-registrant's; they are removed below
        : await db
            .select({ x: sql`1` })
            .from(i)
            .where(and(eq(i.userId, existing.id), eq(i.provider, 'sso')))
            .then(firstRow);
    if (other) throw new AppError('auth.errIdentityTaken');
    // A matching address never opens an account that asks for a passkey: sign in with it first. Nothing is linked here.
    if (existing.passkey_required === 1) throw new AppError('auth.errSecondFactorRequired');
    await refuseStaffAutoLink(env, existing.id);
    // The school vouches for the mailbox: whatever the pre-registrant attached (password, identities, passkeys) goes.
    if (existing.email_verified_at === null) await claimUnverifiedAccount(env, existing.id, { hash: null }, locale, p);
    await link(env, existing.id, p);
    // The linked notice below reads the fresh row, so a just-claimed account is told in the language it was claimed in.
    await audit(env, {
      actorId: existing.id,
      actorKind: 'user',
      action: 'identity.link',
      detail: { provider: 'sso', schoolId: p.school.schoolId },
    });
    const linked = await refreshFromProvider(env, (await findById(env, existing.id)) as UserRow, p);
    await notifyIdentityLinked(env, linked, { schoolId: p.school.schoolId });
    return { user: linked, created: false };
  }
  // A new account's address counts as confirmed, so one the person merely typed into their school profile must not make one: it would
  // take that address from its owner.
  if (!p.emailProven) throw failed();
  const id = uuidv7();
  const names = nameColumns(p);
  await db.insert(users).values({
    id,
    email: p.email,
    emailVerifiedAt: at,
    ...names,
    displayName: names.displayName ?? p.fallbackName.slice(0, 50),
    // The language of the page that started the sign-in; the column default only when no page named one.
    ...(locale ? { locale } : {}),
    activatedAt: at,
    createdAt: at,
    updatedAt: at,
  });
  await link(env, id, p);
  await audit(env, {
    actorId: id,
    actorKind: 'user',
    action: 'account.register',
    detail: { provider: 'sso', schoolId: p.school.schoolId },
  });
  return { user: (await findById(env, id)) as UserRow, created: true };
}

const link = (env: Env, userId: string, p: SchoolProfile) =>
  createDb(env.UNIAUTH_DB).insert(userIdentities).values({
    provider: 'sso',
    subject: p.subject,
    userId,
    schoolId: p.school.schoolId,
    email: p.email,
    emailVerified: 1,
    createdAt: now(),
    lastUsedAt: now(),
  });

export interface SsoResult {
  user: UserRow;
  returnTo: string;
  school: SchoolClaims;
  /** The account requires a passkey: the hosted page finishes the sign-in (not possible in a redirect). */
  needsSecondFactor: boolean;
}

export async function finishSchoolSignIn(
  env: Env,
  input: {
    state?: string | undefined;
    code?: string | undefined;
    error?: string | undefined;
    binding?: string | undefined;
    ip?: string | undefined;
    /** Accept-Language of the callback, used only when the starting page named no language. */
    locale?: MailLang | undefined;
  },
): Promise<SsoResult> {
  if (!input.state) throw failed();
  const raw = await (await flowStub(env, input.state)).take(); // once: a replayed or expired state finds nothing
  if (!raw) throw failed();
  const flow = JSON.parse(raw) as Flow;
  // Started in another browser: someone else's authorisation must not sign this browser in (login CSRF).
  if (!input.binding || (await sha256Hex(input.binding)) !== flow.bindingHash) throw failed();
  if (input.error || !input.code) throw failed();

  const { config, secret } = await loadEnabled(env, flow.schoolId);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: env.SITE_ORIGIN + CALLBACK_PATH,
    code_verifier: flow.verifier,
    client_id: config.clientId,
  });
  if (secret) body.set('client_secret', secret); // client_secret_post
  const tokens = await post(config.tokenEndpoint, body);
  const profile = profileOf(config, await readPerson(config, tokens, flow.nonce));
  const { user } = await resolveAccount(env, profile, flow.locale ?? input.locale);
  await completeSignIn(env, user, 'sso', { ip: input.ip, clientId: productOfReturn(flow.returnTo), deferSecondFactor: true });
  return { user, returnTo: flow.returnTo, school: profile.school, needsSecondFactor: user.passkey_required === 1 };
}

/**
 * After a SECRET_KEY rotation (or for values sealed in the old `v1` format): open every client secret that is not under the current
 * key id and seal it again, in one batch. Compare-and-set on the old value, so an administrator's edit in between wins. Daily job.
 */
export async function resealSchoolSecrets(env: Env): Promise<number> {
  const db = createDb(env.UNIAUTH_DB);
  const o = schoolSso;
  const results = await db
    .select({ school_id: o.schoolId, client_secret_sealed: sql<string>`${o.clientSecretSealed}` })
    .from(o)
    .where(isNotNull(o.clientSecretSealed));
  const stale = results.filter((r) => !isCurrentSeal(env, r.client_secret_sealed));
  if (stale.length === 0) return 0;
  const statements: Statement[] = [];
  for (const r of stale) {
    try {
      const clientSecretSealed = await seal(env, await unseal(env, r.client_secret_sealed));
      statements.push(
        db
          .update(schoolSso)
          .set({ clientSecretSealed })
          .where(and(eq(o.schoolId, r.school_id), eq(o.clientSecretSealed, r.client_secret_sealed))),
      );
    } catch (e) {
      // One value that no configured key opens must not keep the others from moving.
      console.error('[seal] cannot re-seal a school client secret', r.school_id, e instanceof Error ? e.message : 'unknown');
    }
  }
  if (statements.length === 0) return 0;
  await runBatch(db, statements);
  return statements.length;
}
