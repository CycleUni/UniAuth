import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAIL_LIMIT } from '../src/services/limits';
import { books, captureMail, linkParams, login, post, registerRedirect, seedUser, stubTurnstile, pkce, REDIRECT } from './helpers';

const signup = (over: Record<string, unknown> = {}) =>
  post('/auth/register', { email: 'new@example.com', password: 'long-enough-pw', display_name: 'New', turnstile: 'ok', ...over });

const userByEmail = (email: string) =>
  env.UNIAUTH_DB.prepare('SELECT id, email_verified_at, password_hash, token_version FROM users WHERE email = ? AND deleted_at IS NULL')
    .bind(email)
    .first<{ id: string; email_verified_at: number | null; password_hash: string | null; token_version: number }>();

describe('registration and e-mail confirmation', () => {
  let mail: ReturnType<typeof captureMail>;
  beforeEach(() => {
    stubTurnstile();
    mail = captureMail();
  });
  afterEach(() => vi.restoreAllMocks());

  it('creates an unconfirmed account, mails one link, and confirms it once', async () => {
    const res = await signup();
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ type: 'account_link', kind: 'verifyEmail', to: 'new@example.com' });
    expect((await userByEmail('new@example.com'))?.email_verified_at).toBeNull();

    const params = linkParams(mail[0]);
    expect((await post('/auth/email/verify', params)).status).toBe(204);
    expect((await userByEmail('new@example.com'))?.email_verified_at).not.toBeNull();
    const again = await post('/auth/email/verify', params);
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: { code: 'auth.errTokenInvalid' } });
  });

  it('answers the same for an address that already has a confirmed account, and mails a notice instead', async () => {
    const id = await seedUser({ email: 'taken@example.com', password: 'original-password' });
    await env.UNIAUTH_DB.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    const fresh = await signup({ email: 'fresh@example.com' });
    const taken = await signup({ email: 'taken@example.com', password: 'attacker-password' });
    expect(taken.status).toBe(fresh.status);
    expect(await taken.json()).toEqual(await fresh.json());
    expect(mail.map((m) => m.type)).toEqual(['account_link', 'account_exists']);
    expect((await login('taken@example.com', 'original-password')).length).toBeGreaterThan(0);
  });

  it('lets the mailbox owner take over an address someone else registered first', async () => {
    await registerRedirect();
    await signup({ email: 'hijack@example.com', password: 'attacker-password' });
    const attackerCookie = await login('hijack@example.com', 'attacker-password'); // unconfirmed accounts can sign in
    await signup({ email: 'hijack@example.com', password: 'owner-password-1' });
    expect(mail).toHaveLength(2);
    const [first, second] = [linkParams(mail[0]), linkParams(mail[1])];

    expect((await post('/auth/email/verify', first)).status).toBe(400); // only the newest link counts
    expect((await post('/auth/email/verify', second)).status).toBe(204);

    expect((await post('/auth/login', { email: 'hijack@example.com', password: 'attacker-password', turnstile: 'ok' })).status).toBe(401);
    expect((await login('hijack@example.com', 'owner-password-1')).length).toBeGreaterThan(0);
    const { challenge } = await pkce();
    const body = { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' };
    expect((await post('/authorize', body, attackerCookie)).status).toBe(401);
    const row = await env.UNIAUTH_DB.prepare('SELECT payload FROM one_time_tokens WHERE id = ?')
      .bind(second.id)
      .first<{ payload: string | null }>();
    expect(row?.payload).toBeNull();
  });

  it('keeps the password when the one who registered also confirms', async () => {
    await signup({ email: 'solo@example.com', password: 'only-password-1' });
    expect((await post('/auth/email/verify', linkParams(mail[0]))).status).toBe(204);
    expect((await userByEmail('solo@example.com'))?.token_version).toBe(0);
    expect((await login('solo@example.com', 'only-password-1')).length).toBeGreaterThan(0);
  });

  it('rejects a weak password, a bad address and a failed challenge', async () => {
    expect((await signup({ password: 'short' })).status).toBe(400);
    expect((await signup({ email: 'not-an-email' })).status).toBe(400);
    expect((await signup({ turnstile: 'bad' })).status).toBe(400);
    expect(mail).toHaveLength(0);
  });

  it('stops when sign-up is paused', async () => {
    await env.UNIAUTH_DB.prepare("UPDATE platform_settings SET value = '1' WHERE key = 'signup.paused'").run();
    try {
      expect((await signup()).status).toBe(503);
    } finally {
      await env.UNIAUTH_DB.prepare("UPDATE platform_settings SET value = '0' WHERE key = 'signup.paused'").run();
    }
  });

  it('is the same through the RPC', async () => {
    const res = await books().register({
      email: 'rpc@example.com',
      password: 'long-enough-pw',
      displayName: 'Rpc',
      turnstileToken: 'ok',
      clientIp: '203.0.113.5',
    });
    expect(res).toEqual({ ok: true, data: { status: 'pending' } });
    expect(mail[0]).toMatchObject({ kind: 'verifyEmail', to: 'rpc@example.com' });
  });
});

