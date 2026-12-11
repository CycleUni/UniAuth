import type { Env } from '../env';
import { dummyVerify, hashPassword, needsRehash, verifyPassword } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { now } from '../lib/time';
import { verifyTurnstile } from '../lib/turnstile';
import { normalizeEmail } from '../lib/validate';
import type { Amr } from '../rpc/types';
import { audit } from './audit';
import { assertNotLockedOut, clearFailures, ipLimit, keyLimit, recordFailure } from './limits';
import { findLiveByEmail, type UserRow } from './users';

export interface PasswordLoginInput {
  email: string;
  password: string;
  turnstileToken?: string | undefined;
  ip?: string | undefined;
  clientId?: string | undefined;
  deferSecondFactor?: boolean | undefined;
}

/** The shared checks and bookkeeping of every successful sign-in, whatever the method. */
export async function completeSignIn(
  env: Env,
  user: UserRow,
  method: Amr,
  meta: { ip?: string | undefined; clientId?: string | undefined; deferSecondFactor?: boolean | undefined },
): Promise<void> {
  if (user.is_active !== 1) throw new AppError('auth.errAccountDisabled');
  // A first factor alone must not open an account that requires a passkey. Only the hosted sign-in page can ask for the
  // second step (it defers and runs it); the product RPCs fail closed and send the person there.
  if (user.passkey_required === 1) {
    if (meta.deferSecondFactor) return;
    throw new AppError('auth.errSecondFactorRequired');
  }
  await env.UNIAUTH_DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(now(), user.id).run();
  await audit(env, {
    actorId: user.id,
    actorKind: 'user',
    ...(meta.clientId ? { clientId: meta.clientId } : {}),
    action: 'auth.login',
    ...(meta.ip ? { ip: meta.ip } : {}),
    detail: { method },
  });
}

/** The bookkeeping of a sign-in whose second step just passed (the first half was deferred). */
export async function recordSignIn(env: Env, user: UserRow, amr: Amr[], meta: { ip?: string | undefined }): Promise<void> {
  await env.UNIAUTH_DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(now(), user.id).run();
  await audit(env, {
    actorId: user.id,
    actorKind: 'user',
    action: 'auth.login',
    ...(meta.ip ? { ip: meta.ip } : {}),
    detail: { method: amr.join('+') },
  });
}

/**
 * Password sign-in (docs/02-rpc-api.md §3.1). The same answer, and about the same time, for a wrong password, an unknown
 * address and an account without a password: no account enumeration. A locked account is only revealed after the right password.
 * Order: challenge first (only requests that solved it count against any limit), then limits, then the password.
 */
export async function passwordSignIn(env: Env, input: PasswordLoginInput): Promise<UserRow> {
  const email = normalizeEmail(input.email);

  if (!(await verifyTurnstile(env, input.turnstileToken, input.ip))) throw new AppError('auth.errTurnstileFailed');
  await ipLimit(env, input.ip);
  await keyLimit(env, `login:${email}`);
  const failures = await assertNotLockedOut(env, email);

  const user = await findLiveByEmail(env, email);
  const matches = user?.password_hash
    ? await verifyPassword(input.password, user.password_hash)
    : (await dummyVerify(input.password), false);
  if (!user || !matches) {
    await recordFailure(env, email);
    await audit(env, {
      actorId: user?.id ?? null,
      actorKind: 'user',
      ...(input.clientId ? { clientId: input.clientId } : {}),
      action: 'auth.login_failed',
      ...(input.ip ? { ip: input.ip } : {}),
    });
    throw new AppError('auth.errInvalidCredentials');
  }
  // The counter was read above: a KV write (the dearest call here) only when there is something to clear.
  if (failures > 0) await clearFailures(env, email);

  await completeSignIn(env, user, 'pwd', { ip: input.ip, clientId: input.clientId, deferSecondFactor: input.deferSecondFactor });
  if (user.password_hash && needsRehash(user.password_hash)) {
    await env.UNIAUTH_DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .bind(await hashPassword(input.password), user.id)
      .run();
  }
  return user;
}
