/**
 * Sign-in with a school's password in our own form (docs/18-school-password.md): which school, the order, the account rules,
 * the protections of the school's accounts, and where else the same password is asked for.
 */
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { setQueryProbe } from '../src/db';
import { transport } from '../src/lib/ldap';
import { sha256Hex } from '../src/lib/crypto';
import { importSchools } from '../src/services/schools';
import type { MailMessage } from '../src/mail/types';
import { API, books, call, captureMail, login, post, production, putPasskey, putRole, seedUser } from './helpers';
import { dialer, directory, type Directory } from './ldap-server';
import { d1 } from './pg';

const A = 'TW-PWA';
const B = 'TW-PWB';
const CHECK = 'https://pw.school.test/check';
const TOKEN = 'https://oauth.school.test/token';
const INFO = 'https://oauth.school.test/userinfo';
/** Never to be found anywhere but in the request to the school. */
const SCHOOL_PW = 'Sch00l-Secret!pw';
const OWN_PW = 'own-password-1';

const claims = { subject: 'sub', email: 'email', name: 'name', given_name: 'given_name', family_name: 'family_name' };
const http = {
  kind: 'http',
  url: CHECK,
  format: 'json',
  accountField: 'uid',
  passwordField: 'pwd',
  extra: { service: 'uniauth' },
  auth: 'header',
  headerName: 'X-Api-Key',
  successField: 'result.ok',
  successValue: 'true',
  wrongStatuses: [400, 401, 403],
  account: 'local',
};
const settings = (password: object, more: object = {}) => ({
  enabled: true,
  way: 'password',
  password,
  claims,
  emailDomains: ['pwa.edu.tw'],
  clientSecret: 'server-secret',
  ...more,
});

/** What the fake school system knows, and what it was asked. */
let accounts: Record<string, { password: string; answer?: Record<string, unknown> }>;
let asked: { url: string; init: RequestInit; body: string }[];
let school: ((body: Record<string, string>) => Response | Promise<Response>) | undefined;
let mails: MailMessage[];
let logged: string[];
let root: string;

function stubSchool(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = urlOf(input);
    if (url.startsWith('https://challenges.cloudflare.com/'))
      return Response.json({ success: (init?.body as URLSearchParams).get('response') === 'ok' });
    const body = typeof init?.body === 'string' ? init.body : ((init?.body as URLSearchParams | undefined)?.toString() ?? '');
    asked.push({ url, init: init as RequestInit, body });
    if (url === CHECK) {
      const sent = JSON.parse(body) as Record<string, string>;
      if (school) return school(sent);
      const found = accounts[sent.uid ?? ''];
      if (!found || found.password !== sent.pwd) return Response.json({ result: { ok: false } });
      return Response.json({ result: { ok: true }, ...found.answer });
    }
    if (url === TOKEN) {
      const form = new URLSearchParams(body);
      if (school) return school(Object.fromEntries(form));
      if (accounts[form.get('username') ?? '']?.password !== form.get('password'))
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: `at:${form.get('username')}`, token_type: 'bearer' });
    }
    if (url === INFO) {
      const name = new Headers(init?.headers).get('Authorization')?.split(':')[1] ?? '';
      return Response.json({ sub: `oauth-${name}`, ...accounts[name]?.answer });
    }
    throw new Error(`unexpected outbound fetch: ${url}`);
  });
}

const urlOf = (input: RequestInfo | URL): string => (input instanceof Request ? input.url : input.toString());
const signIn = async (email: string, password = SCHOOL_PW) => post('/auth/login', { email, password, turnstile: 'ok' });
const codeOf = async (res: Response) => (await res.json<{ error: { code: string } }>()).error.code;
const toSchool = () => asked.length;
const userOf = (email: string) => d1.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<Record<string, unknown>>();
const identityOf = (userId: unknown) =>
  d1
    .prepare('SELECT subject, school_id, email, email_verified, school_account FROM user_identities WHERE user_id = ?')
    .bind(userId as string)
    .first<Record<string, unknown>>();
const failures = async (email: string) => JSON.parse((await env.UNIAUTH_KV.get(`fail:${email}`)) ?? '{"total":0,"by":{}}') as object;
const counters = async (name: string) => env.UNIAUTH_CODE_STORE.get(env.UNIAUTH_CODE_STORE.idFromName(await sha256Hex(name)));
const sessionOf = (res: Response) => res.headers.get('set-cookie')?.split(';')[0] ?? '';

const put = (body: object, id = A) => call('PUT', `/admin/schools/${id}/sso`, body, root);
async function configure(password: object = http, more: object = {}, id = A): Promise<void> {
  const res = await put(settings(password, more), id);
  expect(res.status, await res.clone().text()).toBe(200);
  asked = []; // going live asks the school once itself: 'are not put in use…'
}

let n = 0;
/** A school account of a new name, so that no counter is shared between tests. */
function known(answer: Record<string, unknown> = {}, name = `s${++n}`) {
  accounts[name] = { password: SCHOOL_PW, answer };
  return { name, email: `${name}@pwa.edu.tw` };
}

