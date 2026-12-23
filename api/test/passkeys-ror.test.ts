import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { webauthn } from '../src/services/passkeys';
import { books, captureMail, cou, seedUser, setOrigins, stubTurnstile } from './helpers';
import { d1 } from './pg';

const ORIGIN = 'https://unibooks.app';
const setClient = (id: string, origins: string[], active = 1) => {
  setOrigins(id, origins);
  return d1.prepare('UPDATE clients SET is_active = ? WHERE id = ?').bind(active, id).run();
};
const wellKnown = () => app.request('/.well-known/webauthn', {}, env);

let n = 0;
async function account() {
  const email = `ror${++n}@example.com`;
  const id = await seedUser({ email, password: 'right-password' });
  await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  return { id, email };
}
const addPasskey = (userId: string, id: string) =>
  d1
    .prepare(
      "INSERT INTO passkeys (id, user_id, public_key, counter, device_type, backed_up, name, rp_id, created_at) VALUES (?, ?, 'AAAA', 0, 'singleDevice', 0, 'Key', 'cycleuni.com', 1)",
    )
    .bind(id, userId)
    .run();
const assertion = (id: string) => ({
  id,
  rawId: id,
  type: 'public-key' as const,
  response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
  clientExtensionResults: {},
});
const reg = (id: string) => ({
  id,
  rawId: id,
  type: 'public-key' as const,
  response: { clientDataJSON: 'x', attestationObject: 'y' },
  clientExtensionResults: {},
});
const verifiedAuth = () =>
  vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 3, credentialBackedUp: true, credentialDeviceType: 'multiDevice' },
  } as never);

afterEach(() => vi.restoreAllMocks());

