/**
 * Password hashing:
 *   pbkdf2_sha256$<iterations>$<salt>$<hash, standard base64>
 * the salt is a random alphanumeric string used as its UTF-8 bytes. OWASP asks 600 000 iterations for
 * PBKDF2-HMAC-SHA256, but the Workers Free plan's per-request CPU budget cannot carry that (one deriveBits
 * call also accepts at most 100 000), so new hashes stay at 100 000 until the account is on a paid plan.
 * Verification still accepts stored totals above that via chained rounds (each round feeds its output in
 * as the next round's key material), so raising PBKDF2_ITERATIONS later needs no format change.
 */
export const PBKDF2_ITERATIONS = 100_000;
const MAX_STORED_ITERATIONS = 600_000;
const MAX_ROUND_ITERATIONS = 100_000;
const SALT_LENGTH = 22;
const SALT_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HASH_BYTES = 32;
const ALGORITHM = 'pbkdf2_sha256';

const enc = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

function randomSalt(): string {
  let out = '';
  while (out.length < SALT_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(SALT_LENGTH))) {
      // Rejection sampling: 248 = 62 * 4, so every character is equally likely.
      if (byte < 248 && out.length < SALT_LENGTH) out += SALT_ALPHABET.charAt(byte % SALT_ALPHABET.length);
    }
  }
  return out;
}

async function pbkdf2(password: string, salt: string, iterations: number): Promise<Uint8Array> {
  let material = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  let remaining = iterations;
  let out: Uint8Array | null = null;
  while (remaining > 0) {
    const round = Math.min(remaining, MAX_ROUND_ITERATIONS);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: round },
      material,
      HASH_BYTES * 8,
    );
    out = new Uint8Array(bits);
    remaining -= round;
    if (remaining > 0) material = await crypto.subtle.importKey('raw', out, 'PBKDF2', false, ['deriveBits']);
  }
  return out as Uint8Array;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomSalt();
  return `${ALGORITHM}$${PBKDF2_ITERATIONS}$${salt}$${b64(await pbkdf2(password, salt, PBKDF2_ITERATIONS))}`;
}

function parse(stored: string): { iterations: number; salt: string; hash: Uint8Array } | null {
  const [algorithm, rawIterations, salt, hash, ...rest] = stored.split('$');
  const iterations = Number(rawIterations);
  if (algorithm !== ALGORITHM || rest.length || !salt || !hash) return null;
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_STORED_ITERATIONS) return null;
  try {
    return { iterations, salt, hash: unb64(hash) };
  } catch {
    return null;
  }
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (!parsed) return false;
  const candidate = await pbkdf2(password, parsed.salt, parsed.iterations);
  if (candidate.byteLength !== parsed.hash.byteLength) return false;
  return crypto.subtle.timingSafeEqual(candidate, parsed.hash);
}

/** Same cost as a real verify, result discarded: unknown accounts must not answer faster (anti-enumeration). */
export async function dummyVerify(password: string): Promise<void> {
  await pbkdf2(password, 'dummydummydummydummyxx', PBKDF2_ITERATIONS);
}

export function needsRehash(stored: string): boolean {
  const parsed = parse(stored);
  return !parsed || parsed.iterations < PBKDF2_ITERATIONS || parsed.hash.byteLength !== HASH_BYTES;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** URL-safe random token with `bytes` of entropy (default 256 bit). */
export function randomToken(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return b64(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