beforeAll(async () => {
  stubSchool();
  await importSchools(
    env,
    [
      { name: 'Password School', email_domain: 'pwa.edu.tw', region: 'TW', code: 'PWA' },
      { name: 'Other School', email_domain: 'pwb.edu.tw', region: 'TW', code: 'PWB' },
    ],
    true,
  );
});

beforeEach(async () => {
  accounts = {};
  asked = [];
  school = undefined;
  logged = [];
  stubSchool();
  mails = captureMail();
  for (const m of ['log', 'warn', 'error', 'info'] as const)
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
  await d1.exec('DELETE FROM school_sso_drafts; DELETE FROM school_sso');
  for (const id of [A, B]) {
    const gate = await counters(`schoolpw-school:${id}`);
    await gate.forget('down');
    await gate.forget('asked');
  }
  const email = `pw-root${++n}@example.com`;
  const id = await seedUser({ email, password: OWN_PW });
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
  root = await login(email, OWN_PW);
});

afterEach(async () => {
  // Nothing that is written down ever holds a school password.
  const rows = await d1.prepare('SELECT detail_json, action FROM audit_events').all();
  const kv = await env.UNIAUTH_KV.list();
  const values = await Promise.all(kv.keys.map((k) => env.UNIAUTH_KV.get(k.name)));
  const written = JSON.stringify([rows.results, kv.keys, values, logged, mails]);
  expect(written).not.toContain(SCHOOL_PW);
  expect(written).not.toContain('server-secret');
  setQueryProbe(undefined);
  vi.restoreAllMocks();
});

describe('which school, and the order', () => {
  beforeEach(() => configure());

  it('asks the school of the domain, and makes the account and a session counted as the school’s', async () => {
    const who = known({ name: 'Chen Mei', given_name: 'Mei', family_name: 'Chen' });
    const res = await signIn(who.email.toUpperCase());
    expect(res.status).toBe(200);
    expect(sessionOf(res)).toContain('__Secure-ua_sid=');
    const user = await userOf(who.email);
    expect(user).toMatchObject({ password_hash: null, given_name: 'Mei', family_name: 'Chen' });
    expect(user?.email_verified_at).not.toBeNull();
    expect(await identityOf(user?.id)).toEqual({
      subject: `${A}:${who.name}`,
      school_id: A,
      email: who.email,
      email_verified: 1,
      school_account: who.name,
    });
    const session = await d1
      .prepare('SELECT amr FROM auth_sessions WHERE user_id = ?')
      .bind(user?.id as string)
      .first<Record<string, string>>();
    expect(session?.amr).toContain('sso');
    const [request] = asked;
    expect(JSON.parse(request?.body ?? '')).toEqual({ service: 'uniauth', uid: who.name, pwd: SCHOOL_PW });
    expect(new Headers(request?.init.headers).get('X-Api-Key')).toBe('server-secret');
    expect(request?.init.redirect).toBe('manual');
    expect(await signIn(who.email).then((r) => r.status)).toBe(200);
  });

  it('sends a form, a bearer and the whole address when told to', async () => {
    await configure({ ...http, format: 'form', auth: 'bearer', account: 'address', successField: null, successValue: null });
    const email = `form${++n}@pwa.edu.tw`;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (urlOf(input).startsWith('https://challenges.')) return Promise.resolve(Response.json({ success: true }));
      asked.push({ url: urlOf(input), init: init as RequestInit, body: (init?.body as string | URLSearchParams).toString() });
      return Promise.resolve(new Response('welcome', { status: 200 }));
    });
    expect((await signIn(email)).status).toBe(200);
    expect(Object.fromEntries(new URLSearchParams(asked[0]?.body))).toEqual({ service: 'uniauth', uid: email, pwd: SCHOOL_PW });
    expect(new Headers(asked[0]?.init.headers).get('Authorization')).toBe('Bearer server-secret');
    // Nothing named the person: the account that was checked, and the address that was typed.
    expect(await identityOf((await userOf(email))?.id)).toMatchObject({ subject: `${A}:${email}`, email });
  });

  it('does not ask the school when the account’s own password is right, and does when it is not', async () => {
    const who = known();
    await seedUser({ email: who.email, password: OWN_PW });
    expect((await signIn(who.email, OWN_PW)).status).toBe(200);
    expect(toSchool()).toBe(0);
    // The school's password still works beside it, and links the school account.
    expect((await signIn(who.email)).status).toBe(200);
    expect(toSchool()).toBe(1);
    const user = await userOf(who.email);
    expect(user?.password_hash).not.toBeNull();
    expect(await identityOf(user?.id)).toMatchObject({ subject: `${A}:${who.name}` });
  });

  it('asks the school for an address with no account, and answers alike', async () => {
    const who = known();
    await seedUser({ email: who.email, password: OWN_PW });
    const wrong = [await signIn(who.email, 'no-such'), await signIn(`nobody${++n}@pwa.edu.tw`, 'no-such')];
    expect(toSchool()).toBe(2);
    for (const res of wrong) {
      expect(res.status).toBe(401);
      expect(await codeOf(res)).toBe('auth.errInvalidCredentials');
    }
    expect(await failures(who.email)).toMatchObject({ total: 1 });
  });

  it('costs one read before the school’s answer, with an account or without', async () => {
    const reads: number[] = [];
    for (const email of [`nobody${++n}@pwa.edu.tw`, `nobody${++n}@example.net`]) {
      let sent = 0;
      setQueryProbe({
        query: () => {
          sent++;
        },
        batch: () => undefined,
      });
      await signIn(email, 'no-such');
      reads.push(sent);
    }
    // The read and the audit row of a failure, for a school's domain as for any other.
    expect(reads[0]).toBe(reads[1]);
  });

  it('asks nobody for an empty password, or for a name a directory could read two ways', async () => {
    expect((await signIn(`e${++n}@pwa.edu.tw`, '')).status).toBe(400);
    for (const email of ['s 1@pwa.edu.tw', 'ｓ1@pwa.edu.tw']) expect(await codeOf(await signIn(email))).toBe('auth.errInvalidCredentials');
    expect(toSchool()).toBe(0);
  });

  it('asks only for a domain that is the school’s own and approved, of a school that is on', async () => {
    const who = known();
    for (const email of [`${who.name}@pwb.edu.tw`, `${who.name}@evil.pwa.edu.tw`, `${who.name}@pwa.edu.tw.example.com`])
      expect((await signIn(email)).status).toBe(401);
    // A school cannot name a domain that is not its own.
    const foreign = await put(settings(http, { emailDomains: ['pwb.edu.tw'] }));
    expect(foreign.status).toBe(400);
    await d1.prepare('UPDATE school_sso SET email_domains_json = \'["pwb.edu.tw"]\'').run();
    expect((await signIn(`${who.name}@pwb.edu.tw`)).status).toBe(401);
    await d1.prepare("UPDATE school_sso SET email_domains_json = '[]'").run();
    expect((await signIn(who.email)).status).toBe(401);
    await configure();
    await d1.prepare('UPDATE school_sso SET enabled = 0').run();
    expect((await signIn(who.email)).status).toBe(401);
    await d1.prepare('UPDATE school_sso SET enabled = 1').run();
    await d1.prepare('UPDATE schools SET is_active = 0 WHERE id = ?').bind(A).run();
    expect((await signIn(who.email)).status).toBe(401);
    await d1.prepare('UPDATE schools SET is_active = 1 WHERE id = ?').bind(A).run();
    expect(toSchool()).toBe(0);
  });

  it('lists only schools that have a page of their own, and refuses to redirect to this one', async () => {
    const list = await app.request(`${API}/sso/schools`, {}, env);
    expect(await list.json()).toEqual({ schools: [], password: true });
    const start = await post('/sso/start', { school: A });
    expect(await codeOf(start)).toBe('auth.errSchoolSsoUnavailable');
    expect((await books().listSsoSchools()) as unknown).toMatchObject({ ok: true, data: [] });
  });
});

