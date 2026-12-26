import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { acceptAll, cou, pkce, post, registerRedirect, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const HOME = 'https://unicou.app';
const BACK = `${HOME}/login`;
let EMAIL = '';
const PASSWORD = 'right-password';
const DEST = { 'Sec-Fetch-Dest': 'webidentity' };

/** Every cookie a response set, by name; the value as the browser would send it back, the attributes next to it. */
const cookiesOf = (res: Response) =>
  Object.fromEntries(
    res.headers.getSetCookie().map((c) => {
      const pair = c.split(';')[0] ?? '';
      return [pair.split('=')[0] ?? '', { pair, attributes: c.slice(pair.length) }];
    }),
  );
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers }, env);
const signIn = async () => {
  const res = await post('/auth/login', { email: EMAIL, password: PASSWORD, turnstile: 'ok' });
  const cookies = cookiesOf(res);
  return { res, session: cookies['__Secure-ua_sid']?.pair ?? '', fedcm: cookies['__Secure-ua_fedcm']?.pair ?? '', cookies };
};
const assert = (cookie: string, over: Record<string, string>, headers: Record<string, string> = {}) => {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries({ client_id: 'unicou', disclosure_text_shown: 'false', ...over })) form.set(k, v);
  return app.request(
    '/account/api/fedcm/assertion',
    { method: 'POST', body: form, headers: { Cookie: cookie, Origin: HOME, 'Sec-Fetch-Site': 'cross-site', ...DEST, ...headers } },
    env,
  );
};

describe('FedCM identity provider', () => {
  let id: string;
  beforeEach(async () => {
    stubTurnstile();
    registerRedirect('unicou', BACK);
    EMAIL = `fedcm-${crypto.randomUUID()}@example.com`;
    id = await seedUser({ email: EMAIL, password: PASSWORD });
  });
  afterEach(() => vi.restoreAllMocks());

  it('publishes one config file, whose endpoints agree with the well-known document', async () => {
    const known = await get('/.well-known/web-identity');
    expect(known.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');
    const wk = await known.json<{ provider_urls: string[]; accounts_endpoint: string; login_url: string }>();
    expect(wk.provider_urls).toEqual([`${env.SITE_ORIGIN}/account/api/fedcm/config.json`]);
    const config = await (await get('/account/api/fedcm/config.json')).json<{ accounts_endpoint: string; login_url: string }>();
    expect(`${env.SITE_ORIGIN}${config.accounts_endpoint}`).toBe(wk.accounts_endpoint);
    expect(`${env.SITE_ORIGIN}${config.login_url}`).toBe(wk.login_url);
  });

  it('gives a sign-in a second, cross-site cookie for these routes only, and takes both away at sign-out', async () => {
    const s = await signIn();
    expect(s.res.headers.get('Set-Login')).toBe('logged-in');
    expect(s.cookies['__Secure-ua_sid']?.attributes).toMatch(/Path=\/account;.*SameSite=Lax/);
    expect(s.cookies['__Secure-ua_fedcm']?.attributes).toMatch(/Path=\/account\/api\/fedcm;.*HttpOnly;.*Secure;.*SameSite=None/);
    // The cross-site cookie opens nothing else.
    expect((await get('/account/api/me', { Cookie: s.fedcm })).status).toBe(401);

    // A session from before this existed gets it on the next look at the account.
    const me = await get('/account/api/me', { Cookie: s.session });
    expect(cookiesOf(me)['__Secure-ua_fedcm']?.pair).toBe(s.fedcm);

    const out = await post('/auth/logout', {}, s.session);
    expect(out.headers.get('Set-Login')).toBe('logged-out');
    expect(cookiesOf(out)['__Secure-ua_fedcm']?.attributes).toContain('Max-Age=0');
    expect((await get('/account/api/fedcm/accounts', { Cookie: s.fedcm, ...DEST })).status).toBe(401);
  });

  it('a sign-in to a product with a session the browser was never told about announces it', async () => {
    const { session, fedcm } = await signIn();
    await acceptAll(session, ['cycleuni', 'unicou']);
    const { challenge } = await pkce();
    const res = await post(
      '/authorize',
      { client_id: 'unicou', redirect_uri: BACK, state: 's', code_challenge: challenge, code_challenge_method: 'S256' },
      session,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Login')).toBe('logged-in');
    expect(cookiesOf(res)['__Secure-ua_fedcm']?.pair).toBe(fedcm);
  });

  it('names the signed-in account to the browser, and to nobody else', async () => {
    const { fedcm } = await signIn();
    const picture = 'https://lh3.googleusercontent.com/a/me';
    await d1.prepare('UPDATE users SET avatar_url = ?, show_avatar = 0 WHERE id = ?').bind(picture, id).run(); // for the person alone
    expect((await get('/account/api/fedcm/accounts', { Cookie: fedcm })).status).toBe(403);
    expect((await get('/account/api/fedcm/accounts', DEST)).status).toBe(401);
    const res = await get('/account/api/fedcm/accounts', { Cookie: fedcm, ...DEST });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(await res.json()).toMatchObject({ accounts: [{ id, email: EMAIL, picture, approved_clients: [] }] });
  });

  it('answers the chosen account with a code only the asking product can redeem', async () => {
    const { session, fedcm } = await signIn();
    await acceptAll(session, ['cycleuni', 'unicou']);
    const { verifier, challenge } = await pkce();
    const params = JSON.stringify({ redirect_uri: BACK, code_challenge: challenge });
    const res = await assert(fedcm, { account_id: id, params });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(HOME);
    expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    const { token } = await res.json<{ token: string }>();
    expect(await cou().exchangeCode({ code: token, codeVerifier: verifier, redirectUri: BACK })).toMatchObject({
      ok: true,
      data: { user: { id } },
    });
    // From now on the product is one the person uses.
    const again = await get('/account/api/fedcm/accounts', { Cookie: fedcm, ...DEST });
    expect(await again.json()).toMatchObject({ accounts: [{ approved_clients: ['unicou'] }] });
  });

  it('sends a person with terms to accept to the consent page instead of refusing', async () => {
    const { fedcm } = await signIn();
    const { challenge } = await pkce();
    const res = await assert(fedcm, { account_id: id, params: JSON.stringify({ redirect_uri: BACK, code_challenge: challenge }) });
    const url = new URL((await res.json<{ continue_on: string }>()).continue_on);
    expect(url.origin + url.pathname).toBe(`${env.SITE_ORIGIN}/account/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: 'unicou', code_challenge: challenge, fedcm: '1' });
  });

  it('refuses another origin, another account, a page request and a broken one', async () => {
    const { session, fedcm } = await signIn();
    await acceptAll(session, ['cycleuni', 'unicou']);
    const { challenge } = await pkce();
    const params = JSON.stringify({ redirect_uri: BACK, code_challenge: challenge });
    const ok = { account_id: id, params };
    const evil = await assert(fedcm, ok, { Origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect((await assert(fedcm, ok, { 'Sec-Fetch-Dest': 'empty' })).status).toBe(403);
    expect((await assert(fedcm, { ...ok, account_id: 'someone-else' })).status).toBe(401);
    expect((await assert('', ok)).status).toBe(401);
    expect((await assert(fedcm, { ...ok, client_id: 'nope' })).status).toBe(403);
    expect((await assert(fedcm, { account_id: id })).status).toBe(400);
    const other = JSON.stringify({ redirect_uri: 'https://evil.example/login', code_challenge: challenge });
    expect((await assert(fedcm, { account_id: id, params: other })).status).toBe(400);
  });
});
