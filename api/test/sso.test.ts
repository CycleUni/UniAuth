import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { webauthn } from '../src/services/passkeys';
import { importSchools } from '../src/services/schools';
import { unseal } from '../src/lib/seal';
import {
  API,
  books,
  call,
  login,
  captureEvents,
  pkce,
  post,
  production,
  putIdentity,
  putPasskey,
  putRole,
  registerRedirect,
  seedUser,
  signInProduct,
  stubIdp,
  stubTurnstile,
  acceptAll,
  captureMail,
  REDIRECT,
  type Idp,
} from './helpers';
import { d1 } from './pg';

const SCHOOL = 'TW-SSOU';
const config = {
  enabled: true,
  buttonLabel: 'SSO U',
  issuer: 'https://idp.school.test',
  authorizationEndpoint: 'https://idp.school.test/authorize',
  tokenEndpoint: 'https://idp.school.test/token',
  jwksUri: 'https://idp.school.test/jwks',
  clientId: 'uniauth-client',
  clientSecret: 'top-secret',
  claims: { subject: 'sub', email: 'email', name: 'name', student_no: 'student_id', affiliation: 'role' },
  emailDomains: ['ssou.edu.tw'],
};

const get = (path: string, cookie?: string) => app.request(`${API}${path}`, { headers: cookie ? { Cookie: cookie } : {} }, env);
const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0] ?? '';

