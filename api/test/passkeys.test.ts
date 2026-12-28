import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webauthn } from '../src/services/passkeys';
import { books, call, captureMail, login, post, seedUser, signInProduct, stubTurnstile } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
let n = 0;
async function account() {
  const email = `pk${++n}@example.com`;
  const id = await seedUser({ email, password: PW });
  await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  return { id, email, cookie: await login(email, PW) };
}
const addPasskey = (userId: string, id: string) =>
  d1
    .prepare(
      "INSERT INTO passkeys (id, user_id, public_key, counter, device_type, backed_up, name, rp_id, created_at) VALUES (?, ?, 'AAAA', 0, 'singleDevice', 0, 'Key', 'cycleuni.com', 1)",
    )
    .bind(id, userId)
    .run();
const reg = (id: string) => ({
  id,
  rawId: id,
  type: 'public-key',
  response: { clientDataJSON: 'x', attestationObject: 'y' },
  clientExtensionResults: {},
});
const assertion = (id: string) => ({
  id,
  rawId: id,
  type: 'public-key',
  response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
  clientExtensionResults: {},
});
const verified = (newCounter = 5) =>
  vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter, credentialBackedUp: true, credentialDeviceType: 'multiDevice' },
  } as never);
const age = (id: string) => d1.prepare('UPDATE auth_sessions SET auth_time = ? WHERE user_id = ?').bind(1, id).run();

describe('passkey registration', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('registers a passkey, tells the owner by mail, and spends the challenge', async () => {
    const mail = captureMail();
    const a = await account();
    const opts = await (
      await call('POST', '/me/passkeys/register/options', undefined, a.cookie)
    ).json<{ challengeId: string; options: { rp: { id: string }; challenge: string } }>();
    expect(opts.options.rp.id).toBe('cycleuni.com');
    vi.spyOn(webauthn, 'verifyRegistrationResponse').mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: { id: 'cred-1', publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] },
        credentialDeviceType: 'multiDevice',
        credentialBackedUp: true,
        aaguid: 'aaguid-1',
      },
    } as never);
    const body = { challenge_id: opts.challengeId, response: reg('cred-1'), name: 'My phone' };
    const done = await call('POST', '/me/passkeys/register/verify', body, a.cookie);
    expect(done.status).toBe(201);
    expect(await done.json()).toEqual({ id: 'cred-1', name: 'My phone' });
    expect(mail.at(-1)).toMatchObject({ type: 'passkey_added', to: a.email, passkeyName: 'My phone' });
    expect(await (await call('GET', '/me/overview', undefined, a.cookie)).json()).toMatchObject({
      passkeys: [{ id: 'cred-1', name: 'My phone' }],
    });
    expect(await (await call('GET', '/me', undefined, a.cookie)).json()).toMatchObject({ passkeys: 1 });
    expect((await call('POST', '/me/passkeys/register/verify', body, a.cookie)).status).toBe(400); // challenge already spent
  });

  it('needs a recent sign-in, a valid challenge of its own, and a response the library accepts', async () => {
    const a = await account();
    const b = await account();
    const opts = await (await call('POST', '/me/passkeys/register/options', undefined, a.cookie)).json<{ challengeId: string }>();
    expect(
      (await call('POST', '/me/passkeys/register/verify', { challenge_id: opts.challengeId, response: reg('x') }, b.cookie)).status,
    ).toBe(400); // someone else's challenge
    const again = await (await call('POST', '/me/passkeys/register/options', undefined, a.cookie)).json<{ challengeId: string }>();
    vi.spyOn(webauthn, 'verifyRegistrationResponse').mockRejectedValue(new Error('bad'));
    expect(
      (await call('POST', '/me/passkeys/register/verify', { challenge_id: again.challengeId, response: reg('x') }, a.cookie)).status,
    ).toBe(401);
    expect(
      (await call('POST', '/me/passkeys/register/verify', { challenge_id: again.challengeId, response: { id: 'x' } }, a.cookie)).status,
    ).toBe(400);
    await age(a.id);
    expect((await call('POST', '/me/passkeys/register/options', undefined, a.cookie)).status).toBe(401);
  });

  it('stops at ten passkeys', async () => {
    const a = await account();
    for (let i = 0; i < 10; i++) await addPasskey(a.id, `many-${a.id}-${i}`);
    expect(await (await call('POST', '/me/passkeys/register/options', undefined, a.cookie)).json()).toEqual({
      error: { code: 'auth.errPasskeyLimit' },
    });
  });

  it('removes a passkey, and switching it off follows when the last one goes', async () => {
    const a = await account();
    await addPasskey(a.id, `rm-${a.id}-1`);
    await addPasskey(a.id, `rm-${a.id}-2`);
    expect((await call('PUT', '/me/passkey-required', { required: true }, a.cookie)).status).toBe(204);
    expect((await call('DELETE', `/me/passkeys/rm-${a.id}-1`, undefined, a.cookie)).status).toBe(204);
    expect(await (await call('GET', '/me', undefined, a.cookie)).json()).toMatchObject({ passkeyRequired: true });
    expect((await call('DELETE', `/me/passkeys/rm-${a.id}-2`, undefined, a.cookie)).status).toBe(204);
    expect(await (await call('GET', '/me', undefined, a.cookie)).json()).toMatchObject({ passkeyRequired: false });
    expect((await call('PUT', '/me/passkey-required', { required: true }, a.cookie)).status).toBe(409); // none left
    expect((await call('DELETE', '/me/passkeys/nope', undefined, a.cookie)).status).toBe(404);
  });
});

