import { describe, expect, it } from 'vitest';
import { hashPassword, needsRehash, verifyPassword } from '../src/lib/crypto';

describe('password hashing', () => {
  it('round-trips and rejects a wrong password', async () => {
    const stored = await hashPassword('correct horse');
    expect(stored.startsWith('pbkdf2_sha256$100000$')).toBe(true);
    expect(await verifyPassword('correct horse', stored)).toBe(true);
    expect(await verifyPassword('wrong', stored)).toBe(false);
    expect(needsRehash(stored)).toBe(false);
  });

  it('verifies a hash in the UniBooks format with fewer iterations and flags it for rehash', async () => {
    // Built the way UniBooks builds it: salt string as UTF-8 bytes, 32-byte PBKDF2-SHA256, standard base64.
    const salt = 'abcdefghijklmnopqrstuv';
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('pw'), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 1000 },
      key,
      256,
    );
    const stored = `pbkdf2_sha256$1000$${salt}$${btoa(String.fromCharCode(...new Uint8Array(bits)))}`;
    expect(await verifyPassword('pw', stored)).toBe(true);
    expect(needsRehash(stored)).toBe(true);
  });

  it('treats garbage as a mismatch', async () => {
    expect(await verifyPassword('x', 'nonsense')).toBe(false);
    expect(await verifyPassword('x', 'pbkdf2_sha256$100000$salt$!!!')).toBe(false);
  });
});
