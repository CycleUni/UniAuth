/** Platform administration (docs/02-rpc-api.md §6.4). Never returns password hashes, token hashes or sealed secrets. */
import { z } from 'zod';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { audit } from './audit';
import { currentVersion, DOCUMENTS } from './consents';
import { publishEvent } from './events';
import { findById } from './users';

const like = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export async function searchUsers(env: Env, q: string, limit = 50) {
  const term = q.trim();
  if (term.length < 2) throw new AppError('common.errValidation', { q: 'too_short' });
  const email = like(normalizeEmail(term));
  const name = like(term.replace(/^@/, '').toLowerCase());
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT id, email, email_verified_at, username, display_name, is_active, deleted_at, last_login_at, created_at FROM users
     WHERE id = ? OR email LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(term, `${email}%`, `${name}%`, Math.min(limit, 100))
    .all<{
      id: string;
      email: string;
      email_verified_at: number | null;
      username: string | null;
      display_name: string;
      is_active: number;
      deleted_at: number | null;
      last_login_at: number | null;
      created_at: number;
    }>();
  return results.map((r) => ({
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
}

export async function getUserDetail(env: Env, id: string) {
  const u = await env.UNIAUTH_DB.prepare(
    'SELECT id, email, email_verified_at, username, display_name, given_name, family_name, avatar_url, locale, is_active, lock_reason, passkey_required, is_platform_admin, token_version, activated_at, invite_expires_at, last_login_at, created_at, updated_at, deleted_at, password_hash IS NOT NULL AS has_password FROM users WHERE id = ?',
  )
    .bind(id)
    .first();
  if (!u) throw new AppError('common.errNotFound');
  const all = async (sql: string) => (await env.UNIAUTH_DB.prepare(sql).bind(id).all()).results;
  const safe = Object.fromEntries(Object.entries(u).filter(([k]) => k !== 'password_hash'));
  return {
    user: safe,
    identities: await all('SELECT provider, school_id, email, created_at, last_used_at FROM user_identities WHERE user_id = ?'),
    passkeys: await all('SELECT id, name, device_type, created_at, last_used_at FROM passkeys WHERE user_id = ?'),
    products: await all('SELECT client_id, first_seen_at, last_seen_at FROM user_products WHERE user_id = ?'),
    consents: await all('SELECT document, version, accepted_at FROM user_consents WHERE user_id = ? ORDER BY accepted_at DESC'),
    sessions:
      (
        await env.UNIAUTH_DB.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?')
          .bind(id, now())
          .first<{ n: number }>()
      )?.n ?? 0,
    audit: await all(
      'SELECT id, at, action, actor_id, client_id, detail_json FROM audit_events WHERE actor_id = ?1 OR target_id = ?1 ORDER BY at DESC LIMIT 20',
    ),
  };
}

/** Account-level lock (not a product ban): ends every session, makes products refuse their next refresh and tells them now. */
export async function lockUser(env: Env, adminId: string, id: string, reason: string): Promise<void> {
  if (id === adminId) throw new AppError('common.errConflict', { user: 'self' });
  const user = await findById(env, id);
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  const at = now();
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare(
      'UPDATE users SET is_active = 0, lock_reason = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?',
    ).bind(reason.slice(0, 200), at, id),
    env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(at, id),
  ]);
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.user_locked',
    targetId: id,
    detail: { reason: reason.slice(0, 200) },
  });
  await publishEvent(env, { type: 'account.locked', userId: id });
}

export async function unlockUser(env: Env, adminId: string, id: string): Promise<void> {
  const user = await findById(env, id);
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  await env.UNIAUTH_DB.prepare(
    'UPDATE users SET is_active = 1, lock_reason = NULL, token_version = token_version + 1, updated_at = ? WHERE id = ?',
  )
    .bind(now(), id)
    .run();
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.user_unlocked', targetId: id });
}

// ── clients ──

/** https, http on localhost, or an app's own scheme (Universal Link fallbacks, `com.cycleuni.app:/sso`): never a script or data scheme. */
const NOT_APP_SCHEMES = new Set([
  'http:',
  'https:',
  'ws:',
  'wss:',
  'javascript:',
  'data:',
  'file:',
  'blob:',
  'about:',
  'vbscript:',
  'ftp:',
]);
const redirect = z
  .string()
  .max(500)
  .refine((u) => {
    try {
      const x = new URL(u);
      if (x.protocol === 'https:') return true;
      if (x.protocol === 'http:') return ['localhost', '127.0.0.1'].includes(x.hostname);
      return !NOT_APP_SCHEMES.has(x.protocol);
    } catch {
      return false;
    }
  }, 'redirect')
  .refine((u) => !u.includes('#'), 'fragment');
export const clientPatch = z
  .object({
    redirectUris: z.array(redirect).max(20),
    allowedOrigins: z.array(z.url().max(200)).max(20),
    googleAudiences: z.array(z.string().min(1).max(200)).max(10),
    appleAudiences: z.array(z.string().min(1).max(200)).max(10),
    isActive: z.boolean(),
  })
  .partial();

interface ClientRow {
  id: string;
  name: string;
  redirect_uris: string;
  allowed_origins: string;
  google_audiences: string;
  apple_audiences: string;
  consent_document: string;
  is_active: number;
}
const toClient = (r: ClientRow) => ({
  id: r.id,
  name: r.name,
  redirectUris: JSON.parse(r.redirect_uris) as string[],
  allowedOrigins: JSON.parse(r.allowed_origins) as string[],
  googleAudiences: JSON.parse(r.google_audiences) as string[],
  appleAudiences: JSON.parse(r.apple_audiences) as string[],
  consentDocument: r.consent_document,
  isActive: r.is_active === 1,
});