describe('what the school answers', () => {
  beforeEach(() => configure());

  it('decides the address and the subject, whatever was typed', async () => {
    const who = known({ sub: 'u-77', email: `real.name${++n}@pwa.edu.tw` });
    expect((await signIn(who.email)).status).toBe(200);
    expect(await userOf(who.email)).toBeNull();
    const user = await userOf((accounts[who.name]?.answer as { email: string }).email);
    expect(await identityOf(user?.id)).toMatchObject({ subject: `${A}:u-77`, school_account: who.name });
  });

  it('cannot open an account of another school’s domain, or make one there without proof', async () => {
    const email = `victim${++n}@pwb.edu.tw`;
    await seedUser({ email, password: OWN_PW });
    const who = known({ email });
    expect(await codeOf(await signIn(who.email))).toBe('auth.errSchoolSsoFailed');
    expect(await identityOf((await userOf(email))?.id)).toBeNull();
    const other = known({ email: `stranger${++n}@pwb.edu.tw` });
    expect(await codeOf(await signIn(other.email))).toBe('auth.errSchoolSsoFailed');
    // "Verified" by the school only: UniAuth confirms it by mail itself, as after a redirect.
    const outside = `mine${++n}@gmail.test`;
    const third = known({ email: outside, email_verified: true });
    expect(await codeOf(await signIn(third.email))).toBe('auth.errEmailUnverified');
    expect(mails).toMatchObject([{ kind: 'verifyEmail', to: outside }]);
    expect((await userOf(outside))?.email_verified_at).toBeNull();
  });

  it('claims an account nobody had confirmed, dropping what its registrant chose', async () => {
    const who = known();
    await seedUser({ email: who.email, password: 'registrants-password', verified: false });
    expect((await signIn(who.email)).status).toBe(200);
    expect(await userOf(who.email)).toMatchObject({ password_hash: null });
  });

  it('keeps the rules of the redirect sign-in: two-step accounts and staff', async () => {
    const who = known();
    const id = await seedUser({ email: who.email });
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    expect(await codeOf(await signIn(who.email))).toBe('auth.errSecondFactorRequired');
    // Linked already: the passkey follows, on the hosted page.
    await d1
      .prepare(
        "INSERT INTO user_identities (provider, subject, user_id, school_id, email_verified, created_at) VALUES ('sso', ?, ?, ?, 1, 1)",
      )
      .bind(`${A}:${who.name}`, id, A)
      .run();
    await putPasskey(id);
    const res = await signIn(who.email);
    expect(await res.json()).toHaveProperty('secondFactor');
    expect(res.headers.get('set-cookie')).toBeNull();

    const staff = known();
    const staffId = await seedUser({ email: staff.email });
    await putRole(staffId, 'school_owner', 'school', A);
    const linked = await app.request(
      `${API}/auth/login`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: staff.email, password: SCHOOL_PW, turnstile: 'ok' }),
      },
      production(),
    );
    expect(await codeOf(linked)).toBe('auth.errStaffLinkFirst');
  });

  it('goes to the products’ password sign-in the same way', async () => {
    const who = known();
    const res = await books().signInWithPassword({ email: who.email, password: SCHOOL_PW, turnstileToken: 'ok' });
    expect(res).toMatchObject({ ok: true, data: { user: { email: who.email }, ctx: { amr: ['sso'] } } });
    const wrong = await books().signInWithPassword({ email: who.email, password: 'no', turnstileToken: 'ok' });
    expect(wrong).toMatchObject({ ok: false, code: 'auth.errInvalidCredentials' });
  });
});

