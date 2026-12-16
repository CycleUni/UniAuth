import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCurrentSeal, seal, unseal } from '../src/lib/seal';
import { resealSchoolSecrets } from '../src/services/sso';
import { d1 } from './pg';

const K1 = 'first-secret-key-0123456789abcdef-0123456789';
const K2 = 'second-secret-key-0123456789abcdef-012345678';
const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));

/** What the code sealed before key ids existed: `v1.<iv>.<ct>`, HKDF-derived key, no associated data. */
async function sealV1(secret: string, plain: string): Promise<string> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('uniauth.seal.v1'), info: enc.encode('school_sso.client_secret') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return `v1.${b64(iv.buffer)}.${b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain)))}`;
}

describe('seal', () => {
  afterEach(() => vi.restoreAllMocks());

  it('round-trips and writes v2 with the key id', async () => {
    const e = { SECRET_KEY: K1 };
    const s = await seal(e, 'top-secret');
    expect(s).toMatch(/^v2\.k1\.[^.]+\.[^.]+$/);
    expect(s).not.toContain('top-secret');
    expect(await unseal(e, s)).toBe('top-secret');
    expect(await seal({ ...e, SECRET_KEY_ID: 'prod-2' }, 'x')).toMatch(/^v2\.prod-2\./);
  });

  it('still opens a v1 value made by the old code', async () => {
    const old = await sealV1(K1, 'legacy-secret');
    expect(await unseal({ SECRET_KEY: K1 }, old)).toBe('legacy-secret');
    expect(isCurrentSeal({ SECRET_KEY: K1 }, old)).toBe(false);
  });

  it('refuses a missing or short SECRET_KEY, to seal and to open, with a message naming the fix', async () => {
    for (const bad of ['', 'short', 'x'.repeat(31)]) {
      await expect(seal({ SECRET_KEY: bad }, 'x')).rejects.toThrow(/SECRET_KEY must be set to at least 32 characters/);
    }
    const s = await seal({ SECRET_KEY: K1 }, 'x');
    await expect(unseal({ SECRET_KEY: 'short' }, s)).rejects.toThrow(/at least 32/);
    await expect(unseal({ SECRET_KEY: K1, SECRET_KEY_ID: 'bad.id' }, s)).rejects.toThrow(/SECRET_KEY_ID/);
    await expect(seal({ SECRET_KEY: 'x'.repeat(32) }, 'ok')).resolves.toMatch(/^v2\./);
  });

  it('rejects tampering: another key, another key id, a swapped id, garbage', async () => {
    const s = await seal({ SECRET_KEY: K1 }, 'x');
    await expect(unseal({ SECRET_KEY: K2 }, s)).rejects.toThrow();
    await expect(unseal({ SECRET_KEY: K1 }, s.replace('v2.k1.', 'v2.zz.'))).rejects.toThrow(/unknown key id/);
    // The id is authenticated: a second secret registered under the other id cannot be fooled into opening a relabelled value.
    const rotated = { SECRET_KEY: K2, SECRET_KEY_ID: 'k2', SECRET_KEY_PREVIOUS: K1, SECRET_KEY_PREVIOUS_ID: 'k1' };
    await expect(unseal(rotated, s.replace('v2.k1.', 'v2.k2.'))).rejects.toThrow();
    await expect(unseal({ SECRET_KEY: K1 }, 'garbage')).rejects.toThrow('bad sealed value');
    await expect(unseal({ SECRET_KEY: K1 }, 'v3.a.b')).rejects.toThrow('bad sealed value');
  });

  it('rotation: values under the previous key (v2 or v1) still open, new ones use the current key', async () => {
    const before = await seal({ SECRET_KEY: K1 }, 'one');
    const oldV1 = await sealV1(K1, 'two');
    const rotated = { SECRET_KEY: K2, SECRET_KEY_ID: 'k2', SECRET_KEY_PREVIOUS: K1, SECRET_KEY_PREVIOUS_ID: 'k1' };
    expect(await unseal(rotated, before)).toBe('one');
    expect(await unseal(rotated, oldV1)).toBe('two');
    expect(isCurrentSeal(rotated, before)).toBe(false);
    const fresh = await seal(rotated, 'three');
    expect(fresh).toMatch(/^v2\.k2\./);
    expect(isCurrentSeal(rotated, fresh)).toBe(true);
    // Without the previous secret the old value is gone: that is why the daily job re-seals before it is removed.
    await expect(unseal({ SECRET_KEY: K2, SECRET_KEY_ID: 'k2' }, before)).rejects.toThrow();
    await expect(unseal({ ...rotated, SECRET_KEY_PREVIOUS_ID: 'k2' }, before)).rejects.toThrow(/must differ/);
  });

  it('the daily job re-seals every client secret not under the current key, and leaves an unopenable one for the next run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await d1.batch(
      ['SA', 'SB', 'SC'].map((code) =>
        d1
          .prepare(
            "INSERT INTO schools (id, region_code, code, name, email_domain, created_at, updated_at) VALUES (?, 'TW', ?, ?, ?, 1, 1)",
          )
          .bind(`TW-${code}`, code, code, `${code.toLowerCase()}.seal.test`),
      ),
    );
    const put = (id: string, sealed: string) =>
      d1
        .prepare(
          "INSERT INTO school_sso (school_id, authorization_endpoint, token_endpoint, client_id, client_secret_sealed, updated_at) VALUES (?, 'https://i/a', 'https://i/t', 'c', ?, 1)",
        )
        .bind(id, sealed)
        .run();
    await put('TW-SA', await seal({ SECRET_KEY: K1 }, 'a-secret'));
    await put('TW-SB', await sealV1(K1, 'b-secret'));
    await put('TW-SC', await seal({ SECRET_KEY: 'unrelated-secret-key-0123456789abcdef' }, 'c-secret'));
    const rotated = { ...env, SECRET_KEY: K2, SECRET_KEY_ID: 'k2', SECRET_KEY_PREVIOUS: K1, SECRET_KEY_PREVIOUS_ID: 'k1' };
    expect(await resealSchoolSecrets(rotated)).toBe(2);
    const row = async (id: string) =>
      (await d1.prepare('SELECT client_secret_sealed AS s FROM school_sso WHERE school_id = ?').bind(id).first<{ s: string }>())?.s ?? '';
    for (const [id, plain] of [
      ['TW-SA', 'a-secret'],
      ['TW-SB', 'b-secret'],
    ] as const) {
      expect(await row(id)).toMatch(/^v2\.k2\./);
      expect(await unseal({ SECRET_KEY: K2, SECRET_KEY_ID: 'k2' }, await row(id))).toBe(plain);
    }
    expect(await row('TW-SC')).toMatch(/^v2\.k1\./); // untouched
    expect(await resealSchoolSecrets(rotated)).toBe(0);
  });
});
