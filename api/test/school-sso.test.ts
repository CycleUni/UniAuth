import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { isSafeEndpoint } from '../src/lib/oidc';
import { seal, unseal } from '../src/lib/seal';
import { cleanup } from '../src/services/invites';
import { importSchools } from '../src/services/schools';
import { resealSchoolSecrets } from '../src/services/sso';
import type { MailMessage } from '../src/mail/types';
import { API, call, captureMail, linkParams, login, post, putRole, seedUser, stubIdp, stubTurnstile, type Idp } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
const A = 'TW-SSOA';
const B = 'TW-SSOB';
const IDP = 'https://idp.school.test';
const live = {
  enabled: true,
  buttonLabel: 'School A',
  issuer: IDP,
  authorizationEndpoint: `${IDP}/authorize`,
  tokenEndpoint: `${IDP}/token`,
  userinfoEndpoint: null as string | null,
  jwksUri: `${IDP}/jwks` as string | null,
  clientId: 'uniauth-client',
  clientSecret: 'live-secret' as string | null | undefined,
  scopes: 'openid email profile',
  claims: { subject: 'sub', email: 'email', name: 'name', given_name: 'given_name', family_name: 'family_name' },
  emailDomains: ['ssoa.edu.tw'],
};
/** The form sent again without the secret, which is never read back. */
const form: Omit<typeof live, 'clientSecret'> & { clientSecret?: string | null } = { ...live };
delete form.clientSecret;

interface View {
  sso: (Record<string, unknown> & { enabled: boolean }) | null;
  draft: (Record<string, unknown> & { version: number; hasSecret: boolean; createdBy: { id: string; name: string } }) | null;
  canApprove: boolean;
}

let n = 0;
async function person(label: string, ...grants: [string, string, string][]) {
  const email = `sso-${label}${++n}@example.com`;
  const id = await seedUser({ email, password: PW });
  for (const [role, type, value] of grants) await putRole(id, role, type, value);
  return { id, email, cookie: await login(email, PW) };
}

let root: { id: string; cookie: string };
let owner: { id: string; cookie: string };
let idp: Idp;
let mails: MailMessage[];

const get = (path: string, cookie?: string) => app.request(`${API}${path}`, { headers: cookie ? { Cookie: cookie } : {} }, env);
const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0] ?? '';
const view = async (cookie: string, school = A) => {
  const res = await call('GET', `/admin/schools/${school}/sso`, undefined, cookie);
  expect(res.status).toBe(200);
  return res.json<View>();
};
const put = (cookie: string, body: object, school = A) => call('PUT', `/admin/schools/${school}/sso`, body, cookie);
const saved = async (cookie: string, body: object, school = A) => {
  const res = await put(cookie, body, school);
  expect(res.status).toBe(200);
  return res.json<View>();
};
const errorOf = async (res: Response) => (await res.json<{ error: { code: string; fields?: Record<string, string> } }>()).error;
const approve = (cookie: string, version: number, school = A) =>
  call('POST', `/admin/schools/${school}/sso/draft/approve`, { version }, cookie);
const actions = async (school = A) =>
  (
    await d1.prepare('SELECT action, detail_json FROM audit_events WHERE school_id = ? ORDER BY at, id').bind(school).all<{
      action: string;
      detail_json: string | null;
    }>()
  ).results;
const userOf = (email: string) => d1.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<Record<string, unknown>>();
const identities = async (userId: unknown) =>
  (
    await d1
      .prepare('SELECT provider, subject, email_verified FROM user_identities WHERE user_id = ?')
      .bind(userId as string)
      .all()
  ).results;

const idToken = (nonce: string | null, claims: Record<string, unknown>) => idp.mint({ iss: IDP, aud: 'uniauth-client', nonce, ...claims });

