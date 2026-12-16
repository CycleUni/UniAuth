import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptAll, books, cou, login, pkce, post, registerRedirect, REDIRECT, seedUser, stubTurnstile } from './helpers';

const authorizeBody = (challenge: string, over: Record<string, unknown> = {}) => ({
  client_id: 'unibooks',
  redirect_uri: REDIRECT,
  state: 'st-123',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  nonce: 'n-1',
  ...over,
});

async function issueCode(cookie: string): Promise<{ code: string; verifier: string; state: string | null }> {
  const { verifier, challenge } = await pkce();
  const res = await post('/authorize', authorizeBody(challenge), cookie);
  expect(res.status).toBe(200);
  const url = new URL((await res.json<{ redirect: string }>()).redirect);
  return { code: url.searchParams.get('code') ?? '', verifier, state: url.searchParams.get('state') };
}

describe('authorization code flow', () => {
  beforeEach(async () => {
    stubTurnstile();
    await registerRedirect();
  });
  afterEach(() => vi.restoreAllMocks());

  it('needs a UniAuth sign-in first', async () => {
    const { challenge } = await pkce();
    expect((await post('/authorize', authorizeBody(challenge))).status).toBe(401);
  });

  it('asks for terms before issuing a code, then runs the whole flow once', async () => {
    const id = await seedUser({ email: 'flow@example.com', password: 'right-password' });
    const cookie = await login('flow@example.com', 'right-password');
    const { challenge } = await pkce();

    const early = await post('/authorize', authorizeBody(challenge), cookie);
    expect(early.status).toBe(403);
    expect(await early.json()).toEqual({ error: { code: 'auth.errConsentRequired', documents: ['cycleuni', 'unibooks'] } });

    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const { code, verifier, state } = await issueCode(cookie);
    expect(state).toBe('st-123');

    const res = await books().exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT });
    expect(res).toMatchObject({ ok: true, data: { isNewToProduct: true, consentsRequired: [], user: { id } } });
    if (res.ok) expect(res.data.ctx).toMatchObject({ amr: ['pwd'], nonce: 'n-1' });

    expect(await books().exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT })).toMatchObject({
      code: 'auth.errInvalidCode',
    });
  });

  it('refuses an unregistered redirect URI and a malformed challenge', async () => {
    await seedUser({ email: 'redir@example.com', password: 'right-password' });
    const cookie = await login('redir@example.com', 'right-password');
    const { challenge } = await pkce();
    const bad = await post('/authorize', authorizeBody(challenge, { redirect_uri: `${REDIRECT}/x` }), cookie);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: { code: 'auth.errInvalidRedirect' } });
    expect((await post('/authorize', authorizeBody('short'), cookie)).status).toBe(400);
    expect((await post('/authorize', authorizeBody(challenge, { client_id: 'nope' }), cookie)).status).toBe(400);
  });

  it('binds the code to the product, the redirect URI and the PKCE verifier', async () => {
    await seedUser({ email: 'bind@example.com', password: 'right-password' });
    const cookie = await login('bind@example.com', 'right-password');
    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const fail = { ok: false, code: 'auth.errInvalidCode' };

    let g = await issueCode(cookie);
    expect(await cou().exchangeCode({ code: g.code, codeVerifier: g.verifier, redirectUri: REDIRECT })).toMatchObject(fail);

    g = await issueCode(cookie);
    expect(await books().exchangeCode({ code: g.code, codeVerifier: (await pkce()).verifier, redirectUri: REDIRECT })).toMatchObject(fail);

    g = await issueCode(cookie);
    expect(await books().exchangeCode({ code: g.code, codeVerifier: g.verifier, redirectUri: 'https://unibooks.app/other' })).toMatchObject(
      fail,
    );

    // A wrong attempt burns the code: the right verifier no longer works.
    expect(await books().exchangeCode({ code: g.code, codeVerifier: g.verifier, redirectUri: REDIRECT })).toMatchObject(fail);
  });

  it('does not exchange for a user locked after the code was issued', async () => {
    const id = await seedUser({ email: 'late@example.com', password: 'right-password' });
    const cookie = await login('late@example.com', 'right-password');
    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const g = await issueCode(cookie);
    await env.UNIAUTH_DB.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    expect(await books().exchangeCode({ code: g.code, codeVerifier: g.verifier, redirectUri: REDIRECT })).toMatchObject({
      code: 'auth.errAccountDisabled',
    });
  });

  it('honours max_age and prompt=login against the time of the sign-in', async () => {
    const id = await seedUser({ email: 'age@example.com', password: 'right-password' });
    const cookie = await login('age@example.com', 'right-password');
    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const { challenge } = await pkce();

    expect((await post('/authorize', authorizeBody(challenge, { prompt: 'login' }), cookie)).status).toBe(200);
    expect((await post('/authorize', authorizeBody(challenge, { max_age: 600 }), cookie)).status).toBe(200);

    await env.UNIAUTH_DB.prepare('UPDATE auth_sessions SET auth_time = ? WHERE user_id = ?')
      .bind(Date.now() - 10 * 60_000, id)
      .run();
    for (const over of [{ prompt: 'login' }, { max_age: 60 }]) {
      const res = await post('/authorize', authorizeBody(challenge, over), cookie);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: { code: 'auth.errRecentSignInRequired' } });
    }
    expect((await post('/authorize', authorizeBody(challenge), cookie)).status).toBe(200); // no demand, an old sign-in is fine
  });

  it('logout revokes the UniAuth session', async () => {
    await seedUser({ email: 'out@example.com', password: 'right-password' });
    const cookie = await login('out@example.com', 'right-password');
    expect((await post('/auth/logout', {}, cookie)).status).toBe(204);
    const { challenge } = await pkce();
    expect((await post('/authorize', authorizeBody(challenge), cookie)).status).toBe(401);
  });

  it('cancel sends the person back to a registered redirect URI with access_denied and the state', async () => {
    const res = await post('/authorize/cancel', { client_id: 'unibooks', redirect_uri: REDIRECT, state: 'st-9' });
    expect(res.status).toBe(200);
    const url = new URL((await res.json<{ redirect: string }>()).redirect);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('st-9');
    expect(url.searchParams.has('code')).toBe(false);
  });

  it('cancel refuses an unregistered redirect URI and an unknown client', async () => {
    const other = await post('/authorize/cancel', { client_id: 'unibooks', redirect_uri: 'https://evil.example/cb', state: 's' });
    expect(other.status).toBe(400);
    expect(await other.json()).toEqual({ error: { code: 'auth.errInvalidRedirect' } });
    const unknown = await post('/authorize/cancel', { client_id: 'nope', redirect_uri: REDIRECT, state: 's' });
    expect(await unknown.json()).toEqual({ error: { code: 'auth.errInvalidRedirect' } });
  });

  it('refuses writes from another origin', async () => {
    const res = await post('/auth/login', { email: 'a@example.com', password: 'x' }, undefined, { Origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'common.errForbiddenOrigin' } });
  });
});
