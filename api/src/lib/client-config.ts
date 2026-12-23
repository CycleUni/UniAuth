/**
 * What a product may do that is set at deploy time (wrangler.jsonc `vars`), not in the database: which origins WebAuthn trusts for it, and
 * which URL schemes its app may be sent back to. Nobody changes these from the staff console; a change goes through review and a deploy.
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

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A URL without wildcard, credentials, fragment, backslash, space or control character; null for anything else. */
export function parsed(u: string): URL | null {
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
export function webUrlOk(env: Env, x: URL): boolean {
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
  entriesOf(env.CLIENT_ORIGINS, clientId).filter((u) => {
    const ok = originOk(env, u);
    if (!ok) console.warn('CLIENT_ORIGINS: not an origin, ignored', clientId, u);
    return ok;
  });

/** The app schemes (`CLIENT_APP_SCHEMES`) as URL protocols, `com.cycleuni.app:`. */
export const clientAppSchemes = (env: Env, clientId: string): string[] =>
  entriesOf(env.CLIENT_APP_SCHEMES, clientId).map((x) => `${x.toLowerCase()}:`);