/** The school's sign-in, from /sso/start through the provider and back. */
async function signIn(claims: Record<string, unknown>, school = A) {
  const start = await get(`/sso/start?school=${school}&return_to=%2Faccount%2Fme`);
  const loc = new URL(start.headers.get('location') ?? '');
  idp.school.token = { id_token: await idToken(loc.searchParams.get('nonce'), claims), access_token: 'at' };
  const cb = await get(`/sso/callback?code=abc&state=${loc.searchParams.get('state')}`, cookieOf(start, '__Secure-ua_sso'));
  return { cb, loc, location: cb.headers.get('location') ?? '' };
}

async function startTest(cookie: string, school = A) {
  const res = await call('POST', `/admin/schools/${school}/sso/test`, {}, cookie);
  expect(res.status).toBe(200);
  const body = await res.json<{ location: string; testId: string }>();
  const loc = new URL(body.location);
  return { ...body, loc, state: loc.searchParams.get('state') ?? '', binding: cookieOf(res, '__Secure-ua_sso') };
}
type Started = Awaited<ReturnType<typeof startTest>>;
const callback = (t: Started, cookies: string[]) => get(`/sso/callback?code=abc&state=${t.state}`, cookies.filter(Boolean).join('; '));
async function runTest(who: { cookie: string }, claims: Record<string, unknown>) {
  const t = await startTest(who.cookie);
  idp.school.token = { id_token: await idToken(t.loc.searchParams.get('nonce'), claims), access_token: 'at' };
  const cb = await callback(t, [t.binding, who.cookie]);
  return { ...t, cb };
}
const result = (cookie: string, testId: string, school = A) =>
  call('GET', `/admin/schools/${school}/sso/test/${testId}`, undefined, cookie);

beforeAll(async () => {
  stubTurnstile();
  await importSchools(
    env,
    [
      { name: 'School A', email_domain: 'ssoa.edu.tw', region: 'TW', code: 'SSOA', translations: { 'zh-TW': { name: '甲校' } } },
      { name: 'School B', email_domain: 'ssob.edu.tw', region: 'TW', code: 'SSOB' },
    ],
    true,
  );
});

beforeEach(async () => {
  stubTurnstile();
  idp = await stubIdp();
  mails = captureMail();
  await d1.exec('DELETE FROM school_sso_drafts; DELETE FROM school_sso');
  const email = `sso-root${++n}@example.com`;
  const id = await seedUser({ email, password: PW });
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
  root = { id, cookie: await login(email, PW) };
  owner = await person('owner', ['school_owner', 'school', A]);
});
afterEach(() => vi.restoreAllMocks());

