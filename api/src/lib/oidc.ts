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

export type IdTokenClaims = Record<string, unknown> & { sub: string };

interface Jwks {
  keys: (JsonWebKey & { kid?: string })[];
}
const keyCache = new Map<string, { at: number; maxAge: number; jwks: Jwks }>();

/** Test hook. */
export function _resetKeyCache(): void {
  keyCache.clear();
}

async function fetchJwks(url: string): Promise<Jwks> {
  const cached = keyCache.get(url);
  if (cached && Date.now() - cached.at < cached.maxAge) return cached.jwks;
  let jwks: Jwks;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(CERTS_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`certs HTTP ${res.status}`);
    jwks = await res.json<Jwks>();
    if (!Array.isArray(jwks.keys)) throw new Error('no keys');
  } catch {
    throw new AppError('common.errUnavailable'); // the provider's outage, not a bad credential
  }
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') ?? '')?.[1] ?? 3600) * 1000;
  keyCache.set(url, { at: Date.now(), maxAge, jwks });
  return jwks;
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
  opts: { certsUrl: string; issuers: readonly string[]; audiences: readonly string[] },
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

  const jwk = (await fetchJwks(opts.certsUrl)).keys.find((k) => k.kid === header.kid);
  if (!jwk) throw invalid();
  let ok: boolean;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(`${h}.${p}`));
  } catch {
    ok = false;
  }
  if (!ok) throw invalid();

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.iss !== 'string' || !opts.issuers.includes(payload.iss)) throw invalid();
  const aud = payload.aud;
  if (!opts.audiences.some((a) => a !== '' && (aud === a || (Array.isArray(aud) && aud.includes(a))))) throw invalid();
  if (typeof payload.exp !== 'number' || payload.exp + LEEWAY_SECONDS < now) throw invalid();
  if (typeof payload.iat === 'number' && payload.iat - LEEWAY_SECONDS > now) throw invalid();
  if (typeof payload.sub !== 'string' || !payload.sub) throw invalid();
  return payload as IdTokenClaims;
}

/** Provider flags `email_verified` / `is_private_email` arrive as a boolean or as the string "true". */
export const flag = (v: unknown): boolean => v === true || String(v).toLowerCase() === 'true';

/**
 * Nonce binding: the client hands the provider SHA-256(hex) of a random value and sends the raw value to us, so a token that was
 * minted for one page cannot be replayed into another (a stolen or phished ID token is useless without the raw value). Apple always
 * requires one. Google requires one too, except for a token issued to a native app's client id listed in GOOGLE_NATIVE_CLIENT_IDS
 * (older app versions mint none): `exempt` is that list, empty when the exemption is off (`nonceExemptOf`).
 */
export async function nonceBound(claim: unknown, raw: string | undefined, required: boolean): Promise<boolean> {
  if (claim === undefined) return !required;
  if (typeof claim !== 'string' || raw === undefined) return false;
  return claim.toLowerCase() === (await sha256Hex(raw));
}

/** Whether the token was issued to one of these audiences (a string `aud`, or an array holding one). */
export const issuedTo = (aud: unknown, ids: readonly string[]): boolean =>
  ids.some((a) => a !== '' && (aud === a || (Array.isArray(aud) && aud.includes(a))));
