/**
 * What a product may do, set at deploy time (wrangler.jsonc `vars`) and not in the database: whether it is on, where its sign-in codes go,
 * which ID tokens count for it, and which origins WebAuthn trusts for it. Nobody changes these from the staff console, which only shows
 * them; a change goes through review and a deploy. An entry that breaks the rules below counts for nothing (and is logged).
 */
import type { Env } from '../env';

/** The entries of one client in `unicou=a,b;unibooks=c`. */
const entriesOf = (text: string | undefined, clientId: string): string[] =>
  (text ?? '').split(';').flatMap((part) => {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== clientId) return [];
    return part
      .slice(at + 1)
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  });

const valid = (list: string[], ok: (x: string) => boolean, name: string, clientId: string): string[] =>
  list.filter((x) => {
    const good = ok(x);
    if (!good) console.warn(`${name}: invalid entry, ignored`, clientId, x);
    return good;
  });

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A URL without wildcard, credentials, fragment, backslash, space or control character; null for anything else. */
function parsed(u: string): URL | null {
  if (
    u.includes('*') ||
    u.includes('\\') ||
    u.includes('#') ||
    /\s/.test(u) ||
    Array.from({ length: u.length }, (_, i) => u.charCodeAt(i)).some((c) => c < 0x20)
  )
    return null;
  try {
    const x = new URL(u);
    return x.username || x.password ? null : x;
  } catch {
    return null;
  }
}

/** https only; plain http only for this machine, and not in production. */
function webUrlOk(env: Env, x: URL): boolean {
  if (x.protocol === 'https:') return true;
  return x.protocol === 'http:' && env.ENVIRONMENT !== 'production' && LOCAL_HOSTS.has(x.hostname);
}

/** What Android puts in `clientDataJSON.origin` for an app: the SHA-256 of its signing certificate, base64url. */
const ANDROID_APP_ORIGIN = /^android:apk-key-hash:[A-Za-z0-9_-]{43}$/;

function originOk(env: Env, u: string): boolean {
  if (ANDROID_APP_ORIGIN.test(u)) return true;
  const x = parsed(u);
  return x !== null && webUrlOk(env, x) && x.origin === u;
}

/** The origins a product may run passkeys from (`CLIENT_ORIGINS`), besides SITE_ORIGIN. An entry that is not exactly an origin counts for nothing. */
export const clientOrigins = (env: Env, clientId: string): string[] =>
  valid(entriesOf(env.CLIENT_ORIGINS, clientId), (u) => originOk(env, u), 'CLIENT_ORIGINS', clientId);

const SCHEME = /^[a-z][a-z0-9+.-]*:$/;
const NOT_APP_SCHEMES = new Set([
  'ws:',
  'wss:',
  'javascript:',
  'data:',
  'file:',
  'blob:',
  'about:',
  'vbscript:',
  'ftp:',
  'chrome:',
  'view-source:',
]);

/** A web address, or one with an app's own scheme (`com.cycleuni.app:/sso`). */
function redirectUriOk(env: Env, u: string): boolean {
  const x = parsed(u);
  if (!x) return false;
  if (x.protocol === 'https:' || x.protocol === 'http:') return webUrlOk(env, x);
  return SCHEME.test(x.protocol) && !NOT_APP_SCHEMES.has(x.protocol);
}

/** Where a product's sign-in codes may be sent (`CLIENT_REDIRECT_URIS`): a request must name one of these exactly. */
export const clientRedirectUris = (env: Env, clientId: string): string[] =>
  valid(entriesOf(env.CLIENT_REDIRECT_URIS, clientId), (u) => redirectUriOk(env, u), 'CLIENT_REDIRECT_URIS', clientId);

const GOOGLE_AUDIENCE = /^[A-Za-z0-9._-]{1,150}\.apps\.googleusercontent\.com$/;
const APPLE_AUDIENCE = /^[A-Za-z0-9][A-Za-z0-9.-]{2,198}$/;

/** The Google and Apple apps whose ID tokens count for a product (`CLIENT_GOOGLE_AUDIENCES`, `CLIENT_APPLE_AUDIENCES`). */
export const clientAudiences = (env: Env, clientId: string): { google: string[]; apple: string[] } => ({
  google: valid(entriesOf(env.CLIENT_GOOGLE_AUDIENCES, clientId), (x) => GOOGLE_AUDIENCE.test(x), 'CLIENT_GOOGLE_AUDIENCES', clientId),
  apple: valid(entriesOf(env.CLIENT_APPLE_AUDIENCES, clientId), (x) => APPLE_AUDIENCE.test(x), 'CLIENT_APPLE_AUDIENCES', clientId),
});

/** Whether a product is on: every one is, unless `CLIENTS_OFF` lists it. */
export const clientActive = (env: Env, clientId: string): boolean =>
  !(env.CLIENTS_OFF ?? '')
    .split(',')
    .map((x) => x.trim())
    .includes(clientId);
