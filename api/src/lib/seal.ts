/** Secrets stored in D1 (a school's OIDC client secret): AES-GCM, key derived from SECRET_KEY, fresh IV each time. */
import type { Env } from '../env';

const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function key(env: Pick<Env, 'SECRET_KEY'>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(env.SECRET_KEY), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('uniauth.seal.v1'), info: enc.encode('school_sso.client_secret') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function seal(env: Pick<Env, 'SECRET_KEY'>, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(env), enc.encode(plain));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

export async function unseal(env: Pick<Env, 'SECRET_KEY'>, sealed: string): Promise<string> {
  const [v, iv, ct] = sealed.split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('bad sealed value');
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await key(env), unb64(ct)));
}
