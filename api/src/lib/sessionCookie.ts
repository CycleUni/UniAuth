/**
 * The browser side of a UniAuth session: the session cookie, and what FedCM (routes/fedcm.ts) needs next to it.
 *
 * A browser asks the FedCM endpoints from its own code, on behalf of another site, and then sends only `SameSite=None` cookies. The session
 * cookie stays `Lax`; a second one with the same value exists for `/account/api/fedcm` alone. No other route reads it, and those routes
 * answer only requests marked `Sec-Fetch-Dest: webidentity`, which no page can make.
 *
 * `Set-Login` tells the browser whether somebody is signed in here, so it asks these endpoints only when there is something to show.
 */
import type { Context } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { COOKIE_NAME, SESSION_TTL } from '../services/sessions';

export const FEDCM_PATH = '/account/api/fedcm';
export const FEDCM_COOKIE = '__Secure-ua_fedcm';

const COOKIE = { path: '/account', httpOnly: true, secure: true, sameSite: 'Lax' } as const;
const FEDCM = { path: FEDCM_PATH, httpOnly: true, secure: true, sameSite: 'None' } as const;

/** Tell the browser about a session it already has: sessions from before FedCM, or a browser that lost the login status. */
export function announceSession(c: Context<AppEnv>, sid: string): void {
  setCookie(c, FEDCM_COOKIE, sid, { ...FEDCM, maxAge: SESSION_TTL / 1000 });
  c.header('Set-Login', 'logged-in');
}

export function setSessionCookie(c: Context<AppEnv>, sid: string): void {
  setCookie(c, COOKIE_NAME, sid, { ...COOKIE, maxAge: SESSION_TTL / 1000 });
  announceSession(c, sid);
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, COOKIE_NAME, COOKIE);
  deleteCookie(c, FEDCM_COOKIE, FEDCM);
  c.header('Set-Login', 'logged-out');
}
