import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { GOOGLE_ISS, books, setAudiences, stubIdp, type Idp } from './helpers';

// A Google ID token needs the nonce bound to the page or app that asked for it.
const GID = 'gid.apps.googleusercontent.com';
let n = 0;
const token = (idp: Idp, over: Record<string, unknown> = {}) =>
  idp.mint({ iss: GOOGLE_ISS, aud: GID, sub: `nonce-${++n}`, email: `nonce${n}@example.com`, email_verified: true, ...over });
const ask = (credential: string, nonce?: string) =>
  books().signInWithIdToken({ provider: 'google', credential, ...(nonce ? { nonce } : {}) });

describe('Google nonce', () => {
  let idp: Idp;
  beforeAll(() => {
    setAudiences();
  });
  beforeEach(async () => {
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  it('is required: no nonce, no sign-in', async () => {
    expect(await ask(await token(idp, { nonce: undefined }))).toMatchObject({ ok: false, code: 'auth.errIdTokenInvalid' });
    const claims = { nonce: await sha256Hex('page-nonce') };
    expect(await ask(await token(idp, claims), 'other')).toMatchObject({ ok: false, code: 'auth.errIdTokenInvalid' });
    expect(await ask(await token(idp, claims))).toMatchObject({ ok: false, code: 'auth.errIdTokenInvalid' }); // the raw value is missing
    expect((await ask(await token(idp, claims), 'page-nonce')).ok).toBe(true);
  });
});