describe('a school that does not answer', () => {
  beforeEach(() => configure());
  const answers: [string, () => Response | Promise<Response>][] = [
    ['an error', () => new Response('boom', { status: 500 })],
    ['a redirect', () => new Response(null, { status: 307, headers: { Location: 'https://evil.test/' } })],
    ['too much', () => new Response('x'.repeat(300 * 1024))],
    ['no JSON', () => new Response('<html>')],
    ['nothing', () => Promise.reject(new TypeError(`Invalid header value: server-secret ${SCHOOL_PW}`))],
  ];

  it.each(answers)('%s: its own error, not a wrong password', async (_name, answer) => {
    school = answer;
    const who = known();
    const res = await signIn(who.email);
    expect(res.status).toBe(503);
    expect(await codeOf(res)).toBe('auth.errSchoolUnreachable');
    // Nobody is locked out from where they are; the account's total still counts it.
    expect(await failures(who.email)).toEqual({ total: 1, by: {} });
    expect(await (await counters(`schoolpw-account:${A}:${who.name}`)).taken('tries')).toBe(0);
    expect(asked).toHaveLength(1);
  });

  it('is left alone after several in a row, then tried again', async () => {
    school = () => new Response('', { status: 502 });
    for (let i = 0; i < 5; i++) await signIn(known().email);
    expect(asked).toHaveLength(5);
    expect(await codeOf(await signIn(known().email))).toBe('auth.errSchoolUnreachable');
    expect(asked).toHaveLength(5);
    await (await counters(`schoolpw-school:${A}`)).forget('down'); // the window ends
    school = undefined;
    expect((await signIn(known().email)).status).toBe(200);
  });

  it('is not left alone for an answer that is only not about the password', async () => {
    school = () => new Response('', { status: 404 });
    for (let i = 0; i < 6; i++) expect(await codeOf(await signIn(known().email))).toBe('auth.errSchoolUnreachable');
    expect(asked).toHaveLength(6);
  });

  it('still lets the account’s own password in', async () => {
    school = () => new Response('', { status: 502 });
    const who = known();
    await seedUser({ email: who.email, password: OWN_PW });
    expect((await signIn(who.email, OWN_PW)).status).toBe(200);
  });
});

describe('the school’s accounts', () => {
  beforeEach(() => configure());

  it('are asked about five times, before the school locks them', async () => {
    const who = known();
    // Another address of the same school account does not open another five.
    await configure(http, { emailDomains: ['pwa.edu.tw'] });
    for (let i = 0; i < 5; i++) expect((await signIn(who.email, `guess-${i}`)).status).toBe(401);
    await env.UNIAUTH_KV.delete(`fail:${who.email}`); // the sign-in lockout aside: the school's counter alone
    const res = await signIn(who.email);
    expect(res.status).toBe(429);
    expect(asked).toHaveLength(5);
  });

  it('are counted before the school is asked, however many ask at once', async () => {
    const who = known();
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => signIn(who.email, `guess-${i}`)));
    expect(asked).toHaveLength(5);
    expect(all.filter((r) => r.status === 429)).toHaveLength(3);
  });

  it('start over after a right password', async () => {
    const who = known();
    for (let i = 0; i < 4; i++) await signIn(who.email, `guess-${i}`);
    expect((await signIn(who.email)).status).toBe(200);
    expect(await (await counters(`schoolpw-account:${A}:${who.name}`)).taken('tries')).toBe(0);
  });

  it('are asked about a limited number of times a minute, per school', async () => {
    const gate = await counters(`schoolpw-school:${A}`);
    for (let i = 0; i < 120; i++) await gate.reserve('asked', 120, 60_000);
    const who = known();
    expect((await signIn(who.email)).status).toBe(429);
    expect(asked).toHaveLength(0);
    expect(await (await counters(`schoolpw-account:${A}:${who.name}`)).taken('tries')).toBe(0);
  });
});

