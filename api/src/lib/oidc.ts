/**
 * OpenID Connect ID-token verification for Google and Apple (ported from UniBooks / UniCou): RS256 against the provider's
 * published keys, issuer, audience, expiry and subject, with 5 s of clock skew. WebCrypto directly: it is the provider's
 * token, not one of ours.
 */
import { AppError } from './errors';
import { sha256Hex } from './crypto';

export const GOOGLE = {
  certsUrl: 'https://www.googleapis.com/oauth2/v3/certs',
  issuers: ['accounts.google.com', 'https://accounts.google.com'],
} as const;
export const APPLE = { certsUrl: 'https://appleid.apple.com/auth/keys', issuers: ['https://appleid.apple.com'] } as const;

const LEEWAY_SECONDS = 5;
const CERTS_TIMEOUT_MS = 5000;
const SCHOOL_ANSWER_MAX_BYTES = 256 * 1024;

/**
 * A school's provider is configured by the school, not by us: its servers must not send our request (and the secret in it)
 * somewhere else, or make the Worker buffer an answer of any size.
 */
export class UnsafeAnswer extends Error {}

/** `example.com` of `id.example.com`: the last two labels, or three under a shared suffix (`example.com.tw`, `name.workers.dev`). */
function registrableDomain(host: string): string {
  const labels = host.split('.');
  const shared = /(^|\.)((com|net|org|edu|gov|co|ac)\.[a-z]{2}|workers\.dev|pages\.dev)$/.test(labels.slice(-2).join('.'));
  return labels.slice(shared ? -3 : -2).join('.');
}

/**
 * The one rule for an address a school's settings name (every administrator's, and checked again where the request is made):
 * https on its default port, no user info, a public DNS name (no IP literal, in any spelling the URL parser normalises), and
 * nothing of ours (`siteOrigin`'s domain).
 */
export function isSafeEndpoint(raw: string, siteOrigin: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.replace(/\.+$/, '');
  // The parser writes every numeric form as dotted decimal, and IPv6 in brackets.
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return false;
  if (!host.includes('.') || /\.(localhost|local|internal)$/.test(host)) return false;
  const own = new URL(siteOrigin).hostname;
  const domain = registrableDomain(own);
  return host !== own && host !== domain && !host.endsWith(`.${domain}`);
}

export async function schoolFetch(url: string, init: RequestInit, siteOrigin: string): Promise<Response> {
  if (!isSafeEndpoint(url, siteOrigin)) throw new UnsafeAnswer('address not allowed');
  const res = await fetch(url, { ...init, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) throw new UnsafeAnswer(`redirect ${res.status}`);
  return res;
}

export async function readSchoolJson<T>(res: Response): Promise<T> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  // Leaving the loop early cancels the stream: nothing past the limit is downloaded.
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > SCHOOL_ANSWER_MAX_BYTES) throw new UnsafeAnswer('answer too large');
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode()) as T;
}

export type IdTokenClaims = Record<string, unknown> & { sub: string };

interface Jwks {
  keys: (JsonWebKey & { kid?: string })[];
}
const keyCache = new Map<string, { at: number; maxAge: number; jwks: Jwks; imported: Map<string, Promise<CryptoKey>> }>();

/** Test hook. */
export function _resetKeyCache(): void {
  keyCache.clear();
}

async function fetchKey(url: string, kid: string, fromSchool: string | undefined): Promise<CryptoKey | null> {
  let entry = keyCache.get(url);
  if (!entry || Date.now() - entry.at >= entry.maxAge) {
    let jwks: Jwks;
    let res: Response;
    try {
      const init = { signal: AbortSignal.timeout(CERTS_TIMEOUT_MS) };
      res = await (fromSchool === undefined ? fetch(url, init) : schoolFetch(url, init, fromSchool));
      if (!res.ok) throw new Error(`certs HTTP ${res.status}`);
      jwks = await (fromSchool === undefined ? res.json<Jwks>() : readSchoolJson<Jwks>(res));
      if (!Array.isArray(jwks.keys)) throw new Error('no keys');
    } catch (e) {
      if (e instanceof UnsafeAnswer) throw e;
      throw new AppError('common.errUnavailable'); // the provider's outage, not a bad credential
    }
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') ?? '')?.[1] ?? 3600) * 1000;
    entry = { at: Date.now(), maxAge, jwks, imported: new Map() };
    keyCache.set(url, entry);
  }
  const cachedKey = entry.imported.get(kid);
  if (cachedKey) return cachedKey;
  const jwk = entry.jwks.keys.find((k) => k.kid === kid);
  if (!jwk) return null;
  const promise = crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  entry.imported.set(kid, promise);
  promise.catch(() => entry.imported.delete(kid));
  return promise;
}

function b64urlDecode(part: string): Uint8Array<ArrayBuffer> {
  const bin = atob(
    part
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(part.length / 4) * 4, '='),
  );
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(part: string): Record<string, unknown> {
  const v: unknown = JSON.parse(new TextDecoder().decode(b64urlDecode(part)));
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
  return v as Record<string, unknown>;
}

const invalid = () => new AppError('auth.errIdTokenInvalid');

export async function verifyIdToken(
  credential: string,
  /** `fromSchool` (our site origin): the keys come from a school's server, so they are fetched under its limits (`UnsafeAnswer`). */
  opts: { certsUrl: string; issuers: readonly string[]; audiences: readonly string[]; fromSchool?: string },
): Promise<IdTokenClaims> {
  const parts = credential.split('.');
  if (parts.length !== 3) throw invalid();
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    header = decodeJson(h);
    payload = decodeJson(p);
    signature = b64urlDecode(s);
  } catch {
    throw invalid();
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw invalid();

  // Reject malformed, expired, or mis-targeted tokens before fetching JWKS or running RSA verify.
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.iss !== 'string' || !opts.issuers.includes(payload.iss)) throw invalid();
  const aud = payload.aud;
  if (!opts.audiences.some((a) => a !== '' && (aud === a || (Array.isArray(aud) && aud.includes(a))))) throw invalid();
  if (typeof payload.exp !== 'number' || payload.exp + LEEWAY_SECONDS < now) throw invalid();
  if (typeof payload.iat === 'number' && payload.iat - LEEWAY_SECONDS > now) throw invalid();
  if (typeof payload.sub !== 'string' || !payload.sub) throw invalid();

  const key = await fetchKey(opts.certsUrl, header.kid, opts.fromSchool);
  if (!key) throw invalid();
  let ok: boolean;
  try {
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(`${h}.${p}`));
  } catch {
    ok = false;
  }
  if (!ok) throw invalid();
  return payload as IdTokenClaims;
}

/** Provider flags `email_verified` / `is_private_email` arrive as a boolean or as the string "true". */
export const flag = (v: unknown): boolean => v === true || String(v).toLowerCase() === 'true';

/**
 * Nonce binding: the client hands the provider SHA-256(hex) of a random value and sends the raw value to us, so a token that was
 * minted for one page cannot be replayed into another (a stolen or phished ID token is useless without the raw value). Every
 * token needs one.
 */
export async function nonceBound(claim: unknown, raw: string | undefined): Promise<boolean> {
  if (typeof claim !== 'string' || raw === undefined) return false;
  return claim.toLowerCase() === (await sha256Hex(raw));
}