describe('drafts', () => {
  beforeEach(async () => {
    await saved(root.cookie, live);
  });

  it('keeps a school’s change of a trust field as a draft, and signs people in with the approved settings meanwhile', async () => {
    const res = await saved(owner.cookie, {
      ...form,
      tokenEndpoint: 'https://new.school.test/token',
      clientSecret: 'draft-secret',
    });
    expect(res).toMatchObject({
      canApprove: false,
      sso: { tokenEndpoint: `${IDP}/token`, enabled: true },
      draft: { tokenEndpoint: 'https://new.school.test/token', hasSecret: true, createdBy: { id: owner.id } },
    });
    const seen = await view(root.cookie);
    expect(seen.canApprove).toBe(true);
    const row = await d1.prepare('SELECT * FROM school_sso_drafts WHERE school_id = ?').bind(A).first<Record<string, string>>();
    expect(await unseal(env, row?.client_secret_sealed ?? '')).toBe('draft-secret');
    for (const text of [JSON.stringify(res), JSON.stringify(seen), row?.settings_json, JSON.stringify(await actions())]) {
      expect(text).not.toContain('draft-secret');
      expect(text).not.toContain('live-secret');
    }
    const drafted = (await actions()).find((a) => a.action === 'admin.school_sso_drafted');
    expect(JSON.parse(drafted?.detail_json ?? '{}')).toMatchObject({ fields: ['tokenEndpoint', 'clientSecret'] });

    const { cb } = await signIn({ sub: 'live-1', email: 'live1@ssoa.edu.tw' });
    expect(cookieOf(cb, '__Secure-ua_sid')).toContain('=');
    expect(idp.school.tokenRequests.at(-1)?.get('client_secret')).toBe('live-secret');
  });

  it('applies the school’s own fields at once', async () => {
    const res = await saved(owner.cookie, { ...form, enabled: false, buttonLabel: 'Ours', clientSecret: 'rotated' });
    expect(res).toMatchObject({ sso: { enabled: false, buttonLabel: 'Ours', hasSecret: true }, draft: null });
    const row = await d1.prepare('SELECT client_secret_sealed FROM school_sso WHERE school_id = ?').bind(A).first<Record<string, string>>();
    expect(await unseal(env, row?.client_secret_sealed ?? '')).toBe('rotated');
    const updated = (await actions()).filter((a) => a.action === 'admin.school_sso_updated').at(-1);
    expect(JSON.parse(updated?.detail_json ?? '{}')).toMatchObject({ fields: ['enabled', 'buttonLabel', 'clientSecret'] });
  });

  it('drops the draft when the trust fields are the approved ones again, or when a platform admin saves', async () => {
    await saved(owner.cookie, { ...form, scopes: 'openid email' });
    expect((await saved(owner.cookie, form)).draft).toBeNull();
    await saved(owner.cookie, { ...form, scopes: 'openid email' });
    expect((await saved(root.cookie, { ...form, buttonLabel: 'Root' })).draft).toBeNull();
    expect((await view(owner.cookie)).draft).toBeNull();
    expect((await actions()).map((a) => a.action)).toContain('admin.school_sso_draft_deleted');
  });

  it('is approved by a platform admin only, and only as it was shown', async () => {
    const first = (await saved(owner.cookie, { ...form, scopes: 'openid email' })).draft?.version ?? 0;
    const second = (await saved(owner.cookie, { ...form, scopes: 'openid' })).draft?.version ?? 0;
    expect(second).toBeGreaterThan(first);
    expect((await approve(owner.cookie, second)).status).toBe(403);
    const stale = await approve(root.cookie, first);
    expect(stale.status).toBe(409);
    expect((await errorOf(stale)).code).toBe('common.errConflict');

    const res = await approve(root.cookie, second);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sso: { scopes: 'openid', enabled: true, hasSecret: true, buttonLabel: 'School A' },
      draft: null,
    });
    expect((await actions()).at(-1)?.action).toBe('admin.school_sso_approved');
    expect((await approve(root.cookie, second)).status).toBe(409);
  });

  it('can be discarded by the school or a platform admin, and goes with the settings', async () => {
    for (const who of [owner, root]) {
      await saved(owner.cookie, { ...form, scopes: 'openid' });
      expect((await call('DELETE', `/admin/schools/${A}/sso/draft`, undefined, who.cookie)).status).toBe(204);
      expect((await view(owner.cookie)).draft).toBeNull();
    }
    expect((await actions()).at(-1)?.action).toBe('admin.school_sso_draft_deleted');
    await saved(owner.cookie, { ...form, scopes: 'openid' });
    expect((await call('DELETE', `/admin/schools/${A}/sso`, undefined, owner.cookie)).status).toBe(403);
    expect((await call('DELETE', `/admin/schools/${A}/sso`, undefined, root.cookie)).status).toBe(204);
    expect(await view(root.cookie)).toMatchObject({ sso: null, draft: null });
  });

  it('asks for the secret again when the token endpoint moves, and keeps the approved one on the same origin', async () => {
    const moved = { ...form, tokenEndpoint: 'https://evil.test/token' };
    const refused = await put(owner.cookie, moved);
    expect(refused.status).toBe(400);
    expect(Object.keys((await errorOf(refused)).fields ?? {})).toEqual(['clientSecret']);

    const same = await saved(owner.cookie, { ...form, tokenEndpoint: `${IDP}/oauth2/token` });
    expect(same.draft?.hasSecret).toBe(true);
    const row = await d1.prepare('SELECT client_secret_sealed, settings_json FROM school_sso_drafts').first<Record<string, unknown>>();
    expect(row?.client_secret_sealed).toBeNull();
    expect((await approve(root.cookie, same.draft?.version ?? 0)).status).toBe(200);
    const sso = await d1.prepare('SELECT client_secret_sealed, token_endpoint FROM school_sso').first<Record<string, string>>();
    expect(sso?.token_endpoint).toBe(`${IDP}/oauth2/token`);
    expect(await unseal(env, sso?.client_secret_sealed ?? '')).toBe('live-secret');

    // a draft's own secret stays with the draft while its origin does
    await saved(owner.cookie, { ...moved, clientSecret: 'for-evil' });
    const again = await saved(owner.cookie, { ...moved, scopes: 'openid' });
    expect((await approve(root.cookie, again.draft?.version ?? 0)).status).toBe(200);
    const now = await d1.prepare('SELECT client_secret_sealed FROM school_sso').first<Record<string, string>>();
    expect(await unseal(env, now?.client_secret_sealed ?? '')).toBe('for-evil');
  });

  it('re-seals a draft’s secret after a key rotation', async () => {
    const old = { SECRET_KEY: 'o'.repeat(40), SECRET_KEY_ID: 'k0' };
    await saved(owner.cookie, { ...form, scopes: 'openid', clientSecret: 'rotate-me' });
    await d1
      .prepare('UPDATE school_sso_drafts SET client_secret_sealed = ?')
      .bind(await seal(old, 'rotate-me'))
      .run();
    const rotated = { ...env, SECRET_KEY_PREVIOUS: old.SECRET_KEY, SECRET_KEY_PREVIOUS_ID: 'k0' };
    expect(await resealSchoolSecrets(rotated)).toBe(1);
    const row = await d1.prepare('SELECT client_secret_sealed FROM school_sso_drafts').first<Record<string, string>>();
    expect(await unseal(env, row?.client_secret_sealed ?? '')).toBe('rotate-me');
  });

  it('answers 409 instead of writing over a change made meanwhile', async () => {
    const real = crypto.subtle.encrypt.bind(crypto.subtle);
    for (const who of [owner, root]) {
      vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args: Parameters<typeof real>) => {
        await d1.prepare("UPDATE school_sso SET button_label = 'meanwhile', updated_at = updated_at + 1").run();
        return real(...args);
      });
      const res = await put(who.cookie, { ...form, buttonLabel: 'mine', clientSecret: 'mine' });
      expect(res.status).toBe(409);
      expect((await view(root.cookie)).sso).toMatchObject({ buttonLabel: 'meanwhile' });
    }
  });

  it('is another school’s 404 to a school', async () => {
    await saved(root.cookie, { ...live, emailDomains: [] }, B);
    for (const [method, path, body] of [
      ['GET', '/sso', undefined],
      ['PUT', '/sso', form],
      ['DELETE', '/sso/draft', undefined],
      ['POST', '/sso/discover', { issuer: IDP }],
      ['POST', '/sso/test', {}],
      ['GET', '/sso/test/abc', undefined],
    ] as const) {
      expect((await call(method, `/admin/schools/${B}${path}`, body, owner.cookie)).status, `${method} ${path}`).toBe(404);
    }
    expect((await approve(owner.cookie, 1, B)).status).toBe(403);
    expect((await call('GET', '/admin/schools/TW-NOPE/sso', undefined, root.cookie)).status).toBe(404);
  });
});

