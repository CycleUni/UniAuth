/**
 * Merging two accounts (docs/02-rpc-api.md §5). The signed-in account survives; the other one — whose sign-in method the person
 * just proved — is folded into it. Products own their data, so they move it first (event `account.merged`) and answer with
 * `ackMerge`; UniAuth only then moves identities, passkeys, consents and product marks, and retires the other account.
 * First version: at most one product may know either account (no cross-product commit to coordinate).
 */
import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { HOUR, MINUTE, now } from '../lib/time';
import { audit } from './audit';
import { publishEvent } from './events';
import { requireRecent } from './profile';
import type { AuthSession } from './sessions';
import { republishSchoolState } from './school-verification';
import { deleteRequestImage } from './school-verification';
import { productsWithRoles, staffPurgeStatements } from './staff';
import { requireLiveUser } from './users';

/** A sanction row that is in force at ?1 (not lifted, not yet ended). */
const IN_FORCE = '(s.lifted_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?1))';
const TOKEN_TTL = 10 * MINUTE;
export const REQUEST_TTL = HOUR;
const key = async (token: string) => `merge:${await sha256Hex(token)}`;

/** Called when linking an identity that belongs to another account: the proof of that account is the credential just verified. */
export async function issueMergeToken(env: Env, toUserId: string, fromUserId: string): Promise<string> {
  const token = randomToken();
  await env.UNIAUTH_KV.put(await key(token), JSON.stringify({ toUserId, fromUserId }), { expirationTtl: TOKEN_TTL / 1000 });
  return token;
}

