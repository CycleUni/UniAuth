import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAIL_LIMIT } from '../src/services/limits';
import { GOOGLE_ISS, cou, data, post, seedUser, setAudiences, stubIdp, type Idp } from './helpers';

const GID = 'gid.apps.googleusercontent.com';
const google = (sub: string) => ({ iss: GOOGLE_ISS, aud: GID, sub, email: `${sub}@example.com`, email_verified: true });

async function linkGoogle(userId: string, sub: string, at = 5): Promise<void> {
  await env.UNIAUTH_DB.prepare(
    'INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at, last_used_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
  )
    .bind('google', sub, userId, `${sub}@example.com`, at, at)
    .run();
}

describe('getAuthState (UniCou: how this person can confirm themselves)', () => {
  it('answers the account and its linked providers, oldest first', async () => {
    const id = await seedUser({ email: `as-${crypto.randomUUID()}@example.edu`, password: 'right-password' });
    await linkGoogle(id, `as-${id}`, 7);
    expect(data(await cou().getAuthState({ userId: id }))).toEqual({
      user: expect.objectContaining({ id, hasPassword: true }),
      identities: [{ provider: 'google', email: `as-${id}@example.com`, createdAt: 7 }],
    });
  });

  it('an unknown or deleted account is not found; a locked one is disabled', async () => {
    expect(await cou().getAuthState({ userId: 'no-such-id' })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    const gone = await seedUser({ email: `gone-${crypto.randomUUID()}@example.edu` });
    await env.UNIAUTH_DB.prepare('UPDATE users SET deleted_at = 1 WHERE id = ?').bind(gone).run();
    expect(await cou().getAuthState({ userId: gone })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    const locked = await seedUser({ email: `lk-${crypto.randomUUID()}@example.edu`, active: false });
    expect(await cou().getAuthState({ userId: locked })).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
  });
});

describe('reauthProof (UniCou: prove again before a sensitive action)', () => {
  let idp: Idp;
  beforeAll(() => setAudiences());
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
    const own = { type: 'google', credential: await idp.mint(google(`rg-${id}`)) };
    expect(data(await cou().reauthProof({ userId: id, proof: own })).user.id).toBe(id);
    const stranger = { type: 'google', credential: await idp.mint(google(`someone-${id}`)) };
    expect(await cou().reauthProof({ userId: id, proof: stranger })).toMatchObject({ ok: false, code: 'auth.errInvalidCredentials' });
  });

  it('a forged token is invalid, and nothing is linked or created by trying', async () => {
    const id = await seedUser({ email: `rf-${crypto.randomUUID()}@example.edu` });
    const forged = await idp.mint(google(`rf-${id}`), { key: idp.otherKey });
    expect(await cou().reauthProof({ userId: id, proof: { type: 'google', credential: forged } })).toMatchObject({
      ok: false,
      code: 'auth.errIdTokenInvalid',
    });
    const linked = await env.UNIAUTH_DB.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(linked?.n).toBe(0);
  });

  it('counts wrong passwords toward the sign-in lockout', async () => {
    const email = `rl-${crypto.randomUUID()}@example.edu`;
    const id = await seedUser({ email, password: 'right-password' });
    await env.UNIAUTH_DB.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    for (let i = 0; i < FAIL_LIMIT; i++) {
      expect(await cou().reauthProof({ userId: id, proof: { type: 'password', password: `wrong-${i}` } })).toMatchObject({
        code: 'auth.errInvalidCredentials',
      });
    }
    expect(await cou().reauthProof({ userId: id, proof: { type: 'password', password: 'right-password' } })).toMatchObject({
      code: 'common.errThrottled',
    });
    expect((await post('/auth/login', { email, password: 'right-password', turnstile: 'ok' })).status).toBe(429);
  });

  it('an unknown account is not found; a locked one is disabled', async () => {
    const proof = { type: 'password', password: 'right-password' };
    expect(await cou().reauthProof({ userId: 'no-such-id', proof })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    const locked = await seedUser({ email: `rx-${crypto.randomUUID()}@example.edu`, password: 'right-password', active: false });
    expect(await cou().reauthProof({ userId: locked, proof })).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
  });
});