describe('a school without approved settings', () => {
  it('cannot turn sign-in on; the first approval creates it disabled', async () => {
    expect(await view(owner.cookie)).toEqual({ sso: null, draft: null, canApprove: false });
    const early = await put(owner.cookie, live);
    expect(early.status).toBe(409);
    expect((await errorOf(early)).code).toBe('admin.errSsoNotApproved');
    const res = await saved(owner.cookie, { ...live, enabled: false });
    expect(res).toMatchObject({ sso: null, draft: { clientId: 'uniauth-client', hasSecret: true } });
    const done = await approve(root.cookie, res.draft?.version ?? 0);
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ sso: { enabled: false, hasSecret: true, buttonLabel: null }, draft: null });
    expect((await saved(owner.cookie, { ...form, buttonLabel: null })).sso?.enabled).toBe(true);
  });
});

describe('endpoint rules', () => {
  const BAD = [
    'http://idp.school.test/x',
    'https://user@idp.school.test/x',
    'https://user:pw@idp.school.test/x',
    'https://idp.school.test:8443/x',
    'https://127.0.0.1/x',
    'https://2130706433/x',
    'https://0x7f.0.0.1/x',
    'https://127.1/x',
    'https://[::1]/x',
    'https://[::ffff:10.0.0.1]/x',
    'https://localhost/x',
    'https://LOCALHOST./x',
    'https://printer.local/x',
    'https://db.internal/x',
    'https://intranet/x',
    'https://cycleuni.com/x',
    'https://api.cycleuni.com./x',
    'https://deep.api.CycleUni.com/x',
  ];

  it('are one rule', () => {
    for (const bad of BAD) expect(isSafeEndpoint(bad, env.SITE_ORIGIN), bad).toBe(false);
    for (const good of [`${IDP}/x`, 'https://login.school.edu.tw:443/x', 'https://notcycleuni.com/x']) {
      expect(isSafeEndpoint(good, env.SITE_ORIGIN), good).toBe(true);
    }
  });

  it('refuse a bad endpoint from a platform admin and from a school', async () => {
    for (const field of ['authorizationEndpoint', 'tokenEndpoint', 'userinfoEndpoint', 'jwksUri']) {
      for (const who of [root, owner]) {
        const res = await put(who.cookie, { ...live, enabled: false, [field]: 'https://10.0.0.1/x' });
        expect(res.status, field).toBe(400);
        expect(Object.keys((await errorOf(res)).fields ?? {})).toEqual([field]);
      }
    }
    for (const bad of BAD) expect((await put(root.cookie, { ...live, tokenEndpoint: bad })).status, bad).toBe(400);
  });

  it('stop a stored row at sign-in, without a request to the address', async () => {
    await saved(root.cookie, { ...live, userinfoEndpoint: `${IDP}/userinfo` });
    for (const column of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri']) {
      const before = await d1.prepare(`SELECT ${column} AS v FROM school_sso`).first<{ v: string }>();
      await d1.prepare(`UPDATE school_sso SET ${column} = 'https://api.cycleuni.com/x'`).run();
      const start = await get(`/sso/start?school=${A}`);
      let location = start.headers.get('location') ?? '';
      if (column !== 'authorization_endpoint') {
        const loc = new URL(location);
        // a token signed by a key not seen yet, so that a JWKS address has to be asked
        idp.school.token = {
          id_token: await idp.mint({ iss: IDP, aud: 'uniauth-client', nonce: loc.searchParams.get('nonce'), sub: column }, { kid: 'k9' }),
          access_token: 'at',
        };
        if (column === 'userinfo_endpoint') idp.school.token = { access_token: 'at' };
        location =
          (await get(`/sso/callback?code=abc&state=${loc.searchParams.get('state')}`, cookieOf(start, '__Secure-ua_sso'))).headers.get(
            'location',
          ) ?? '';
      }
      expect(location, column).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
      expect(vi.mocked(fetch).mock.calls.some(([u]) => (u instanceof Request ? u.url : u.toString()).includes('cycleuni.com/x'))).toBe(
        false,
      );
      await d1.prepare(`UPDATE school_sso SET ${column} = ?`).bind(before?.v).run();
    }
  });
});