describe('grant_type=password', () => {
  const provider = {
    tokenEndpoint: TOKEN,
    userinfoEndpoint: INFO,
    clientId: 'uni',
    scopes: 'openid profile',
  };
  beforeEach(() => configure({ kind: 'oauth' }, provider));

  it('asks the token endpoint and reads the person', async () => {
    const who = known({ email: `o${++n}@pwa.edu.tw` }, `o${n}@pwa.edu.tw`);
    expect((await signIn(who.name)).status).toBe(200);
    expect(Object.fromEntries(new URLSearchParams(asked[0]?.body))).toEqual({
      grant_type: 'password',
      username: who.name,
      password: SCHOOL_PW,
      scope: 'openid profile',
      client_id: 'uni',
      client_secret: 'server-secret',
    });
    expect((await userOf((accounts[who.name]?.answer as { email: string }).email))?.id).toBeTruthy();
  });

  it('takes invalid_grant for a wrong password, and any other refusal for no answer', async () => {
    expect(await codeOf(await signIn(`o${++n}@pwa.edu.tw`))).toBe('auth.errInvalidCredentials');
    school = () => Response.json({ error: 'invalid_client' }, { status: 401 });
    expect(await codeOf(await signIn(`o${++n}@pwa.edu.tw`))).toBe('auth.errSchoolUnreachable');
  });
});

describe('LDAP', () => {
  const ldapClaims = { subject: 'uid', email: 'mail', name: 'displayName', given_name: 'givenName', family_name: 'sn' };
  const pattern = { kind: 'ldap', host: 'ldap.school.test', bind: 'pattern', pattern: 'uid={account},ou=people,dc=pwa' };
  const service = {
    kind: 'ldap',
    host: 'ldap.school.test',
    bind: 'service',
    bindDn: 'cn=reader,dc=pwa',
    baseDn: 'dc=pwa',
    filter: '(&(uid={account})(objectClass=*))',
  };
  let dir: Directory;
  const person = (uid: string) => ({
    password: SCHOOL_PW,
    attributes: { uid, mail: `${uid}@pwa.edu.tw`, displayName: 'Lin Da', sn: 'Lin', givenName: 'Da' },
  });
  beforeEach(() => {
    dir = directory({
      'uid=lda,ou=people,dc=pwa': person('lda'),
      'uid=ldb,ou=people,dc=pwa': person('ldb'),
      'cn=reader,dc=pwa': { password: 'server-secret' },
    });
    vi.spyOn(transport, 'dial').mockImplementation(dialer(dir));
  });

  /** `configure`, forgetting the question it asks before the settings go live. */
  async function ready(...settled: Parameters<typeof configure>): Promise<void> {
    await configure(...settled);
    await vi.waitFor(() => {
      expect(dir.closed).toBe(dir.dialled.length);
    });
    Object.assign(dir, { dialled: [], binds: [], filters: [], closed: 0, unbound: 0 });
  }

  it('binds as the pattern says and maps the attributes', async () => {
    await ready(pattern, { claims: ldapClaims });
    expect((await signIn('lda@pwa.edu.tw')).status).toBe(200);
    expect(dir.dialled).toEqual([{ host: 'ldap.school.test', port: 636 }]);
    expect(dir.binds).toEqual([{ name: 'uid=lda,ou=people,dc=pwa', password: SCHOOL_PW }]);
    const user = await userOf('lda@pwa.edu.tw');
    expect(user).toMatchObject({ given_name: 'Da', family_name: 'Lin' });
    expect(await identityOf(user?.id)).toMatchObject({ subject: `${A}:lda`, school_account: 'lda' });
    expect(await codeOf(await signIn('lda@pwa.edu.tw', 'no'))).toBe('auth.errInvalidCredentials');
    await vi.waitFor(() => {
      expect(dir).toMatchObject({ closed: 2, unbound: 2 });
    });
  });

  it('searches with the service account and binds as the one entry', async () => {
    await ready(service, { claims: ldapClaims });
    expect((await signIn('ldb@pwa.edu.tw')).status).toBe(200);
    expect(dir.binds.map((b) => b.name)).toEqual(['cn=reader,dc=pwa', 'uid=ldb,ou=people,dc=pwa']);
    expect(await codeOf(await signIn(`none${++n}@pwa.edu.tw`))).toBe('auth.errInvalidCredentials');
  });

  it('keeps a typed name a value of the DN and of the filter', async () => {
    await ready(pattern, { claims: ldapClaims });
    await signIn('x,ou=admins$&@pwa.edu.tw');
    expect(dir.binds[0]?.name).toBe('uid=x\\,ou\\=admins$&,ou=people,dc=pwa');
    await ready(service, { claims: ldapClaims });
    expect(await codeOf(await signIn('*)(uid=lda@pwa.edu.tw'))).toBe('auth.errInvalidCredentials');
    expect(dir.filters).toContain('*)(uid=lda');
    expect(dir.binds.filter((b) => b.name.startsWith('uid='))).toEqual([]);
  });

  it('does not let a name be a DN, or name another domain, where the pattern is no DN', async () => {
    await ready({ ...pattern, pattern: '{account}@ad.pwa' }, { claims: ldapClaims });
    for (const email of ['cn=reader,dc=pwa@pwa.edu.tw', 'a@b@pwa.edu.tw', 'a\\b@pwa.edu.tw'])
      expect(await codeOf(await signIn(email))).toBe('auth.errInvalidCredentials');
    expect(dir.binds).toEqual([]);
  });

  it('is unreachable when the service account is refused or the answer is broken', async () => {
    await ready(service, { claims: ldapClaims, clientSecret: 'wrong-service-password' });
    expect(await codeOf(await signIn('lda@pwa.edu.tw'))).toBe('auth.errSchoolUnreachable');
    await ready(pattern, { claims: ldapClaims });
    dir.broken = 'junk';
    expect(await codeOf(await signIn('lda@pwa.edu.tw'))).toBe('auth.errSchoolUnreachable');
  });
});

