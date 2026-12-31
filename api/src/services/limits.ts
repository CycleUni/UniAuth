import { count, gt } from 'drizzle-orm';
import { createDb, mailSent } from '../db';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { DAY, HOUR, MINUTE, now } from '../lib/time';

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

/**
 * Before the Turnstile call (an outbound request per attempt): a flood from one address stops here, without the external call.
 * Much looser than `ipLimit` (campus NAT) and its own counter, so failed challenges do not eat the sign-in quota of everyone behind
 * the same address.
 */
export async function preChallengeLimit(env: Env, ip: string | undefined): Promise<void> {
  if (!ip) return;
  if (!(await env.UNIAUTH_PRECHALLENGE_IP_LIMIT.limit({ key: ipKey(ip) })).success) throw new AppError('common.errThrottled');
}

/**
 * How many failed-sign-in audit rows an address may write for accounts that do not exist (per minute): enough to see an attack,
 * not enough to turn guesses at random addresses into database growth. Uses the 10-per-minute counter, a few KV-free calls.
 */
export async function auditFailureBudget(env: Env, ip: string | undefined): Promise<boolean> {
  if (!ip) return true;
  return (await env.UNIAUTH_LIMIT_10_PER_MIN.limit({ key: `loginfail-audit:${ipKey(ip)}` })).success;
}

/** Password attempts per account and minute: 10 from one place, 60 from everywhere (the reasons are those of the lockout below). */
export async function loginLimit(env: Env, email: string, ip: string | undefined): Promise<void> {
  await keyLimit(env, `login:${email}:${placeOf(ip)}`);
  if (!(await env.UNIAUTH_LIMIT_60_PER_MIN.limit({ key: `login:${email}` })).success) throw new AppError('common.errThrottled');
}

export async function keyLimit(env: Env, key: string): Promise<void> {
  if (!(await env.UNIAUTH_LIMIT_10_PER_MIN.limit({ key })).success) throw new AppError('common.errThrottled');
}

/**
 * The mailbox an address delivers to, for counting only (the stored address never changes): the `+tag` is dropped, and for Gmail the
 * dots in the name are too (and googlemail.com is gmail.com), so `a.b+1@gmail.com` and `ab+2@gmail.com` share one cap with `ab@gmail.com`.
 */
export function canonicalMailbox(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return email;
  let local = email.slice(0, at);
  let domain = email.slice(at + 1);
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    domain = 'gmail.com';
    local = local.replaceAll('.', '');
  }
  return `${local}@${domain}`;
}

/** Positive integer from an optional Worker var, else the default. */
const setting = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * Mails one client address may cause, whoever they are for: per hour and per day (IPv6: per /64). One KV key holds both windows
 * (one read, one write per request). Config: MAIL_IP_PER_HOUR (default 10) and MAIL_IP_PER_DAY (default 50); wrangler.jsonc sets both
 * higher: a school's shared address registers several classes at once. Far above one person's need, far below a mail bomber's.
 */
export async function mailIpCap(env: Env, ip: string | undefined): Promise<void> {
  if (!ip) return;
  const perHour = setting(env.MAIL_IP_PER_HOUR, 10);
  const perDay = setting(env.MAIL_IP_PER_DAY, 50);
  const key = `mailip:${ipKey(ip)}`;
  const at = now();
  let state = { h: 0, hUntil: at + HOUR, d: 0, dUntil: at + DAY };
  try {
    const raw = await env.UNIAUTH_KV.get(key);
    if (raw) state = { ...state, ...(JSON.parse(raw) as typeof state) };
  } catch {
    /* an unreadable counter starts over */
  }
  if (state.hUntil <= at) state = { ...state, h: 0, hUntil: at + HOUR };
  if (state.dUntil <= at) state = { ...state, d: 0, dUntil: at + DAY };
  if (state.h >= perHour || state.d >= perDay) throw new AppError('common.errThrottled');
  state.h += 1;
  state.d += 1;
  await env.UNIAUTH_KV.put(key, JSON.stringify(state), { expirationTtl: Math.max(60, Math.ceil((state.dUntil - at) / 1000)) });
}

/**
 * The daily circuit breaker for mails sent because someone asked on the sign-up and forgot-password pages: when the platform has
 * already sent MAIL_DAILY_CAP mails (off by default; set a positive number to turn it on) in the last 24 hours, both pages answer `common.errUnavailable` until it drops
 * back. The count is read from `mail_sent` (every delivered mail is recorded there) and cached 60 s in KV, so the check costs one
 * KV read per request and one small query a minute; no hot counter key. Same answer for every address: nothing is revealed.
 */
