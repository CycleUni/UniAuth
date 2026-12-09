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

/** Housekeeping (daily cron): unclaimed invites past their date, spent or expired tokens and sessions. */
export async function cleanup(env: Env): Promise<{ invites: number }> {
  const at = now();
  const ids = (
    await env.UNIAUTH_DB.prepare(
      'SELECT id FROM users WHERE activated_at IS NULL AND invite_expires_at IS NOT NULL AND invite_expires_at < ?',
    )
      .bind(at)
      .all<{ id: string }>()
  ).results.map((r) => r.id);
  for (const id of ids) {
    await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare('DELETE FROM user_products WHERE user_id = ?').bind(id),
      env.UNIAUTH_DB.prepare('DELETE FROM one_time_tokens WHERE user_id = ?').bind(id),
      env.UNIAUTH_DB.prepare('DELETE FROM users WHERE id = ? AND activated_at IS NULL').bind(id),
    ]);
  }
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare('DELETE FROM one_time_tokens WHERE expires_at < ?').bind(at - DAY),
    env.UNIAUTH_DB.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').bind(at - DAY),
  ]);
  return { invites: ids.length };
}
