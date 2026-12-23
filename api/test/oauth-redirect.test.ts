import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API, APPLE_ISS, GOOGLE_ISS, post, seedUser, stubIdp, stubTurnstile, type Idp } from './helpers';
import { app } from '../src/app';
import { webauthn } from '../src/services/passkeys';
import { d1 } from './pg';

const e = { ...env, GOOGLE_CLIENT_IDS: 'gid.apps.googleusercontent.com', APPLE_SERVICES_ID: 'com.cycleuni.auth' };
const sha = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
const cookieOf = (res: Response, name: string) => {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : undefined;
};

describe('Apple / Google sign-in by redirect', () => {
  let idp: Idp;
  beforeEach(async () => {
    stubTurnstile();
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  const start = (provider: string, ret = '/account/authorize?client_id=unicou') =>
    app.request(`${API}/auth/${provider}/start?return=${encodeURIComponent(ret)}`, {}, e);
  const bind = (res: Response) => {
    const c = cookieOf(res, '__Secure-ua_oauth') ?? '';
    return { cookie: c, bound: JSON.parse(decodeURIComponent(c.split('=').slice(1).join('='))) as { state: string; nonce: string } };
  };
  const callback = (provider: string, cookie: string, form: Record<string, string>) =>
    app.request(
      `${API}/auth/${provider}/callback`,
      {
        method: 'POST',
        body: new URLSearchParams(form),
        // What a provider's form_post looks like to the browser: a cross-site POST.
        headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://accounts.google.com' },
      },
      e,
    );

  it('start: sends the browser to the provider with state and a hashed nonce, and binds both to a cookie', async () => {
    const res = await start('google');
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get('Location') ?? '');
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    const { bound } = bind(res);
    expect(url.searchParams.get('state')).toBe(bound.state);
    expect(url.searchParams.get('nonce')).toBe(await sha(bound.nonce));
    expect(url.searchParams.get('response_mode')).toBe('form_post');
    expect(url.searchParams.get('redirect_uri')).toBe(`${env.SITE_ORIGIN}/account/api/auth/google/callback`);
    const apple = new URL((await start('apple')).headers.get('Location') ?? '');
    expect(apple.origin + apple.pathname).toBe('https://appleid.apple.com/auth/authorize');
    expect(apple.searchParams.get('client_id')).toBe('com.cycleuni.auth');
    expect((await start('github')).status).toBe(404);
  });

  it("callback: Apple's first-time name lands in the family and given name fields", async () => {
    const { cookie, bound } = bind(await start('apple'));
    const credential = await idp.mint({
      iss: APPLE_ISS,
      aud: 'com.cycleuni.auth',
      sub: 'redir-apple',
      email: 'redir-apple@example.com',
      email_verified: 'true',
      nonce: await sha(bound.nonce),
    });
    const user = JSON.stringify({ name: { firstName: '小明', lastName: '王' } });
    expect((await callback('apple', cookie, { id_token: credential, state: bound.state, user })).status).toBe(303);
    const row = await d1.prepare("SELECT display_name, given_name, family_name FROM users WHERE email = 'redir-apple@example.com'").first();
    expect(row).toMatchObject({ display_name: '王小明', given_name: '小明', family_name: '王' });
  });

  it('callback: a cross-site POST with the right state signs in, sets the session cookie, and goes back', async () => {
    const res0 = await start('google');
    const { cookie, bound } = bind(res0);
    const credential = await idp.mint({
      iss: GOOGLE_ISS,
      aud: 'gid.apps.googleusercontent.com',
      sub: 'redir-1',
      email: 'redir1@example.com',
      email_verified: true,
      nonce: await sha(bound.nonce),
    });
    const res = await callback('google', cookie, { id_token: credential, state: bound.state });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/account/authorize?client_id=unicou');
    const session = cookieOf(res, '__Secure-ua_sid');
    expect(session).toBeDefined();
    const me = await app.request(`${API}/me`, { headers: { Cookie: session ?? '' } }, e);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: 'redir1@example.com' });
  });

  it('callback: a wrong state, a missing cookie or a wrong nonce goes back to the login page with an error and no session', async () => {
    const { cookie, bound } = bind(await start('google'));
    const good = await idp.mint({
      iss: GOOGLE_ISS,
      aud: 'gid.apps.googleusercontent.com',
      sub: 'redir-2',
      email: 'redir2@example.com',
      email_verified: true,
      nonce: await sha(bound.nonce),
    });
    for (const res of [
      await callback('google', cookie, { id_token: good, state: 'forged' }),
      await callback('google', '', { id_token: good, state: bound.state }),
      await callback('google', bind(await start('google')).cookie, { id_token: good, state: bound.state }),
    ]) {
      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toContain('/account/login?');
      expect(res.headers.get('Location')).toContain('auth_error=');
      expect(cookieOf(res, '__Secure-ua_sid')).toBeUndefined();
    }
    const none = (await d1.prepare("SELECT count(*)::int AS n FROM users WHERE email = 'redir2@example.com'").first<{ n: number }>())?.n;
    expect(none).toBe(0);
  });

  it('callback: cancelling at the provider goes back as cancelled, not as a verification failure, and sets no session', async () => {
    for (const [provider, error] of [
      ['google', 'access_denied'],
      ['apple', 'user_cancelled_authorize'],
    ] as const) {
      const { cookie, bound } = bind(await start(provider));
      const res = await callback(provider, cookie, { error, state: bound.state });
      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toContain('/account/login?');
      expect(res.headers.get('Location')).toContain('auth_error=cancelled');
      expect(cookieOf(res, '__Secure-ua_sid')).toBeUndefined();
    }
    // The same refusal reported by redirect (GET) instead of form_post.
    const { cookie, bound } = bind(await start('google'));
    const res = await app.request(
      `${API}/auth/google/callback?error=access_denied&state=${bound.state}`,
      { headers: { Cookie: cookie } },
      e,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toContain('auth_error=cancelled');
    expect(cookieOf(res, '__Secure-ua_sid')).toBeUndefined();
    // A forged state is still a failure, even when it claims a cancellation.
    const forged = bind(await start('google'));
    const bad = await callback('google', forged.cookie, { error: 'access_denied', state: 'forged' });
    expect(bad.headers.get('Location')).toContain('auth_error=auth.errIdTokenInvalid');
  });

  it('return is only ever one of our own account paths', async () => {
    const { cookie, bound } = bind(await start('google', 'https://evil.example/'));
    const res = await callback('google', cookie, { id_token: '', state: bound.state });
    expect(res.headers.get('Location')).toContain('return=%2Faccount&');
  });

  describe('linking Google from the account page', () => {
    const LINK = '__Secure-ua_link';
    /** A signed-in person with a password, as the browser knows them. */
    async function person(name: string) {
      const email = `${name}@example.com`;
      const id = await seedUser({ email, password: 'right-password' });
      const res = await post('/auth/login', { email, password: 'right-password', turnstile: 'ok' });
      return { id, sid: cookieOf(res, '__Secure-ua_sid') ?? '' };
    }
    const startLink = (sid: string, site = 'same-origin') =>
      app.request(`${API}/auth/google/start?link&lang=en`, { headers: { Cookie: sid, 'Sec-Fetch-Site': site } }, e);
    const mint = async (sub: string, nonce: string) =>
      idp.mint({
        iss: GOOGLE_ISS,
        aud: 'gid.apps.googleusercontent.com',
        sub,
        email: `${sub}@gmail.example`,
        email_verified: true,
        nonce: await sha(nonce),
      });
    /** Google says yes: the callback, which comes without the session cookie. */
    async function answered(sid: string, sub: string) {
      const { cookie, bound } = bind(await startLink(sid));
      return callback('google', cookie, { id_token: await mint(sub, bound.nonce), state: bound.state });
    }
    const finish = (cookies: string) =>
      app.request(
        `${API}/me/identities/google/redirected`,
        { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Cookie: cookies, 'Sec-Fetch-Site': 'same-origin' } },
        e,
      );
    const linked = async (sub: string) =>
      (
        await d1
          .prepare("SELECT user_id FROM user_identities WHERE provider = 'google' AND subject = ?")
          .bind(sub)
          .first<{ user_id: string }>()
      )?.user_id;

    it('the callback signs nobody in and links nothing; the page links with its own session, once', async () => {
      const a = await person('link-a');
      const back = await answered(a.sid, 'g-link-a');
      expect(back.headers.get('Location')).toBe('/account?link=ready');
      expect(cookieOf(back, '__Secure-ua_sid')).toBeUndefined();
      expect(back.headers.getSetCookie().find((x) => x.startsWith(LINK))).toMatch(/HttpOnly.*Secure.*SameSite=Strict/);
      expect(await linked('g-link-a')).toBeUndefined();

      const res = await finish(`${a.sid}; ${cookieOf(back, LINK)}`);
      expect(await res.json()).toMatchObject({ identities: [{ provider: 'google' }] });
      expect(await linked('g-link-a')).toBe(a.id);
      expect(res.headers.getSetCookie().find((x) => x.startsWith(LINK))).toContain('Max-Age=0');
    });

    it('links nothing to another account, without the cookie, or without a session', async () => {
      const [a, b] = [await person('link-b'), await person('link-c')];
      const held = cookieOf(await answered(a.sid, 'g-link-b'), LINK);
      expect(await (await finish(`${b.sid}; ${held}`)).json()).toMatchObject({ error: { code: 'auth.errIdTokenInvalid' } });
      expect(await (await finish(a.sid)).json()).toMatchObject({ error: { code: 'auth.errIdTokenInvalid' } });
      expect(await (await finish(held ?? '')).json()).toMatchObject({ error: { code: 'common.errUnauthorized' } });
      expect(await linked('g-link-b')).toBeUndefined();
    });

    it('starts only for a signed-in person, from our own page', async () => {
      const a = await person('link-d');
      expect((await startLink('')).headers.get('Location')).toBe('/account/login?return=%2Faccount');
      const foreign = await startLink(a.sid, 'cross-site');
      expect(foreign.headers.get('Location')).toBe('/account');
      expect(cookieOf(foreign, '__Secure-ua_oauth')).toBeUndefined();
    });

    it('cancelling, or an answer without a token, goes back to the account page', async () => {
      const a = await person('link-e');
      for (const [form, code] of [
        [{ error: 'access_denied' }, 'cancelled'],
        [{}, 'auth.errIdTokenInvalid'],
      ] as const) {
        const { cookie, bound } = bind(await startLink(a.sid));
        const res = await callback('google', cookie, { ...form, state: bound.state });
        expect(res.headers.get('Location')).toBe(`/account?link=${code}`);
        expect(cookieOf(res, LINK)).toBeUndefined();
      }
    });
  });

  describe('an account that requires a passkey', () => {
    const ISS = { google: GOOGLE_ISS, apple: APPLE_ISS } as const;
    const AUD = { google: 'gid.apps.googleusercontent.com', apple: 'com.cycleuni.auth' } as const;
    type P = keyof typeof ISS;

    /** An account with a passkey, the second step on, and (unless `linked` is false) the provider linked. */
    async function account(name: string, provider: P, linked = true) {
      const email = `${name}@example.com`;
      const id = await seedUser({ email, password: 'right-password' });
      await d1
        .prepare(
          "INSERT INTO passkeys (id, user_id, public_key, device_type, name, rp_id, created_at) VALUES (?, ?, 'AAAA', 'singleDevice', 'Key', 'cycleuni.com', 1)",
        )
        .bind(`pk-${name}`, id)
        .run();
      await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
      if (linked) {
        await d1
          .prepare('INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at) VALUES (?, ?, ?, ?, 1, 1)')
          .bind(provider, `sub-${name}`, id, email)
          .run();
      }
      return { id, email };
    }
    /** The provider says yes: start → callback. */
    async function firstFactor(name: string, provider: P) {
      const { cookie, bound } = bind(await start(provider));
      const id_token = await idp.mint({
        iss: ISS[provider],
        aud: AUD[provider],
        sub: `sub-${name}`,
        email: `${name}@example.com`,
        email_verified: true,
        nonce: await sha(bound.nonce),
      });
      return callback(provider, cookie, { id_token, state: bound.state });
    }
    const pendingOf = (res: Response) => cookieOf(res, '__Secure-ua_2fa');
    const options = (cookie?: string, headers?: Record<string, string>) => post('/auth/second-factor/options', {}, cookie, headers);
    const answer = (challengeId: string, passkey: string) =>
      post('/auth/second-factor/verify', {
        challenge_id: challengeId,
        response: {
          id: passkey,
          rawId: passkey,
          type: 'public-key',
          response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
          clientExtensionResults: {},
        },
      });
    const passkeyOk = () =>
      vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({
        verified: true,
        authenticationInfo: { newCounter: 1, credentialBackedUp: true, credentialDeviceType: 'multiDevice' },
      } as never);
    const count = async (sql: string, id: string) => (await d1.prepare(sql).bind(id).first<{ n: number }>())?.n;
    const sessions = (id: string) => count('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = ?', id);
    const signIns = (id: string) => count("SELECT count(*)::int AS n FROM audit_events WHERE actor_id = ? AND action = 'auth.login'", id);
    type Step = { secondFactor: { challengeId: string; options: { allowCredentials: { id: string }[] } } };

    it.each(['google', 'apple'] as const)('%s: no session until the passkey; then one session and one audit entry', async (provider) => {
      const name = `two-${provider}`;
      const { id } = await account(name, provider);
      const res = await firstFactor(name, provider);
      expect(res.status).toBe(303);
      // The page learns only that a step is waiting: nothing usable is in the URL.
      expect(res.headers.get('Location')).toBe(
        `/account/login?return=${encodeURIComponent('/account/authorize?client_id=unicou')}&second_factor=1`,
      );
      expect(cookieOf(res, '__Secure-ua_sid')).toBeUndefined();
      const raw = res.headers.getSetCookie().find((c) => c.startsWith('__Secure-ua_2fa=')) ?? '';
      for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/account/api/auth', 'Max-Age=300'])
        expect(raw).toContain(attribute);
      expect([await sessions(id), await signIns(id)]).toEqual([0, 0]);

      const picked = await options(pendingOf(res));
      expect(picked.status).toBe(200);
      expect(picked.headers.getSetCookie().find((c) => c.startsWith('__Secure-ua_2fa='))).toContain('Max-Age=0');
      const { secondFactor } = await picked.json<Step>();
      expect(secondFactor.options.allowCredentials).toEqual([expect.objectContaining({ id: `pk-${name}` })]);
      expect([await sessions(id), await signIns(id)]).toEqual([0, 0]);

      passkeyOk();
      const done = await answer(secondFactor.challengeId, `pk-${name}`);
      expect(done.status).toBe(200);
      expect(cookieOf(done, '__Secure-ua_sid')).toBeDefined();
      expect([await sessions(id), await signIns(id)]).toEqual([1, 1]);
      const row = await d1.prepare('SELECT amr FROM auth_sessions WHERE user_id = ?').bind(id).first<{ amr: string }>();
      expect(JSON.parse(row?.amr ?? '[]')).toEqual([provider, 'passkey']);
    });

    it('the waiting step belongs to one browser, is given out once, and is no challenge itself', async () => {
      const { id } = await account('two-once', 'google');
      const cookie = pendingOf(await firstFactor('two-once', 'google'));
      const refused = async (res: Response) => {
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: 'auth.errPasskeyChallenge' } });
      };
      await refused(await options()); // another browser
      await refused(await options('__Secure-ua_2fa=made-up'));
      expect((await options(cookie, { Origin: 'https://evil.example' })).status).toBe(403); // does not spend it
      expect((await options(cookie)).status).toBe(200);
      await refused(await options(cookie));

      passkeyOk();
      const again = pendingOf(await firstFactor('two-once', 'google')) ?? '';
      await refused(await answer(again.split('=')[1] ?? '', 'pk-two-once'));
      expect(await sessions(id)).toBe(0);
    });

    it('a sign-in or passkey challenge is not accepted as a waiting step', async () => {
      const { challengeId } = await (await post('/auth/passkey/options', {})).json<{ challengeId: string }>();
      expect((await options(`__Secure-ua_2fa=${challengeId}`)).status).toBe(400);
    });

    it('another account’s passkey, or a ban in between, does not finish it', async () => {
      const { id } = await account('two-ban', 'google');
      await account('two-other', 'google');
      const step = async () =>
        (await (await options(pendingOf(await firstFactor('two-ban', 'google')))).json<Step>()).secondFactor.challengeId;
      passkeyOk();
      expect((await answer(await step(), 'pk-two-other')).status).toBe(401);
      const challenge = await step();
      await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
      expect((await answer(challenge, 'pk-two-ban')).status).toBe(403);
      expect([await sessions(id), await signIns(id)]).toEqual([0, 0]);
      // A locked account does not get as far as a waiting step.
      const locked = await firstFactor('two-ban', 'google');
      expect(locked.headers.get('Location')).toContain('auth_error=');
      expect(pendingOf(locked)).toBeUndefined();
    });

    it('an account deleted in between has no step to answer', async () => {
      const { id } = await account('two-gone', 'google');
      const cookie = pendingOf(await firstFactor('two-gone', 'google'));
      await d1.prepare('UPDATE users SET deleted_at = 1 WHERE id = ?').bind(id).run();
      expect((await options(cookie)).status).toBe(400);
    });

    it('an e-mail match alone still links nothing and starts no second step', async () => {
      const { id } = await account('two-mail', 'google', false);
      const res = await firstFactor('two-mail', 'google');
      expect(res.headers.get('Location')).toContain('auth_error=auth.errSecondFactorRequired');
      expect(pendingOf(res)).toBeUndefined();
      expect(await count('SELECT count(*)::int AS n FROM user_identities WHERE user_id = ?', id)).toBe(0);
    });
  });
});