describe('elsewhere', () => {
  beforeEach(() => configure());
  /** Signed in by the school, then as if long ago. */
  async function signedIn() {
    const who = known();
    const res = await signIn(who.email);
    const cookie = sessionOf(res);
    const id = (await userOf(who.email))?.id as string;
    await d1.prepare('UPDATE auth_sessions SET auth_time = 1 WHERE user_id = ?').bind(id).run();
    return { ...who, cookie, id };
  }

  it('confirms it is them by the school’s password, for the linked school account only', async () => {
    const who = await signedIn();
    const overview = await app.request(`${API}/me/overview`, { headers: { Cookie: who.cookie } }, env);
    expect(await overview.json()).toMatchObject({ me: { hasPassword: false, identities: [{ schoolPassword: true }] } });
    const again = (password: string) => post('/me/reauth', { type: 'password', password }, who.cookie);
    expect(await codeOf(await again('no'))).toBe('auth.errInvalidCredentials');
    asked = [];
    expect((await again(SCHOOL_PW)).status).toBe(204);
    expect(JSON.parse(asked[0]?.body ?? '')).toMatchObject({ uid: who.name });
    // The school now names somebody else under that account: not this person.
    accounts[who.name] = { password: SCHOOL_PW, answer: { sub: 'somebody-else' } };
    expect(await codeOf(await again(SCHOOL_PW))).toBe('auth.errInvalidCredentials');
    accounts[who.name] = { password: SCHOOL_PW, answer: {} };
    expect(await books().reauthProof({ userId: who.id, proof: { type: 'password', password: SCHOOL_PW } })).toMatchObject({ ok: true });
  });

  it('tells a product which school account can confirm by its password, and answers its reauthProof with the school’s errors', async () => {
    const who = await signedIn();
    expect(await books().getAuthState({ userId: who.id })).toMatchObject({
      ok: true,
      data: { user: { hasPassword: false }, identities: [{ provider: 'sso', schoolPassword: true }] },
    });
    const proof = { type: 'password', password: SCHOOL_PW } as const;
    school = () => new Response('boom', { status: 500 });
    expect(await books().reauthProof({ userId: who.id, proof })).toMatchObject({ ok: false, code: 'auth.errSchoolUnreachable' });
  });

  it('limits the confirmation as sign-in', async () => {
    const who = await signedIn();
    asked = [];
    for (let i = 0; i < 6; i++) await post('/me/reauth', { type: 'password', password: `guess-${i}` }, who.cookie);
    expect(asked).toHaveLength(5);
  });

  it('links a school account in place, by its address and password', async () => {
    const who = known();
    const email = `own${++n}@example.com`;
    const id = await seedUser({ email, password: OWN_PW });
    const cookie = await login(email, OWN_PW);
    const link = (address: string, password: string) => post('/me/identities/sso', { address, password }, cookie);
    expect(await codeOf(await link(who.email, 'no'))).toBe('auth.errInvalidCredentials');
    expect(await codeOf(await link('a@example.com', SCHOOL_PW))).toBe('auth.errSchoolSsoUnavailable');
    const res = await link(who.email, SCHOOL_PW);
    expect(res.status).toBe(200);
    expect(await identityOf(id)).toMatchObject({ subject: `${A}:${who.name}`, email: who.email, school_account: who.name });
    expect(await userOf(email)).toMatchObject({ email });
    // Somebody else's school account cannot be taken, and an old sign-in links nothing.
    const second = `own${++n}@example.com`;
    await seedUser({ email: second, password: OWN_PW });
    const theirs = await login(second, OWN_PW);
    expect(await codeOf(await post('/me/identities/sso', { address: who.email, password: SCHOOL_PW }, theirs))).toBe(
      'auth.errIdentityTaken',
    );
    await d1.prepare('UPDATE auth_sessions SET auth_time = 1').run();
    expect(await codeOf(await post('/me/identities/sso', { address: known().email, password: SCHOOL_PW }, theirs))).toBe(
      'auth.errRecentSignInRequired',
    );
  });

  it('offers to merge the account whose school password was just proven, unless the merge would lose or weaken something', async () => {
    const who = known();
    const link = (cookie: string, w = who) => post('/me/identities/sso', { address: w.email, password: SCHOOL_PW }, cookie);
    const own = async () => {
      const email = `own${++n}@example.com`;
      const id = await seedUser({ email, password: OWN_PW });
      return { id, email, cookie: await login(email, OWN_PW) };
    };
    const holder = await own();
    expect((await link(holder.cookie)).status).toBe(200);
    const offered = async () => (await (await link(keeper.cookie)).json<{ error: Record<string, unknown> }>()).error;

    // The other account asks for a passkey: the school's password alone does not absorb it (as with a Google token).
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(holder.id).run();
    const keeper = await own();
    expect(await codeOf(await link(keeper.cookie))).toBe('auth.errPasskeyNeeded');
    await d1.prepare('UPDATE users SET passkey_required = 0 WHERE id = ?').bind(holder.id).run();

    // An account with a school account of its own gets no offer: the merge would drop the one just proven.
    const second = await own();
    expect((await link(second.cookie, known())).status).toBe(200);
    const refused = await (await link(second.cookie)).json<{ error: Record<string, unknown> }>();
    expect(refused.error).toEqual({ code: 'auth.errIdentityTaken' });

    // Another way in, or a staff role: whoever controls the school password must not carry those off for good.
    expect(await offered()).toEqual({ code: 'auth.errIdentityTaken' });
    await d1.prepare('UPDATE users SET password_hash = NULL WHERE id = ?').bind(holder.id).run();
    await d1
      .prepare("INSERT INTO user_identities (provider, subject, user_id, email_verified, created_at) VALUES ('google', ?, ?, 1, 1)")
      .bind(`g-${holder.id}`, holder.id)
      .run();
    expect(await offered()).toEqual({ code: 'auth.errIdentityTaken' });
    await d1.prepare("DELETE FROM user_identities WHERE user_id = ? AND provider = 'google'").bind(holder.id).run();
    await d1
      .prepare(
        "INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES (?, ?, 'terms_editor', 'global', '', 1)",
      )
      .bind(`r-${holder.id}`, holder.id)
      .run();
    expect(await offered()).toEqual({ code: 'auth.errIdentityTaken' });
    await d1.prepare('DELETE FROM staff_roles WHERE user_id = ?').bind(holder.id).run();

    const taken = await (await link(keeper.cookie)).json<{ error: { code: string; mergeToken: string } }>();
    expect(taken.error.code).toBe('auth.errIdentityTaken');
    const res = await call('POST', '/me/merge', { merge_token: taken.error.mergeToken }, keeper.cookie);
    expect(res.status).toBe(200);
    expect(await identityOf(keeper.id)).toMatchObject({ subject: `${A}:${who.name}` });
    expect(await userOf(holder.email)).toBeNull();
  });

  it('does not promise to reset a school password, account or not', async () => {
    const who = known();
    await seedUser({ email: who.email });
    const forgot = async (email: string) => (await post('/auth/password/forgot', { email, turnstile: 'ok' })).json();
    const expected = { status: 'pending', schoolPassword: true };
    expect(await forgot(who.email)).toEqual(expected);
    expect(await forgot(`nobody${++n}@pwa.edu.tw`)).toEqual(expected);
    expect(await forgot(`nobody${++n}@example.com`)).toEqual({ status: 'pending' });
    expect(mails).toMatchObject([{ kind: 'passwordReset', schoolPassword: true }]);
  });
});

