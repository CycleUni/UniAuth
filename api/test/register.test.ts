import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAIL_LIMIT, FAIL_LIMIT_TOTAL } from '../src/services/limits';
import {
  books,
  captureMail,
  linkParams,
  login,
  post,
  putPasskey,
  registerRedirect,
  seedUser,
  stubTurnstile,
  pkce,
  REDIRECT,
} from './helpers';
import { d1 } from './pg';

const signup = (over: Record<string, unknown> = {}) =>
  post('/auth/register', { email: 'new@example.com', password: 'long-enough-pw', display_name: 'New', turnstile: 'ok', ...over });

const confirm = (link: { id: string; token: string }, password = 'owner-password-1') => post('/auth/email/verify', { ...link, password });

const userByEmail = (email: string) =>
  d1
    .prepare('SELECT id, email_verified_at, password_hash, token_version FROM users WHERE email = ? AND deleted_at IS NULL')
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
    expect((await confirm(params)).status).toBe(204);
    expect((await userByEmail('new@example.com'))?.email_verified_at).not.toBeNull();
    const again = await confirm(params);
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: { code: 'auth.errTokenInvalid' } });
  });

  it('answers the same for an address that already has a confirmed account, and mails a notice instead', async () => {
    const id = await seedUser({ email: 'taken@example.com', password: 'original-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    const fresh = await signup({ email: 'fresh@example.com' });
    const taken = await signup({ email: 'taken@example.com', password: 'attacker-password' });
    expect(taken.status).toBe(fresh.status);
    expect(await taken.json()).toEqual(await fresh.json());
    expect(mail.map((m) => m.type)).toEqual(['account_link', 'account_exists']);
    expect((await login('taken@example.com', 'original-password')).length).toBeGreaterThan(0);
  });

  it('lets the mailbox owner take over an address someone else registered first', async () => {
    await signup({ email: 'hijack@example.com', password: 'attacker-password' });
    // Nobody signs in to an account whose address was never confirmed (the right password gets a clear refusal, a wrong one the usual).
    expect((await post('/auth/login', { email: 'hijack@example.com', password: 'attacker-password', turnstile: 'ok' })).status).toBe(403);
    expect((await post('/auth/login', { email: 'hijack@example.com', password: 'wrong-password', turnstile: 'ok' })).status).toBe(401);
    await signup({ email: 'hijack@example.com', password: 'owner-password-1' });
    expect(mail).toHaveLength(2);
    const [first, second] = [linkParams(mail[0]), linkParams(mail[1])];

    expect((await confirm(first)).status).toBe(400); // only the newest link counts
    expect((await confirm(second)).status).toBe(204);

    expect((await post('/auth/login', { email: 'hijack@example.com', password: 'attacker-password', turnstile: 'ok' })).status).toBe(401);
    expect((await login('hijack@example.com', 'owner-password-1')).length).toBeGreaterThan(0);
    const row = await d1.prepare('SELECT payload FROM one_time_tokens WHERE id = ?').bind(second.id).first<{ payload: string | null }>();
    expect(row?.payload).toBeNull();
  });

  it('uses the name from the confirmed sign-up, not from an earlier one on the same address', async () => {
    await signup({ email: 'renamed@example.com', display_name: 'Stranger' });
    await signup({ email: 'renamed@example.com', display_name: 'Owner Lin', given_name: 'Owner', family_name: 'Lin' });
    expect(mail[1]).toMatchObject({ name: 'Owner Lin' });
    expect((await confirm(linkParams(mail[1]))).status).toBe(204);
    const row = await d1
      .prepare('SELECT display_name, given_name, family_name FROM users WHERE email = ?')
      .bind('renamed@example.com')
      .first();
    expect(row).toMatchObject({ display_name: 'Owner Lin', given_name: 'Owner', family_name: 'Lin' });
  });

  it('derives the shown name from the parts, whatever display name the form sent with them', async () => {
    const email = 'parts@example.com';
    await signup({ email, display_name: '恭煥 周', given_name: '恭煥', family_name: '周' });
    expect(mail[0]).toMatchObject({ name: '周恭煥' });
    const name = () => d1.prepare('SELECT display_name FROM users WHERE email = ?').bind(email).first('display_name');
    expect(await name()).toBe('周恭煥');
    expect((await confirm(linkParams(mail[0]))).status).toBe(204);
    expect(await name()).toBe('周恭煥');
  });

  /** What a pre-registrant could have planted before the owner showed up (rows written directly: the code paths that made them are closed now). */
  async function plant(email: string): Promise<string> {
    const id = (await userByEmail(email))?.id as string;
    await d1
      .prepare(
        "INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('google', ?, ?, 'attacker@gmail.com', 1, 1)",
      )
      .bind(`g-${id}`, id)
      .run();
    await putPasskey(id);
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    return id;
  }
  const planted = async (id: string) => ({
    identities: (await d1.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?').bind(id).first<{ n: number }>())?.n,
    passkeys: (await d1.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').bind(id).first<{ n: number }>())?.n,
    required: (await d1.prepare('SELECT passkey_required AS n FROM users WHERE id = ?').bind(id).first<{ n: number }>())?.n,
  });

  it('first confirmation removes the identities, passkeys and passkey requirement planted before it', async () => {
    await signup({ email: 'pre1@example.com', password: 'attacker-password' });
    const id = await plant('pre1@example.com');
    expect(await planted(id)).toEqual({ identities: 1, passkeys: 1, required: 1 });
    expect((await confirm(linkParams(mail[0]))).status).toBe(204);
    expect(await planted(id)).toEqual({ identities: 0, passkeys: 0, required: 0 });
  });

  it('a password reset on an unconfirmed account does the same (the reset proves the mailbox)', async () => {
    await signup({ email: 'pre2@example.com', password: 'attacker-password' });
    const id = await plant('pre2@example.com');
    expect((await post('/auth/password/forgot', { email: 'pre2@example.com', turnstile: 'ok' })).status).toBe(202);
    const reset = linkParams(mail[mail.length - 1]);
    expect((await post('/auth/password/reset', { ...reset, password: 'owner-password-2' })).status).toBe(204);
    expect(await planted(id)).toEqual({ identities: 0, passkeys: 0, required: 0 });
    expect((await login('pre2@example.com', 'owner-password-2')).length).toBeGreaterThan(0);
  });

  it('keeps identities and passkeys when an already confirmed account resets its password', async () => {
    const id = await seedUser({ email: 'conf@example.com', password: 'old-password-1' });
    await d1
      .prepare(
        "INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('google', 'g-conf', ?, 'conf@example.com', 1, 1)",
      )
      .bind(id)
      .run();
    await putPasskey(id);
    expect((await post('/auth/password/forgot', { email: 'conf@example.com', turnstile: 'ok' })).status).toBe(202);
    expect((await post('/auth/password/reset', { ...linkParams(mail[mail.length - 1]), password: 'new-password-2' })).status).toBe(204);
    expect(await planted(id)).toMatchObject({ identities: 1, passkeys: 1 });
  });

  it('never puts the password of the sign-up into force: the one set behind the link counts', async () => {
    await signup({ email: 'planted@example.com', password: 'attacker-password' });
    const link = linkParams(mail[0]);
    expect((await post('/auth/email/verify', link)).status).toBe(400); // opening the link alone confirms nothing ...
    expect((await confirm(link, 'short')).status).toBe(400);
    expect((await userByEmail('planted@example.com'))?.email_verified_at).toBeNull();
    expect((await confirm(link)).status).toBe(204); // ... and does not spend it
    expect((await post('/auth/login', { email: 'planted@example.com', password: 'attacker-password', turnstile: 'ok' })).status).toBe(401);
    expect((await login('planted@example.com', 'owner-password-1')).length).toBeGreaterThan(0);
  });

  it('lets the one who registered set the same password again', async () => {
    await signup({ email: 'solo@example.com', password: 'only-password-1' });
    expect((await confirm(linkParams(mail[0]), 'only-password-1')).status).toBe(204);
    expect((await login('solo@example.com', 'only-password-1')).length).toBeGreaterThan(0);
  });

  it('rejects a weak password, a bad address and a failed challenge', async () => {
    expect((await signup({ password: 'short' })).status).toBe(400);
    expect((await signup({ email: 'not-an-email' })).status).toBe(400);
    expect((await signup({ turnstile: 'bad' })).status).toBe(400);
    expect(mail).toHaveLength(0);
  });

  it('stops when sign-up is paused', async () => {
    await d1.prepare("UPDATE platform_settings SET value = '1' WHERE key = 'signup.paused'").run();
    try {
      expect((await signup()).status).toBe(503);
    } finally {
      await d1.prepare("UPDATE platform_settings SET value = '0' WHERE key = 'signup.paused'").run();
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
    registerRedirect();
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

  it('does not lock the owner out for failures from somewhere else, but bounds guessing from many addresses', async () => {
    await seedUser({ email: 'target@example.com', password: 'right-password' });
    const from = (ip: string, password: string) =>
      post('/auth/login', { email: 'target@example.com', password, turnstile: 'ok' }, undefined, { 'CF-Connecting-IP': ip });
    for (let i = 0; i < FAIL_LIMIT; i++) expect((await from('198.51.100.1', 'wrong')).status).toBe(401);
    expect((await from('198.51.100.1', 'right-password')).status).toBe(429);
    expect((await from('203.0.113.9', 'right-password')).status).toBe(200);

    const spread = { total: FAIL_LIMIT_TOTAL, by: {} };
    await env.UNIAUTH_KV.put('fail:target@example.com', JSON.stringify(spread));
    expect((await from('203.0.113.9', 'right-password')).status).toBe(429);
    await env.UNIAUTH_KV.put('fail:target@example.com', '3'); // the form before this one
    expect((await from('203.0.113.9', 'right-password')).status).toBe(200);
  });

  it('is not driven by requests without a valid challenge', async () => {
    await seedUser({ email: 'calm@example.com', password: 'right-password' });
    for (let i = 0; i < FAIL_LIMIT + 2; i++) await post('/auth/login', { email: 'calm@example.com', password: 'wrong', turnstile: 'bad' });
    expect((await post('/auth/login', { email: 'calm@example.com', password: 'right-password', turnstile: 'ok' })).status).toBe(200);
  });
});