describe('/.well-known/webauthn', () => {
  it('lists the https origins of active clients, once each, without SITE_ORIGIN', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await setClient('unibooks', [ORIGIN, 'https://cycleuni.com', 'http://insecure.example', 'https://www.unibooks.app']);
    await setClient('unicou', [ORIGIN, 'https://unicou.app', 'not a url', 'https://unicou.app/path']);
    const res = await wellKnown();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect((await res.json<{ origins: string[] }>()).origins.sort()).toEqual(
      [ORIGIN, 'https://unicou.app', 'https://www.unibooks.app'].sort(),
    );
  });

  it('leaves out inactive clients', async () => {
    await setClient('unibooks', [ORIGIN]);
    await setClient('unicou', ['https://unicou.app'], 0);
    expect(await (await wellKnown()).json()).toEqual({ origins: [ORIGIN] });
  });

  it('keeps to five registrable domains', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await setClient('unibooks', ['a', 'b', 'c', 'd', 'e', 'f'].map((l) => `https://${l}.example`).concat('https://sub.a.example'));
    await setClient('unicou', []);
    const { origins } = await (await wellKnown()).json<{ origins: string[] }>();
    expect(origins).toEqual(['a', 'b', 'c', 'd', 'e'].map((l) => `https://${l}.example`).concat('https://sub.a.example'));
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('passkeys over RPC: the origin gate', () => {
  beforeEach(async () => {
    stubTurnstile();
    await setClient('unibooks', [ORIGIN]);
    await setClient('unicou', ['https://unicou.app']);
  });

  it('accepts SITE_ORIGIN and the client own origins, nothing else', async () => {
    expect(await books().passkeyLoginOptions({})).toMatchObject({ ok: true });
    expect(await books().passkeyLoginOptions({ origin: ORIGIN })).toMatchObject({ ok: true });
    expect(await books().passkeyLoginOptions({ origin: 'https://cycleuni.com' })).toMatchObject({ ok: true });
    expect(await books().passkeyLoginOptions({ origin: 'https://unicou.app' })).toMatchObject({
      ok: false,
      code: 'common.errForbiddenOrigin',
    });
    expect(await books().passkeyLoginOptions({ origin: 'https://evil.example' })).toMatchObject({
      ok: false,
      code: 'common.errForbiddenOrigin',
    });
    expect(await cou().passkeyLoginOptions({ origin: 'https://unicou.app' })).toMatchObject({ ok: true });
  });

  it("takes an Android app's own origin once it is registered, and never publishes it to browsers", async () => {
    const app = `android:apk-key-hash:${'A'.repeat(43)}`;
    expect(await cou().passkeyLoginOptions({ origin: app })).toMatchObject({ ok: false, code: 'common.errForbiddenOrigin' });
    await setClient('unicou', ['https://unicou.app', app]);
    expect(await cou().passkeyLoginOptions({ origin: app })).toMatchObject({ ok: true });
    expect(await books().passkeyLoginOptions({ origin: app })).toMatchObject({ ok: false, code: 'common.errForbiddenOrigin' });
    expect(await (await wellKnown()).json()).toEqual({ origins: [ORIGIN, 'https://unicou.app'] });
  });

  it('options use the shared RP ID and require user verification', async () => {
    const res = await books().passkeyLoginOptions({ origin: ORIGIN });
    expect(res).toMatchObject({ ok: true, data: { options: { rpId: 'cycleuni.com', userVerification: 'required' } } });
  });

  it('signs in with a passkey from a related origin and passes exactly that origin to the verifier', async () => {
    const a = await account();
    await addPasskey(a.id, `ror-${a.id}`);
    const spy = verifiedAuth();
    const opts = await books().passkeyLoginOptions({ origin: ORIGIN });
    if (!opts.ok) throw new Error('options');
    const res = await books().signInWithPasskey({
      challengeId: opts.data.challengeId,
      response: assertion(`ror-${a.id}`),
      origin: ORIGIN,
      clientIp: '203.0.113.7',
    });
    expect(res).toMatchObject({
      ok: true,
      data: { user: { id: a.id }, ctx: { amr: ['passkey'] }, isNewToProduct: true, consentsRequired: ['cycleuni', 'unibooks'] },
    });
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ expectedOrigin: ORIGIN, expectedRPID: 'cycleuni.com' });
    const row = await d1.prepare('SELECT counter FROM passkeys WHERE id = ?').bind(`ror-${a.id}`).first<{ counter: number }>();
    expect(row?.counter).toBe(3);
  });

  it('refuses a wrong origin before spending the challenge, and a challenge only works once', async () => {
    const a = await account();
    await addPasskey(a.id, `once-${a.id}`);
    verifiedAuth();
    const opts = await books().passkeyLoginOptions({});
    if (!opts.ok) throw new Error('options');
    const input = { challengeId: opts.data.challengeId, response: assertion(`once-${a.id}`) };
    expect(await books().signInWithPasskey({ ...input, origin: 'https://evil.example' })).toMatchObject({
      ok: false,
      code: 'common.errForbiddenOrigin',
    });
    expect(await books().signInWithPasskey({ ...input, origin: ORIGIN })).toMatchObject({ ok: true });
    expect(await books().signInWithPasskey({ ...input, origin: ORIGIN })).toMatchObject({ ok: false, code: 'auth.errPasskeyChallenge' });
  });

  it('works for an account that requires a passkey (it is the second factor itself), but not for a locked one', async () => {
    const a = await account();
    await addPasskey(a.id, `req-${a.id}`);
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(a.id).run();
    verifiedAuth();
    const go = async () => {
      const o = await books().passkeyLoginOptions({ origin: ORIGIN });
      if (!o.ok) throw new Error('options');
      return books().signInWithPasskey({ challengeId: o.data.challengeId, response: assertion(`req-${a.id}`), origin: ORIGIN });
    };
    expect(await go()).toMatchObject({ ok: true });
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(a.id).run();
    expect(await go()).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
  });

  it('a failed verification is auth.errPasskeyFailed', async () => {
    const a = await account();
    await addPasskey(a.id, `bad-${a.id}`);
    vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockRejectedValue(new Error('bad'));
    const o = await books().passkeyLoginOptions({ origin: ORIGIN });
    if (!o.ok) throw new Error('options');
    expect(
      await books().signInWithPasskey({ challengeId: o.data.challengeId, response: assertion(`bad-${a.id}`), origin: ORIGIN }),
    ).toMatchObject({
      ok: false,
      code: 'auth.errPasskeyFailed',
    });
  });

  it('refuses an inactive client on every method', async () => {
    const a = await account();
    await setClient('unibooks', [ORIGIN], 0);
    const gone = { ok: false, code: 'common.errForbidden' };
    expect(await books().passkeyLoginOptions({ origin: ORIGIN })).toMatchObject(gone);
    expect(await books().signInWithPasskey({ challengeId: 'x', response: assertion('x'), origin: ORIGIN })).toMatchObject(gone);
    expect(await books().listPasskeys({ userId: a.id })).toMatchObject(gone);
    expect(await books().passkeyRegistrationOptions({ userId: a.id, origin: ORIGIN })).toMatchObject(gone);
    expect(await books().deletePasskey({ userId: a.id, id: 'x' })).toMatchObject(gone);
  });

  it('HTTP routes still accept only SITE_ORIGIN (the verifier is told so)', async () => {
    const a = await account();
    await addPasskey(a.id, `http-${a.id}`);
    const spy = verifiedAuth();
    const o = await app.request(
      '/account/api/auth/passkey/options',
      { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } },
      env,
    );
    const { challengeId } = await o.json<{ challengeId: string }>();
    const res = await app.request(
      '/account/api/auth/passkey/verify',
      {
        method: 'POST',
        body: JSON.stringify({ challenge_id: challengeId, response: assertion(`http-${a.id}`) }),
        headers: { 'Content-Type': 'application/json' },
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ expectedOrigin: 'https://cycleuni.com' });
  });
});

