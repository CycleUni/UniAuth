/** Pre-created accounts for a product's roster (UniCou §6.7): no password, unverified, claimed by whoever proves the mailbox. */
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { findLiveByEmail, touchProduct } from './users';

export const INVITE_TTL = 14 * DAY;
/** The furthest a product can push an invite out (UniCou keeps invitations for a term). */
export const INVITE_MAX = 180 * DAY;

/** A pending account: made by an invite, never claimed (no sign-in, no confirmed address, no password). */
const PENDING = 'activated_at IS NULL AND email_verified_at IS NULL AND password_hash IS NULL';

/** The date a product asked for, capped at INVITE_MAX from now; 14 days when it asked for none. */
const inviteTarget = (at: number, expiresAt: number | undefined) => Math.min(expiresAt ?? at + INVITE_TTL, at + INVITE_MAX);

export async function createInvite(
  env: Env,
  input: { email: string; displayName?: string | undefined; expiresAt?: number | undefined; clientId: string },
): Promise<{ userId: string; created: boolean; activated: boolean; expiresAt: number | null }> {
  const email = normalizeEmail(input.email);
  const at = now();
  if (input.expiresAt !== undefined && input.expiresAt <= at) throw new AppError('common.errValidation', { expiresAt: 'past' });
  const target = inviteTarget(at, input.expiresAt);
  const existing = await findLiveByEmail(env, email);
  if (existing) {
    // A pending invite is extended, never shortened; a real account is left alone (the product just learns it exists).
    const row = await env.UNIAUTH_DB.prepare(
      'UPDATE users SET invite_expires_at = MAX(COALESCE(invite_expires_at, 0), ?), updated_at = ? WHERE id = ? AND ' +
        PENDING +
        ' RETURNING invite_expires_at',
    )
      .bind(target, at, existing.id)
      .first<{ invite_expires_at: number }>();
    await touchProduct(env, existing.id, input.clientId, at);
    return { userId: existing.id, created: false, activated: row === null, expiresAt: row?.invite_expires_at ?? null };
  }
  const id = uuidv7();
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO users (id, email, display_name, locale, invite_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, email, (input.displayName?.trim() || email.split('@')[0] || 'User').slice(0, 50), 'zh-TW', target, at, at)
    .run();
  await touchProduct(env, id, input.clientId, at);
  return { userId: id, created: true, activated: false, expiresAt: target };
}

/**
 * Extend this product's pending invites to [expiresAt] (capped, never shortened) and list which of the ids have been
 * claimed meanwhile. Ids of other products, deleted accounts or unknown ids are in neither list. A date that is not in
 * the future extends nothing: the product's cleanup asks that way to learn who has activated before it deletes.
 */
export async function extendInvites(
  env: Env,
  clientId: string,
  input: { userIds: string[]; expiresAt: number },
): Promise<{ invites: { userId: string; expiresAt: number }[]; activated: string[] }> {
  const at = now();
  const ids = JSON.stringify(input.userIds);
  if (input.expiresAt > at) {
    await env.UNIAUTH_DB.prepare(
      'UPDATE users SET invite_expires_at = MAX(COALESCE(invite_expires_at, 0), ?1), updated_at = ?2 ' +
        `WHERE id IN (SELECT value FROM json_each(?3)) AND deleted_at IS NULL AND ${PENDING} ` +
        'AND EXISTS (SELECT 1 FROM user_products p WHERE p.user_id = users.id AND p.client_id = ?4)',
    )
      .bind(inviteTarget(at, input.expiresAt), at, ids, clientId)
      .run();
  }
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT u.id, u.invite_expires_at, (${PENDING}) AS pending FROM users u ` +
      'JOIN user_products p ON p.user_id = u.id AND p.client_id = ?2 ' +
      'WHERE u.id IN (SELECT value FROM json_each(?1)) AND u.deleted_at IS NULL',
  )
    .bind(ids, clientId)
    .all<{ id: string; invite_expires_at: number | null; pending: number }>();
  const byId = new Map(results.map((r) => [r.id, r]));
  const invites: { userId: string; expiresAt: number }[] = [];
  const activated: string[] = [];
  for (const id of new Set(input.userIds)) {
    const r = byId.get(id);
    if (r === undefined) continue;
    if (r.pending !== 1) activated.push(id);
    else if (r.invite_expires_at !== null) invites.push({ userId: id, expiresAt: r.invite_expires_at });
  }
  return { invites, activated };
}

/** Audit rows are kept this long (the privacy text says so); mail ids only need to cover the queue's retries. */
export const AUDIT_RETENTION = 365 * DAY;

/**
 * Housekeeping (daily cron), all set-based:
 * - unclaimed invites past their date, and self-registrations never confirmed (no sign-in, no product, no provider, 14 days);
 * - spent or expired tokens and sessions;
 * - audit rows past their retention, old mail ids, finished merge requests.
 */
export async function cleanup(env: Env): Promise<{ invites: number }> {
  const at = now();
  const stale =
    'deleted_at IS NULL AND ((activated_at IS NULL AND invite_expires_at IS NOT NULL AND invite_expires_at < ?1) OR ' +
    '(activated_at IS NULL AND invite_expires_at IS NULL AND email_verified_at IS NULL AND last_login_at IS NULL AND created_at < ?2 ' +
    'AND id NOT IN (SELECT user_id FROM user_identities) AND id NOT IN (SELECT user_id FROM passkeys)))';
  const ids = `SELECT id FROM users WHERE ${stale}`;
  const mine = (sql: string) => env.UNIAUTH_DB.prepare(sql).bind(at, at - INVITE_TTL);
  const [, , , , , , , , , , users] = await env.UNIAUTH_DB.batch([
    mine(`DELETE FROM staff_roles WHERE user_id IN (${ids})`),
    mine(`DELETE FROM user_schools WHERE user_id IN (${ids})`),
    mine(`DELETE FROM school_verifications WHERE user_id IN (${ids})`),
    mine(`DELETE FROM student_id_requests WHERE user_id IN (${ids})`),
    mine(`DELETE FROM user_products WHERE user_id IN (${ids})`),
    mine(`DELETE FROM one_time_tokens WHERE user_id IN (${ids})`),
    mine(`DELETE FROM auth_sessions WHERE user_id IN (${ids})`),
    mine(`DELETE FROM user_consents WHERE user_id IN (${ids})`),
    // account_sanctions.user_id REFERENCES users (migration 0012): a staff-imposed lock on a never-used account must not block the delete.
    mine(`DELETE FROM account_sanctions WHERE user_id IN (${ids})`),
    mine(`DELETE FROM merge_requests WHERE from_user_id IN (${ids}) OR to_user_id IN (${ids})`),
    mine(`DELETE FROM users WHERE ${stale}`),
    env.UNIAUTH_DB.prepare('DELETE FROM one_time_tokens WHERE expires_at < ?').bind(at - DAY),
    env.UNIAUTH_DB.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').bind(at - DAY),
    env.UNIAUTH_DB.prepare('DELETE FROM audit_events WHERE at < ?').bind(at - AUDIT_RETENTION),
    env.UNIAUTH_DB.prepare('DELETE FROM mail_sent WHERE sent_at < ?').bind(at - 7 * DAY),
    env.UNIAUTH_DB.prepare("DELETE FROM merge_requests WHERE status != 'pending' AND updated_at < ?").bind(at - 30 * DAY),
  ]);
  return { invites: users?.meta.changes ?? 0 };
}
