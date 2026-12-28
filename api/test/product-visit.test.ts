import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptAll, books, login, pkce, post, registerRedirect, REDIRECT, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

async function code(cookie: string) {
  const { verifier, challenge } = await pkce();
  const res = await post(
    '/authorize',
    { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' },
    cookie,
  );
  expect(res.status).toBe(200);
  return { code: new URL((await res.json<{ redirect: string }>()).redirect).searchParams.get('code') ?? '', verifier };
}

describe('exchangeCode: visit and terms in one statement', () => {
  beforeEach(() => {
    stubTurnstile();
    registerRedirect();
  });
  afterEach(() => vi.restoreAllMocks());

  it("marks the first visit once, adds nothing to the sign-in's audit row, and still reports terms that changed", async () => {
    const id = await seedUser({ email: 'visit@example.com', password: 'right-password' });
    const cookie = await login('visit@example.com', 'right-password');
    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const audits = () =>
      d1
        .prepare("SELECT action FROM audit_events WHERE actor_id = ? AND action LIKE 'auth.%'")
        .bind(id)
        .all<{ action: string }>()
        .then((r) => r.results.map((x) => x.action));

    const a = await code(cookie);
    expect(await books().exchangeCode({ code: a.code, codeVerifier: a.verifier, redirectUri: REDIRECT })).toMatchObject({
      ok: true,
      data: { isNewToProduct: true, consentsRequired: [] },
    });
    expect(await audits()).toEqual(['auth.login']);

    const b = await code(cookie);
    expect(await books().exchangeCode({ code: b.code, codeVerifier: b.verifier, redirectUri: REDIRECT })).toMatchObject({
      ok: true,
      data: { isNewToProduct: false },
    });
    expect(await audits()).toEqual(['auth.login']);

    // The terms change after the code was issued: the exchange says what is missing, it does not fail.
    const c = await code(cookie);
    await d1.prepare("UPDATE platform_settings SET value = '2099-01-01' WHERE key = 'terms.unibooks'").run();
    try {
      expect(await books().exchangeCode({ code: c.code, codeVerifier: c.verifier, redirectUri: REDIRECT })).toMatchObject({
        ok: true,
        data: { consentsRequired: ['unibooks'] },
      });
    } finally {
      await d1.prepare("UPDATE platform_settings SET value = '2026-12-01' WHERE key = 'terms.unibooks'").run();
    }
  });

  it('a locked account is refused before anything is written', async () => {
    const id = await seedUser({ email: 'visit2@example.com', password: 'right-password' });
    const cookie = await login('visit2@example.com', 'right-password');
    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const a = await code(cookie);
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    expect(await books().exchangeCode({ code: a.code, codeVerifier: a.verifier, redirectUri: REDIRECT })).toMatchObject({
      ok: false,
      code: 'auth.errAccountDisabled',
    });
    const rows = await d1.prepare('SELECT COUNT(*) AS n FROM user_products WHERE user_id = ?').bind(id).first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });
});
