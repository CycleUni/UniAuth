/**
 * Merging two accounts (docs/02-rpc-api.md §5). The signed-in account survives; the other one — whose sign-in method the person
 * just proved — is folded into it. Products own their data, so they move it first (event `account.merged`) and answer with
 * `ackMerge`; UniAuth only then moves identities, passkeys, consents and product marks, and retires the other account.
 * First version: at most one product may know either account (no cross-product commit to coordinate).
 */
import { and, eq, gt, inArray, isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  accountSanctions,
  authSessions,
  createDb,
  firstRow,
  mergeRequests,
  oneTimeTokens,
  outer,
  passkeys,
  runBatch,
  schoolVerifications,
  staffRoles,
  studentIdRequests,
  userConsents,
  userIdentities,
  userProducts,
  users,
  userSchools,
} from '../db';
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { HOUR, MINUTE, now } from '../lib/time';
import { audit } from './audit';
import { eventIntent, publishEvent } from './events';
import { isProduct } from './standing';
import { requireRecent } from './profile';
import type { AuthSession } from './sessions';
import { republishSchoolState } from './school-verification';
import { deleteRequestImage } from './school-verification';
import { productsWithRoles, staffPurgeStatements } from './staff';
import { requireLiveUser } from './users';

/** A sanction row that is in force at `at` (not lifted, not yet ended). */
const inForce = (s: { liftedAt: AnyColumn; expiresAt: AnyColumn }, at: number): SQL =>
  and(isNull(s.liftedAt), or(isNull(s.expiresAt), gt(s.expiresAt, at))) as SQL;
/** `account_sanctions AS s`, for the raw subqueries over the alias `s` (an alias in a sql template renders its name only). */
const sanctionsAsS = sql`${accountSanctions} AS ${sql.identifier('s')}`;
export const TOKEN_TTL = 10 * MINUTE;
export const REQUEST_TTL = HOUR;
const key = async (token: string) => `merge:${await sha256Hex(token)}`;

/** Called when linking an identity that belongs to another account: the proof of that account is the credential just verified. */
export async function issueMergeToken(env: Env, toUserId: string, fromUserId: string): Promise<string> {
  const token = randomToken();
  await env.UNIAUTH_KV.put(await key(token), JSON.stringify({ toUserId, fromUserId }), { expirationTtl: TOKEN_TTL / 1000 });
  return token;
}

/**
 * The identity just proven belongs to `fromUserId`: what to answer the signed-in `toUserId`. It offers the merge (a token for
 * POST /me/merge) unless the other account asks for a passkey (one provider's proof must not absorb it), or this account already
 * has a sign-in of this kind (the merge keeps one of a kind, so the one just proven would be dropped).
 * A school can sign in as any of its accounts (a reset password, a name given to someone else), and a merge cannot be undone: its
 * proof absorbs only an account that is nothing but that school account, with no other way in and no staff role.
 */
export async function takenByAnother(env: Env, toUserId: string, fromUserId: string, provider: string): Promise<AppError> {
  const i = userIdentities;
  const other = await createDb(env.UNIAUTH_DB)
    .select({
      passkey_required: users.passkeyRequired,
      have: sql<number>`(EXISTS (SELECT 1 FROM ${i} WHERE ${i.userId} = ${toUserId} AND ${i.provider} = ${provider}))::int`,
      more: sql<number>`(${users.passwordHash} IS NOT NULL
        OR EXISTS (SELECT 1 FROM ${i} WHERE ${i.userId} = ${fromUserId} AND ${i.provider} <> ${provider})
        OR EXISTS (SELECT 1 FROM ${passkeys} WHERE ${passkeys.userId} = ${fromUserId})
        OR EXISTS (SELECT 1 FROM ${staffRoles} WHERE ${staffRoles.userId} = ${fromUserId}))::int`,
    })
    .from(users)
    .where(eq(users.id, fromUserId))
    .then(firstRow);
  if (other?.passkey_required === 1) return new AppError('auth.errPasskeyNeeded');
  if (other?.have === 1 || (provider === 'sso' && other?.more === 1)) return new AppError('auth.errIdentityTaken');
  return new AppError('auth.errIdentityTaken', undefined, { mergeToken: await issueMergeToken(env, toUserId, fromUserId) });
}

const productsOf = async (env: Env, ids: string[]): Promise<string[]> => {
  const results = await createDb(env.UNIAUTH_DB)
    .selectDistinct({ client_id: userProducts.clientId })
    .from(userProducts)
    .where(inArray(userProducts.userId, ids));
  return results.map((r) => r.client_id);
};

