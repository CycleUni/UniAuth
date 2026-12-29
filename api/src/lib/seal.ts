/**
 * Secrets stored in D1 (a school's OIDC client secret): AES-GCM, key derived from SECRET_KEY, fresh IV each time.
 *
 * Format: `v2.<keyId>.<iv>.<ciphertext>` (base64). The key id says which secret sealed it, so SECRET_KEY can be rotated
 * (docs/04-deployment.md, "輪替 SECRET_KEY"): the current secret is SECRET_KEY (id SECRET_KEY_ID, default "k1"), the one before it may stay
 * as SECRET_KEY_PREVIOUS (id SECRET_KEY_PREVIOUS_ID) until every value is re-sealed. The id is also the AES-GCM associated data.
 * The old `v1.<iv>.<ciphertext>` (no id) still opens: with the current secret, else the previous one.
 */
import type { Env } from '../env';

type SealEnv = Pick<Env, 'SECRET_KEY'> & Partial<Pick<Env, 'SECRET_KEY_ID' | 'SECRET_KEY_PREVIOUS' | 'SECRET_KEY_PREVIOUS_ID'>>;

export const MIN_SECRET_KEY_LENGTH = 32;
const DEFAULT_KEY_ID = 'k1';
const KEY_ID = /^[A-Za-z0-9_-]{1,16}$/;

const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Fail closed, with a message that says what to fix: a short or missing secret must never seal or open anything. */
function checked(secret: string | undefined, name: string): string {
  if (!secret || secret.length < MIN_SECRET_KEY_LENGTH) {
    throw new Error(`${name} must be set to at least ${MIN_SECRET_KEY_LENGTH} characters (wrangler secret put ${name})`);
  }
  return secret;
}

function idOf(raw: string | undefined, name: string): string {
  const id = raw || DEFAULT_KEY_ID;
  if (!KEY_ID.test(id)) throw new Error(`${name} must be 1-16 letters, digits, "_" or "-"`);
  return id;
}

/** The secret that seals new values, with its id. */
function current(env: SealEnv): { id: string; secret: string } {
  return { id: idOf(env.SECRET_KEY_ID, 'SECRET_KEY_ID'), secret: checked(env.SECRET_KEY, 'SECRET_KEY') };
}

/** Every secret that may open a value: the current one, then the previous one when configured. */
function candidates(env: SealEnv): { id: string; secret: string }[] {
  const list = [current(env)];
  if (env.SECRET_KEY_PREVIOUS) {
    const id = idOf(env.SECRET_KEY_PREVIOUS_ID, 'SECRET_KEY_PREVIOUS_ID');
    if (id === list[0]?.id) throw new Error('SECRET_KEY_PREVIOUS_ID must differ from SECRET_KEY_ID');
    list.push({ id, secret: checked(env.SECRET_KEY_PREVIOUS, 'SECRET_KEY_PREVIOUS') });
  }
  return list;
}

const derivedKeys = new Map<string, Promise<CryptoKey>>();

function derive(secret: string): Promise<CryptoKey> {
  const cached = derivedKeys.get(secret);
  if (cached) return cached;
  const promise = (async () => {
    const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('uniauth.seal.v1'), info: enc.encode('school_sso.client_secret') },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  })();
  derivedKeys.set(secret, promise);
  promise.catch(() => derivedKeys.delete(secret));
  return promise;
}

export async function seal(env: SealEnv, plain: string): Promise<string> {
  const { id, secret } = current(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(`v2.${id}`) },
    await derive(secret),
    enc.encode(plain),
  );
  return `v2.${id}.${b64(iv)}.${b64(ct)}`;
}

export async function unseal(env: SealEnv, sealed: string): Promise<string> {
  const parts = sealed.split('.');
  const dec = new TextDecoder();
  if (parts[0] === 'v2' && parts.length === 4) {
    const [, id = '', iv = '', ct = ''] = parts;
    const key = candidates(env).find((k) => k.id === id);
    if (!key) throw new Error(`sealed value uses unknown key id "${id}" (SECRET_KEY_ID / SECRET_KEY_PREVIOUS_ID)`);
    return dec.decode(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(`v2.${id}`) },
        await derive(key.secret),
        unb64(ct),
      ),
    );
  }
  if (parts[0] === 'v1' && parts.length === 3 && parts[1] && parts[2]) {
    // Sealed before key ids existed: it was made with whichever secret was current then.
    let last: unknown = new Error('bad sealed value');
    for (const k of candidates(env)) {
      try {
        return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(parts[1]) }, await derive(k.secret), unb64(parts[2])));
      } catch (e) {
        last = e;
      }
    }
    throw last;
  }
  throw new Error('bad sealed value');
}

/** True when the value is already sealed under the current key id in the current format (nothing to re-seal). */
export function isCurrentSeal(env: SealEnv, sealed: string): boolean {
  return sealed.startsWith(`v2.${current(env).id}.`);
}