const productsOf = async (env: Env, ids: string[]): Promise<string[]> => {
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT DISTINCT client_id FROM user_products WHERE user_id IN (${ids.map(() => '?').join(',')})`,
  )
    .bind(...ids)
    .all<{ client_id: string }>();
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
  const from = await env.UNIAUTH_DB.prepare(
    `SELECT id, is_active, deleted_at, passkey_required,
            (SELECT COUNT(*) FROM account_sanctions s WHERE s.user_id = users.id AND ${IN_FORCE}) AS sanctions
       FROM users WHERE id = ?2`,
  )
    .bind(now(), grant.fromUserId)
    .first<{ id: string; is_active: number; deleted_at: number | null; passkey_required: number; sanctions: number }>();
  if (!from || from.deleted_at !== null || from.id === to.id) throw new AppError('auth.errTokenInvalid');
  // A sanction must not be shed by merging the sanctioned account away: refuse (is_active = 0 already says so; the row count is the
  // second line, should the two ever disagree). A sanction that arrives while the request waits for a product is carried over in commit().
  if (from.is_active !== 1 || from.sanctions > 0) throw new AppError('auth.errAccountDisabled');
  // A passkey-protected account is not absorbed on the strength of a Google or Apple token alone.
  if (from.passkey_required === 1) throw new AppError('auth.errPasskeyNeeded');
  const open = await env.UNIAUTH_DB.prepare(
    "SELECT 1 AS x FROM merge_requests WHERE status = 'pending' AND (from_user_id IN (?, ?) OR to_user_id IN (?, ?)) AND created_at > ?",
  )
    .bind(from.id, to.id, from.id, to.id, now() - REQUEST_TTL)
    .first();
  if (open) throw new AppError('common.errConflict', { merge: 'pending' });

  const products = await productsOf(env, [from.id, to.id]);
  if (products.length > 1) throw new AppError('common.errConflict', { merge: 'cross_product' });

  const id = uuidv7();
  const at = now();
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO merge_requests (id, from_user_id, to_user_id, status, products, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, from.id, to.id, 'pending', JSON.stringify(products), at, at)
    .run();
  if (products.length === 0) {
    await commit(env, id);
    return { requestId: id, status: 'done' };
  }
  await publishEvent(env, { type: 'account.merged', requestId: id, fromUserId: from.id, toUserId: to.id });
  return { requestId: id, status: 'pending' };
}

interface RequestRow {
  id: string;
  from_user_id: string;
  to_user_id: string;
  status: 'pending' | 'done' | 'failed';
  products: string;
  reason: string | null;
  created_at: number;
}

export async function getMergeRequest(env: Env, userId: string, id: string) {
  const r = await env.UNIAUTH_DB.prepare('SELECT * FROM merge_requests WHERE id = ? AND to_user_id = ?')
    .bind(id, userId)
    .first<RequestRow>();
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
  const r = await env.UNIAUTH_DB.prepare('SELECT * FROM merge_requests WHERE id = ?').bind(input.requestId).first<RequestRow>();
  if (!r || !(JSON.parse(r.products) as string[]).includes(clientId)) throw new AppError('common.errNotFound');
  if (r.status !== 'pending') return { status: r.status };
  if (now() - r.created_at > REQUEST_TTL) {
    await env.UNIAUTH_DB.prepare("UPDATE merge_requests SET status = 'failed', reason = 'timeout', updated_at = ? WHERE id = ?")
      .bind(now(), r.id)
      .run();
    return { status: 'failed' };
  }
  if (!input.ok) {
    await env.UNIAUTH_DB.prepare("UPDATE merge_requests SET status = 'failed', reason = ?, updated_at = ? WHERE id = ?")
      .bind((input.reason ?? 'refused').slice(0, 200), now(), r.id)
      .run();
    return { status: 'failed' };
  }
  await commit(env, r.id);
  return { status: 'done' };
}

/** Fold `from` into `to`, once: the request is marked done in the same transaction as the moves. */
async function commit(env: Env, requestId: string): Promise<void> {
  const r = await env.UNIAUTH_DB.prepare('SELECT * FROM merge_requests WHERE id = ?').bind(requestId).first<RequestRow>();
  if (!r || r.status !== 'pending') return;
  const { from_user_id: from, to_user_id: to } = r;
  const at = now();
  // Cancelled requests lose their photo; the keys are read first, the objects deleted after the batch (R2 is not in the transaction).
  const doomed = await env.UNIAUTH_DB.prepare(
    `SELECT id, image_key FROM student_id_requests WHERE user_id = ?1 AND status = 'pending'
       AND region_code IN (SELECT region_code FROM student_id_requests WHERE user_id = ?2 AND status = 'pending')`,
  )
    .bind(from, to)
    .all<{ id: string; image_key: string | null }>();
  const hadSchoolData = await env.UNIAUTH_DB.prepare(
    `SELECT (SELECT COUNT(*) FROM user_schools WHERE user_id = ?1) + (SELECT COUNT(*) FROM school_verifications WHERE user_id = ?1)
       + (SELECT COUNT(*) FROM student_id_requests WHERE user_id = ?1) AS n`,
  )
    .bind(from)
    .first<{ n: number }>();
  const staffProducts = await productsWithRoles(env, from);
  await env.UNIAUTH_DB.batch([
    // Staff roles are never moved to the surviving account: a merge must not hand privileges over (docs/07-admin-roles.md §8).
    ...staffPurgeStatements(env, from),
    // School data (docs/06-school-verification.md §9; order after UniBooks' merge): declared schools, then verifications (a live row beats
    // a dead one, otherwise the surviving account's wins), then student-ID requests (a second pending one in a region is cancelled).
    env.UNIAUTH_DB.prepare(
      'DELETE FROM user_schools WHERE user_id = ?1 AND region_code IN (SELECT region_code FROM user_schools WHERE user_id = ?2)',
    ).bind(from, to),
    env.UNIAUTH_DB.prepare('UPDATE user_schools SET user_id = ?2 WHERE user_id = ?1').bind(from, to),
    env.UNIAUTH_DB.prepare(
      `DELETE FROM school_verifications WHERE user_id = ?2 AND NOT (is_active = 1 AND (expires_at IS NULL OR expires_at > ?3))
         AND region_code IN (SELECT region_code FROM school_verifications WHERE user_id = ?1 AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?3))`,
    ).bind(from, to, at),
    env.UNIAUTH_DB.prepare(
      'DELETE FROM school_verifications WHERE user_id = ?1 AND region_code IN (SELECT region_code FROM school_verifications WHERE user_id = ?2)',
    ).bind(from, to),
    env.UNIAUTH_DB.prepare('UPDATE school_verifications SET user_id = ?2 WHERE user_id = ?1').bind(from, to),
    env.UNIAUTH_DB.prepare(
      `UPDATE student_id_requests SET status = 'cancelled', image_key = NULL, updated_at = ?3
       WHERE user_id = ?1 AND status = 'pending'
         AND region_code IN (SELECT region_code FROM student_id_requests WHERE user_id = ?2 AND status = 'pending')`,
    ).bind(from, to, at),
    env.UNIAUTH_DB.prepare('UPDATE student_id_requests SET user_id = ?2 WHERE user_id = ?1').bind(from, to),
    env.UNIAUTH_DB.prepare('UPDATE student_id_requests SET reviewed_by = ?2 WHERE reviewed_by = ?1').bind(from, to),
    env.UNIAUTH_DB.prepare(
      `UPDATE users SET school_prompted_at = CASE WHEN school_prompted_at IS NULL THEN (SELECT school_prompted_at FROM users WHERE id = ?1)
         WHEN (SELECT school_prompted_at FROM users WHERE id = ?1) IS NULL THEN school_prompted_at
         ELSE MIN(school_prompted_at, (SELECT school_prompted_at FROM users WHERE id = ?1)) END WHERE id = ?2`,
    ).bind(from, to),
    // One identity per provider per account: the surviving account keeps its own, takes the ones it lacks.
    env.UNIAUTH_DB.prepare(
      'UPDATE user_identities SET user_id = ? WHERE user_id = ? AND provider NOT IN (SELECT provider FROM user_identities WHERE user_id = ?)',
    ).bind(to, from, to),
    env.UNIAUTH_DB.prepare('DELETE FROM user_identities WHERE user_id = ?').bind(from),
    env.UNIAUTH_DB.prepare('UPDATE passkeys SET user_id = ? WHERE user_id = ?').bind(to, from),
    env.UNIAUTH_DB.prepare(
      'INSERT OR IGNORE INTO user_consents (user_id, document, version, accepted_at) SELECT ?, document, version, accepted_at FROM user_consents WHERE user_id = ?',
    ).bind(to, from),
    env.UNIAUTH_DB.prepare(
      'INSERT OR IGNORE INTO user_products (user_id, client_id, first_seen_at, last_seen_at) SELECT ?, client_id, first_seen_at, last_seen_at FROM user_products WHERE user_id = ?',
    ).bind(to, from),
    env.UNIAUTH_DB.prepare(
      "UPDATE users SET email = ?, email_verified_at = NULL, password_hash = NULL, username = NULL, display_name = 'Merged user', given_name = NULL, family_name = NULL, avatar_url = NULL, passkey_required = 0, is_active = 0, token_version = token_version + 1, deleted_at = ?, updated_at = ? WHERE id = ?",
    ).bind(`merged-${from}@deleted.invalid`, at, at, from),
    env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(at, from),
    env.UNIAUTH_DB.prepare('DELETE FROM one_time_tokens WHERE user_id = ?').bind(from),
    // A sanction in force on the retired account moves to the surviving one (the person is the same): a ban, suspension or lock cannot be
    // shed by merging. Only reachable when it was imposed after the request was made (requestMerge refuses a sanctioned account);
    // lifted and ended ones stay behind as history. The surviving account is switched off like createSanction does.
    env.UNIAUTH_DB.prepare(
      `INSERT INTO account_sanctions (id, user_id, kind, reason_code, public_note, internal_note, appeal_url, starts_at, expires_at, created_by, created_at)
       SELECT 'merge-' || lower(hex(randomblob(8))), ?1, kind, reason_code, public_note, internal_note, appeal_url, starts_at, expires_at, created_by, ?3
       FROM account_sanctions s WHERE s.user_id = ?2 AND ${IN_FORCE.replace('?1', '?3')}`,
    ).bind(to, from, at),
    env.UNIAUTH_DB.prepare(
      `UPDATE users SET is_active = 0, token_version = token_version + 1, updated_at = ?2
       WHERE id = ?1 AND is_active = 1 AND EXISTS (SELECT 1 FROM account_sanctions s WHERE s.user_id = ?1 AND ${IN_FORCE.replace('?1', '?2')})`,
    ).bind(to, at),
    env.UNIAUTH_DB.prepare(
      'UPDATE auth_sessions SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND is_active = 0)',
    ).bind(to, at),
    // standing_version too, explicitly: the resync event below must carry a version newer than any the products hold, even when nothing moved.
    env.UNIAUTH_DB.prepare('UPDATE users SET updated_at = ?, standing_version = standing_version + 1 WHERE id = ?').bind(at, to),
    // Last, in the same transaction: if any move fails the request stays pending and can be retried.
    env.UNIAUTH_DB.prepare("UPDATE merge_requests SET status = 'done', updated_at = ? WHERE id = ? AND status = 'pending'").bind(
      at,
      requestId,
    ),
  ]);
  await audit(env, { actorId: to, actorKind: 'user', action: 'account.merge', detail: { from, requestId } });
  for (const d of doomed.results) await deleteRequestImage(env, d.id, d.image_key);
  for (const product of staffProducts) await publishEvent(env, { type: 'staff.changed', userId: from, product });
  // The products acked before this moved: tell them what the surviving account's school state is now (and its whole standing).
  if ((hadSchoolData?.n ?? 0) > 0) await republishSchoolState(env, to);
  await publishEvent(env, { type: 'standing.changed', userId: to, reason: 'resync' });
}
