import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { authSessions, createDb, firstRow, runBatch, type Statement, userProducts, users } from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { DAY, now } from '../lib/time';
import type { Amr, SessionCheck } from '../rpc/types';
import { missingConsentsStatement, missingFromRows, type ConsentDocument } from './consents';
import { ensureProduct, findByIdStatement, toAuthUser, type UserRow } from './users';
import { ipHash } from './audit';

/** UniAuth's own SSO sign-in (cookie `__Secure-ua_sid`), not the products' sessions. 30 days absolute, 7 days idle. */
export const SESSION_TTL = 30 * DAY;
export const SESSION_IDLE = 7 * DAY;
export const COOKIE_NAME = '__Secure-ua_sid';

export interface SchoolClaims {
  schoolId: string;
  affiliation?: string | undefined;
}

export interface AuthSession {
  userId: string;
  /** SHA-256 of the cookie value: identifies this browser's own session row. */
  sidHash: string;
  authTime: number;
  amr: Amr[];
  school?: SchoolClaims;
  /** When the session row was made, and when it was last used before this request (read from the row; unset for a hand-built session). */
  createdAt?: number;
  lastSeenAt?: number;
}

type SessionMeta = { ip?: string | undefined; userAgent?: string | undefined; school?: SchoolClaims | undefined };

/** The new cookie value and the INSERT that makes it valid, not yet run: for a `db.batch` with the sign-in's other writes. */
export async function sessionStatement(
  env: Env,
  userId: string,
  amr: Amr[],
  meta: SessionMeta,
): Promise<{ sid: string; statement: Statement }> {
  const sid = randomToken();
  const at = now();
  const statement = createDb(env.UNIAUTH_DB)
    .insert(authSessions)
    .values({
      sidHash: await sha256Hex(sid),
      userId,
      authTime: at,
      amr: JSON.stringify(amr),
      ipHash: await ipHash(env, meta.ip),
      userAgent: meta.userAgent?.slice(0, 200) ?? null,
      createdAt: at,
      lastSeenAt: at,
      expiresAt: at + SESSION_TTL,
      schoolId: meta.school?.schoolId ?? null,
      affiliation: meta.school?.affiliation ?? null,
    });
  return { sid, statement };
}

export async function createSession(env: Env, userId: string, amr: Amr[], meta: SessionMeta): Promise<string> {
  const { sid, statement } = await sessionStatement(env, userId, amr, meta);
  await statement;
  return sid;
}

export async function readSession(env: Env, sid: string | undefined): Promise<AuthSession | null> {
  if (!sid) return null;
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const s = authSessions;
  const row = await db
    .select({
      user_id: s.userId,
      auth_time: s.authTime,
      created_at: s.createdAt,
      amr: s.amr,
      last_seen_at: s.lastSeenAt,
      school_id: s.schoolId,
      affiliation: s.affiliation,
    })
    .from(s)
    .innerJoin(users, eq(users.id, s.userId))
    .where(
      and(eq(s.sidHash, await sha256Hex(sid)), isNull(s.revokedAt), gt(s.expiresAt, at), eq(users.isActive, 1), isNull(users.deletedAt)),
    )
    .then(firstRow);
  if (!row || at - row.last_seen_at > SESSION_IDLE) return null;
  // The idle window is days: touching the row at most every 5 minutes keeps a read from costing a write.
  if (at - row.last_seen_at > 5 * 60_000) {
    await db
      .update(s)
      .set({ lastSeenAt: at })
      .where(eq(s.sidHash, await sha256Hex(sid)));
  }
  return {
    userId: row.user_id,
    sidHash: await sha256Hex(sid),
    authTime: row.auth_time,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    amr: JSON.parse(row.amr) as Amr[],
    ...(row.school_id ? { school: { schoolId: row.school_id, affiliation: row.affiliation ?? undefined } } : {}),
  };
}

export async function revokeSession(env: Env, sid: string): Promise<void> {
  await createDb(env.UNIAUTH_DB)
    .update(authSessions)
    .set({ revokedAt: now() })
    .where(and(eq(authSessions.sidHash, await sha256Hex(sid)), isNull(authSessions.revokedAt)));
}

/**
 * Why a retired account is gone, from the address `deleteAccount` (profile.ts) or the merge commit (merge.ts) left on the row; it stays
 * for good, while a `merge_requests` row is cleaned up after 30 days. Any other address says nothing.
 */
function deletionOf(user: UserRow): Pick<SessionCheck, 'deletion'> {
  if (user.email === `deleted-${user.id}@deleted.invalid`) return { deletion: 'account' };
  if (user.email === `merged-${user.id}@deleted.invalid`) return { deletion: 'merged' };
  return {};
}

/** Products call this when they rotate a refresh token (docs/02-rpc-api.md §3.2). */
export async function checkSession(env: Env, userId: string, clientDocument: ConsentDocument, clientId?: string): Promise<SessionCheck> {
  const db = createDb(env.UNIAUTH_DB);
  // The account row, terms check, and (when clientId is passed) product-marker check in one round trip.
  const baseStatements: Statement[] = [findByIdStatement(env, userId), missingConsentsStatement(env, userId, clientDocument)];
  if (clientId) {
    baseStatements.push(
      db
        .select({ x: sql<number>`1` })
        .from(userProducts)
        .where(and(eq(userProducts.userId, userId), eq(userProducts.clientId, clientId)))
        .limit(1),
    );
  }
  const results = await runBatch(db, baseStatements);
  const account = results[0] as UserRow[];
  const user: UserRow | null = account[0] ?? null;
  if (!user) return { status: 'not_found', tokenVersion: 0, consentsOutdated: false };
  if (user.deleted_at !== null) {
    return { status: 'deleted', tokenVersion: user.token_version, consentsOutdated: false, ...deletionOf(user) };
  }
  if (user.is_active !== 1) return { status: 'locked', tokenVersion: user.token_version, consentsOutdated: false };
  const missing = missingFromRows(results[1] as Parameters<typeof missingFromRows>[0], clientDocument);
  // The calling product holds a live session for this person: make sure it is marked as knowing them, or
  // account.deleted/locked events would never reach it (orphan mirror). Only writes when the row is absent,
  // so steady-state refreshes pay zero extra writes and zero extra round trips.
  const hasMarker = clientId ? ((results[2] as unknown[] | undefined)?.length ?? 0) > 0 : true;
  if (clientId && !hasMarker) await ensureProduct(env, userId, clientId, now()).catch(() => undefined);
  return { status: 'ok', tokenVersion: user.token_version, consentsOutdated: missing.length > 0, user: toAuthUser(user) };
}

export type { Statement } from '../db';

/** One D1 batch for a sign-in: the caller's pending writes, then the session insert. */
export async function commitSession(env: Env, statements: readonly Statement[]): Promise<void> {
  await runBatch(createDb(env.UNIAUTH_DB), statements);
}