describe('signing in with a passkey', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('signs in with a discoverable passkey, updates its counter, and works once per challenge', async () => {
    const a = await account();
    await addPasskey(a.id, `login-${a.id}`);
    verified(7);
    const { challengeId } = await (await post('/auth/passkey/options', {})).json<{ challengeId: string }>();
    const res = await post('/auth/passkey/verify', {
      challenge_id: challengeId,
      response: assertion(`login-${a.id}`),
      client_id: 'unicou',
    });
    expect(res.status).toBe(200);
    expect(await signInProduct(a.id)).toBe('unicou');
    expect(res.headers.get('set-cookie')).toContain('__Secure-ua_sid=');
    const row = await d1
      .prepare('SELECT counter, last_used_at FROM passkeys WHERE id = ?')
      .bind(`login-${a.id}`)
      .first<{ counter: number; last_used_at: number | null }>();
    expect(row?.counter).toBe(7);
    expect(row?.last_used_at).not.toBeNull();
    expect((await post('/auth/passkey/verify', { challenge_id: challengeId, response: assertion(`login-${a.id}`) })).status).toBe(400);
  });

  it('refuses an unknown passkey, a failed verification and a locked account', async () => {
    const a = await account();
    await addPasskey(a.id, `bad-${a.id}`);
    const fresh = async () => (await (await post('/auth/passkey/options', {})).json<{ challengeId: string }>()).challengeId;
    expect((await post('/auth/passkey/verify', { challenge_id: await fresh(), response: assertion('missing') })).status).toBe(401);
    vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockRejectedValue(new Error('bad'));
    expect((await post('/auth/passkey/verify', { challenge_id: await fresh(), response: assertion(`bad-${a.id}`) })).status).toBe(401);
    vi.restoreAllMocks();
    verified();
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(a.id).run();
    expect((await post('/auth/passkey/verify', { challenge_id: await fresh(), response: assertion(`bad-${a.id}`) })).status).toBe(403);
  });
});

describe('passkey as the second step', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  async function protectedAccount() {
    const a = await account();
    await addPasskey(a.id, `mfa-${a.id}`);
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(a.id).run();
    return a;
  }

  it('does not sign in on the password alone: the page gets a challenge, the products an error', async () => {
    const a = await protectedAccount();
    const res = await post('/auth/login', { email: a.email, password: PW, turnstile: 'ok' });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = await res.json<{ secondFactor: { challengeId: string; options: { allowCredentials: { id: string }[] } } }>();
    expect(body.secondFactor.options.allowCredentials).toEqual([expect.objectContaining({ id: `mfa-${a.id}` })]);
    expect(await books().signInWithPassword({ email: a.email, password: PW, turnstileToken: 'ok', clientIp: '203.0.113.9' })).toMatchObject(
      {
        ok: false,
        code: 'auth.errSecondFactorRequired',
      },
    );
  });

  it('opens the session after the right passkey, once, and only for the same account', async () => {
    const a = await protectedAccount();
    const other = await account();
    await addPasskey(other.id, `other-${other.id}`);
    const start = async () =>
      (
        await (
          await post('/auth/login', { email: a.email, password: PW, turnstile: 'ok' })
        ).json<{ secondFactor: { challengeId: string } }>()
      ).secondFactor.challengeId;

    verified();
    expect(
      (await post('/auth/second-factor/verify', { challenge_id: await start(), response: assertion(`other-${other.id}`) })).status,
    ).toBe(401); // another account's passkey
    const challengeId = await start();
    const ok = await post('/auth/second-factor/verify', {
      challenge_id: challengeId,
      response: assertion(`mfa-${a.id}`),
      client_id: 'unibooks',
    });
    expect(await signInProduct(a.id)).toBe('unibooks');
    expect(ok.status).toBe(200);
    const cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(cookie).toContain('__Secure-ua_sid=');
    const amr = await d1
      .prepare('SELECT amr FROM auth_sessions WHERE user_id = ? ORDER BY created_at DESC')
      .bind(a.id)
      .first<{ amr: string }>();
    expect(JSON.parse(amr?.amr ?? '[]')).toEqual(['pwd', 'passkey']);
    expect((await call('GET', '/me', undefined, cookie)).status).toBe(200);
    expect((await post('/auth/second-factor/verify', { challenge_id: challengeId, response: assertion(`mfa-${a.id}`) })).status).toBe(400);
  });

  it('a wrong answer spends the challenge: signing in again is needed', async () => {
    const a = await protectedAccount();
    const { secondFactor } = await (
      await post('/auth/login', { email: a.email, password: PW, turnstile: 'ok' })
    ).json<{ secondFactor: { challengeId: string } }>();
    vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockRejectedValue(new Error('bad'));
    expect(
      (await post('/auth/second-factor/verify', { challenge_id: secondFactor.challengeId, response: assertion(`mfa-${a.id}`) })).status,
    ).toBe(401);
    vi.restoreAllMocks();
    verified();
    expect(
      (await post('/auth/second-factor/verify', { challenge_id: secondFactor.challengeId, response: assertion(`mfa-${a.id}`) })).status,
    ).toBe(400);
  });
});
