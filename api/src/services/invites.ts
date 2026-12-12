/** Pre-created accounts for a product's roster (UniCou §6.7): no password, unverified, claimed by whoever proves the mailbox. */
import type { Env } from '../env';
import { uuidv7 } from '../lib/ids';
import { DAY, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { findLiveByEmail, touchProduct } from './users';

export const INVITE_TTL = 14 * DAY;

export async function createInvite(
  env: Env,
  input: { email: string; displayName?: string | undefined; clientId: string },
): Promise<{ userId: string; created: boolean; activated: boolean }> {
  const email = normalizeEmail(input.email);
  const at = now();
  const existing = await findLiveByEmail(env, email);
  if (existing) {
    // A pending invite is extended; a real account is left alone (the product just learns it exists).
    const row = await env.UNIAUTH_DB.prepare('SELECT activated_at FROM users WHERE id = ?')
      .bind(existing.id)
      .first<{ activated_at: number | null }>();
    const pending = row?.activated_at === null && existing.email_verified_at === null && existing.password_hash === null;
    if (pending) {
      await env.UNIAUTH_DB.prepare('UPDATE users SET invite_expires_at = ?, updated_at = ? WHERE id = ?')
        .bind(at + INVITE_TTL, at, existing.id)
        .run();
    }
    await touchProduct(env, existing.id, input.clientId, at);
    return { userId: existing.id, created: false, activated: !pending };
  }
  const id = uuidv7();
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO users (id, email, display_name, locale, invite_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, email, (input.displayName?.trim() || email.split('@')[0] || 'User').slice(0, 50), 'zh-TW', at + INVITE_TTL, at, at)
    .run();
  await touchProduct(env, id, input.clientId, at);
  return { userId: id, created: true, activated: false };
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