describe('discovery', () => {
  const doc = {
    issuer: IDP,
    authorization_endpoint: `${IDP}/authorize`,
    token_endpoint: `${IDP}/token`,
    userinfo_endpoint: `${IDP}/userinfo`,
    jwks_uri: `${IDP}/jwks`,
    scopes_supported: ['openid', 'email', 7],
    registration_endpoint: `${IDP}/register`,
  };
  const serve = (answer: () => Response) => {
    const real = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    const asked: [string, RequestInit | undefined][] = [];
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith('/.well-known/openid-configuration')) return real(input, init);
      asked.push([url, init]);
      return Promise.resolve(answer());
    });
    return asked;
  };
  const discover = (cookie: string, issuer = IDP) => call('POST', `/admin/schools/${A}/sso/discover`, { issuer }, cookie);

  it('returns the endpoints and scopes only', async () => {
    const asked = serve(() => Response.json(doc));
    const res = await discover(owner.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authorizationEndpoint: `${IDP}/authorize`,
      tokenEndpoint: `${IDP}/token`,
      userinfoEndpoint: `${IDP}/userinfo`,
      jwksUri: `${IDP}/jwks`,
      scopes: ['openid', 'email'],
    });
    expect(asked[0]?.[0]).toBe(`${IDP}/.well-known/openid-configuration`);
    expect(asked[0]?.[1]).toMatchObject({ redirect: 'manual' });
    expect(asked[0]?.[1]?.signal).toBeTruthy();
  });

  it('refuses another issuer, a redirect, a large answer and a bad endpoint', async () => {
    for (const answer of [
      () => Response.json({ ...doc, issuer: 'https://other.test' }),
      () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/x' } }),
      () => Response.json({ ...doc, pad: 'x'.repeat(256 * 1024) }),
      () => new Response('no', { status: 404 }),
      () => Response.json({ ...doc, token_endpoint: undefined }),
      () => Response.json({ ...doc, token_endpoint: 'https://127.0.0.1/token' }),
      () => Response.json({ ...doc, jwks_uri: 'http://idp.school.test/jwks' }),
    ]) {
      serve(answer);
      expect((await discover(owner.cookie)).status).toBe(400);
    }
    const asked = serve(() => Response.json(doc));
    for (const issuer of ['https://localhost', 'https://10.1.2.3', 'https://cycleuni.com', `${IDP}?a=1`, 'http://idp.school.test']) {
      expect((await discover(owner.cookie, issuer)).status, issuer).toBe(400);
    }
    expect(asked).toEqual([]);
  });

  it('is limited per person', async () => {
    serve(() => Response.json(doc));
    for (let i = 0; i < 20; i++) expect((await discover(owner.cookie)).status).toBe(200);
    expect((await discover(owner.cookie)).status).toBe(429);
    expect((await discover(root.cookie)).status).toBe(200);
  });
});