describe('passkey management over RPC', () => {
  beforeEach(async () => {
    stubTurnstile();
    await setClient('unibooks', [ORIGIN]);
  });

  it('registers from a related origin, lists, renames and mails the owner', async () => {
    const mail = captureMail();
    const a = await account();
    const o = await books().passkeyRegistrationOptions({ userId: a.id, origin: ORIGIN });
    if (!o.ok) throw new Error('options');
    expect(o.data.options).toMatchObject({ rp: { id: 'cycleuni.com' } });
    expect(await books().passkeyRegistrationOptions({ userId: a.id, origin: 'https://evil.example' })).toMatchObject({
      ok: false,
      code: 'common.errForbiddenOrigin',
    });
    const spy = vi.spyOn(webauthn, 'verifyRegistrationResponse').mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: { id: `r-${a.id}`, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] },
        credentialDeviceType: 'multiDevice',
        credentialBackedUp: true,
        aaguid: 'g',
      },
    } as never);
    const input = { userId: a.id, challengeId: o.data.challengeId, response: reg(`r-${a.id}`), origin: ORIGIN, name: 'Laptop' };
    expect(await books().verifyPasskeyRegistration({ ...input, origin: 'https://evil.example' })).toMatchObject({
      ok: false,
      code: 'common.errForbiddenOrigin',
    });
    expect(await books().verifyPasskeyRegistration(input)).toMatchObject({ ok: true, data: { id: `r-${a.id}`, name: 'Laptop' } });
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ expectedOrigin: ORIGIN });
    expect(mail.at(-1)).toMatchObject({ type: 'passkey_added', to: a.email, passkeyName: 'Laptop' });
    expect(await books().listPasskeys({ userId: a.id })).toMatchObject({
      ok: true,
      data: { passkeys: [{ id: `r-${a.id}`, name: 'Laptop' }] },
    });
    expect(await books().renamePasskey({ userId: a.id, id: `r-${a.id}`, name: ' Work laptop ' })).toMatchObject({
      ok: true,
      data: { name: 'Work laptop' },
    });
    expect(await books().renamePasskey({ userId: a.id, id: 'nope', name: 'x' })).toMatchObject({ ok: false, code: 'common.errNotFound' });
  });

  it("a challenge belongs to its user; another person's id cannot spend it", async () => {
    const a = await account();
    const b = await account();
    const o = await books().passkeyRegistrationOptions({ userId: a.id, origin: ORIGIN });
    if (!o.ok) throw new Error('options');
    expect(
      await books().verifyPasskeyRegistration({ userId: b.id, challengeId: o.data.challengeId, response: reg('x'), origin: ORIGIN }),
    ).toMatchObject({ ok: false, code: 'auth.errPasskeyChallenge' });
  });

  it('stops at ten passkeys', async () => {
    const a = await account();
    for (let i = 0; i < 10; i++) await addPasskey(a.id, `many-${a.id}-${i}`);
    expect(await books().passkeyRegistrationOptions({ userId: a.id, origin: ORIGIN })).toMatchObject({
      ok: false,
      code: 'auth.errPasskeyLimit',
    });
  });

  it('deleting keeps one way to sign in, and the last passkey switches the requirement off', async () => {
    const only = await account(); // has a password, so even the last passkey may go
    await addPasskey(only.id, `d1-${only.id}`);
    await addPasskey(only.id, `d2-${only.id}`);
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(only.id).run();
    expect(await books().deletePasskey({ userId: only.id, id: `d1-${only.id}` })).toMatchObject({ ok: true });
    expect(await books().deletePasskey({ userId: only.id, id: `d2-${only.id}` })).toMatchObject({ ok: true });
    const u = await d1.prepare('SELECT passkey_required FROM users WHERE id = ?').bind(only.id).first<{ passkey_required: number }>();
    expect(u?.passkey_required).toBe(0);
    expect(await books().deletePasskey({ userId: only.id, id: 'nope' })).toMatchObject({ ok: false, code: 'common.errNotFound' });

    const bare = crypto.randomUUID();
    await seedUser({ email: `bare${bare}@example.com`, id: bare }); // no password, no identity: the passkey is all there is
    await addPasskey(bare, `last-${bare}`);
    expect(await books().deletePasskey({ userId: bare, id: `last-${bare}` })).toMatchObject({
      ok: false,
      code: 'auth.errLastSignInMethod',
    });
  });

  it("cannot touch another account's passkey", async () => {
    const a = await account();
    const b = await account();
    await addPasskey(a.id, `mine-${a.id}`);
    expect(await books().deletePasskey({ userId: b.id, id: `mine-${a.id}` })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    expect(await books().renamePasskey({ userId: b.id, id: `mine-${a.id}`, name: 'x' })).toMatchObject({
      ok: false,
      code: 'common.errNotFound',
    });
  });
});
