import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAIL_LIMIT } from '../src/services/limits';
import { webauthn } from '../src/services/passkeys';
import { GOOGLE_ISS, cou, data, post, putPasskey, seedUser, setAudiences, stubIdp, type Idp, NONCE } from './helpers';
import { d1 } from './pg';

const GID = 'gid.apps.googleusercontent.com';
const google = (sub: string) => ({ iss: GOOGLE_ISS, aud: GID, sub, email: `${sub}@example.com`, email_verified: true });

const assertion = (id: string) => ({
  id,
  rawId: id,
  type: 'public-key',
  response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
  clientExtensionResults: {},
});
const verifiedPasskey = () =>
  vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 1, credentialBackedUp: false, credentialDeviceType: 'singleDevice' },
  } as never);
async function passkeyProof(credentialId: string) {
  const opts = await cou().passkeyLoginOptions({});
  if (!opts.ok) throw new Error('options');
  return { type: 'passkey', challengeId: opts.data.challengeId, response: assertion(credentialId), origin: 'https://cycleuni.com' };
}
const reauthAudits = (userId: string) =>
  d1
    .prepare("SELECT client_id, detail_json FROM audit_events WHERE actor_id = ? AND action = 'account.reauth'")
    .bind(userId)
    .all<{ client_id: string | null; detail_json: string | null }>();

