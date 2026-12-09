import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { MINUTE } from '../lib/time';

/** Per client address, for the whole sign-in family (login, ID token, register, forgot): sized for a campus NAT. */
export async function ipLimit(env: Env, ip: string | undefined): Promise<void> {
  if (!ip) return;
  if (!(await env.UNIAUTH_LOGIN_IP_LIMIT.limit({ key: ip })).success) throw new AppError('common.errThrottled');
}

export async function keyLimit(env: Env, key: string): Promise<void> {
  if (!(await env.UNIAUTH_LIMIT_10_PER_MIN.limit({ key })).success) throw new AppError('common.errThrottled');
}

/**
 * Wrong-password lockout per address: FAIL_LIMIT failures within FAIL_WINDOW block password sign-in for the rest of the window.
 * Only requests that solved the Turnstile challenge reach it, so it cannot be driven by anonymous spam. KV is not atomic;
 * a few extra attempts under a race are acceptable.
 */
export const FAIL_LIMIT = 5;
export const FAIL_WINDOW = 15 * MINUTE;
const failKey = (email: string) => `fail:${email}`;

export async function assertNotLockedOut(env: Env, email: string): Promise<void> {
  const count = Number((await env.UNIAUTH_KV.get(failKey(email))) ?? '0');
  if (count >= FAIL_LIMIT) throw new AppError('common.errThrottled');
}

export async function recordFailure(env: Env, email: string): Promise<void> {
  const count = Number((await env.UNIAUTH_KV.get(failKey(email))) ?? '0') + 1;
  await env.UNIAUTH_KV.put(failKey(email), String(count), { expirationTtl: FAIL_WINDOW / 1000 });
}

export async function clearFailures(env: Env, email: string): Promise<void> {
  await env.UNIAUTH_KV.delete(failKey(email));
}
