import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { DAY, now } from '../lib/time';
import type { Amr, SessionCheck } from '../rpc/types';
import { missingConsents, type ConsentDocument } from './consents';
import { findById, toAuthUser } from './users';
import { ipHash } from './audit';

/** UniAuth's own SSO sign-in (cookie `__Secure-ua_sid`), not the products' sessions. 30 days absolute, 7 days idle. */
export const SESSION_TTL = 30 * DAY;
export const SESSION_IDLE = 7 * DAY;
export const COOKIE_NAME = '__Secure-ua_sid';

export interface AuthSession {
  userId: string;
  /** SHA-256 of the cookie value: identifies this browser's own session row. */
  sidHash: string;
  authTime: number;
  amr: Amr[];
}

export async function createSession(
  env: Env,
  userId: string,
  amr: Amr[],
  meta: { ip?: string | undefined; userAgent?: string | undefined },
): Promise<string> {
  const sid = randomToken();
  const at = now();
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO auth_sessions (sid_hash, user_id, auth_time, amr, ip_hash, user_agent, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      await sha256Hex(sid),
      userId,
      at,
      JSON.stringify(amr),
      await ipHash(env, meta.ip),
      meta.userAgent?.slice(0, 200) ?? null,
      at,
      at,
      at + SESSION_TTL,
    )
    .run();
  return sid;
}

export async function readSession(env: Env, sid: string | undefined): Promise<AuthSession | null> {
  if (!sid) return null;
  const at = now();
  const row = await env.UNIAUTH_DB.prepare(
    'SELECT s.user_id, s.auth_time, s.amr, s.last_seen_at FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.sid_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.is_active = 1 AND u.deleted_at IS NULL',
  )
    .bind(await sha256Hex(sid), at)
    .first<{ user_id: string; auth_time: number; amr: string; last_seen_at: number }>();
  if (!row || at - row.last_seen_at > SESSION_IDLE) return null;
  await env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE sid_hash = ?')
    .bind(at, await sha256Hex(sid))
    .run();
  return { userId: row.user_id, sidHash: await sha256Hex(sid), authTime: row.auth_time, amr: JSON.parse(row.amr) as Amr[] };
}

export async function revokeSession(env: Env, sid: string): Promise<void> {
  await env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE sid_hash = ? AND revoked_at IS NULL')
    .bind(now(), await sha256Hex(sid))
    .run();
}

/** Products call this when they rotate a refresh token (docs/02-rpc-api.md §3.2). */
export async function checkSession(env: Env, userId: string, clientDocument: ConsentDocument): Promise<SessionCheck> {
  const user = await findById(env, userId);
  if (!user) return { status: 'not_found', tokenVersion: 0, consentsOutdated: false };
  if (user.deleted_at !== null) return { status: 'deleted', tokenVersion: user.token_version, consentsOutdated: false };
  if (user.is_active !== 1) return { status: 'locked', tokenVersion: user.token_version, consentsOutdated: false };
  const missing = await missingConsents(env, userId, clientDocument);
  return { status: 'ok', tokenVersion: user.token_version, consentsOutdated: missing.length > 0, user: toAuthUser(user) };
}