async function linkGoogle(userId: string, sub: string, at = 5): Promise<void> {
  await d1
    .prepare(
      'INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at, last_used_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    )
    .bind('google', sub, userId, `${sub}@example.com`, at, at)
    .run();
}

describe('getAuthState (UniCou: how this person can confirm themselves)', () => {
  it('answers the account and its linked providers, oldest first', async () => {
    const id = await seedUser({ email: `as-${crypto.randomUUID()}@example.edu`, password: 'right-password' });
    await linkGoogle(id, `as-${id}`, 7);
    const r = data(await cou().getAuthState({ userId: id }));
    expect(r.user).toMatchObject({ id, hasPassword: true });
    expect(r.identities).toEqual([{ provider: 'google', email: `as-${id}@example.com`, createdAt: 7 }]);
  });

  it('an unknown or deleted account is not found; a locked one is disabled', async () => {
    expect(await cou().getAuthState({ userId: 'no-such-id' })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    const gone = await seedUser({ email: `gone-${crypto.randomUUID()}@example.edu` });
    await d1.prepare('UPDATE users SET deleted_at = 1 WHERE id = ?').bind(gone).run();
    expect(await cou().getAuthState({ userId: gone })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    const locked = await seedUser({ email: `lk-${crypto.randomUUID()}@example.edu`, active: false });
    expect(await cou().getAuthState({ userId: locked })).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
  });
});

describe('reauthProof (UniCou: prove again before a sensitive action)', () => {
  let idp: Idp;
  beforeAll(() => {
    setAudiences();
  });
  beforeEach(async () => {
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  it('accepts the right password and answers the account', async () => {
    const id = await seedUser({ email: `rp-${crypto.randomUUID()}@example.edu`, password: 'right-password' });
    const r = data(await cou().reauthProof({ userId: id, proof: { type: 'password', password: 'right-password' } }));
    expect(r.user).toMatchObject({ id, hasPassword: true });
  });

  it('accepts a Google token of the account and refuses one of another account', async () => {
    const id = await seedUser({ email: `rg-${crypto.randomUUID()}@example.edu` });
    await linkGoogle(id, `rg-${id}`);
    const own = { type: 'google', credential: await idp.mint(google(`rg-${id}`)), nonce: NONCE };
    expect(data(await cou().reauthProof({ userId: id, proof: own })).user.id).toBe(id);
    const stranger = { type: 'google', credential: await idp.mint(google(`someone-${id}`)), nonce: NONCE };
    expect(await cou().reauthProof({ userId: id, proof: stranger })).toMatchObject({ ok: false, code: 'auth.errInvalidCredentials' });
  });

  it('a forged token is invalid, and nothing is linked or created by trying', async () => {
    const id = await seedUser({ email: `rf-${crypto.randomUUID()}@example.edu` });
    const forged = await idp.mint(google(`rf-${id}`), { key: idp.otherKey });
    expect(await cou().reauthProof({ userId: id, proof: { type: 'google', credential: forged, nonce: NONCE } })).toMatchObject({
      ok: false,
      code: 'auth.errIdTokenInvalid',
    });
    const linked = await d1.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?').bind(id).first<{ n: number }>();
    expect(linked?.n).toBe(0);
  });

  it('locks after wrong passwords, which count toward the total for sign-in', async () => {
    const email = `rl-${crypto.randomUUID()}@example.edu`;
    const id = await seedUser({ email, password: 'right-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    for (let i = 0; i < FAIL_LIMIT; i++) {
      expect(await cou().reauthProof({ userId: id, proof: { type: 'password', password: `wrong-${i}` } })).toMatchObject({
        code: 'auth.errInvalidCredentials',
      });
    }
    expect(await cou().reauthProof({ userId: id, proof: { type: 'password', password: 'right-password' } })).toMatchObject({
      code: 'common.errThrottled',
    });
    expect(await env.UNIAUTH_KV.get(`fail:${email}`, 'json')).toEqual({ total: FAIL_LIMIT, by: { session: FAIL_LIMIT } });
    expect((await post('/auth/login', { email, password: 'right-password', turnstile: 'ok' })).status).toBe(200);
  });

  it('an unknown account is not found; a locked one is disabled', async () => {
    const proof = { type: 'password', password: 'right-password' };
    expect(await cou().reauthProof({ userId: 'no-such-id', proof })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    const locked = await seedUser({ email: `rx-${crypto.randomUUID()}@example.edu`, password: 'right-password', active: false });
    expect(await cou().reauthProof({ userId: locked, proof })).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
  });
  it('an account that requires a passkey is not confirmed by a password alone, but is by its Google account or its passkey', async () => {
    const id = await seedUser({ email: `rk-${crypto.randomUUID()}@example.edu`, password: 'right-password' });
    await linkGoogle(id, `rk-${id}`);
    const key = await putPasskey(id);
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    expect(await cou().reauthProof({ userId: id, proof: { type: 'password', password: 'right-password' } })).toMatchObject({
      ok: false,
      code: 'auth.errSecondFactorRequired',
    });
    const token = { type: 'google', credential: await idp.mint(google(`rk-${id}`)), nonce: NONCE };
    expect(data(await cou().reauthProof({ userId: id, proof: token })).user.id).toBe(id);
    verifiedPasskey();
    expect(data(await cou().reauthProof({ userId: id, proof: await passkeyProof(key) })).user.id).toBe(id);
  });

  it('a passkey of another account is refused', async () => {
    const id = await seedUser({ email: `ro-${crypto.randomUUID()}@example.edu` });
    const other = await seedUser({ email: `ro2-${crypto.randomUUID()}@example.edu` });
    const key = await putPasskey(other);
    verifiedPasskey();
    expect(await cou().reauthProof({ userId: id, proof: await passkeyProof(key) })).toMatchObject({
      ok: false,
      code: 'auth.errPasskeyFailed',
    });
  });

  it('a suspended account is refused with its public reason', async () => {
    const id = await seedUser({ email: `rs-${crypto.randomUUID()}@example.edu`, password: 'right-password', active: false });
    await d1
      .prepare(
        "INSERT INTO account_sanctions (id, user_id, kind, reason_code, public_note, starts_at, created_at) VALUES (?, ?, 'ban', 'tos', 'x', 1, 1)",
      )
      .bind(`rs-${id}`, id)
      .run();
    expect(await cou().reauthProof({ userId: id, proof: { type: 'password', password: 'right-password' } })).toMatchObject({
      ok: false,
      code: 'auth.errAccountRestricted',
      extra: { kind: 'ban' },
    });
  });

  it('records a successful proof in the audit log with the product, and a failed one not', async () => {
    const id = await seedUser({ email: `ra-${crypto.randomUUID()}@example.edu`, password: 'right-password' });
    await cou().reauthProof({ userId: id, proof: { type: 'password', password: 'wrong-password' } });
    expect((await reauthAudits(id)).results).toEqual([]);
    data(await cou().reauthProof({ userId: id, proof: { type: 'password', password: 'right-password' } }));
    expect((await reauthAudits(id)).results).toEqual([{ client_id: 'unicou', detail_json: JSON.stringify({ method: 'pwd' }) }]);
  });
});