describe('password reset', () => {
  let mail: ReturnType<typeof captureMail>;
  beforeEach(() => {
    stubTurnstile();
    mail = captureMail();
  });
  afterEach(() => vi.restoreAllMocks());

  const forgot = (email: string) => post('/auth/password/forgot', { email, turnstile: 'ok' });

  it('answers the same for unknown and known addresses, mailing only the known one', async () => {
    await seedUser({ email: 'known@example.com', password: 'old-password-1' });
    const a = await forgot('nobody@example.com');
    const b = await forgot('known@example.com');
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(await a.json()).toEqual(await b.json());
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ kind: 'passwordReset', to: 'known@example.com' });
  });

  it('sets the new password, confirms the address, ends every session and invalidates the link', async () => {
    const id = await seedUser({ email: 'reset@example.com', password: 'old-password-1' });
    await registerRedirect();
    const cookie = await login('reset@example.com', 'old-password-1');
    await forgot('reset@example.com');
    const params = linkParams(mail[0]);

    expect((await post('/auth/password/reset', { ...params, password: 'short' })).status).toBe(400);
    expect((await post('/auth/password/reset', { ...params, password: 'brand-new-password' })).status).toBe(204);

    const row = await userByEmail('reset@example.com');
    expect(row?.email_verified_at).not.toBeNull();
    expect(row?.token_version).toBe(1);
    expect((await books().checkSession({ userId: id })).ok).toBe(true);
    const { challenge } = await pkce();
    const stale = await post(
      '/authorize',
      { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' },
      cookie,
    );
    expect(stale.status).toBe(401);
    expect((await post('/auth/login', { email: 'reset@example.com', password: 'old-password-1', turnstile: 'ok' })).status).toBe(401);
    expect((await login('reset@example.com', 'brand-new-password')).length).toBeGreaterThan(0);
    expect((await post('/auth/password/reset', { ...params, password: 'another-password-2' })).status).toBe(400);
  });
});

describe('lockout and reset', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('a completed password reset ends the lockout', async () => {
    const mail = captureMail();
    await seedUser({ email: 'forgot@example.com', password: 'old-password-1' });
    for (let i = 0; i < FAIL_LIMIT; i++) await post('/auth/login', { email: 'forgot@example.com', password: 'wrong', turnstile: 'ok' });
    expect((await post('/auth/login', { email: 'forgot@example.com', password: 'old-password-1', turnstile: 'ok' })).status).toBe(429);
    await post('/auth/password/forgot', { email: 'forgot@example.com', turnstile: 'ok' });
    expect((await post('/auth/password/reset', { ...linkParams(mail[0]), password: 'new-password-1' })).status).toBe(204);
    expect((await post('/auth/login', { email: 'forgot@example.com', password: 'new-password-1', turnstile: 'ok' })).status).toBe(200);
  });
});

describe('wrong-password lockout', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('blocks the address after repeated failures, even for the right password, until the window passes', async () => {
    await seedUser({ email: 'brute@example.com', password: 'right-password' });
    const attempt = (password: string) => post('/auth/login', { email: 'brute@example.com', password, turnstile: 'ok' });
    for (let i = 0; i < FAIL_LIMIT; i++) expect((await attempt('wrong')).status).toBe(401);
    expect((await attempt('right-password')).status).toBe(429);
    await env.UNIAUTH_KV.delete('fail:brute@example.com'); // the window passing
    expect((await attempt('right-password')).status).toBe(200);
  });

  it('is not driven by requests without a valid challenge', async () => {
    await seedUser({ email: 'calm@example.com', password: 'right-password' });
    for (let i = 0; i < FAIL_LIMIT + 2; i++) await post('/auth/login', { email: 'calm@example.com', password: 'wrong', turnstile: 'bad' });
    expect((await post('/auth/login', { email: 'calm@example.com', password: 'right-password', turnstile: 'ok' })).status).toBe(200);
  });
});