let adminSession: string | undefined;
async function admin() {
  if (adminSession) return adminSession;
  const known = await d1.prepare("SELECT 1 AS x FROM users WHERE email = 'sso-admin@example.com'").first();
  if (!known) {
    const id = await seedUser({ email: 'sso-admin@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
  }
  adminSession = await login('sso-admin@example.com', 'right-password');
  return adminSession;
}

/** Run start → provider → callback for one person; returns the callback response. */
async function signInAt(
  idp: Idp,
  person: Record<string, unknown>,
  over: { binding?: boolean; state?: (s: string) => string; returnTo?: string } = {},
) {
  const start = await get(`/sso/start?school=${SCHOOL}&return_to=${encodeURIComponent(over.returnTo ?? '/account/me')}`);
  expect(start.status).toBe(302);
  const loc = new URL(start.headers.get('location') ?? '');
  const nonce = loc.searchParams.get('nonce');
  const state = loc.searchParams.get('state') ?? '';
  idp.school.token = {
    id_token: await idp.mint({ iss: 'https://idp.school.test', aud: 'uniauth-client', nonce, ...person }),
    access_token: 'at',
  };
  const binding = cookieOf(start, '__Secure-ua_sso');
  const cb = await get(
    `/sso/callback?code=abc&state=${over.state ? over.state(state) : state}`,
    over.binding === false ? undefined : binding,
  );
  return { cb, loc, state };
}

describe('school sign-in', () => {
  let idp: Idp;
  let adminCookie: string;
  beforeEach(async () => {
    stubTurnstile();
    // One administrator sets every test up: their minute's budget is not what is tested here.
    vi.spyOn(env.UNIAUTH_LIMIT_60_PER_MIN, 'limit').mockResolvedValue({ success: true });
    idp = await stubIdp();
    await importSchools(env, [{ name: 'SSO University', email_domain: 'ssou.edu.tw', region: 'TW', code: 'SSOU' }], true);
    adminCookie = await admin();
    const res = await call('PUT', `/admin/schools/${SCHOOL}/sso`, config, adminCookie);
    expect(res.status).toBe(200);
  });
  afterEach(() => vi.restoreAllMocks());

  it('is configured by an administrator, stores the secret sealed, and never returns it', async () => {
    const shown = await (
      await call('GET', `/admin/schools/${SCHOOL}/sso`, undefined, adminCookie)
    ).json<{ sso: Record<string, unknown> }>();
    expect(shown.sso).toMatchObject({ enabled: true, hasSecret: true, clientId: 'uniauth-client' });
    expect(JSON.stringify(shown)).not.toContain('top-secret');
    const row = await d1
      .prepare('SELECT client_secret_sealed FROM school_sso WHERE school_id = ?')
      .bind(SCHOOL)
      .first<{ client_secret_sealed: string }>();
    expect(row?.client_secret_sealed).not.toContain('top-secret');
    expect(await unseal(env, row?.client_secret_sealed ?? '')).toBe('top-secret');
    // leaving the secret out keeps it
    const noSecret: Partial<typeof config> = { ...config };
    delete noSecret.clientSecret;
    await call('PUT', `/admin/schools/${SCHOOL}/sso`, { ...noSecret, buttonLabel: 'Renamed' }, adminCookie);
    expect(await (await call('GET', `/admin/schools/${SCHOOL}/sso`, undefined, adminCookie)).json()).toMatchObject({
      sso: { hasSecret: true, buttonLabel: 'Renamed' },
    });

    const plain = await login(
      (await seedUser({ email: 'plain-sso@example.com', password: 'right-password' }), 'plain-sso@example.com'),
      'right-password',
    );
    expect((await call('PUT', `/admin/schools/${SCHOOL}/sso`, config, plain)).status).toBe(403);
    expect(
      (await call('PUT', `/admin/schools/${SCHOOL}/sso`, { ...config, tokenEndpoint: 'http://insecure.test/token' }, adminCookie)).status,
    ).toBe(400);
    expect((await call('PUT', '/admin/schools/TW-NOPE/sso', config, adminCookie)).status).toBe(404);
  });

  it('lists only schools whose sign-in is on', async () => {
    expect(await (await get('/sso/schools')).json()).toMatchObject({
      schools: [{ id: SCHOOL, buttonLabel: 'SSO U' }],
    });
    await call('PUT', `/admin/schools/${SCHOOL}/sso`, { ...config, enabled: false }, adminCookie);
    expect(await (await get('/sso/schools')).json()).toEqual({ schools: [] });
    const start = await get(`/sso/start?school=${SCHOOL}`);
    expect(start.headers.get('location')).toBe('/account/login?sso_error=auth.errSchoolSsoUnavailable');
  });

  it('sends the browser to the school with PKCE, state and nonce, bound by a cookie', async () => {
    const start = await get(`/sso/start?school=${SCHOOL}`);
    const loc = new URL(start.headers.get('location') ?? '');
    expect(loc.origin + loc.pathname).toBe('https://idp.school.test/authorize');
    expect(Object.fromEntries(loc.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'uniauth-client',
      redirect_uri: 'https://cycleuni.com/account/api/sso/callback',
      code_challenge_method: 'S256',
    });
    expect(loc.searchParams.get('state')).toBeTruthy();
    expect(cookieOf(start, '__Secure-ua_sso')).toContain('__Secure-ua_sso=');
  });

  it('creates an account, a UniAuth session that carries the school to the products, and lands on the page asked for', async () => {
    registerRedirect();
    const { cb } = await signInAt(idp, { sub: 'p-1', email: 'Stu@SSOU.edu.tw', name: 'Stu', student_id: 'B123', role: 'student' });
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('/account/me');
    const cookie = cookieOf(cb, '__Secure-ua_sid');
    expect(await (await call('GET', '/me', undefined, cookie)).json()).toMatchObject({
      email: 'stu@ssou.edu.tw',
      emailVerified: true,
      identities: [{ provider: 'sso', schoolId: SCHOOL }],
    });
    expect(idp.school.tokenRequests[0]?.get('client_secret')).toBe('top-secret');
    expect(idp.school.tokenRequests[0]?.get('code_verifier')).toBeTruthy();

    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const { verifier, challenge } = await pkce();
    const auth = await post(
      '/authorize',
      { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' },
      cookie,
    );
    const code = new URL((await auth.json<{ redirect: string }>()).redirect).searchParams.get('code') ?? '';
    const ex = await books().exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT });
    expect(ex).toMatchObject({
      ok: true,
      data: { ctx: { amr: ['sso'], schoolId: SCHOOL, schoolClaims: { affiliation: 'student' } } },
    });
    // The student number never reaches the product (docs/14 §3) ...
    expect(JSON.stringify(ex)).not.toContain('B123');
    expect((ex as { data: { ctx: { schoolClaims: object } } }).data.ctx.schoolClaims).toEqual({ affiliation: 'student' });
    // ... and UniAuth does not keep it in the session row either.
    // (auth_sessions has no student-number column at all: test/schema.test.ts checks the columns.)
    const stored = await d1.prepare('SELECT * FROM auth_sessions WHERE school_id = ?').bind(SCHOOL).all<Record<string, unknown>>();
    expect(stored.results.length).toBeGreaterThan(0);
    for (const r of stored.results) {
      expect(JSON.stringify(r)).not.toContain('B123');
      expect(r.affiliation).toBe('student');
    }
  });

  it('signs the same person into the same account next time, whatever e-mail the school now reports', async () => {
    const first = await signInAt(idp, { sub: 'p-2', email: 'again@ssou.edu.tw', name: 'Again' });
    const me1 = await (await call('GET', '/me', undefined, cookieOf(first.cb, '__Secure-ua_sid'))).json<{ id: string }>();
    const second = await signInAt(idp, { sub: 'p-2', email: 'renamed@ssou.edu.tw', name: 'Again' });
    expect((await (await call('GET', '/me', undefined, cookieOf(second.cb, '__Secure-ua_sid'))).json<{ id: string }>()).id).toBe(me1.id);
  });

  it('records which product the sign-in was for', async () => {
    const at = async (returnTo?: string) => {
      const { cb } = await signInAt(idp, { sub: 'p-for', email: 'for@ssou.edu.tw', name: 'For' }, returnTo ? { returnTo } : {});
      const { id } = await (await call('GET', '/me', undefined, cookieOf(cb, '__Secure-ua_sid'))).json<{ id: string }>();
      return signInProduct(id);
    };
    expect(await at()).toBeNull();
    expect(await at('/account/authorize?client_id=unicou&state=s')).toBe('unicou');
  });

  it('fills the family and given name of new accounts, and of older ones that lack them', async () => {
    const person = { sub: 'p-name', email: 'names@ssou.edu.tw', given_name: '小明', family_name: '王' };
    const me = async (cb: Response) => (await call('GET', '/me', undefined, cookieOf(cb, '__Secure-ua_sid'))).json();
    const names = { displayName: '王小明', givenName: '小明', familyName: '王' };
    expect(await me((await signInAt(idp, person)).cb)).toMatchObject(names);
    await d1.prepare("UPDATE users SET given_name = NULL, family_name = '自訂' WHERE email = 'names@ssou.edu.tw'").run();
    expect(await me((await signInAt(idp, person)).cb)).toMatchObject({ ...names, displayName: '自訂小明', familyName: '自訂' });
  });

  it('derives the shown name from the parts when the school also sends a whole name, and fills them when it links an account', async () => {
    const me = async (cb: Response) => (await call('GET', '/me', undefined, cookieOf(cb, '__Secure-ua_sid'))).json();
    const names = { displayName: '王小明', givenName: '小明', familyName: '王' };
    const person = { name: '小明 王', given_name: '小明', family_name: '王' };
    expect(await me((await signInAt(idp, { ...person, sub: 'p-whole', email: 'whole@ssou.edu.tw' })).cb)).toMatchObject(names);
    const id = await seedUser({ email: 'joined@ssou.edu.tw', password: 'right-password' });
    expect(await me((await signInAt(idp, { ...person, sub: 'p-join', email: 'joined@ssou.edu.tw' })).cb)).toMatchObject({ id, ...names });
  });

  it('links to an existing account with the same school address, and strips an unconfirmed look-alike password', async () => {
    const id = await seedUser({ email: 'squat@ssou.edu.tw', password: 'attacker-chosen', verified: false });
    const { cb } = await signInAt(idp, {
      sub: 'p-3',
      email: 'squat@ssou.edu.tw',
      name: 'Real Owner',
      given_name: 'Real',
      family_name: 'Owner',
    });
    expect(cookieOf(cb, '__Secure-ua_sid')).toContain('=');
    expect(await (await call('GET', '/me', undefined, cookieOf(cb, '__Secure-ua_sid'))).json()).toMatchObject({
      id,
      hasPassword: false,
      emailVerified: true,
      displayName: 'Real Owner',
      givenName: 'Real',
      familyName: 'Owner',
    });
    expect((await post('/auth/login', { email: 'squat@ssou.edu.tw', password: 'attacker-chosen', turnstile: 'ok' })).status).toBe(401);
  });

  it("tells the account's own address when a school sign-in is linked to it, and never links into an account that asks for a passkey", async () => {
    const mail = captureMail();
    const id = await seedUser({ email: 'linknote@ssou.edu.tw', password: 'right-password' });
    await d1.prepare("UPDATE users SET locale = 'zh-TW' WHERE id = ?").bind(id).run();
    const { cb } = await signInAt(idp, { sub: 'p-link', email: 'linknote@ssou.edu.tw', name: 'N' });
    expect(cookieOf(cb, '__Secure-ua_sid')).toContain('=');
    expect(mail.filter((m) => m.type === 'security_notice')).toMatchObject([
      { kind: 'identityLinked', to: 'linknote@ssou.edu.tw', lang: 'zh-TW', detail: SCHOOL, detailKey: 'schoolSignIn' },
    ]);

    mail.length = 0;
    const locked = await seedUser({ email: 'needspk@ssou.edu.tw', password: 'right-password' });
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(locked).run();
    const refused = await signInAt(idp, { sub: 'p-pk', email: 'needspk@ssou.edu.tw', name: 'N' });
    expect(refused.cb.headers.get('location')).toContain('sso_error=auth.errSecondFactorRequired');
    expect(cookieOf(refused.cb, '__Secure-ua_sid')).toBe('');
    expect((await d1.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?').bind(locked).first<{ n: number }>())?.n).toBe(
      0,
    );
    expect(mail).toEqual([]);
  });

  it('does not take over an account through an address outside the school’s own domains', async () => {
    await seedUser({ email: 'someone@gmail.com', password: 'right-password' });
    const { cb } = await signInAt(idp, { sub: 'p-4', email: 'someone@gmail.com', name: 'X' });
    expect(cb.headers.get('location')).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
    expect(cookieOf(cb, '__Secure-ua_sid')).toBe('');
  });

  it('makes no account for an address outside its domains that nobody checked; one the school verified waits for our own mail', async () => {
    const user = () =>
      d1.prepare("SELECT email_verified_at FROM users WHERE email = 'typed@gmail.com'").first<{ email_verified_at: number | null }>();
    const typed = { sub: 'p-typed', email: 'typed@gmail.com', name: 'X' };
    const { cb } = await signInAt(idp, typed);
    expect(cb.headers.get('location')).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
    expect(cookieOf(cb, '__Secure-ua_sid')).toBe('');
    expect(await user()).toBeNull();
    const checked = (await signInAt(idp, { ...typed, email_verified: true })).cb;
    expect(checked.headers.get('location')).toBe('/account/login?sso_error=auth.errEmailUnverified');
    expect(cookieOf(checked, '__Secure-ua_sid')).toBe('');
    expect(await user()).toEqual({ email_verified_at: null });
  });

  it('refuses a callback from another browser, a replayed state, a bad nonce, and a provider failure', async () => {
    const other = await signInAt(idp, { sub: 'p-5', email: 'p5@ssou.edu.tw' }, { binding: false });
    expect(other.cb.headers.get('location')).toContain('auth.errSchoolSsoFailed');
    expect(cookieOf(other.cb, '__Secure-ua_sid')).toBe('');

    const ok = await signInAt(idp, { sub: 'p-6', email: 'p6@ssou.edu.tw' });
    expect(cookieOf(ok.cb, '__Secure-ua_sid')).toContain('=');
    expect((await get(`/sso/callback?code=abc&state=${ok.state}`)).headers.get('location')).toContain('sso_error');

    const bad = await get(`/sso/start?school=${SCHOOL}`);
    const state = new URL(bad.headers.get('location') ?? '').searchParams.get('state');
    idp.school.token = {
      id_token: await idp.mint({
        iss: 'https://idp.school.test',
        aud: 'uniauth-client',
        nonce: 'wrong',
        sub: 'p-7',
        email: 'p7@ssou.edu.tw',
      }),
    };
    expect((await get(`/sso/callback?code=abc&state=${state}`, cookieOf(bad, '__Secure-ua_sso'))).headers.get('location')).toContain(
      'auth.errSchoolSsoFailed',
    );

    const down = await get(`/sso/start?school=${SCHOOL}`);
    idp.school.token = null;
    const st = new URL(down.headers.get('location') ?? '').searchParams.get('state');
    expect((await get(`/sso/callback?code=abc&state=${st}`, cookieOf(down, '__Secure-ua_sso'))).headers.get('location')).toContain(
      'sso_error',
    );
    expect((await get('/sso/callback?error=access_denied&state=x')).headers.get('location')).toContain('sso_error');
  });

  it('needs an e-mail claim, and finishes accounts that require a passkey on the sign-in page, school included', async () => {
    const none = await signInAt(idp, { sub: 'p-8' });
    expect(none.cb.headers.get('location')).toBe('/account/login?sso_error=auth.errSchoolSsoNoEmail');

    const first = await signInAt(idp, { sub: 'p-9', email: 'p9@ssou.edu.tw' });
    const id = (await (await call('GET', '/me', undefined, cookieOf(first.cb, '__Secure-ua_sid'))).json<{ id: string }>()).id;
    await d1
      .prepare(
        "INSERT INTO passkeys (id, user_id, public_key, device_type, name, rp_id, created_at) VALUES (?, ?, 'A', 'singleDevice', 'k', 'cycleuni.com', 1)",
      )
      .bind(`sso-${id}`, id)
      .run();
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    const again = await signInAt(idp, { sub: 'p-9', email: 'p9@ssou.edu.tw', role: 'student' });
    expect(again.cb.headers.get('location')).toBe(`/account/login?return=${encodeURIComponent('/account/me')}&second_factor=1`);
    expect(cookieOf(again.cb, '__Secure-ua_sid')).toBe('');

    const { secondFactor } = await (
      await post('/auth/second-factor/options', {}, cookieOf(again.cb, '__Secure-ua_2fa'))
    ).json<{ secondFactor: { challengeId: string } }>();
    vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 1, credentialBackedUp: true, credentialDeviceType: 'multiDevice' },
    } as never);
    const response = {
      id: `sso-${id}`,
      rawId: 'x',
      type: 'public-key',
      response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
      clientExtensionResults: {},
    };
    const done = await post('/auth/second-factor/verify', { challenge_id: secondFactor.challengeId, response });
    expect(cookieOf(done, '__Secure-ua_sid')).toContain('=');
    // The products read the school from the session: the second step must not lose it.
    const { results } = await d1
      .prepare('SELECT amr, school_id, affiliation FROM auth_sessions WHERE user_id = ? ORDER BY created_at')
      .bind(id)
      .all<{ amr: string; school_id: string; affiliation: string }>();
    expect(results).toHaveLength(2);
    expect(results.at(-1)).toMatchObject({ amr: '["sso","passkey"]', school_id: SCHOOL, affiliation: 'student' });
  });

  it('only lands inside the account pages', async () => {
    const start = await get(`/sso/start?school=${SCHOOL}&return_to=${encodeURIComponent('https://evil.test/x')}`);
    idp.school.token = {
      id_token: await idp.mint({
        iss: 'https://idp.school.test',
        aud: 'uniauth-client',
        nonce: new URL(start.headers.get('location') ?? '').searchParams.get('nonce'),
        sub: 'p-10',
        email: 'p10@ssou.edu.tw',
      }),
    };
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const cb = await get(`/sso/callback?code=abc&state=${state}`, cookieOf(start, '__Secure-ua_sso'));
    expect(cb.headers.get('location')).toBe('/account');
  });

  it('accepts userinfo as the source of the person when the school has no keys', async () => {
    await call(
      'PUT',
      `/admin/schools/${SCHOOL}/sso`,
      { ...config, issuer: null, jwksUri: null, userinfoEndpoint: 'https://idp.school.test/userinfo' },
      adminCookie,
    );
    const start = await get(`/sso/start?school=${SCHOOL}`);
    idp.school.token = { access_token: 'at' };
    idp.school.userinfo = { sub: 'u-1', email: 'ui@ssou.edu.tw', name: 'Via Userinfo', student_id: 'S9', role: 'staff' };
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const cb = await get(`/sso/callback?code=abc&state=${state}`, cookieOf(start, '__Secure-ua_sso'));
    expect(cookieOf(cb, '__Secure-ua_sid')).toContain('=');
  });

  // ── a school's sign-in stays inside the school ──

  const put = (over: Record<string, unknown>) => call('PUT', `/admin/schools/${SCHOOL}/sso`, { ...config, ...over }, adminCookie);
  const refusedFields = async (res: Response) => {
    expect(res.status).toBe(400);
    const { error } = await res.json<{ error: { code: string; fields: Record<string, string> } }>();
    expect(error.code).toBe('common.errValidation');
    return Object.keys(error.fields);
  };
  const storedDomains = (domains: string[]) =>
    d1.prepare('UPDATE school_sso SET email_domains_json = ? WHERE school_id = ?').bind(JSON.stringify(domains), SCHOOL).run();
  const FAILED = '/account/login?sso_error=auth.errSchoolSsoFailed';

  it('saves only email domains that are the school’s own, or under one of them', async () => {
    for (const foreign of ['gmail.com', 'evilssou.edu.tw', 'edu.tw']) {
      expect(await refusedFields(await put({ emailDomains: ['ssou.edu.tw', foreign] }))).toEqual(['emailDomains']);
    }
    expect((await put({ emailDomains: ['ssou.edu.tw', 'cs.ssou.edu.tw'] })).status).toBe(200);
  });

  it('does not link through a foreign domain that was stored before the rule', async () => {
    await storedDomains(['ssou.edu.tw', 'oldrule.example']);
    await seedUser({ email: 'victim@oldrule.example', password: 'right-password' });
    const { cb } = await signInAt(idp, { sub: 'p-old', email: 'victim@oldrule.example' });
    expect(cb.headers.get('location')).toBe(FAILED);
    expect(cookieOf(cb, '__Secure-ua_sid')).toBe('');
  });

  it('stops linking when the school loses a domain, but keeps the people already linked', async () => {
    await importSchools(
      env,
      [{ name: 'SSO University', email_domain: 'ssou.edu.tw', email_domains: ['ssou-gone.edu.tw'], region: 'TW', code: 'SSOU' }],
      true,
    );
    expect((await put({ emailDomains: ['ssou.edu.tw', 'ssou-gone.edu.tw'] })).status).toBe(200);
    const linked = { sub: 'p-kept', email: 'kept@ssou-gone.edu.tw' };
    expect(cookieOf((await signInAt(idp, linked)).cb, '__Secure-ua_sid')).toContain('=');
    await d1.prepare("DELETE FROM school_domains WHERE domain = 'ssou-gone.edu.tw'").run();

    await seedUser({ email: 'later@ssou-gone.edu.tw', password: 'right-password' });
    const { cb } = await signInAt(idp, { sub: 'p-later', email: 'later@ssou-gone.edu.tw' });
    expect(cb.headers.get('location')).toBe(FAILED);
    expect(cookieOf((await signInAt(idp, linked)).cb, '__Secure-ua_sid')).toContain('=');
  });

  it('asks for the client secret again when the token endpoint moves to another origin', async () => {
    const keep = (tokenEndpoint: string) => put({ tokenEndpoint, clientSecret: undefined });
    expect(await refusedFields(await keep('https://evil.test/token'))).toEqual(['clientSecret']);
    // another port is another origin, and no endpoint may name one at all
    expect(await refusedFields(await put({ tokenEndpoint: 'https://idp.school.test:8443/token' }))).toEqual(['tokenEndpoint']);
    expect((await keep('https://idp.school.test/oauth2/token')).status).toBe(200);
    expect((await put({ tokenEndpoint: 'https://other.test/token', clientSecret: 'new-secret' })).status).toBe(200);
    expect((await put({ clientSecret: null })).status).toBe(200);
    // nothing stored: the endpoint may move freely
    expect((await keep('https://third.test/token')).status).toBe(200);
  });

  /** `url` answers with a redirect; a caller that follows it gets the good answer, and the target is recorded. */
  function redirectAt(url: string) {
    const real = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    const followed: string[] = [];
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (input !== url) return real(input, init);
      if (init?.redirect === 'manual')
        return Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/x' } }));
      followed.push('https://elsewhere.test/x');
      return real(input, init);
    });
    return followed;
  }
  /** `url` answers as before, padded to more than 256 KB. */
  function oversizeAt(url: string) {
    const real = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const res = await real(input, init);
      return input === url ? Response.json({ ...(await res.json<object>()), pad: 'x'.repeat(256 * 1024) }) : res;
    });
  }
  const useUserinfo = async (sub: string) => {
    expect((await put({ userinfoEndpoint: 'https://idp.school.test/userinfo' })).status).toBe(200);
    idp.school.userinfo = { sub, email: `${sub}@ssou.edu.tw` };
  };

  for (const endpoint of ['token', 'userinfo', 'jwks']) {
    const url = `https://idp.school.test/${endpoint}`;
    it(`does not follow a redirect from the school's ${endpoint} endpoint`, async () => {
      const sub = `redirect-${endpoint}`;
      await useUserinfo(sub);
      const followed = redirectAt(url);
      const { cb } = await signInAt(idp, { sub, email: `${sub}@ssou.edu.tw` });
      expect(cb.headers.get('location')).toBe(FAILED);
      expect(followed).toEqual([]);
    });

    it(`refuses an answer over 256 KB from the school's ${endpoint} endpoint`, async () => {
      const sub = `big-${endpoint}`;
      await useUserinfo(sub);
      oversizeAt(url);
      const { cb } = await signInAt(idp, { sub, email: `${sub}@ssou.edu.tw` });
      expect(cb.headers.get('location')).toBe(FAILED);
    });
  }

  it('tells the sign-in page which mailbox domains find each school: approved ones the school still owns', async () => {
    const domains = async () => (await (await get('/sso/schools')).json<{ schools: { domains: string[] }[] }>()).schools[0]?.domains;
    expect(await domains()).toEqual(['ssou.edu.tw']);
    await d1
      .prepare('UPDATE school_sso SET email_domains_json = ? WHERE school_id = ?')
      .bind(JSON.stringify(['ssou.edu.tw', 'cs.ssou.edu.tw', 'lost.example']), SCHOOL)
      .run();
    expect(await domains()).toEqual(['ssou.edu.tw', 'cs.ssou.edu.tw']);
  });

  it('clears the cached list when a school sign-in is saved, switched off or deleted, and when domains change', async () => {
    const on = { ...env, EDGE_CACHE: '1' };
    const list = async () => {
      const res = await app.request(`${API}/sso/schools`, {}, on);
      return [res.headers.get('X-Edge-Cache'), (await res.json<{ schools: { domains: string[] }[] }>()).schools.map((s) => s.domains)];
    };
    const save = (body: unknown, method = 'PUT') =>
      app.request(
        `${API}/admin/schools/${SCHOOL}/sso`,
        { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Cookie: adminCookie } },
        on,
      );
    await app.request(`${API}/sso/schools`, {}, on);
    expect((await list())[0]).toBe('hit');
    expect((await save({ ...config, emailDomains: ['cs.ssou.edu.tw'] })).status).toBe(200);
    expect(await list()).toEqual(['miss', [['cs.ssou.edu.tw']]]);
    expect((await save({ ...config, enabled: false })).status).toBe(200);
    expect(await list()).toEqual(['miss', []]);
    expect((await save(config)).status).toBe(200);
    expect(await list()).toEqual(['miss', [['ssou.edu.tw']]]);
    const owns = (extra: string[]) =>
      importSchools(on, [{ name: 'SSO University', email_domain: 'ssou.edu.tw', email_domains: extra, region: 'TW', code: 'SSOU' }], true);
    await owns(['ssou-two.edu.tw']);
    expect((await save({ ...config, emailDomains: ['ssou-two.edu.tw'] })).status).toBe(200);
    expect(await list()).toEqual(['miss', [['ssou-two.edu.tw']]]);
    await owns([]);
    expect(await list()).toEqual(['miss', [[]]]);
    expect((await save(undefined, 'DELETE')).status).toBeLessThan(300);
    expect(await list()).toEqual(['miss', []]);
  });

  it('starts from the pages by POST, with the typed address as a hint only when it is the school’s own', async () => {
    const start = async (hint?: string) => {
      const res = await post('/sso/start', { school: SCHOOL, return_to: '/account/me', lang: 'en', ...(hint ? { hint } : {}) });
      expect(res.status).toBe(200);
      return { res, location: new URL((await res.json<{ location: string }>()).location) };
    };
    const own = await start(' Post@SSOU.edu.tw ');
    expect(own.location.searchParams.get('login_hint')).toBe('post@ssou.edu.tw');
    for (const hint of [undefined, 'stu@gmail.com', 'stu@cs.ssou.edu.tw', 'ssou.edu.tw', '@ssou.edu.tw'])
      expect((await start(hint)).location.searchParams.get('login_hint')).toBeNull();

    const state = own.location.searchParams.get('state');
    const nonce = own.location.searchParams.get('nonce');
    idp.school.token = {
      id_token: await idp.mint({ iss: 'https://idp.school.test', aud: 'uniauth-client', nonce, sub: 'p-post', email: 'post@ssou.edu.tw' }),
    };
    const cb = await get(`/sso/callback?code=abc&state=${state}`, cookieOf(own.res, '__Secure-ua_sso'));
    expect(cb.headers.get('location')).toBe('/account/me');

    await call('PUT', `/admin/schools/${SCHOOL}/sso`, { ...config, scopes: 'profile email' }, adminCookie);
    expect((await start('stu@ssou.edu.tw')).location.searchParams.get('login_hint')).toBeNull();
    const foreign = await post('/sso/start', { school: SCHOOL }, undefined, { Origin: 'https://evil.test' });
    expect(foreign.status).toBe(403);
    expect(await (await post('/sso/start', { school: 'TW-NOPE' })).json()).toMatchObject({
      error: { code: 'auth.errSchoolSsoUnavailable' },
    });
  });

  describe('linking from the account page', () => {
    const answer = (code: string) => `/account?link=${encodeURIComponent(`sso:${code}`)}`;
    const person = (email: string, password = 'right-password') => seedUser({ email, password });
    const count = async (sql: string, ...values: string[]) =>
      (
        await d1
          .prepare(sql)
          .bind(...values)
          .first<{ n: number }>()
      )?.n ?? -1;
    const rows = (id: string) => count("SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ? AND provider = 'sso'", id);
    const startLink = (cookie: string | undefined, on = env) =>
      app.request(
        `${API}/me/identities/sso`,
        {
          method: 'POST',
          body: JSON.stringify({ school: SCHOOL, lang: 'en' }),
          headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        },
        on,
      );
    /** A started link; `finish` is the school's answer arriving in a browser. */
    async function link(cookie: string, on = env) {
      const res = await startLink(cookie, on);
      expect(res.status).toBe(200);
      const loc = new URL((await res.json<{ location: string }>()).location);
      const binding = cookieOf(res, '__Secure-ua_sso');
      const state = loc.searchParams.get('state') ?? '';
      expect(loc.searchParams.get('prompt')).toBe('login'); // never whoever this computer was last signed in as at the school
      const finish = async (claims: Record<string, unknown>, over: { sid?: string | null; binding?: string; query?: string } = {}) => {
        const nonce = loc.searchParams.get('nonce');
        idp.school.token = {
          id_token: await idp.mint({ iss: 'https://idp.school.test', aud: 'uniauth-client', nonce, ...claims }),
          access_token: 'at',
        };
        const cookies = [over.sid === null ? '' : (over.sid ?? cookie), over.binding ?? binding].filter(Boolean).join('; ');
        const cb = await app.request(
          `${API}/sso/callback?${over.query ?? 'code=abc'}&state=${state}`,
          { headers: { Cookie: cookies } },
          on,
        );
        return { cb, location: cb.headers.get('location') };
      };
      return { finish, state };
    }

    it('needs a session, a recent sign-in, a confirmed address, a school that is on and no school account yet', async () => {
      expect((await startLink(undefined)).status).toBe(401);
      const id = await person('start-link@example.com');
      const cookie = await login('start-link@example.com', 'right-password');
      const code = async () => (await (await startLink(cookie)).json<{ error: { code: string } }>()).error.code;
      await d1.prepare('UPDATE auth_sessions SET auth_time = 1 WHERE user_id = ?').bind(id).run();
      expect(await code()).toBe('auth.errRecentSignInRequired');
      await d1.prepare('UPDATE auth_sessions SET auth_time = ? WHERE user_id = ?').bind(Date.now(), id).run();
      await d1.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?').bind(id).run();
      expect(await code()).toBe('auth.errEmailUnverified');
      await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
      await call('PUT', `/admin/schools/${SCHOOL}/sso`, { ...config, enabled: false }, adminCookie);
      expect(await code()).toBe('auth.errSchoolSsoUnavailable');
      await putIdentity(id, 'sso');
      expect(await code()).toBe('common.errConflict');
    });

    it('links a school account with another address, tells the owner, and that school account signs in here afterwards', async () => {
      const mail = captureMail();
      const id = await person('own-link@gmail.com');
      const cookie = await login('own-link@gmail.com', 'right-password');
      const sessions = () => count('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', id);
      const users = () => count('SELECT COUNT(*) AS n FROM users');
      const before = [await sessions(), await users()];

      const { cb, location } = await (await link(cookie)).finish({ sub: 'l-1', email: 'someone@elsewhere.example' });
      expect(location).toBe(answer('linked'));
      expect(cookieOf(cb, '__Secure-ua_sid')).toBe('');
      expect([await sessions(), await users()]).toEqual(before);
      expect(
        await d1.prepare('SELECT school_id, email, email_verified FROM user_identities WHERE user_id = ?').bind(id).first(),
      ).toMatchObject({ school_id: SCHOOL, email: 'someone@elsewhere.example', email_verified: 0 });
      expect(mail.filter((m) => m.type === 'security_notice')).toMatchObject([
        { kind: 'identityLinked', to: 'own-link@gmail.com', detail: SCHOOL, detailKey: 'schoolSignIn' },
      ]);
      const logged = await d1
        .prepare("SELECT detail_json FROM audit_events WHERE actor_id = ? AND action = 'identity.link'")
        .bind(id)
        .first<{ detail_json: string }>();
      expect(JSON.parse(logged?.detail_json ?? '')).toEqual({ provider: 'sso', schoolId: SCHOOL });

      const later = await signInAt(idp, { sub: 'l-1', email: 'someone@elsewhere.example' });
      const me = await call('GET', '/me', undefined, cookieOf(later.cb, '__Secure-ua_sid'));
      expect((await me.json<{ id: string }>()).id).toBe(id);
    });

    it('answers only the browser and the person that started it, once, and never signs in or makes an account', async () => {
      const id = await person('bound-link@example.com');
      const cookie = await login('bound-link@example.com', 'right-password');
      await person('bystander@example.com');
      const other = await login('bystander@example.com', 'right-password');
      const users = () => count('SELECT COUNT(*) AS n FROM users');
      const before = await users();
      const claims = { sub: 'l-2', email: 'bound@ssou.edu.tw' };
      for (const sid of [null, other]) {
        const { cb, location } = await (await link(cookie)).finish(claims, { sid });
        expect(location).toBe(answer('auth.errSchoolSsoFailed'));
        expect(cookieOf(cb, '__Secure-ua_sid')).toBe('');
      }
      const wrong = await (await link(cookie)).finish(claims, { binding: '__Secure-ua_sso=other' });
      expect(wrong.location).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
      const cancelled = await (await link(cookie)).finish(claims, { query: 'error=access_denied' });
      expect(cancelled.location).toBe(answer('cancelled'));
      expect(await rows(id)).toBe(0);

      const once = await link(cookie);
      expect((await once.finish(claims)).location).toBe(answer('linked'));
      expect((await once.finish(claims)).location).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
      expect(await users()).toBe(before);
    });

    it('refuses another account’s school identity and a second one, and writes the same one once', async () => {
      const mail = captureMail();
      const holder = await signInAt(idp, { sub: 'l-taken', email: 'holder@ssou.edu.tw' });
      expect(cookieOf(holder.cb, '__Secure-ua_sid')).toContain('=');
      const id = await person('twice-link@example.com');
      const cookie = await login('twice-link@example.com', 'right-password');
      const taken = await (await link(cookie)).finish({ sub: 'l-taken', email: 'holder@ssou.edu.tw' });
      // Theirs and just proven: the merge is offered, its token kept in a cookie of this browser, not in the address.
      expect(taken.location).toBe(answer('merge'));
      const held = taken.cb.headers.getSetCookie().find((c) => c.startsWith('__Secure-ua_merge=')) ?? '';
      expect(held).toContain('Path=/account/api/me/merge');
      expect(held).toContain('HttpOnly');
      expect(held).toContain('SameSite=Strict');
      expect(taken.location).not.toContain(held.split(/[=;]/)[1]);

      const [first, again, another] = [await link(cookie), await link(cookie), await link(cookie)];
      const claims = { sub: 'l-3', email: 'twice@ssou.edu.tw' };
      expect((await first.finish(claims)).location).toBe(answer('linked'));
      expect((await again.finish(claims)).location).toBe(answer('linked'));
      expect((await another.finish({ sub: 'l-4', email: 'twice@ssou.edu.tw' })).location).toBe(answer('common.errConflict'));
      expect(await rows(id)).toBe(1);
      expect(mail.filter((m) => m.type === 'security_notice')).toHaveLength(1);
    });

    it('folds the other account in with the token the callback left in this browser', async () => {
      captureMail();
      const holder = await signInAt(idp, { sub: 'l-merge', email: 'merge-holder@ssou.edu.tw' });
      expect(cookieOf(holder.cb, '__Secure-ua_sid')).toContain('=');
      const id = await person('merge-keeper@example.com');
      const cookie = await login('merge-keeper@example.com', 'right-password');
      const taken = await (await link(cookie)).finish({ sub: 'l-merge', email: 'merge-holder@ssou.edu.tw' });
      const held = cookieOf(taken.cb, '__Secure-ua_merge');
      // No token at all, and one that came without a session of the account that asked, merge nothing.
      expect((await call('POST', '/me/merge', {}, cookie)).status).toBe(400);
      expect((await call('POST', '/me/merge', {}, `${cookieOf(holder.cb, '__Secure-ua_sid')}; ${held}`)).status).toBe(400);
      const merged = await call('POST', '/me/merge', {}, `${cookie}; ${held}`);
      expect(merged.status).toBe(200);
      expect(merged.headers.getSetCookie().join()).toContain('__Secure-ua_merge=;');
      expect(await rows(id)).toBe(1);
    });

    it('settles two answers that arrive together', async () => {
      // Userinfo only: both flows get the same answer, with no nonce to tell them apart.
      const userinfo = 'https://idp.school.test/userinfo';
      await call(
        'PUT',
        `/admin/schools/${SCHOOL}/sso`,
        { ...config, jwksUri: null, issuer: null, userinfoEndpoint: userinfo },
        adminCookie,
      );
      const a = await person('race-a@example.com');
      const b = await person('race-b@example.com');
      const cookieA = await login('race-a@example.com', 'right-password');
      const cookieB = await login('race-b@example.com', 'right-password');
      const flows = [await link(cookieA), await link(cookieA)];
      idp.school.userinfo = { sub: 'l-race', email: 'race@ssou.edu.tw' };
      const same = await Promise.all(flows.map((f) => f.finish({})));
      expect(same.map((r) => r.location)).toEqual([answer('linked'), answer('linked')]);
      expect(await rows(a)).toBe(1);

      await d1.prepare('DELETE FROM user_identities WHERE user_id = ?').bind(a).run();
      const two = [await link(cookieA), await link(cookieB)];
      const both = await Promise.all(two.map((f) => f.finish({})));
      expect(both.map((r) => r.location).sort()).toEqual([answer('auth.errIdentityTaken'), answer('linked')].sort());
      expect((await rows(a)) + (await rows(b))).toBe(1);
    });

    it('still asks for the passkey of an account that requires one', async () => {
      const id = await person('pk-own-link@example.com');
      const cookie = await login('pk-own-link@example.com', 'right-password');
      await putPasskey(id);
      await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
      const claims = { sub: 'l-pk', email: 'pk@ssou.edu.tw' };
      expect((await (await link(cookie)).finish(claims)).location).toBe(answer('linked'));
      const later = await signInAt(idp, claims);
      expect(later.cb.headers.get('location')).toContain('second_factor=1');
      expect(cookieOf(later.cb, '__Secure-ua_sid')).toBe('');
    });

    it('wakes a staff role in production and ends the sessions a password alone opened', async () => {
      const id = await person('staff-link@example.com');
      await d1
        .prepare("INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unibooks', 1, 1)")
        .bind(id)
        .run();
      await putRole(id, 'support');
      const cookie = await login('staff-link@example.com', 'right-password');
      const versions = () =>
        d1
          .prepare('SELECT token_version, standing_version FROM users WHERE id = ?')
          .bind(id)
          .first<{ token_version: number; standing_version: number }>();
      const before = await versions();
      const events = captureEvents();
      const started = await link(cookie, production());
      expect((await started.finish({ sub: 'l-staff', email: 'staff@ssou.edu.tw' })).location).toBe(answer('linked'));
      const after = await versions();
      expect(after?.token_version).toBe((before?.token_version ?? 0) + 1);
      expect(after?.standing_version).toBeGreaterThan(before?.standing_version ?? 0);
      expect(events.all.length).toBeGreaterThan(0);
    });

    it('links nothing to an account deactivated on the way', async () => {
      const id = await person('off-link@example.com');
      const cookie = await login('off-link@example.com', 'right-password');
      const started = await link(cookie);
      await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
      expect((await started.finish({ sub: 'l-off', email: 'off@ssou.edu.tw' })).location).toBe(answer('auth.errSchoolSsoFailed'));
      expect(await rows(id)).toBe(0);
    });
  });
});
