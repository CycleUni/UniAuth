/**
 * A provider's proof on its way back to the account page, to be linked there (routes/oauthRedirect.ts → POST /me/identities/:provider/redirected).
 * The provider's callback is a cross-site POST without the session cookie, so it cannot link by itself; the page's own request can, with
 * the same checks as any other. HttpOnly, so no script reads the credential; it names the account that asked, so a session that changed
 * meanwhile links nothing.
 */
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../env';

const LINK = '__Secure-ua_link';
const LINK_COOKIE = { path: '/account/api/me/identities', httpOnly: true, secure: true, sameSite: 'Strict' } as const;
const LINK_TTL = 300;

interface HeldLink {
  user: string;
  provider: string;
  credential: string;
  nonce: string;
}

export function holdLink(c: Context<AppEnv>, held: HeldLink): void {
  setCookie(c, LINK, JSON.stringify(held), { ...LINK_COOKIE, maxAge: LINK_TTL });
}

/** What is held for this account and provider. Read, not taken: the person may first have to confirm who they are and try again. */
export function heldLink(c: Context<AppEnv>, user: string, provider: string): HeldLink | undefined {
  try {
    const held = JSON.parse(getCookie(c, LINK) ?? '') as HeldLink;
    return held.user === user && held.provider === provider ? held : undefined;
  } catch {
    return undefined;
  }
}

export function dropLink(c: Context<AppEnv>): void {
  deleteCookie(c, LINK, LINK_COOKIE);
}

/**
 * The token of a merge the school's redirect answer offers, until the person agrees (POST /me/merge). It is good for the account that
 * asked only (services/merge.ts checks), and lasts as long as the token.
 */
const MERGE = '__Secure-ua_merge';
const MERGE_COOKIE = { path: '/account/api/me/merge', httpOnly: true, secure: true, sameSite: 'Strict' } as const;

export const holdMerge = (c: Context<AppEnv>, token: string): void => {
  setCookie(c, MERGE, token, { ...MERGE_COOKIE, maxAge: 600 });
};
export const heldMerge = (c: Context<AppEnv>): string | undefined => getCookie(c, MERGE);
export const dropMerge = (c: Context<AppEnv>): void => {
  deleteCookie(c, MERGE, MERGE_COOKIE);
};
