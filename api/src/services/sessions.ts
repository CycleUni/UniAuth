import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { DAY, now } from '../lib/time';
import type { Amr, SessionCheck } from '../rpc/types';
import { missingConsentsStatement, missingFromRows, type ConsentDocument } from './consents';
import { findByIdStatement, toAuthUser, type UserRow } from './users';
import { ipHash } from './audit';

/** UniAuth's own SSO sign-in (cookie `__Secure-ua_sid`), not the products' sessions. 30 days absolute, 7 days idle. */
export const SESSION_TTL = 30 * DAY;
export const SESSION_IDLE = 7 * DAY;
export const COOKIE_NAME = '__Secure-ua_sid';

export interface SchoolClaims {
  schoolId: string;
  studentNo?: string | undefined;
  affiliation?: string | undefined;
}

export interface AuthSession {
  userId: string;
  /** SHA-256 of the cookie value: identifies this browser's own session row. */
  sidHash: string;
  authTime: number;
  amr: Amr[];
  school?: SchoolClaims;
}

type SessionMeta = { ip?: string | undefined; userAgent?: string | undefined; school?: SchoolClaims | undefined };

/** The new cookie value and the INSERT that makes it valid, not yet run: for a `db.batch` with the sign-in's other writes. */
export async function sessionStatement(
  env: Env,
  userId: string,
  amr: Amr[],
  meta: SessionMeta,
): Promise<{ sid: string; statement: D1PreparedStatement }> {
  const sid = randomToken();
  const at = now();
  const statement = env.UNIAUTH_DB.prepare(
    'INSERT INTO auth_sessions (sid_hash, user_id, auth_time, amr, ip_hash, user_agent, created_at, last_seen_at, expires_at, school_id, student_no, affiliation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(
    await sha256Hex(sid),
    userId,
    at,
    JSON.stringify(amr),
    await ipHash(env, meta.ip),
    meta.userAgent?.slice(0, 200) ?? null,
    at,
    at,
    at + SESSION_TTL,
    meta.school?.schoolId ?? null,
    meta.school?.studentNo ?? null,
    meta.school?.affiliation ?? null,
  );
  return { sid, statement };
}

export async function createSession(env: Env, userId: string, amr: Amr[], meta: SessionMeta): Promise<string> {
  const { sid, statement } = await sessionStatement(env, userId, amr, meta);
  await statement.run();
  return sid;
}

export async function readSession(env: Env, sid: string | undefined): Promise<AuthSession | null> {
  if (!sid) return null;
  const at = now();
  const row = await env.UNIAUTH_DB.prepare(
    'SELECT s.user_id, s.auth_time, s.amr, s.last_seen_at, s.school_id, s.student_no, s.affiliation FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.sid_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.is_active = 1 AND u.deleted_at IS NULL',
  )
    .bind(await sha256Hex(sid), at)
    .first<{
      user_id: string;
      auth_time: number;
      amr: string;
      last_seen_at: number;
      school_id: string | null;
      student_no: string | null;
      affiliation: string | null;
    }>();
  if (!row || at - row.last_seen_at > SESSION_IDLE) return null;
  // The idle window is days: touching the row at most every 5 minutes keeps a read from costing a write.
  if (at - row.last_seen_at > 5 * 60_000) {
    await env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE sid_hash = ?')
      .bind(at, await sha256Hex(sid))
      .run();
  }
  return {
    userId: row.user_id,
    sidHash: await sha256Hex(sid),
    authTime: row.auth_time,
    amr: JSON.parse(row.amr) as Amr[],
    ...(row.school_id
      ? { school: { schoolId: row.school_id, studentNo: row.student_no ?? undefined, affiliation: row.affiliation ?? undefined } }
      : {}),
  };
}

export async function revokeSession(env: Env, sid: string): Promise<void> {
  await env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE sid_hash = ? AND revoked_at IS NULL')
    .bind(now(), await sha256Hex(sid))
    .run();
}

/** Products call this when they rotate a refresh token (docs/02-rpc-api.md §3.2). */
export async function checkSession(env: Env, userId: string, clientDocument: ConsentDocument): Promise<SessionCheck> {
  // The account row and the terms check in one round trip; the terms are simply not looked at for a missing, deleted or locked account.
  const [account, terms] = await env.UNIAUTH_DB.batch([
    findByIdStatement(env, userId),
    missingConsentsStatement(env, userId, clientDocument),
  ]);
  const user = (account?.results[0] as UserRow | undefined) ?? null;
  if (!user) return { status: 'not_found', tokenVersion: 0, consentsOutdated: false };
  if (user.deleted_at !== null) return { status: 'deleted', tokenVersion: user.token_version, consentsOutdated: false };
  if (user.is_active !== 1) return { status: 'locked', tokenVersion: user.token_version, consentsOutdated: false };
  const missing = missingFromRows((terms?.results ?? []) as { accepted: number }[], clientDocument);
  return { status: 'ok', tokenVersion: user.token_version, consentsOutdated: missing.length > 0, user: toAuthUser(user) };
}
