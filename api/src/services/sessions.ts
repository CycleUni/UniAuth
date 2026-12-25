import { and, eq, exists, gt, gte, isNull, lt, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { authSessions, createDb, firstRow, runBatch, type Statement, userProducts, users } from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { oneWrite } from '../lib/oneWrite';
import { DAY, now } from '../lib/time';
import type { Amr, SessionCheck } from '../rpc/types';
import { readWithClient } from './clients';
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

/** The idle window is days: touching the row at most every 5 minutes keeps a read from costing a write. */
const TOUCH_AFTER = 5 * 60_000;

export async function readSession(env: Env, sid: string | undefined): Promise<AuthSession | null> {
  return (await readSessionWith(env, sid, {}))?.session ?? null;
}

/**
 * The session, and `columns` (columns of `users`, or subqueries that name `users.id`) read by the same statement: a route's own reads for
 * the signed-in person cost nothing more. The row's `last_seen_at` is moved on by that statement too when it is due; what is read is
 * the value from before.
 */
export async function readSessionWith<T>(
  env: Env,
  sid: string | undefined,
  columns: Record<string, PgColumn | SQL>,
): Promise<{ session: AuthSession; carried: T } | null> {
  if (!sid) return null;
  const at = now();
  const sidHash = await sha256Hex(sid);
  const db = createDb(env.UNIAUTH_DB);
  const s = authSessions;
  const open = and(eq(s.sidHash, sidHash), isNull(s.revokedAt), gt(s.expiresAt, at));
  const live = and(eq(users.id, s.userId), eq(users.isActive, 1), isNull(users.deletedAt));
  const touch = db.$with('touch').as(
    db
      .update(s)
      .set({ lastSeenAt: at })
      .where(
        and(
          open,
          lt(s.lastSeenAt, at - TOUCH_AFTER),
          gte(s.lastSeenAt, at - SESSION_IDLE),
          exists(
            db
              .select({ x: sql`1` })
              .from(users)
              .where(live),
          ),
        ),
      )
      .returning({ sid_hash: s.sidHash }),
  );
  const row = await db
    .with(touch)
    .select({
      session: {
        user_id: s.userId,
        auth_time: s.authTime,
        created_at: s.createdAt,
        amr: s.amr,
        last_seen_at: s.lastSeenAt,
        school_id: s.schoolId,
        affiliation: s.affiliation,
      },
      carried: columns,
    })
    .from(s)
    .innerJoin(users, live)
    .where(open)
    .then(firstRow);
  if (!row || at - row.session.last_seen_at > SESSION_IDLE) return null;
  const r = row.session;
  return {
    session: {
      userId: r.user_id,
      sidHash,
      authTime: r.auth_time,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      amr: JSON.parse(r.amr) as Amr[],
      ...(r.school_id ? { school: { schoolId: r.school_id, affiliation: r.affiliation ?? undefined } } : {}),
    },
    carried: row.carried as T,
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
export async function checkSession(env: Env, userId: string, clientDocument: ConsentDocument, clientId: string): Promise<SessionCheck> {
  // The product's own row, the account row, the terms check and the product mark: one statement.
  const {
    rows: [account, terms, mark],
  } = await readWithClient(env, clientId, [
    findByIdStatement(env, userId),
    missingConsentsStatement(env, userId, clientDocument),
    createDb(env.UNIAUTH_DB)
      .select({ x: sql<number>`1` })
      .from(userProducts)
      .where(and(eq(userProducts.userId, userId), eq(userProducts.clientId, clientId)))
      .limit(1),
  ]);
  const user: UserRow | null = account[0] ?? null;
  if (!user) return { status: 'not_found', tokenVersion: 0, consentsOutdated: false };
  if (user.deleted_at !== null) {
    return { status: 'deleted', tokenVersion: user.token_version, consentsOutdated: false, ...deletionOf(user) };
  }
  if (user.is_active !== 1) return { status: 'locked', tokenVersion: user.token_version, consentsOutdated: false };
  const missing = missingFromRows(terms, clientDocument);
  // The calling product holds a live session for this person: make sure it is marked as knowing them, or
  // account.deleted/locked events would never reach it (orphan mirror). Only writes when the row is absent,
  // so steady-state refreshes pay zero extra writes and zero extra round trips.
  if (mark.length === 0) await ensureProduct(env, userId, clientId, now()).catch(() => undefined);
  return { status: 'ok', tokenVersion: user.token_version, consentsOutdated: missing.length > 0, user: toAuthUser(user) };
}

export type { Statement } from '../db';

/** One statement for a sign-in: the caller's pending writes and the session insert, all or nothing. */
export async function commitSession(env: Env, statements: readonly Statement[]): Promise<void> {
  const db = createDb(env.UNIAUTH_DB);
  await runBatch(db, [oneWrite(db, statements)]);
}
