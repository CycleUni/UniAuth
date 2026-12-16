import { and, eq, gt, isNull } from 'drizzle-orm';
import { createDb, maybeRow, oneTimeTokens } from '../db';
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
  await createDb(env.UNIAUTH_DB)
    .insert(oneTimeTokens)
    .values({
      id,
      userId,
      purpose,
      tokenHash: await sha256Hex(token),
      payload: payload ? JSON.stringify(payload) : null,
      expiresAt: at + TTL[purpose],
      createdAt: at,
    });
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
  const db = createDb(env.UNIAUTH_DB);
  const t = oneTimeTokens;
  const row = maybeRow(
    await db
      .update(t)
      .set({ consumedAt: now() })
      .where(
        and(eq(t.id, id), eq(t.tokenHash, await sha256Hex(token)), eq(t.purpose, purpose), isNull(t.consumedAt), gt(t.expiresAt, now())),
      )
      .returning({ user_id: t.userId, payload: t.payload })
      .get(),
  );
  if (!row) return null;
  // The payload can carry a password hash (registration): do not keep a second copy once the link is spent.
  if (row.payload) await db.update(t).set({ payload: null }).where(eq(t.id, id));
  return { userId: row.user_id, payload: row.payload ? (JSON.parse(row.payload) as Record<string, string>) : {} };
}

/** Make every unused link of this purpose for the user unusable: only the newest one counts. */
export async function voidTokens(env: Env, purpose: TokenPurpose, userId: string): Promise<void> {
  const t = oneTimeTokens;
  await createDb(env.UNIAUTH_DB)
    .update(t)
    .set({ consumedAt: now(), payload: null })
    .where(and(eq(t.userId, userId), eq(t.purpose, purpose), isNull(t.consumedAt)));
}