export async function listClients(env: Env) {
  return (await env.UNIAUTH_DB.prepare('SELECT * FROM clients ORDER BY id').all<ClientRow>()).results.map(toClient);
}

export async function patchClient(env: Env, adminId: string, id: string, patch: z.infer<typeof clientPatch>) {
  const row = await env.UNIAUTH_DB.prepare('SELECT * FROM clients WHERE id = ?').bind(id).first<ClientRow>();
  if (!row) throw new AppError('common.errNotFound');
  const next = {
    redirect_uris: JSON.stringify(patch.redirectUris ?? JSON.parse(row.redirect_uris)),
    allowed_origins: JSON.stringify(patch.allowedOrigins ?? JSON.parse(row.allowed_origins)),
    google_audiences: JSON.stringify(patch.googleAudiences ?? JSON.parse(row.google_audiences)),
    apple_audiences: JSON.stringify(patch.appleAudiences ?? JSON.parse(row.apple_audiences)),
    is_active: patch.isActive === undefined ? row.is_active : patch.isActive ? 1 : 0,
  };
  await env.UNIAUTH_DB.prepare(
    'UPDATE clients SET redirect_uris = ?, allowed_origins = ?, google_audiences = ?, apple_audiences = ?, is_active = ? WHERE id = ?',
  )
    .bind(next.redirect_uris, next.allowed_origins, next.google_audiences, next.apple_audiences, next.is_active, id)
    .run();
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.client_updated',
    targetId: id,
    detail: { fields: Object.keys(patch) },
  });
  return toClient((await env.UNIAUTH_DB.prepare('SELECT * FROM clients WHERE id = ?').bind(id).first<ClientRow>()) as ClientRow);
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
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (q.actorId) {
    where.push('actor_id = ?');
    binds.push(q.actorId);
  }
  if (q.targetId) {
    where.push('target_id = ?');
    binds.push(q.targetId);
  }
  if (q.action) {
    where.push("action LIKE ? ESCAPE '\\'");
    binds.push(`${like(q.action)}%`);
  }
  if (q.before !== undefined) {
    where.push('at < ?');
    binds.push(q.before);
  }
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT id, at, actor_id, actor_kind, client_id, action, target_id, detail_json FROM audit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, id DESC LIMIT ?`,
  )
    .bind(...binds, Math.max(1, Math.min(q.limit ?? 50, 200)))
    .all<{
      id: string;
      at: number;
      actor_id: string | null;
      actor_kind: string;
      client_id: string | null;
      action: string;
      target_id: string | null;
      detail_json: string | null;
    }>();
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
  const { results } = await env.UNIAUTH_DB.prepare(
    'SELECT key, value, updated_at FROM platform_settings WHERE key IN (' +
      Object.keys(SETTINGS)
        .map(() => '?')
        .join(',') +
      ') ORDER BY key',
  )
    .bind(...Object.keys(SETTINGS))
    .all<{ key: string; value: string; updated_at: number }>();
  return results.map((r) => ({ key: r.key, value: r.value, updatedAt: r.updated_at }));
}

export async function putSetting(env: Env, adminId: string, key: string, value: string): Promise<void> {
  const rule = SETTINGS[key];
  if (!rule) throw new AppError('common.errNotFound');
  if (!rule.safeParse(value).success) throw new AppError('common.errValidation', { value: 'invalid' });
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO platform_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
  )
    .bind(key, value, now(), adminId)
    .run();
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.setting_changed', detail: { key, value } });
}

export const termsInput = z.object({
  version: z
    .string()
    .trim()
    .regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/),
  note: z.string().trim().max(500).optional(),
});

/** Per document: the current version, how many active people accepted it, and every version ever published. */
export async function listTerms(env: Env) {
  const active = await env.UNIAUTH_DB.prepare('SELECT COUNT(*) AS n FROM users WHERE is_active = 1 AND deleted_at IS NULL').first<{
    n: number;
  }>();
  const out = [];
  for (const document of DOCUMENTS) {
    const current = await currentVersion(env, document);
    const accepted = await env.UNIAUTH_DB.prepare(
      'SELECT COUNT(*) AS n FROM user_consents c JOIN users u ON u.id = c.user_id WHERE c.document = ? AND c.version = ? AND u.is_active = 1 AND u.deleted_at IS NULL',
    )
      .bind(document, current)
      .first<{ n: number }>();
    const { results } = await env.UNIAUTH_DB.prepare(
      'SELECT version, note, published_by, published_at FROM terms_versions WHERE document = ? ORDER BY published_at DESC, rowid DESC',
    )
      .bind(document)
      .all<{ version: string; note: string | null; published_by: string | null; published_at: number }>();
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
export async function publishTerms(env: Env, adminId: string, document: string, input: z.infer<typeof termsInput>): Promise<void> {
  if (!(DOCUMENTS as readonly string[]).includes(document)) throw new AppError('common.errNotFound');
  const exists = await env.UNIAUTH_DB.prepare('SELECT 1 AS ok FROM terms_versions WHERE document = ? AND version = ?')
    .bind(document, input.version)
    .first();
  if (exists) throw new AppError('common.errConflict', { version: 'exists' });
  const at = now();
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare('INSERT INTO terms_versions (document, version, note, published_by, published_at) VALUES (?, ?, ?, ?, ?)').bind(
      document,
      input.version,
      input.note ?? null,
      adminId,
      at,
    ),
    env.UNIAUTH_DB.prepare(
      'INSERT INTO platform_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
    ).bind(`terms.${document}`, input.version, at, adminId),
  ]);
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.terms_published', detail: { document, version: input.version } });
  await publishEvent(env, { type: 'consent.changed', document, version: input.version });
}
