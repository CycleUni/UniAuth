import { eq } from 'drizzle-orm';
import { createDb, runBatch, type Statement, users } from '../db';
import type { Env } from '../env';
import { dummyVerify, hashPassword, needsRehash, verifyPassword } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { now } from '../lib/time';
import { verifyTurnstile } from '../lib/turnstile';
import { normalizeEmail } from '../lib/validate';
import type { Amr } from '../rpc/types';
import { audit, auditStatement } from './audit';
import { refuseIfRestricted } from './sanctions';
import { needsSecondStep } from './staff';
import { assertNotLockedOut, auditFailureBudget, clearFailures, ipLimit, keyLimit, preChallengeLimit, recordFailure } from './limits';
import { findLiveByEmail, type UserRow } from './users';

export interface PasswordLoginInput {
  email: string;
  password: string;
  turnstileToken?: string | undefined;
  ip?: string | undefined;
  clientId?: string | undefined;
  deferSecondFactor?: boolean | undefined;
  /** Hosted page: collect the sign-in writes here instead of running them, so the caller can batch them with the session insert. */
  pending?: Statement[] | undefined;
}

/** Run the sign-in writes as one batch (one round trip), or hand them to the caller's batch. A failing audit insert fails the sign-in. */
async function writeSignIn(env: Env, statements: Statement[], pending: Statement[] | undefined): Promise<void> {
  if (pending) pending.push(...statements);
  else await runBatch(createDb(env.UNIAUTH_DB), statements);
}

/** The shared checks and bookkeeping of every successful sign-in, whatever the method. */
export async function completeSignIn(
  env: Env,
  user: UserRow,
  method: Amr,
  meta: {
    ip?: string | undefined;
    clientId?: string | undefined;
    deferSecondFactor?: boolean | undefined;
    pending?: Statement[] | undefined;
  },
): Promise<void> {
  await refuseIfRestricted(env, user);
  // A first factor alone must not open an account that requires a passkey. Only the hosted sign-in page can ask for the
  // second step (it defers and runs it); the product RPCs fail closed and send the person there.
  if (await needsSecondStep(env, user, method)) {
    if (meta.deferSecondFactor) return;
    throw new AppError('auth.errSecondFactorRequired');
  }
  await writeSignIn(
    env,
    [
      createDb(env.UNIAUTH_DB).update(users).set({ lastLoginAt: now() }).where(eq(users.id, user.id)),
      (
        await auditStatement(env, {
          actorId: user.id,
          actorKind: 'user',
          ...(meta.clientId ? { clientId: meta.clientId } : {}),
          action: 'auth.login',
          ...(meta.ip ? { ip: meta.ip } : {}),
          detail: { method },
        })
      ).statement,
    ],
    meta.pending,
  );
}

/** The bookkeeping of a sign-in whose second step just passed (the first half was deferred). */
export async function recordSignIn(
  env: Env,
  user: UserRow,
  amr: Amr[],
  meta: { ip?: string | undefined; pending?: Statement[] | undefined },
): Promise<void> {
  await writeSignIn(
    env,
    [
      createDb(env.UNIAUTH_DB).update(users).set({ lastLoginAt: now() }).where(eq(users.id, user.id)),
      (
        await auditStatement(env, {
          actorId: user.id,
          actorKind: 'user',
          action: 'auth.login',
          ...(meta.ip ? { ip: meta.ip } : {}),
          detail: { method: amr.join('+') },
        })
      ).statement,
    ],
    meta.pending,
  );
}

/**
 * Password sign-in (docs/02-rpc-api.md §3.1). The same answer, and about the same time, for a wrong password, an unknown
 * address and an account without a password: no account enumeration. A locked account is only revealed after the right password.
 * Order: challenge first (only requests that solved it count against any limit), then limits, then the password.
 */
export async function passwordSignIn(env: Env, input: PasswordLoginInput): Promise<UserRow> {
  const email = normalizeEmail(input.email);

  await preChallengeLimit(env, input.ip);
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
    // A failure against a real account is always recorded (it is what an owner or an investigator looks for). A failure against an
    // address with no account is only worth a row within a small per-address budget: otherwise guessing random addresses writes
    // one database row per guess.
    if (user || (await auditFailureBudget(env, input.ip))) {
      await audit(env, {
        actorId: user?.id ?? null,
        actorKind: 'user',
        ...(input.clientId ? { clientId: input.clientId } : {}),
        action: 'auth.login_failed',
        ...(input.ip ? { ip: input.ip } : {}),
      });
    }
    throw new AppError('auth.errInvalidCredentials');
  }
  // Only after the right password (nothing is revealed to a stranger), and before any session: an address nobody has confirmed
  // is not an account anyone may sign in to (whoever registered it first could otherwise bind methods to it before the owner shows up).
  if (user.email_verified_at === null) throw new AppError('auth.errEmailUnverified');
  // The counter was read above: a KV write (the dearest call here) only when there is something to clear.
  if (failures > 0) await clearFailures(env, email);

  await completeSignIn(env, user, 'pwd', {
    ip: input.ip,
    clientId: input.clientId,
    deferSecondFactor: input.deferSecondFactor,
    pending: input.pending,
  });
  if (user.password_hash && needsRehash(user.password_hash)) {
    await createDb(env.UNIAUTH_DB)
      .update(users)
      .set({ passwordHash: await hashPassword(input.password) })
      .where(eq(users.id, user.id));
  }
  return user;
}
