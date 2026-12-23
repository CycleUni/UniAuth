/**
 * The second step after a first factor proven by redirect (Google, Apple, a school). The page cannot be handed the passkey challenge in
 * the redirect, so the browser gets an HttpOnly cookie naming a single-use record (services/passkeys.ts `holdSecondFactor`), and the
 * sign-in page, told only `second_factor=1`, trades it for the challenge at POST /auth/second-factor/options.
 */
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import type { Amr } from '../rpc/types';
import { holdSecondFactor, PENDING_TTL } from '../services/passkeys';
import type { SchoolClaims } from '../services/sessions';
import type { UserRow } from '../services/users';

const PENDING = '__Secure-ua_2fa';
const PENDING_COOKIE = { path: '/account/api/auth', httpOnly: true, secure: true, sameSite: 'Lax' } as const;

/** No session yet: keep the proven first factor for this browser and send it to the page's second step. `ret` is already narrowed. */
export async function toSecondStep(c: Context<AppEnv>, user: UserRow, first: Amr, ret: string, school?: SchoolClaims) {
  setCookie(c, PENDING, await holdSecondFactor(c.env, user, first, school), { ...PENDING_COOKIE, maxAge: PENDING_TTL / 1000 });
  return c.redirect(`/account/login?return=${encodeURIComponent(ret)}&second_factor=1`, 303);
}

/** Read and clear the cookie: the record behind it can be taken once anyway. */
export function takePendingCookie(c: Context<AppEnv>): string {
  const id = getCookie(c, PENDING) ?? '';
  deleteCookie(c, PENDING, PENDING_COOKIE);
  return id;
}
