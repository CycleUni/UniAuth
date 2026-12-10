import type { Env } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { uuidv7 } from '../lib/ids';
import { HOUR, now } from '../lib/time';

/**
 * Single-use links mailed to users (design after UniBooks oneTimeTokens): only the SHA-256 of a token is stored, and
 * `consume` is one conditional UPDATE, so of two concurrent uses of the same link exactly one succeeds.
 */
export type TokenPurpose = 'verify_email' | 'reset_password' | 'email_change' | 'activate_invite' | 'school_email';

export const TTL: Record<TokenPurpose, number> = {
  verify_email: 24 * HOUR,
  reset_password: HOUR,
  email_change: HOUR,
  activate_invite: 14 * 24 * HOUR,
  school_email: 24 * HOUR,
};

export async function issueToken(
  env: Env,
  purpose: TokenPurpose,
  userId: string,
  payload?: Record<string, string>,
): Promise<{ id: string; token: string }> {
  const token = randomToken();
  const id = uuidv7();
  const at = now();
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO one_time_tokens (id, user_id, purpose, token_hash, payload, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, userId, purpose, await sha256Hex(token), payload ? JSON.stringify(payload) : null, at + TTL[purpose], at)
    .run();
  return { id, token };
}

/** Spend the link: the user it was issued to, or null when it is unknown, expired, already used, or for another purpose. */
export async function consumeToken(
  env: Env,
  purpose: TokenPurpose,
  id: string,
  token: string,
): Promise<{ userId: string; payload: Record<string, string> } | null> {
  if (!id || !token || token.length > 256) return null;
  const row = await env.UNIAUTH_DB.prepare(
    'UPDATE one_time_tokens SET consumed_at = ? WHERE id = ? AND token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ? RETURNING user_id, payload',
  )
    .bind(now(), id, await sha256Hex(token), purpose, now())
    .first<{ user_id: string; payload: string | null }>();
  if (!row) return null;
  // The payload can carry a password hash (registration): do not keep a second copy once the link is spent.
  if (row.payload) await env.UNIAUTH_DB.prepare('UPDATE one_time_tokens SET payload = NULL WHERE id = ?').bind(id).run();
  return { userId: row.user_id, payload: row.payload ? (JSON.parse(row.payload) as Record<string, string>) : {} };
}

/** Make every unused link of this purpose for the user unusable: only the newest one counts. */
export async function voidTokens(env: Env, purpose: TokenPurpose, userId: string): Promise<void> {
  await env.UNIAUTH_DB.prepare(
    'UPDATE one_time_tokens SET consumed_at = ?, payload = NULL WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL',
  )
    .bind(now(), userId, purpose)
    .run();
}