describe('the settings', () => {
  const test = (body: object, cookie = root) => call('POST', `/admin/schools/${A}/sso/test`, body, cookie);
  type Result = { result: { problem: string | null; claims: Record<string, unknown>; mapped: Record<string, unknown> | null } };

  it('refuses addresses and fields that are not allowed', async () => {
    const refused = async (password: object, more: object = {}) =>
      Object.keys((await (await put(settings(password, more))).json<{ error: { fields: object } }>()).error.fields);
    for (const url of ['https://127.0.0.1/x', 'https://cycleuni.com/x', 'https://school.local/x', 'http://pw.school.test/x'])
      expect(await refused({ ...http, url })).toEqual(['url']);
    const ldap = { kind: 'ldap', bind: 'pattern', pattern: 'uid={account},dc=x', host: 'ldap.school.test' };
    for (const host of ['10.0.0.1', 'localhost', 'ldap.school.test:389', 'u@ldap.school.test'])
      expect(await refused({ ...ldap, host })).toEqual(['host']);
    expect(await refused({ ...ldap, pattern: 'uid=admin,dc=x' })).toEqual(['pattern']);
    expect(await refused({ ...ldap, bind: 'service', bindDn: 'cn=r', baseDn: 'dc=x', filter: '(uid=admin)' })).toEqual(['filter']);
    expect(await refused({ ...http, extra: { pwd: 'fixed' } })).toEqual(['extra']);
    expect(await refused(http, { emailDomains: [] })).toEqual(['emailDomains']);
  });

  it('are a draft when a school changes them, and take the secret only where it was entered for', async () => {
    await configure();
    const ownerEmail = `pw-owner${++n}@example.com`;
    const ownerId = await seedUser({ email: ownerEmail, password: OWN_PW });
    await putRole(ownerId, 'school_owner', 'school', A);
    const owner = await login(ownerEmail, OWN_PW);
    const form = settings(http) as Record<string, unknown>;
    delete form.clientSecret;
    const moved = { ...form, password: { ...http, url: 'https://elsewhere.test/check' } };
    const refused = await call('PUT', `/admin/schools/${A}/sso`, moved, owner);
    expect(refused.status).toBe(400);
    const drafted = await call('PUT', `/admin/schools/${A}/sso`, { ...moved, clientSecret: 'other-secret' }, owner);
    const view = await drafted.json<{ sso: { password: { url: string } }; draft: { version: number; password: { url: string } } }>();
    expect(view.sso.password.url).toBe(CHECK);
    expect(view.draft.password.url).toBe('https://elsewhere.test/check');
    // The approved settings are the ones people sign in with meanwhile.
    expect((await signIn(known().email)).status).toBe(200);
    expect((await call('POST', `/admin/schools/${A}/sso/draft/approve`, { version: view.draft.version }, root)).status).toBe(200);
    const row = await d1.prepare('SELECT way, password_json FROM school_sso').first<Record<string, string>>();
    expect(row?.password_json).toContain('elsewhere.test');
  });

  it('are tested with the administrator’s own account, which is kept nowhere', async () => {
    await configure(http, { enabled: false });
    const who = known({ echo: SCHOOL_PW, key: 'is server-secret', name: 'Admin' });
    const run = async (password: string) => (await (await test({ account: who.email, password })).json<Result>()).result;
    const good = await run(SCHOOL_PW);
    expect(good).toMatchObject({ problem: null, mapped: { subject: who.name, email: who.email, name: 'Admin', inDomains: true } });
    expect(JSON.stringify(good)).not.toContain(SCHOOL_PW);
    expect(JSON.stringify(good)).not.toContain('server-secret');
    expect(await userOf(who.email)).toBeNull();
    expect((await run('wrong-one')).problem).toBe('auth.errInvalidCredentials');
    school = () => Response.json({ result: { ok: true } });
    expect((await run(SCHOOL_PW)).problem).toBe('anyPassword');
  });

  it('are not put in use while they take any password: saved, turned on or approved', async () => {
    const fieldsOf = async (res: Response) => [res.status, (await res.json<{ error: { fields?: object } }>()).error.fields];
    const refused = [400, { way: 'takes any password' }];
    const open = () => Response.json({ result: { ok: true } });
    school = open;
    expect(await fieldsOf(await put(settings(http)))).toEqual(refused);
    expect(asked[0]?.body).toMatch(/"uid":"probe-\w+"/);
    await configure(http, { enabled: false }); // off, it opens nothing
    const ownerEmail = `pw-any${++n}@example.com`;
    await putRole(await seedUser({ email: ownerEmail, password: OWN_PW }), 'school_owner', 'school', A);
    const owner = await login(ownerEmail, OWN_PW);
    const form = settings(http) as Record<string, unknown>;
    delete form.clientSecret;
    expect(await fieldsOf(await call('PUT', `/admin/schools/${A}/sso`, form, owner))).toEqual(refused);
    school = undefined;
    expect((await call('PUT', `/admin/schools/${A}/sso`, form, owner)).status).toBe(200);
    const looser = { ...form, password: { ...http, successField: null, successValue: null } };
    const drafted = await call('PUT', `/admin/schools/${A}/sso`, looser, owner);
    const { draft } = await drafted.json<{ draft: { version: number } }>();
    // The fake school answers 200 to a wrong password too: without the field to look at, that would be "right".
    const approve = await call('POST', `/admin/schools/${A}/sso/draft/approve`, { version: draft.version }, root);
    expect(await fieldsOf(approve)).toEqual(refused);
  });

  it('are not tested by redirect for a password way', async () => {
    await configure();
    expect((await test({})).status).toBe(400);
  });
});

describe('logging in by password elsewhere is as before', () => {
  it('asks no school for an address of no password school', async () => {
    const email = `plain${++n}@example.com`;
    await seedUser({ email, password: OWN_PW });
    expect((await signIn(email, OWN_PW)).status).toBe(200);
    expect((await signIn(email, 'no')).status).toBe(401);
    expect(toSchool()).toBe(0);
  });
});