export async function requestMerge(
  env: Env,
  session: AuthSession,
  mergeToken: string,
): Promise<{ requestId: string; status: 'pending' | 'done' }> {
  requireRecent(session);
  const raw = await env.UNIAUTH_KV.get(await key(mergeToken));
  if (!raw) throw new AppError('auth.errTokenInvalid');
  const grant = JSON.parse(raw) as { toUserId: string; fromUserId: string };
  if (grant.toUserId !== session.userId) throw new AppError('auth.errTokenInvalid');
  await env.UNIAUTH_KV.delete(await key(mergeToken));
  const to = await requireLiveUser(env, grant.toUserId);
  const db = createDb(env.UNIAUTH_DB);
  const s = alias(accountSanctions, 's');
  const from = await db
    .select({
      id: users.id,
      is_active: users.isActive,
      deleted_at: users.deletedAt,
      passkey_required: users.passkeyRequired,
      sanctions: sql<number>`(SELECT COUNT(*) FROM ${sanctionsAsS} WHERE ${s.userId} = ${outer(users.id)} AND ${inForce(s, now())})`,
    })
    .from(users)
    .where(eq(users.id, grant.fromUserId))
    .then(firstRow);
  if (!from || from.deleted_at !== null || from.id === to.id) throw new AppError('auth.errTokenInvalid');
  // A sanction must not be shed by merging the sanctioned account away: refuse (is_active = 0 already says so; the row count is the
  // second line, should the two ever disagree). A sanction that arrives while the request waits for a product is carried over in commit().
  if (from.is_active !== 1 || from.sanctions > 0) throw new AppError('auth.errAccountDisabled');
  // A passkey-protected account is not absorbed on the strength of a Google or Apple token alone.
  if (from.passkey_required === 1) throw new AppError('auth.errPasskeyNeeded');
  const m = mergeRequests;
  const pair = [from.id, to.id];
  const open = await db
    .select({ x: sql`1` })
    .from(m)
    .where(and(eq(m.status, 'pending'), or(inArray(m.fromUserId, pair), inArray(m.toUserId, pair)), gt(m.createdAt, now() - REQUEST_TTL)))
    .then(firstRow);
  if (open) throw new AppError('common.errConflict', { merge: 'pending' });

  const products = await productsOf(env, [from.id, to.id]);
  if (products.length > 1) throw new AppError('common.errConflict', { merge: 'cross_product' });

  const id = uuidv7();
  const at = now();
  const draft = { type: 'account.merged', requestId: id, fromUserId: from.id, toUserId: to.id } as const;
  // The request and the event that asks the product to move its data are one batch (the products are the ones read above).
  const intent = products.length > 0 ? eventIntent(env, draft, { recipients: products.filter(isProduct) }) : null;
  await runBatch(db, [
    db.insert(mergeRequests).values({
      id,
      fromUserId: from.id,
      toUserId: to.id,
      status: 'pending',
      products: JSON.stringify(products),
      createdAt: at,
      updatedAt: at,
    }),
    ...(intent?.statements ?? []),
  ]);
  if (products.length === 0) {
    await commit(env, id);
    return { requestId: id, status: 'done' };
  }
  await publishEvent(env, draft, intent ? { intent } : {});
  return { requestId: id, status: 'pending' };
}

const REQUEST = {
  id: mergeRequests.id,
  from_user_id: mergeRequests.fromUserId,
  to_user_id: mergeRequests.toUserId,
  status: mergeRequests.status,
  products: mergeRequests.products,
  reason: mergeRequests.reason,
  created_at: mergeRequests.createdAt,
};

const loadRequest = async (env: Env, where: SQL | undefined) =>
  await createDb(env.UNIAUTH_DB).select(REQUEST).from(mergeRequests).where(where).then(firstRow);

const failRequest = (env: Env, id: string, reason: string) =>
  createDb(env.UNIAUTH_DB).update(mergeRequests).set({ status: 'failed', reason, updatedAt: now() }).where(eq(mergeRequests.id, id));

export async function getMergeRequest(env: Env, userId: string, id: string) {
  const r = await loadRequest(env, and(eq(mergeRequests.id, id), eq(mergeRequests.toUserId, userId)));
  if (!r) throw new AppError('common.errNotFound');
  const expired = r.status === 'pending' && now() - r.created_at > REQUEST_TTL;
  return { requestId: r.id, status: expired ? 'failed' : r.status, reason: expired ? 'timeout' : r.reason };
}