describe('test sign-in', () => {
  beforeEach(async () => {
    await saved(root.cookie, { ...live, enabled: false });
  });

  const counts = async () => {
    const out: Record<string, number> = {};
    for (const t of [
      'users',
      'user_identities',
      'auth_sessions',
      'audit_events',
      'one_time_tokens',
      'user_products',
      'school_sso',
      'school_sso_drafts',
    ]) {
      out[t] = (await d1.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())?.n ?? 0;
    }
    return out;
  };

  it('reports what the school sent, with sign-in off, to the starter and once', async () => {
    const run = await runTest(owner, {
      sub: 't-1',
      email: 'Tester@SSOA.edu.tw',
      name: 'Tester',
      profile: { dept: 'CS', staff: true, year: 3 },
      long: 'x'.repeat(5000),
      groups: ['a'],
      access_token: 'secret-token',
      raw: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln',
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`extra${i}`, '中'.repeat(100)])),
    });
    expect(run.cb.headers.get('location')).toBe(`/account/admin/school-sign-in?school=${A}&test=${run.testId}`);
    expect(cookieOf(run.cb, '__Secure-ua_sid')).toBe('');
    expect(mails).toEqual([]);
    expect(await userOf('tester@ssoa.edu.tw')).toBeNull();

    const other = await person('other', ['school_it', 'school', A]);
    expect((await result(other.cookie, run.testId)).status).toBe(404);
    const res = await result(owner.cookie, run.testId);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(4096);
    expect(text).not.toContain('secret-token');
    expect(text).not.toContain('eyJ');
    expect(JSON.parse(text)).toMatchObject({
      claims: { sub: 't-1', 'profile.dept': 'CS', 'profile.staff': true, 'profile.year': 3, long: 'x'.repeat(200) },
      mapped: { subject: 't-1', email: 'tester@ssoa.edu.tw', name: 'Tester', affiliation: null, inDomains: true },
      problem: null,
    });
    expect((await result(owner.cookie, run.testId)).status).toBe(404);
    expect((await actions()).at(-1)?.action).toBe('admin.school_sso_tested');
  });

  it('changes nothing for a person who has an account', async () => {
    const id = await seedUser({ email: 'has@ssoa.edu.tw', password: PW, verified: false });
    const t = await startTest(owner.cookie);
    idp.school.token = {
      id_token: await idToken(t.loc.searchParams.get('nonce'), { sub: 't-2', email: 'has@ssoa.edu.tw', given_name: 'G' }),
    };
    const before = [await counts(), await userOf('has@ssoa.edu.tw')];
    expect((await callback(t, [t.binding, owner.cookie])).status).toBe(302);
    expect([await counts(), await userOf('has@ssoa.edu.tw')]).toEqual(before);
    expect(await identities(id)).toEqual([]);
  });

  it('needs the starter’s browser and session', async () => {
    const other = await person('other', ['school_it', 'school', A]);
    for (const cookies of [() => [owner.cookie], (t: Started) => [t.binding], (t: Started) => [t.binding, other.cookie]]) {
      const t = await startTest(owner.cookie);
      idp.school.token = { id_token: await idToken(t.loc.searchParams.get('nonce'), { sub: 't-3', email: 't3@ssoa.edu.tw' }) };
      const cb = await callback(t, cookies(t));
      expect(cb.headers.get('location')).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
      expect((await result(owner.cookie, t.testId)).status).toBe(404);
    }
    expect(idp.school.tokenRequests).toEqual([]);
  });

  it('names the first problem', async () => {
    const problemOf = async (testId: string) => (await (await result(owner.cookie, testId)).json<{ problem: string }>()).problem;
    const noMail = await runTest(owner, { sub: 't-4' });
    expect(await problemOf(noMail.testId)).toBe('auth.errSchoolSsoNoEmail');
    const stranger = await runTest(owner, { sub: 't-5', email: 't5@gmail.com' });
    expect(await problemOf(stranger.testId)).toBe('auth.errSchoolSsoFailed');
    const t = await startTest(owner.cookie);
    idp.school.token = null;
    await callback(t, [t.binding, owner.cookie]);
    expect(await problemOf(t.testId)).toBe('auth.errSchoolSsoFailed');
  });

  it('uses the draft, and answers `changed` when the settings moved in between', async () => {
    await saved(owner.cookie, { ...form, enabled: false, clientId: 'draft-client' });
    const t = await startTest(owner.cookie);
    expect(t.loc.searchParams.get('client_id')).toBe('draft-client');
    idp.school.token = {
      id_token: await idp.mint({ iss: IDP, aud: 'draft-client', nonce: t.loc.searchParams.get('nonce'), sub: 'd', email: 'd@ssoa.edu.tw' }),
    };
    await callback(t, [t.binding, owner.cookie]);
    expect(await (await result(owner.cookie, t.testId)).json()).toMatchObject({ problem: null });
    // the draft kept the approved secret for the same origin
    expect(idp.school.tokenRequests.at(-1)?.get('client_secret')).toBe('live-secret');

    const sent = idp.school.tokenRequests.length;
    for (const change of [
      () => saved(owner.cookie, { ...form, enabled: false, clientId: 'third' }),
      () => call('DELETE', `/admin/schools/${A}/sso/draft`, undefined, owner.cookie),
      () => saved(root.cookie, { ...form, enabled: false, buttonLabel: 'z' }),
    ]) {
      const next = await startTest(owner.cookie);
      await change();
      expect((await callback(next, [next.binding, owner.cookie])).headers.get('location')).toContain(next.testId);
      expect(await (await result(owner.cookie, next.testId)).json()).toMatchObject({ problem: 'changed' });
    }
    expect(idp.school.tokenRequests).toHaveLength(sent);
  });
});

