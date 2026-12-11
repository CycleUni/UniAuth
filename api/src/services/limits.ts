import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { MINUTE } from '../lib/time';

/**
 * The key an address is limited under. IPv4: the address. IPv6: its /64, because one subscriber is handed a whole /64 (or
 * more) and could otherwise rotate through 2^64 addresses; an IPv4-mapped address (::ffff:a.b.c.d) counts as that IPv4 address.
 * Anything that does not parse is used as it is.
 */
export function ipKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  let a = ip.split('%')[0]?.toLowerCase() ?? ip;
  let v4: number[] | null = null;
  if (a.includes('.')) {
    // An embedded IPv4 address in the last 32 bits becomes two groups.
    const colon = a.lastIndexOf(':');
    v4 = a
      .slice(colon + 1)
      .split('.')
      .map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return ip;
    a = `${a.slice(0, colon + 1)}${((v4[0] ?? 0) * 256 + (v4[1] ?? 0)).toString(16)}:${((v4[2] ?? 0) * 256 + (v4[3] ?? 0)).toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill('0'), ...tail];
  if (groups.length !== 8 || (halves.length === 2 && fill < 1) || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  const num = groups.map((g) => parseInt(g, 16));
  if (v4 && num.slice(0, 5).every((n) => n === 0) && num[5] === 0xffff) return v4.join('.');
  return `${num
    .slice(0, 4)
    .map((n) => n.toString(16))
    .join(':')}::/64`;
}

/** Per client address, for the whole sign-in family (login, ID token, register, forgot): sized for a campus NAT. */
export async function ipLimit(env: Env, ip: string | undefined): Promise<void> {
  if (!ip) return;
  if (!(await env.UNIAUTH_LOGIN_IP_LIMIT.limit({ key: ipKey(ip) })).success) throw new AppError('common.errThrottled');
}

export async function keyLimit(env: Env, key: string): Promise<void> {
  if (!(await env.UNIAUTH_LIMIT_10_PER_MIN.limit({ key })).success) throw new AppError('common.errThrottled');
}

/**
 * Mails to one address per hour (registration, "forgot password", exists notices): the per-minute limit alone still lets
 * a stranger send a victim hundreds of mails a day. Counted for every address alike, so the answer reveals nothing.
 * KV is not atomic; a few extra under a race are acceptable.
 */
export const MAILS_PER_HOUR = 6;
export async function mailCap(env: Env, email: string): Promise<void> {
  const key = `mailcap:${email}`;
  const count = Number((await env.UNIAUTH_KV.get(key)) ?? '0');
  if (count >= MAILS_PER_HOUR) throw new AppError('common.errThrottled');
  await env.UNIAUTH_KV.put(key, String(count + 1), { expirationTtl: 3600 });
}

/**
 * Wrong-password lockout per address: FAIL_LIMIT failures within FAIL_WINDOW block password sign-in for the rest of the window.
 * Only requests that solved the Turnstile challenge reach it, so it cannot be driven by anonymous spam. KV is not atomic;
 * a few extra attempts under a race are acceptable.
 */
export const FAIL_LIMIT = 5;
export const FAIL_WINDOW = 15 * MINUTE;
const failKey = (email: string) => `fail:${email}`;

/** Throws when locked out; otherwise answers the failures counted so far, so a success can skip `clearFailures` when there are none. */
export async function assertNotLockedOut(env: Env, email: string): Promise<number> {
  const count = Number((await env.UNIAUTH_KV.get(failKey(email))) ?? '0');
  if (count >= FAIL_LIMIT) throw new AppError('common.errThrottled');
  return count;
}

export async function recordFailure(env: Env, email: string): Promise<void> {
  const count = Number((await env.UNIAUTH_KV.get(failKey(email))) ?? '0') + 1;
  await env.UNIAUTH_KV.put(failKey(email), String(count), { expirationTtl: FAIL_WINDOW / 1000 });
}

export async function clearFailures(env: Env, email: string): Promise<void> {
  await env.UNIAUTH_KV.delete(failKey(email));
}

/**
 * A KV counter per key and window (hourly mail caps, daily submission caps). Same trade-off as `mailCap`: KV is not atomic,
 * so a few extra under a race are acceptable.
 */
export async function windowCap(env: Env, key: string, max: number, ttlSeconds: number): Promise<void> {
  const count = Number((await env.UNIAUTH_KV.get(key)) ?? '0');
  if (count >= max) throw new AppError('common.errThrottled');
  await env.UNIAUTH_KV.put(key, String(count + 1), { expirationTtl: ttlSeconds });
}
