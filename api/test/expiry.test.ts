import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, books, login, pkce, post, registerRedirect, REDIRECT, acceptAll, seedUser, stubTurnstile } from './helpers';
import { CODE_TTL } from '../src/services/authorize';
import { REQUEST_TTL, ackMerge } from '../src/services/merge';
import { SESSION_IDLE, SESSION_TTL } from '../src/services/sessions';
import { consumeToken, issueToken, TTL } from '../src/services/tokens';
import { d1 } from './pg';

/** Moves only Date forward (timers keep running), so Durable Objects, D1 and the app see the later time. */
function later(ms: number): void {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
}

describe('lifetimes', () => {
  beforeEach(stubTurnstile);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('an authorization code works inside its lifetime and not after it', async () => {
    await registerRedirect();
    const issue = async (email: string) => {
      await seedUser({ email, password: 'right-password' });
      const cookie = await login(email, 'right-password');
      await acceptAll(cookie, ['cycleuni', 'unibooks']);
      const { verifier, challenge } = await pkce();
      const res = await post(
        '/authorize',
        { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' },
        cookie,
      );
      const code = new URL((await res.json<{ redirect: string }>()).redirect).searchParams.get('code') ?? '';
      return { code, verifier };
    };
    const fresh = await issue('ttl-a@example.com');
    expect(await books().exchangeCode({ code: fresh.code, codeVerifier: fresh.verifier, redirectUri: REDIRECT })).toMatchObject({
      ok: true,
    });
    const stale = await issue('ttl-b@example.com');
    later(CODE_TTL + 1000);
    expect(await books().exchangeCode({ code: stale.code, codeVerifier: stale.verifier, redirectUri: REDIRECT })).toMatchObject({
      ok: false,
      code: 'auth.errInvalidCode',
    });
  });

  it('a session ends after being idle and after its absolute lifetime', async () => {
    await seedUser({ email: 'sess-ttl@example.com', password: 'right-password' });
    const cookie = await login('sess-ttl@example.com', 'right-password');
    expect((await call('GET', '/me', undefined, cookie)).status).toBe(200);
    later(SESSION_IDLE + 60_000);
    expect((await call('GET', '/me', undefined, cookie)).status).toBe(401);

    vi.useRealTimers();
    const cookie2 = await login('sess-ttl@example.com', 'right-password');
    // Kept active every few days, it still ends at the absolute limit.
    const step = SESSION_IDLE - 60_000;
    const base = Date.now();
    for (let t = step; t < SESSION_TTL; t += step) {
      vi.useFakeTimers({ toFake: ['Date'], now: base + t });
      expect((await call('GET', '/me', undefined, cookie2)).status).toBe(200);
    }
    vi.useFakeTimers({ toFake: ['Date'], now: base + SESSION_TTL + 60_000 });
    expect((await call('GET', '/me', undefined, cookie2)).status).toBe(401);
  });

  it('each mailed link expires on its own schedule', async () => {
    const id = await seedUser({ email: 'link-ttl@example.com' });
    for (const purpose of ['verify_email', 'reset_password', 'email_change'] as const) {
      const { id: tid, token } = await issueToken(env, purpose, id);
      later(TTL[purpose] + 1000);
      expect(await consumeToken(env, purpose, tid, token)).toBeNull();
      vi.useRealTimers();
      const again = await issueToken(env, purpose, id);
      later(TTL[purpose] - 60_000);
      expect(await consumeToken(env, purpose, again.id, again.token)).toMatchObject({ userId: id });
      vi.useRealTimers();
    }
  });

  it('a merge request a product never answered fails after an hour, and a late "ok" does not fold the accounts', async () => {
    const from = await seedUser({ email: 'mexp-from@example.com' });
    const to = await seedUser({ email: 'mexp-to@example.com' });
    await d1
      .prepare(
        "INSERT INTO merge_requests (id, from_user_id, to_user_id, status, products, created_at, updated_at) VALUES ('mexp-1', ?, ?, 'pending', '[\"unibooks\"]', ?, ?)",
      )
      .bind(from, to, Date.now(), Date.now())
      .run();
    later(REQUEST_TTL + 1000);
    expect(await ackMerge(env, 'unibooks', { requestId: 'mexp-1', ok: true })).toEqual({ status: 'failed' });
    const row = await d1.prepare('SELECT deleted_at FROM users WHERE id = ?').bind(from).first<{ deleted_at: number | null }>();
    expect(row?.deleted_at).toBeNull();
  });
});