describe('an address outside the school’s domains', () => {
  beforeEach(async () => {
    await saved(root.cookie, live);
  });
  const SCHOOL_CONFIRM = '/account/login?sso_error=auth.errEmailUnverified';
  const claims = (email: string) => ({ sub: email, email, email_verified: true, given_name: 'Out', family_name: 'Side' });
  const verify = async (mail: MailMessage | undefined) => post('/auth/email/verify', { ...linkParams(mail), password: PW });

  it('starts unconfirmed, is mailed a link naming the school, and signs in once confirmed', async () => {
    const email = 'outside1@gmail.com';
    const first = await signIn(claims(email));
    expect(first.location).toBe(SCHOOL_CONFIRM);
    expect(cookieOf(first.cb, '__Secure-ua_sid')).toBe('');
    const user = await userOf(email);
    expect(user).toMatchObject({ email_verified_at: null, activated_at: null });
    expect(await identities(user?.id)).toEqual([{ provider: 'sso', subject: `${A}:${email}`, email_verified: 0 }]);
    expect(mails).toMatchObject([{ type: 'account_link', kind: 'verifyEmail', to: email, schoolName: 'School A' }]);

    expect((await signIn(claims(email))).location).toBe(SCHOOL_CONFIRM);
    expect(mails).toHaveLength(2);
    expect((await d1.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').bind(email).first<{ n: number }>())?.n).toBe(1);
    // the earlier link stopped working
    expect((await verify(mails[0])).status).toBe(400);
    expect((await verify(mails[1])).status).toBeLessThan(300);
    expect(await identities(user?.id)).toHaveLength(1);
    expect(cookieOf((await signIn(claims(email))).cb, '__Secure-ua_sid')).toContain('=');
  });

  it('is taken over, without the school’s identity, by whoever proves the mailbox another way', async () => {
    for (const [email, path, body] of [
      ['outside2@gmail.com', '/auth/password/forgot', {}],
      ['outside3@gmail.com', '/auth/register', { password: 'another-password', display_name: 'Owner' }],
    ] as const) {
      await signIn(claims(email));
      mails.length = 0;
      expect((await post(path, { email, turnstile: 'ok', ...body })).status).toBeLessThan(300);
      const res =
        path === '/auth/register' ? await verify(mails[0]) : await post('/auth/password/reset', { ...linkParams(mails[0]), password: PW });
      expect(res.status).toBeLessThan(300);
      const user = await userOf(email);
      expect(user?.email_verified_at).not.toBeNull();
      expect(await identities(user?.id)).toEqual([]);
      expect((await signIn(claims(email))).location).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
    }
  });

  it('keeps to the mail caps', async () => {
    const email = 'outside4@gmail.com';
    for (let i = 0; i < 6; i++) expect((await signIn(claims(email))).location).toBe(SCHOOL_CONFIRM);
    expect((await signIn(claims(email))).location).toBe('/account/login?sso_error=common.errThrottled');
    expect(mails).toHaveLength(6);
  });

  it('is refused when the school does not say it checked, and an address inside stays confirmed', async () => {
    const no = await signIn({ sub: 'u', email: 'unchecked@gmail.com' });
    expect(no.location).toBe('/account/login?sso_error=auth.errSchoolSsoFailed');
    expect(await userOf('unchecked@gmail.com')).toBeNull();
    const inside = await signIn({ sub: 'in', email: 'inside@ssoa.edu.tw' });
    expect(cookieOf(inside.cb, '__Secure-ua_sid')).toContain('=');
    expect((await userOf('inside@ssoa.edu.tw'))?.email_verified_at).not.toBeNull();
    expect(mails).toEqual([]);
  });

  it('is cleaned up like a registration nobody confirmed', async () => {
    const email = 'outside5@gmail.com';
    await signIn(claims(email));
    await d1.prepare('UPDATE users SET created_at = 1 WHERE email = ?').bind(email).run();
    const id = (await userOf(email))?.id;
    expect((await cleanup(env)).invites).toBeGreaterThan(0);
    expect(await userOf(email)).toBeNull();
    expect(await identities(id)).toEqual([]);
  });
});
