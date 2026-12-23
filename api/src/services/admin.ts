/** Platform administration (docs/02-rpc-api.md §6.4). Never returns password hashes, token hashes or sealed secrets. */
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, ilike, lt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { z } from 'zod';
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
import { AppError } from '../lib/errors';
import { now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { audit } from './audit';
import { currentVersion, DOCUMENTS } from './consents';
import { edgePurge, PURGE_CONFIG, PURGE_WEBAUTHN } from '../lib/edgeCache';
import { eventIntent, publishEvent } from './events';

const like = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
/** `column ILIKE 'prefix%' ESCAPE '\'`, the prefix escaped (case-insensitive, as the D1 LIKE was for ASCII). */
const startsWith = (column: AnyColumn, prefix: string): SQL => sql`${ilike(column, `${like(prefix)}%`)} ESCAPE '\\'`;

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
      ? or(
          eq(users.id, term),
          startsWith(users.email, normalizeEmail(term)),
          startsWith(users.username, term.replace(/^@/, '').toLowerCase()),
        )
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

/**
 * What a client's lists may hold (docs/16-hardening.md §3). `redirect_uris` decide where a sign-in code is sent, `allowed_origins`
 * feed WebAuthn related origins and the origins a product may ask passkeys from, `google_audiences` / `apple_audiences` decide which ID
 * tokens count as proof of an address. So each is checked as an allow-list, never as "not obviously bad":
 *  - https only; plain http only for localhost, 127.0.0.1 and [::1], and not in production;
 *  - no wildcard, no credentials in the URL, no fragment, no backslash;
 *  - origins are exactly an origin (scheme, host, port: no path, no query), or an Android app's `android:apk-key-hash:…`;
 *  - an app's own scheme (`com.cycleuni.app:/sso`) only when it is listed for this client in CLIENT_APP_SCHEMES, or already stored
 *    on it (so other entries can still be edited);
 *  - audiences have the shape of the provider's own identifiers.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const GOOGLE_AUDIENCE = /^[A-Za-z0-9._-]{1,150}\.apps\.googleusercontent\.com$/;
const APPLE_AUDIENCE = /^[A-Za-z0-9][A-Za-z0-9.-]{2,198}$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:$/;

/** `CLIENT_APP_SCHEMES` = `unicou=com.cycleuni.app;unibooks=com.cycleuni.books` (several schemes per client separated by `,`). */
function appSchemesOf(env: Env, clientId: string): string[] {
  const out: string[] = [];
  for (const part of (env.CLIENT_APP_SCHEMES ?? '').split(';')) {
    const [id, list] = part.split('=');
    if (id?.trim() === clientId) out.push(...(list ?? '').split(',').map((x) => `${x.trim().toLowerCase()}:`));
  }
  return out;
}

function parsed(u: string): URL | null {
  if (
    u.includes('*') ||
    u.includes('\\') ||
    u.includes('#') ||
    /\s/.test(u) ||
    Array.from({ length: u.length }, (_, i) => u.charCodeAt(i)).some((c) => c < 0x20)
  )
    return null;
  try {
    const x = new URL(u);
    return x.username || x.password ? null : x;
  } catch {
    return null;
  }
}

function webUrlOk(env: Env, x: URL): boolean {
  if (x.protocol === 'https:') return true;
  return x.protocol === 'http:' && env.ENVIRONMENT !== 'production' && LOCAL_HOSTS.has(x.hostname);
}

function redirectUriOk(env: Env, clientId: string, u: string, stored: readonly string[]): boolean {
  const x = parsed(u);
  if (!x) return false;
  if (x.protocol === 'https:' || x.protocol === 'http:') return webUrlOk(env, x);
  if (!SCHEME.test(x.protocol) || NOT_APP_SCHEMES.has(x.protocol)) return false;
  return stored.includes(u) || appSchemesOf(env, clientId).includes(x.protocol);
}

const NOT_APP_SCHEMES = new Set([
  'ws:',
  'wss:',
  'javascript:',
  'data:',
  'file:',
  'blob:',
  'about:',
  'vbscript:',
  'ftp:',
  'chrome:',
  'view-source:',
]);

/** What Android puts in `clientDataJSON.origin` for an app: the SHA-256 of its signing certificate, base64url. */
const ANDROID_APP_ORIGIN = /^android:apk-key-hash:[A-Za-z0-9_-]{43}$/;

function originOk(env: Env, u: string): boolean {
  if (ANDROID_APP_ORIGIN.test(u)) return true;
  const x = parsed(u);
  return x !== null && webUrlOk(env, x) && x.origin === u;
}

export const clientPatch = z
  .object({
    redirectUris: z.array(z.string().max(500)).max(20),
    allowedOrigins: z.array(z.string().max(200)).max(20),
    googleAudiences: z.array(z.string().min(1).max(200)).max(10),
    appleAudiences: z.array(z.string().min(1).max(200)).max(10),
    isActive: z.boolean(),
  })
  .partial();

/** The fields only a platform administrator may change: they decide which origins and which identity-provider apps the platform trusts. */
const PLATFORM_ONLY = ['allowedOrigins', 'googleAudiences', 'appleAudiences'] as const;

type ClientRow = typeof clients.$inferSelect;
const toClient = (r: ClientRow) => ({
  id: r.id,
  name: r.name,
  redirectUris: JSON.parse(r.redirectUris) as string[],
  allowedOrigins: JSON.parse(r.allowedOrigins) as string[],
  googleAudiences: JSON.parse(r.googleAudiences) as string[],
  appleAudiences: JSON.parse(r.appleAudiences) as string[],
  consentDocument: r.consentDocument,
  isActive: r.isActive === 1,
});

export async function listClients(env: Env) {
  return (await createDb(env.UNIAUTH_DB).select().from(clients).orderBy(clients.id)).map(toClient);
}

export async function patchClient(
  env: Env,
  adminId: string,
  id: string,
  patch: z.infer<typeof clientPatch>,
  actor: { platformAdmin: boolean },
) {
  const db = createDb(env.UNIAUTH_DB);
  const row = await db.select().from(clients).where(eq(clients.id, id)).then(firstRow);
  if (!row) throw new AppError('common.errNotFound');
  const before = {
    redirectUris: JSON.parse(row.redirectUris) as string[],
    allowedOrigins: JSON.parse(row.allowedOrigins) as string[],
    googleAudiences: JSON.parse(row.googleAudiences) as string[],
    appleAudiences: JSON.parse(row.appleAudiences) as string[],
    isActive: row.isActive === 1,
  };
  const after = { ...before, ...patch };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  // Only what changes is checked: an entry that was stored before these rules stays editable around.
  const added = (field: 'redirectUris' | 'allowedOrigins' | 'googleAudiences' | 'appleAudiences') =>
    after[field].filter((v) => !before[field].includes(v));
  const invalid: Record<string, string> = {};
  if (added('redirectUris').some((u) => !redirectUriOk(env, id, u, before.redirectUris))) invalid.redirectUris = 'invalid';
  if (added('allowedOrigins').some((u) => !originOk(env, u))) invalid.allowedOrigins = 'invalid';
  if (added('googleAudiences').some((u) => !GOOGLE_AUDIENCE.test(u))) invalid.googleAudiences = 'invalid';
  if (added('appleAudiences').some((u) => !APPLE_AUDIENCE.test(u))) invalid.appleAudiences = 'invalid';
  if (Object.keys(invalid).length > 0) throw new AppError('common.errValidation', invalid);
  const changed = (Object.keys(after) as (keyof typeof after)[]).filter((k) => !same(before[k], after[k]));
  if (!actor.platformAdmin && changed.some((k) => (PLATFORM_ONLY as readonly string[]).includes(k)))
    throw new AppError('common.errForbidden');
  const next = {
    redirectUris: JSON.stringify(after.redirectUris),
    allowedOrigins: JSON.stringify(after.allowedOrigins),
    googleAudiences: JSON.stringify(after.googleAudiences),
    appleAudiences: JSON.stringify(after.appleAudiences),
    isActive: after.isActive ? 1 : 0,
  };
  const updated = await db.update(clients).set(next).where(eq(clients.id, id)).returning().then(firstRow);
  // The values themselves, before and after (none of them is a secret): "who put which origin or audience where" must be answerable later.
  const changes = Object.fromEntries(changed.map((k) => [k, { before: before[k], after: after[k] }]));
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.client_updated',
    targetId: id,
    detail: { fields: changed, changes },
  });
  if (!updated) throw new AppError('common.errNotFound');
  await edgePurge(env, PURGE_WEBAUTHN);
  return toClient(updated);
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
  const [active] = await db.select({ n: count() }).from(users).where(liveUser);
  const out = [];
  for (const document of DOCUMENTS) {
    const current = await currentVersion(env, document);
    const [accepted] = await db
      .select({ n: count() })
      .from(userConsents)
      .innerJoin(users, eq(users.id, userConsents.userId))
      .where(and(eq(userConsents.document, document), eq(userConsents.version, current), liveUser));
    const t = termsVersions;
    const results = await db
      .select({ version: t.version, note: t.note, published_by: t.publishedBy, published_at: t.publishedAt })
      .from(t)
      .where(eq(t.document, document))
      .orderBy(desc(t.publishedAt), desc(t.version));
    out.push({
      document,
      current,
      accepted: accepted?.n ?? 0,
      activeUsers: active?.n ?? 0,
      history: results.map((r) => ({ version: r.version, note: r.note, publishedBy: r.published_by, publishedAt: r.published_at })),
    });
  }
  return out;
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
