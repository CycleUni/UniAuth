import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { nonceExemptOf } from '../src/lib/providers';
import { GOOGLE_ISS, booksIn, setAudiences, stubIdp, type Idp } from './helpers';

// A Google ID token needs the nonce bound to the page that asked for it; only a native app client id may be exempt, and only while the
// switch (GOOGLE_NATIVE_CLIENT_IDS, GOOGLE_NATIVE_NONCE_UNTIL) says so.
const GID = 'gid.apps.googleusercontent.com';
let n = 0;
const token = (idp: Idp, over: Record<string, unknown> = {}) =>
  idp.mint({ iss: GOOGLE_ISS, aud: GID, sub: `nonce-${++n}`, email: `nonce${n}@example.com`, email_verified: true, ...over });
const ask = (e: typeof env, credential: string, nonce?: string) =>
  booksIn(e).signInWithIdToken({ provider: 'google', credential, ...(nonce ? { nonce } : {}) });

describe('Google nonce', () => {
  let idp: Idp;
  beforeAll(() => {
    setAudiences();
  });
  beforeEach(async () => {
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  it('is required for every web flow: no exemption, no nonce, no sign-in', async () => {
    const web = { ...env, GOOGLE_NATIVE_CLIENT_IDS: '' };
    expect(await ask(web, await token(idp))).toMatchObject({ ok: false, code: 'auth.errIdTokenInvalid' });
    const claims = { nonce: await sha256Hex('page-nonce') };
    expect(await ask(web, await token(idp, claims), 'other')).toMatchObject({ ok: false, code: 'auth.errIdTokenInvalid' });
    expect(await ask(web, await token(idp, claims))).toMatchObject({ ok: false, code: 'auth.errIdTokenInvalid' }); // the raw value is missing
    expect((await ask(web, await token(idp, claims), 'page-nonce')).ok).toBe(true);
  });

  it("is waived only for the listed native client id (the old app flow), not for another client's tokens", async () => {
    const native = { ...env, GOOGLE_NATIVE_CLIENT_IDS: GID };
    expect((await ask(native, await token(idp))).ok).toBe(true);
    const other = { ...env, GOOGLE_NATIVE_CLIENT_IDS: 'some-other.apps.googleusercontent.com' };
    expect(await ask(other, await token(idp))).toMatchObject({ ok: false, code: 'auth.errIdTokenInvalid' });
    // A token that does carry a nonce is still checked, exemption or not.
    expect(await ask(native, await token(idp, { nonce: await sha256Hex('x') }), 'y')).toMatchObject({
      ok: false,
      code: 'auth.errIdTokenInvalid',
    });
  });

  it('the exemption ends on its sunset date, and an unreadable date ends it too', () => {
    const e = { GOOGLE_NATIVE_CLIENT_IDS: ` ${GID}, b.apps.googleusercontent.com`, GOOGLE_NATIVE_NONCE_UNTIL: '2027-03-01' };
    expect(nonceExemptOf(e, Date.parse('2027-02-28'))).toEqual([GID, 'b.apps.googleusercontent.com']);
    expect(nonceExemptOf(e, Date.parse('2027-03-02'))).toEqual([]);
    expect(nonceExemptOf({ ...e, GOOGLE_NATIVE_NONCE_UNTIL: 'soon' })).toEqual([]);
    expect(nonceExemptOf({ GOOGLE_NATIVE_CLIENT_IDS: GID })).toEqual([GID]);
    expect(nonceExemptOf({})).toEqual([]);
  });
});
