import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptAll, books, cou, login, pkce, post, registerRedirect, REDIRECT, seedUser, stubTurnstile } from './helpers';

/** How many times the `clients` table is read while `fn` runs: each RPC call must read its product's row once. */
async function clientReads(fn: () => Promise<unknown>): Promise<number> {
  const db = env.UNIAUTH_DB as unknown as { prepare: (sql: string) => unknown };
  const original = db.prepare.bind(db);
  let n = 0;
  db.prepare = (sql: string) => {
    if (/FROM "?clients"?(?:\s|$)/i.test(sql)) n++;
    return original(sql);
  };
  try {
    await fn();
  } finally {
    db.prepare = original;
  }
  return n;
}

describe('the clients row is read once per RPC call', () => {
  beforeAll(() => registerRedirect());
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('exchangeCode (run guard + loadClient)', async () => {
    await seedUser({ email: 'memo1@example.com', password: 'right-password' });
    const cookie = await login('memo1@example.com', 'right-password');
    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const { verifier, challenge } = await pkce();
    const res = await post(
      '/authorize',
      { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' },
      cookie,
    );
    const code = new URL((await res.json<{ redirect: string }>()).redirect).searchParams.get('code') ?? '';
    let result: unknown;
    expect(
      await clientReads(async () => (result = await books().exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT }))),
    ).toBe(1);
    expect(result).toMatchObject({ ok: true, data: { consentsRequired: [] } });
  });

  it('getTerms and acceptConsents use the product document from the same read', async () => {
    const id = await seedUser({ email: 'memo2@example.com' });
    expect(await clientReads(() => cou().getTerms())).toBe(1);
    let result: unknown;
    expect(
      await clientReads(
        async () => (result = await cou().acceptConsents({ userId: id, documents: [{ document: 'unicou', version: '2026-12-01' }] })),
      ),
    ).toBe(1);
    expect(result).toMatchObject({ ok: true, data: { missing: ['cycleuni'] } });
  });

  it('passkey options check the origin against the same row', async () => {
    await env.UNIAUTH_DB.prepare("UPDATE clients SET allowed_origins = '[\"https://unibooks.app\"]' WHERE id = 'unibooks'").run();
    let ok: unknown;
    expect(await clientReads(async () => (ok = await books().passkeyLoginOptions({ origin: 'https://unibooks.app' })))).toBe(1);
    expect(ok).toMatchObject({ ok: true });
    let bad: unknown;
    expect(await clientReads(async () => (bad = await books().passkeyLoginOptions({ origin: 'https://evil.example' })))).toBe(1);
    expect(bad).toMatchObject({ ok: false, code: 'common.errForbiddenOrigin' });
  });

  it('a deactivated product is still refused, and a change applies to the very next call', async () => {
    await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 0 WHERE id = 'unicou'").run();
    expect(await cou().getTerms()).toMatchObject({ ok: false, code: 'common.errForbidden' });
    await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 1 WHERE id = 'unicou'").run();
    expect(await cou().getTerms()).toMatchObject({ ok: true });
  });
});
