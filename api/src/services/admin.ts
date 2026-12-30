/** Platform administration (docs/02-rpc-api.md §6.4). Never returns password hashes, token hashes or sealed secrets. */
import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, ilike, lt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import {
  auditEvents,
  authSessions,
  clients,
  createDb,
  firstRow,
  passkeys,
  platformSettings,
  runBatch,
  termsVersions,
  userConsents,
  userIdentities,
  userProducts,
  users,
} from '../db';
import type { Env } from '../env';
import { clientActive, clientAudiences, clientOrigins, clientRedirectUris } from '../lib/client-config';
import { AppError } from '../lib/errors';
import { now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { audit } from './audit';
import { DOCUMENTS } from './consents';
import { edgePurge, PURGE_CONFIG } from '../lib/edgeCache';
import { eventIntent, publishEvent } from './events';

const like = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
/** `column ILIKE 'prefix%' ESCAPE '\'`, the prefix escaped (case-insensitive, as the D1 LIKE was for ASCII). */
const startsWith = (column: AnyColumn, prefix: string): SQL => sql`${ilike(column, `${like(prefix)}%`)} ESCAPE '\\'`;
/** Range scan for lowercased indexed columns (`ux_users_email`, `ux_users_username`); falls back to ILIKE when empty or at max code unit. */
function prefixRange(column: AnyColumn, raw: string): SQL {
  const lower = raw.toLowerCase();
  const last = lower.codePointAt(lower.length - 1);
  if (last === undefined || last >= 0x10ffff) return startsWith(column, lower);
  const tail = String.fromCodePoint(last);
  const upper = lower.slice(0, lower.length - tail.length) + String.fromCodePoint(last + 1);
  return sql`(${gte(column, lower)} AND ${lt(column, upper)})`;
}

export const USER_STATES = ['active', 'locked', 'deleted'] as const;
export type UserState = (typeof USER_STATES)[number];
export interface UserQuery {
  q?: string | undefined;
  state?: string | undefined;
  cursor?: string | undefined;
}
export const USERS_PAGE = 50;

/** One state per account, as the console's badge shows it: a deleted account is "deleted" whatever its flag says. */
const inState = (state: UserState): SQL | undefined =>
  state === 'deleted' ? isNotNull(users.deletedAt) : and(isNull(users.deletedAt), eq(users.isActive, state === 'active' ? 1 : 0));

/** `<created_at>.<id>` of the last row shown: the next page starts after it. */
function afterCursor(cursor: string): SQL {
  const [, at, id] = /^(\d{1,15})\.(.{1,64})$/.exec(cursor) ?? [];
  if (!at || !id) throw new AppError('common.errValidation', { cursor: 'invalid' });
  return sql`(${users.createdAt}, ${users.id}) < (${Number(at)}::bigint, ${id})`;
}

/**
 * The console's user list, newest first. `everyone` (a platform administrator) reads all accounts page by page, optionally narrowed by
 * a search and a state, with the total. Any other holder of `users.read` must search with at least 2 characters and gets the newest 50
 * matches, nothing that would let them walk through the accounts (docs/07-admin-roles.md §5).
 */
export async function searchUsers(env: Env, query: UserQuery, everyone: boolean) {
  const term = (query.q ?? '').trim();
  if (term.length < 2 && (term !== '' || !everyone)) throw new AppError('common.errValidation', { q: 'too_short' });
  if (!everyone && (query.state || query.cursor)) throw new AppError('common.errForbidden');
  const state = USER_STATES.find((s) => s === query.state);
  if (query.state && !state) throw new AppError('common.errValidation', { state: 'invalid' });
  const db = createDb(env.UNIAUTH_DB);
  const matches = and(
    term
      ? or(eq(users.id, term), prefixRange(users.email, normalizeEmail(term)), prefixRange(users.username, term.replace(/^@/, '')))
      : undefined,
    state && inState(state),
  );
  const page = db
    .select({
      id: users.id,
      email: users.email,
      email_verified_at: users.emailVerifiedAt,
      username: users.username,
      display_name: users.displayName,
      is_active: users.isActive,
      deleted_at: users.deletedAt,
      last_login_at: users.lastLoginAt,
      created_at: users.createdAt,
    })
    .from(users)
    .where(and(matches, query.cursor ? afterCursor(query.cursor) : undefined))
    .orderBy(desc(users.createdAt), desc(users.id)) // ix_users_created, read backwards
    .limit(USERS_PAGE + 1); // one more than shown: is there a next page
  // Counting reads every match, so only the first page does it.
  const [rows, counted] =
    everyone && !query.cursor ? await runBatch(db, [page, db.select({ n: count() }).from(users).where(matches)]) : [await page, undefined];
  const shown = rows.slice(0, USERS_PAGE);
  const last = shown.at(-1);
  const found = shown.map((r) => ({
    id: r.id,
    email: r.email,
    emailVerified: r.email_verified_at !== null,
    username: r.username,
    displayName: r.display_name,
    isActive: r.is_active === 1,
    deleted: r.deleted_at !== null,
    lastLoginAt: r.last_login_at,
    createdAt: r.created_at,
  }));
  if (!everyone) return { users: found };
  return {
    users: found,
    ...(counted ? { total: counted[0]?.n ?? 0 } : {}),
    nextCursor: rows.length > USERS_PAGE && last ? `${last.created_at}.${last.id}` : null,
  };
}

export async function getUserDetail(env: Env, id: string) {
  const db = createDb(env.UNIAUTH_DB);
  const [account, identities, keys, products, consents, sessions, events] = await runBatch(db, [
    db
      .select({
        id: users.id,
        email: users.email,
        email_verified_at: users.emailVerifiedAt,
        username: users.username,
        display_name: users.displayName,
        given_name: users.givenName,
        family_name: users.familyName,
        avatar_url: users.avatarUrl,
        show_avatar: users.showAvatar,
        locale: users.locale,
        is_active: users.isActive,
        lock_reason: users.lockReason,
        passkey_required: users.passkeyRequired,
        is_platform_admin: users.isPlatformAdmin,
        token_version: users.tokenVersion,
        activated_at: users.activatedAt,
        invite_expires_at: users.inviteExpiresAt,
        last_login_at: users.lastLoginAt,
        created_at: users.createdAt,
        updated_at: users.updatedAt,
        deleted_at: users.deletedAt,
        has_password: sql<number>`(${users.passwordHash} IS NOT NULL)::int`,
      })
      .from(users)
      .where(eq(users.id, id)),
    db
      .select({
        provider: userIdentities.provider,
        school_id: userIdentities.schoolId,
        email: userIdentities.email,
        created_at: userIdentities.createdAt,
        last_used_at: userIdentities.lastUsedAt,
      })
      .from(userIdentities)
      .where(eq(userIdentities.userId, id)),
    db
      .select({
        id: passkeys.id,
        name: passkeys.name,
        device_type: passkeys.deviceType,
        created_at: passkeys.createdAt,
        last_used_at: passkeys.lastUsedAt,
      })
      .from(passkeys)
      .where(eq(passkeys.userId, id)),
    db
      .select({ client_id: userProducts.clientId, first_seen_at: userProducts.firstSeenAt, last_seen_at: userProducts.lastSeenAt })
      .from(userProducts)
      .where(eq(userProducts.userId, id)),
    db
      .select({ document: userConsents.document, version: userConsents.version, accepted_at: userConsents.acceptedAt })
      .from(userConsents)
      .where(eq(userConsents.userId, id))
      .orderBy(desc(userConsents.acceptedAt)),
    db
      .select({ n: count() })
      .from(authSessions)
      .where(and(eq(authSessions.userId, id), isNull(authSessions.revokedAt), gt(authSessions.expiresAt, now()))),
    db
      .select({
        id: auditEvents.id,
        at: auditEvents.at,
        action: auditEvents.action,
        actor_id: auditEvents.actorId,
        client_id: auditEvents.clientId,
        detail_json: auditEvents.detailJson,
      })
      .from(auditEvents)
      .where(or(eq(auditEvents.actorId, id), eq(auditEvents.targetId, id)))
      .orderBy(desc(auditEvents.at))
      .limit(20),
  ]);
  const user = account[0];
  if (!user) throw new AppError('common.errNotFound');
  return { user, identities, passkeys: keys, products, consents, sessions: sessions[0]?.n ?? 0, audit: events };
}

// Locking, unlocking and the other sanctions: services/sanctions.ts (the old lock/unlock routes are its security_lock shortcut).
export { lockUser, unlockUser } from './sanctions';

// ── clients ──

/** The registered products and what the deploy configuration (lib/client-config.ts) lets each do. Read-only: there is no route to change it. */
export async function listClients(env: Env) {
  const rows = await createDb(env.UNIAUTH_DB)
    .select({ id: clients.id, name: clients.name, consentDocument: clients.consentDocument })
    .from(clients)
    .orderBy(clients.id);
  return rows.map((r) => {
    const { google, apple } = clientAudiences(env, r.id);
    return {
      ...r,
      redirectUris: clientRedirectUris(env, r.id),
      allowedOrigins: clientOrigins(env, r.id),
      googleAudiences: google,
      appleAudiences: apple,
      isActive: clientActive(env, r.id),
    };
  });
}

// ── audit and settings ──

export async function queryAudit(
  env: Env,
  q: {
    actorId?: string | undefined;
    action?: string | undefined;
    targetId?: string | undefined;
    before?: number | undefined;
    limit?: number | undefined;
    /** Only rows of these schools (a school grant). */
    schoolIds?: string[] | undefined;
  },
) {
  const a = auditEvents;
  const results = await createDb(env.UNIAUTH_DB)
    .select({
      id: a.id,
      at: a.at,
      actor_id: a.actorId,
      actor_kind: a.actorKind,
      client_id: a.clientId,
      action: a.action,
      target_id: a.targetId,
      detail_json: a.detailJson,
    })
    .from(a)
    .where(
      and(
        q.actorId ? eq(a.actorId, q.actorId) : undefined,
        q.targetId ? eq(a.targetId, q.targetId) : undefined,
        q.action ? startsWith(a.action, q.action) : undefined,
        q.before !== undefined ? lt(a.at, q.before) : undefined,
        q.schoolIds ? inArray(a.schoolId, q.schoolIds) : undefined,
      ),
    )
    .orderBy(desc(a.at), desc(a.id))
    .limit(Math.max(1, Math.min(q.limit ?? 50, 200)));
  return results.map((r) => ({
    id: r.id,
    at: r.at,
    actorId: r.actor_id,
    actorKind: r.actor_kind,
    clientId: r.client_id,
    action: r.action,
    targetId: r.target_id,
    detail: r.detail_json ? (JSON.parse(r.detail_json) as unknown) : null,
  }));
}

const SETTINGS: Record<string, z.ZodType<string>> = {
  'username.cooldown_days': z.string().regex(/^\d{1,3}$/),
  'signup.paused': z.enum(['0', '1']),
};

export async function listSettings(env: Env) {
  return await createDb(env.UNIAUTH_DB)
    .select({ key: platformSettings.key, value: platformSettings.value, updatedAt: platformSettings.updatedAt })
    .from(platformSettings)
    .where(inArray(platformSettings.key, Object.keys(SETTINGS)))
    .orderBy(platformSettings.key);
}

export async function putSetting(env: Env, adminId: string, key: string, value: string): Promise<void> {
  const rule = SETTINGS[key];
  if (!rule) throw new AppError('common.errNotFound');
  if (!rule.safeParse(value).success) throw new AppError('common.errValidation', { value: 'invalid' });
  await settingStatement(env, key, value, now(), adminId);
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.setting_changed', detail: { key, value } });
}

/** Insert or replace one platform setting. */
const settingStatement = (env: Env, key: string, value: string, at: number, adminId: string) =>
  createDb(env.UNIAUTH_DB)
    .insert(platformSettings)
    .values({ key, value, updatedAt: at, updatedBy: adminId })
    .onConflictDoUpdate({
      target: platformSettings.key,
      set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at`, updatedBy: sql`excluded.updated_by` },
    });

export const termsInput = z.object({
  version: z
    .string()
    .trim()
    .regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/),
  note: z.string().trim().max(500).optional(),
});

/** Per document: the current version, how many active people accepted it, and every version ever published. */
export async function listTerms(env: Env) {
  const db = createDb(env.UNIAUTH_DB);
  const liveUser = and(eq(users.isActive, 1), isNull(users.deletedAt));
  const s = platformSettings;
  const t = termsVersions;
  const [[active], settings, accepted, history] = await runBatch(db, [
    db.select({ n: count() }).from(users).where(liveUser),
    db
      .select({ key: s.key, value: s.value })
      .from(s)
      .where(
        inArray(
          s.key,
          DOCUMENTS.map((d) => `terms.${d}`),
        ),
      ),
    db
      .select({ document: userConsents.document, n: count() })
      .from(userConsents)
      .innerJoin(users, eq(users.id, userConsents.userId))
      .innerJoin(s, and(sql`${s.key} = 'terms.' || ${userConsents.document}`, eq(s.value, userConsents.version)))
      .where(liveUser)
      .groupBy(userConsents.document),
    db
      .select({ document: t.document, version: t.version, note: t.note, publishedBy: t.publishedBy, publishedAt: t.publishedAt })
      .from(t)
      .orderBy(desc(t.publishedAt), desc(t.version)),
  ]);
  return DOCUMENTS.map((document) => ({
    document,
    current: settings.find((r) => r.key === `terms.${document}`)?.value ?? '0', // as `currentVersion`
    accepted: accepted.find((r) => r.document === document)?.n ?? 0,
    activeUsers: active?.n ?? 0,
    history: history.filter((r) => r.document === document).map(({ document: _, ...r }) => r),
  }));
}

/** Publishing makes the version current: everyone is asked again at their next sign-in, and the products are told. */
export async function publishTerms(env: Env, adminId: string, name: string, input: z.infer<typeof termsInput>): Promise<void> {
  const document = DOCUMENTS.find((d) => d === name);
  if (!document) throw new AppError('common.errNotFound');
  const db = createDb(env.UNIAUTH_DB);
  const exists = await db
    .select({ ok: sql`1` })
    .from(termsVersions)
    .where(and(eq(termsVersions.document, document), eq(termsVersions.version, input.version)))
    .then(firstRow);
  if (exists) throw new AppError('common.errConflict', { version: 'exists' });
  const at = now();
  const draft = { type: 'consent.changed', document, version: input.version, publishedAt: at } as const;
  const intent = eventIntent(env, draft);
  await runBatch(db, [
    db.insert(termsVersions).values({ document, version: input.version, note: input.note ?? null, publishedBy: adminId, publishedAt: at }),
    settingStatement(env, `terms.${document}`, input.version, at, adminId),
    ...intent.statements,
  ]);
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.terms_published', detail: { document, version: input.version } });
  // publishedAt is the order products compare: a late older event must not bring an older version back (docs/11 §4).
  await publishEvent(env, draft, { intent });
  await edgePurge(env, PURGE_CONFIG); // /config carries the terms versions
}
