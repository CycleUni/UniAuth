import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API, APPLE_ISS, GOOGLE_ISS, stubIdp, stubTurnstile, type Idp } from './helpers';
import { app } from '../src/app';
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
});