export async function mailBreaker(env: Env): Promise<void> {
  const cap = Number(env.MAIL_DAILY_CAP ?? 0);
  // Off unless MAIL_DAILY_CAP is set to a positive number: the per-address and per-IP limits already bound abuse, and a platform-wide
  // pause would also lock out genuine users.
  if (!Number.isFinite(cap) || cap <= 0) return;
  const cacheKey = 'mailbreaker:24h';
  const cached = await env.UNIAUTH_KV.get(cacheKey);
  let sent = cached === null ? Number.NaN : Number(cached);
  if (Number.isNaN(sent)) {
    const row = await createDb(env.UNIAUTH_DB)
      .select({ n: count() })
      .from(mailSent)
      .where(gt(mailSent.sentAt, now() - DAY));
    sent = row[0]?.n ?? 0;
    await env.UNIAUTH_KV.put(cacheKey, String(sent), { expirationTtl: 60 });
  }
  if (sent >= cap) throw new AppError('common.errUnavailable');
}

/**
 * "You already have an account" notices: one per recipient per 24 hours, however often someone registers that address. True when this
 * call may send it. The page's answer is the same either way (nothing is revealed); the owner's mailbox is not flooded.
 */
export async function mayNotifyExists(env: Env, email: string): Promise<boolean> {
  const key = `notice-exists:${canonicalMailbox(email)}`;
  if ((await env.UNIAUTH_KV.get(key)) !== null) return false;
  await env.UNIAUTH_KV.put(key, '1', { expirationTtl: 24 * 3600 });
  return true;
}

/**
 * Mails to one address per hour (registration, "forgot password", exists notices): the per-minute limit alone still lets
 * a stranger send a victim hundreds of mails a day. Counted for every address alike, so the answer reveals nothing.
 * KV is not atomic; a few extra under a race are acceptable.
 */
export const MAILS_PER_HOUR = 6;
export async function mailCap(env: Env, email: string): Promise<void> {
  const key = `mailcap:${canonicalMailbox(email)}`;
  const count = Number((await env.UNIAUTH_KV.get(key)) ?? '0');
  if (count >= MAILS_PER_HOUR) throw new AppError('common.errThrottled');
  await env.UNIAUTH_KV.put(key, String(count + 1), { expirationTtl: 3600 });
}

/**
 * Wrong-password lockout, within FAIL_WINDOW: FAIL_LIMIT failures from one place block password sign-in to that account from there, and
 * FAIL_LIMIT_TOTAL failures from everywhere block it altogether. Per place, because a lockout per account alone lets anybody who knows
 * an address keep its owner out; the total still bounds guessing from many addresses. The place is the client address (IPv6: its /64),
 * or SIGNED_IN for a password asked of a session that is already open.
 * Only requests that solved the Turnstile challenge reach it, so it cannot be driven by anonymous spam. KV is not atomic;
 * a few extra attempts under a race are acceptable.
 */
export const FAIL_LIMIT = 5;
export const FAIL_LIMIT_TOTAL = 50;
export const FAIL_WINDOW = 15 * MINUTE;
export const SIGNED_IN = 'session';
const failKey = (email: string) => `fail:${email}`;
const placeOf = (from: string | undefined) => (from ? ipKey(from) : 'unknown');

/** One KV value per account, so the check stays one read. */
interface Failures {
  total: number;
  by: Record<string, number>;
}
async function readFailures(env: Env, email: string): Promise<Failures> {
  const raw = await env.UNIAUTH_KV.get(failKey(email));
  if (raw === null) return { total: 0, by: {} };
  const seen = JSON.parse(raw) as Failures | number;
  return typeof seen === 'number' ? { total: seen, by: {} } : seen; // a bare count: written before places were told apart
}

/** Throws when locked out; otherwise answers the failures counted so far, so a success can skip `clearFailures` when there are none. */
export async function assertNotLockedOut(env: Env, email: string, from: string | undefined): Promise<number> {
  const { total, by } = await readFailures(env, email);
  if (total >= FAIL_LIMIT_TOTAL || (by[placeOf(from)] ?? 0) >= FAIL_LIMIT) throw new AppError('common.errThrottled');
  return total;
}

export async function recordFailure(env: Env, email: string, from: string | undefined): Promise<void> {
  const { total, by } = await readFailures(env, email);
  const place = placeOf(from);
  const next: Failures = { total: total + 1, by: { ...by, [place]: (by[place] ?? 0) + 1 } };
  await env.UNIAUTH_KV.put(failKey(email), JSON.stringify(next), { expirationTtl: FAIL_WINDOW / 1000 });
}

/**
 * A sign-in a school did not answer: not a wrong password, so it locks nobody out from where they are, but it counts toward the
 * account's total. Else an outage of the school would be a time to guess the account's own password without end.
 */
export async function recordUnanswered(env: Env, email: string): Promise<void> {
  const { total, by } = await readFailures(env, email);
  await env.UNIAUTH_KV.put(failKey(email), JSON.stringify({ total: total + 1, by }), { expirationTtl: FAIL_WINDOW / 1000 });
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