/** A product says it moved its data (`ok`) or could not. Idempotent; only a product named in the request may answer. */
export async function ackMerge(
  env: Env,
  clientId: string,
  input: { requestId: string; ok: boolean; reason?: string | undefined },
): Promise<{ status: string }> {
  const r = await loadRequest(env, eq(mergeRequests.id, input.requestId));
  if (!r || !(JSON.parse(r.products) as string[]).includes(clientId)) throw new AppError('common.errNotFound');
  if (r.status !== 'pending') return { status: r.status };
  if (now() - r.created_at > REQUEST_TTL) {
    await failRequest(env, r.id, 'timeout');
    return { status: 'failed' };
  }
  if (!input.ok) {
    await failRequest(env, r.id, (input.reason ?? 'refused').slice(0, 200));
    return { status: 'failed' };
  }
  await commit(env, r.id);
  return { status: 'done' };
}

/** Fold `from` into `to`, once: the request is marked done in the same transaction as the moves. */
async function commit(env: Env, requestId: string): Promise<void> {
  const r = await loadRequest(env, eq(mergeRequests.id, requestId));
  if (!r || r.status !== 'pending') return;
  const { from_user_id: from, to_user_id: to } = r;
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const sir = studentIdRequests;
  // A pending student-ID request of `from` in a region where `to` has one pending too: it is cancelled.
  const pendingOfTo = sql`(SELECT ${sir.regionCode} FROM ${sir} WHERE ${sir.userId} = ${to} AND ${sir.status} = 'pending')`;
  const doubled = and(eq(sir.userId, from), eq(sir.status, 'pending'), sql`${sir.regionCode} IN ${pendingOfTo}`);
  // Cancelled requests lose their photo; the keys are read first, the objects deleted after the batch (R2 is not in the transaction).
  const doomed = await db.select({ id: sir.id, image_key: sir.imageKey }).from(sir).where(doubled);
  const countOf = (table: typeof userSchools | typeof schoolVerifications | typeof studentIdRequests) =>
    sql`(SELECT COUNT(*) FROM ${table} WHERE ${table.userId} = ${from})`;
  const hadSchoolData = await db
    .select({ n: sql<number>`${countOf(userSchools)} + ${countOf(schoolVerifications)} + ${countOf(studentIdRequests)}` })
    .from(sql`(SELECT 1)`)
    .then(firstRow);
  const staffProducts = await productsWithRoles(env, from);
  const sv = schoolVerifications;
  const live = and(eq(sv.isActive, 1), or(isNull(sv.expiresAt), gt(sv.expiresAt, at)));
  const regionsOf = (userId: string, where?: SQL) =>
    sql`(SELECT ${sv.regionCode} FROM ${sv} WHERE ${sv.userId} = ${userId}${where ? sql` AND ${where}` : sql``})`;
  const fromPrompted = sql`(SELECT ${users.schoolPromptedAt} FROM ${users} WHERE ${users.id} = ${from})`;
  const s = alias(accountSanctions, 's');
  // The events join the batch: the product-side `staff.changed` ones (the products are read above) and the surviving account's resync,
  // whose recipients are read inside the batch after the moves (the last statements), so it reaches the products of both people.
  const staffDrafts = staffProducts.map((product) => ({ type: 'staff.changed', userId: from, product }) as const);
  const staffIntents = staffDrafts.map((d) => eventIntent(env, d));
  const resyncDraft = { type: 'standing.changed', userId: to, reason: 'resync' } as const;
  const resync = eventIntent(env, resyncDraft);
  await runBatch(db, [
    // Staff roles are never moved to the surviving account: a merge must not hand privileges over (docs/07-admin-roles.md §8).
    ...staffPurgeStatements(env, from),
    // School data (docs/06-school-verification.md §9; order after UniBooks' merge): declared schools, then verifications (a live row beats
    // a dead one, otherwise the surviving account's wins), then student-ID requests (a second pending one in a region is cancelled).
    db
      .delete(userSchools)
      .where(
        and(
          eq(userSchools.userId, from),
          sql`${userSchools.regionCode} IN (SELECT ${userSchools.regionCode} FROM ${userSchools} WHERE ${userSchools.userId} = ${to})`,
        ),
      ),
    db.update(userSchools).set({ userId: to }).where(eq(userSchools.userId, from)),
    db.delete(schoolVerifications).where(and(eq(sv.userId, to), sql`NOT (${live})`, sql`${sv.regionCode} IN ${regionsOf(from, live)}`)),
    db.delete(schoolVerifications).where(and(eq(sv.userId, from), sql`${sv.regionCode} IN ${regionsOf(to)}`)),
    db.update(schoolVerifications).set({ userId: to }).where(eq(sv.userId, from)),
    db.update(studentIdRequests).set({ status: 'cancelled', imageKey: null, updatedAt: at }).where(doubled),
    db.update(studentIdRequests).set({ userId: to }).where(eq(sir.userId, from)),
    db.update(studentIdRequests).set({ reviewedBy: to }).where(eq(sir.reviewedBy, from)),
    db
      .update(users)
      .set({
        schoolPromptedAt: sql`CASE WHEN ${users.schoolPromptedAt} IS NULL THEN ${fromPrompted}
          WHEN ${fromPrompted} IS NULL THEN ${users.schoolPromptedAt}
          ELSE LEAST(${users.schoolPromptedAt}, ${fromPrompted}) END`,
      })
      .where(eq(users.id, to)),
    // One identity per provider per account: the surviving account keeps its own, takes the ones it lacks.
    db
      .update(userIdentities)
      .set({ userId: to })
      .where(
        and(
          eq(userIdentities.userId, from),
          sql`${userIdentities.provider} NOT IN (SELECT ${userIdentities.provider} FROM ${userIdentities} WHERE ${userIdentities.userId} = ${to})`,
        ),
      ),
    db.delete(userIdentities).where(eq(userIdentities.userId, from)),
    db.update(passkeys).set({ userId: to }).where(eq(passkeys.userId, from)),
    db
      .insert(userConsents)
      .select(sql`SELECT ${to}, document, version, accepted_at FROM user_consents WHERE user_id = ${from}`)
      .onConflictDoNothing(),
    db
      .insert(userProducts)
      .select(sql`SELECT ${to}, client_id, first_seen_at, last_seen_at FROM user_products WHERE user_id = ${from}`)
      .onConflictDoNothing(),
    db
      .update(users)
      .set({
        email: `merged-${from}@deleted.invalid`,
        emailVerifiedAt: null,
        passwordHash: null,
        username: null,
        displayName: 'Merged user',
        givenName: null,
        familyName: null,
        avatarUrl: null,
        passkeyRequired: 0,
        isActive: 0,
        tokenVersion: sql`${users.tokenVersion} + 1`,
        deletedAt: at,
        updatedAt: at,
      })
      .where(eq(users.id, from)),
    db
      .update(authSessions)
      .set({ revokedAt: at })
      .where(and(eq(authSessions.userId, from), isNull(authSessions.revokedAt))),
    db.delete(oneTimeTokens).where(eq(oneTimeTokens.userId, from)),
    // A sanction in force on the retired account moves to the surviving one (the person is the same): a ban, suspension or lock cannot be
    // shed by merging. Only reachable when it was imposed after the request was made (requestMerge refuses a sanctioned account);
    // lifted and ended ones stay behind as history. The surviving account is switched off like createSanction does.
    db.insert(accountSanctions).select(
      sql`SELECT 'merge-' || replace(gen_random_uuid()::text, '-', ''), ${to}, ${s.kind}, ${s.reasonCode}, ${s.publicNote}, ${s.internalNote},
            ${s.appealUrl}, ${s.startsAt}, ${s.expiresAt}, ${s.createdBy}, NULL, NULL, NULL, ${at}, NULL
          FROM ${sanctionsAsS} WHERE ${s.userId} = ${from} AND ${inForce(s, at)}`,
    ),
    db
      .update(users)
      .set({ isActive: 0, tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: at })
      .where(
        and(
          eq(users.id, to),
          eq(users.isActive, 1),
          sql`EXISTS (SELECT 1 FROM ${sanctionsAsS} WHERE ${s.userId} = ${to} AND ${inForce(s, at)})`,
        ),
      ),
    db
      .update(authSessions)
      .set({ revokedAt: at })
      .where(
        and(
          eq(authSessions.userId, to),
          isNull(authSessions.revokedAt),
          sql`EXISTS (SELECT 1 FROM ${users} WHERE ${users.id} = ${to} AND ${users.isActive} = 0)`,
        ),
      ),
    // standing_version too, explicitly: the resync event below must carry a version newer than any the products hold, even when nothing moved.
    db
      .update(users)
      .set({ updatedAt: at, standingVersion: sql`${users.standingVersion} + 1` })
      .where(eq(users.id, to)),
    // Last, in the same transaction: if any move fails the request stays pending and can be retried.
    db
      .update(mergeRequests)
      .set({ status: 'done', updatedAt: at })
      .where(and(eq(mergeRequests.id, requestId), eq(mergeRequests.status, 'pending'))),
    ...staffIntents.flatMap((i) => i.statements),
    ...resync.statements,
  ]);
  await audit(env, { actorId: to, actorKind: 'user', action: 'account.merge', detail: { from, requestId } });
  for (const d of doomed) await deleteRequestImage(env, d.id, d.image_key);
  for (const [i, d] of staffDrafts.entries()) await publishEvent(env, d, { intent: staffIntents[i] as { id: string; at: number } });
  // The products acked before this moved: tell them what the surviving account's school state is now (and its whole standing).
  if ((hadSchoolData?.n ?? 0) > 0) await republishSchoolState(env, to);
  await publishEvent(env, resyncDraft, { intent: resync });
}
