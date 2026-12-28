import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PBKDF2_ITERATIONS } from '../src/lib/crypto';
import { app } from '../src/app';
import { API, books, post, seedUser, signInProduct, stubTurnstile } from './helpers';
import { d1 } from './pg';

const input = (email: string, password: string, turnstileToken = 'ok') => ({ email, password, turnstileToken, clientIp: '203.0.113.9' });

describe('signInWithPassword', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('signs in, normalises the e-mail, records the product and audits', async () => {
    const id = await seedUser({ email: 'ann@example.com', password: 'correct horse' });
    const res = await books().signInWithPassword(input('  Ann@Example.com ', 'correct horse'));
    expect(res.ok && res.data.user.id).toBe(id);
    if (!res.ok) return;
    expect(res.data.isNewToProduct).toBe(true);
    expect(res.data.ctx.amr).toEqual(['pwd']);
    expect(res.data.consentsRequired).toEqual(['cycleuni', 'unibooks']);
    expect(JSON.stringify(res.data)).not.toContain('password_hash');

    const again = await books().signInWithPassword(input('ann@example.com', 'correct horse'));
    expect(again.ok && again.data.isNewToProduct).toBe(false);
    const audits = await d1.prepare("SELECT action FROM audit_events WHERE actor_id = ? AND action = 'auth.login'").bind(id).all();
    expect(audits.results).toHaveLength(2);
  });

  it('gives the same error for a wrong password, an unknown address and a passwordless account', async () => {
    await seedUser({ email: 'bob@example.com', password: 'right-password' });
    await seedUser({ email: 'sso@example.com' });
    const wrong = await books().signInWithPassword(input('bob@example.com', 'nope'));
    const unknown = await books().signInWithPassword(input('nobody@example.com', 'nope'));
    const none = await books().signInWithPassword(input('sso@example.com', 'nope'));
    for (const r of [wrong, unknown, none]) expect(r).toMatchObject({ ok: false, code: 'auth.errInvalidCredentials', status: 401 });
  });

  it('reveals a locked account only after the right password', async () => {
    await seedUser({ email: 'lock@example.com', password: 'right-password', active: false });
    expect(await books().signInWithPassword(input('lock@example.com', 'wrong'))).toMatchObject({ code: 'auth.errInvalidCredentials' });
    expect(await books().signInWithPassword(input('lock@example.com', 'right-password'))).toMatchObject({
      code: 'auth.errAccountDisabled',
    });
  });

  it('refuses without a passing Turnstile token', async () => {
    await seedUser({ email: 'cat@example.com', password: 'right-password' });
    expect(await books().signInWithPassword(input('cat@example.com', 'right-password', 'bad'))).toMatchObject({
      code: 'auth.errTurnstileFailed',
    });
    expect(await books().signInWithPassword({ email: 'cat@example.com', password: 'right-password' })).toMatchObject({
      code: 'auth.errTurnstileFailed',
    });
  });

  it('rejects malformed input as a validation error, not an exception', async () => {
    expect(await books().signInWithPassword({ email: 1 })).toMatchObject({ ok: false, code: 'common.errValidation' });
  });

  it('upgrades an old-parameter hash on sign-in', async () => {
    const id = await seedUser({ email: 'old@example.com' });
    const salt = 'abcdefghijklmnopqrstuv';
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('pw-old-hash'), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 1000 },
      key,
      256,
    );
    const legacy = `pbkdf2_sha256$1000$${salt}$${btoa(String.fromCharCode(...new Uint8Array(bits)))}`;
    await d1.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(legacy, id).run();
    expect((await books().signInWithPassword(input('old@example.com', 'pw-old-hash'))).ok).toBe(true);
    const row = await d1.prepare('SELECT password_hash FROM users WHERE id = ?').bind(id).first<{ password_hash: string }>();
    expect(row?.password_hash.startsWith(`pbkdf2_sha256$${PBKDF2_ITERATIONS}$`)).toBe(true);
  });
});

describe('sign-in guards', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('does not count requests without a valid challenge against the per-email limit', async () => {
    await seedUser({ email: 'victim@example.com', password: 'right-password' });
    for (let i = 0; i < 15; i++) {
      expect(await books().signInWithPassword(input('victim@example.com', 'x', 'bad'))).toMatchObject({ code: 'auth.errTurnstileFailed' });
    }
    expect((await books().signInWithPassword(input('victim@example.com', 'right-password'))).ok).toBe(true);
  });

  it('throttles repeated attempts that did solve the challenge', async () => {
    await seedUser({ email: 'spam@example.com', password: 'right-password' });
    const codes: string[] = [];
    for (let i = 0; i < 13; i++) {
      const r = await books().signInWithPassword(input('spam@example.com', 'wrong'));
      codes.push(r.ok ? 'ok' : r.code);
    }
    expect(codes).toContain('common.errThrottled');
  });

  it('fails closed for an account that requires a passkey, on both paths', async () => {
    const id = await seedUser({ email: 'pk@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    expect(await books().signInWithPassword(input('pk@example.com', 'right-password'))).toMatchObject({
      code: 'auth.errSecondFactorRequired',
    });
    expect(await post('/auth/login', { email: 'pk@example.com', password: 'right-password', turnstile: 'ok' })).toMatchObject({
      status: 403,
    });
    expect(await books().signInWithPassword(input('pk@example.com', 'wrong'))).toMatchObject({ code: 'auth.errInvalidCredentials' });
  });

  it('answers malformed JSON with a validation error', async () => {
    const res = await app.request(
      `${API}/auth/login`,
      { method: 'POST', body: '{nope', headers: { 'Content-Type': 'application/json' } },
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'common.errValidation' } });
  });
});

describe('the product of a hosted sign-in (docs/09 Q7)', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['unicou', 'unicou'],
    ['made-up', null], // the page's word, not a proof: an unknown one is dropped, and never stops the sign-in
    [undefined, null],
  ])('client_id %s is audited as %s', async (client_id, recorded) => {
    const email = `for-${client_id ?? 'none'}@example.com`;
    const id = await seedUser({ email, password: 'right-password' });
    expect((await post('/auth/login', { email, password: 'right-password', turnstile: 'ok', client_id })).status).toBe(200);
    expect(await signInProduct(id)).toBe(recorded);
  });
});
