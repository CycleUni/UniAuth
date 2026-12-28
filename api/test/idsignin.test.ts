import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/lib/crypto';
import { FAIL_LIMIT } from '../src/services/limits';
import {
  API,
  APPLE_ISS,
  GOOGLE_ISS,
  books,
  captureMail,
  cou,
  linkParams,
  post,
  rebindTokenOf,
  seedUser,
  setAudiences,
  stubIdp,
  type Idp,
  NONCE,
} from './helpers';
import { d1 } from './pg';

const GID = 'gid.apps.googleusercontent.com';
const AID = 'com.cycleuni.app';
const google = (sub: string, over: Record<string, unknown> = {}) => ({
  iss: GOOGLE_ISS,
  aud: GID,
  sub,
  email: `${sub}@example.com`,
  email_verified: true,
  name: `Name ${sub}`,
  ...over,
});
const ask = (credential: string, extra: Record<string, unknown> = {}) =>
  books().signInWithIdToken({ provider: 'google', credential, clientIp: '203.0.113.7', nonce: NONCE, ...extra });

describe('signInWithIdToken', () => {
  let idp: Idp;
  beforeAll(() => {
    setAudiences();
  });
  beforeEach(async () => {
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  it('creates a confirmed account on first Google sign-in and recognises it afterwards', async () => {
    const first = await ask(await idp.mint(google('g1')));
    expect(first).toMatchObject({
      ok: true,
      data: { isNewToProduct: true, ctx: { amr: ['google'] }, user: { email: 'g1@example.com', emailVerified: true, hasPassword: false } },
    });
    const id = first.ok ? first.data.user.id : '';
    const again = await ask(await idp.mint(google('g1', { email: 'changed@example.com' })));
    expect(again).toMatchObject({ ok: true, data: { isNewToProduct: false, user: { id } } });
  });

  it('stores Google given/family name in the name fields, backfills them later, and never overwrites typed values', async () => {
    const claims = { name: '恭煥 周', given_name: '恭煥', family_name: '周' };
    const first = await ask(await idp.mint(google('gn', claims)));
    expect(first).toMatchObject({ ok: true, data: { user: { displayName: '周恭煥', givenName: '恭煥', familyName: '周' } } });
    const id = first.ok ? first.data.user.id : '';
    // An account created before the claims were read: the next Google sign-in fills the empty fields.
    await d1.prepare("UPDATE users SET given_name = NULL, family_name = NULL, display_name = '恭煥 周' WHERE id = ?").bind(id).run();
    expect(await ask(await idp.mint(google('gn', claims)))).toMatchObject({
      ok: true,
      data: { user: { displayName: '周恭煥', givenName: '恭煥', familyName: '周' } },
    });
    // Values the person typed themselves win over the provider profile.
    await d1.prepare("UPDATE users SET given_name = '自訂' WHERE id = ?").bind(id).run();
    expect(await ask(await idp.mint(google('gn', claims)))).toMatchObject({
      ok: true,
      data: { user: { displayName: '周自訂', givenName: '自訂', familyName: '周' } },
    });
  });

  it('uses the whole provider name only when the provider sends no parts', async () => {
    const whole = await ask(await idp.mint(google('whole', { name: '周 恭煥' })));
    expect(whole).toMatchObject({ ok: true, data: { user: { displayName: '周 恭煥', givenName: null, familyName: null } } });
    const bare = await ask(await idp.mint(google('bare', { name: undefined })));
    expect(bare).toMatchObject({ ok: true, data: { user: { displayName: 'bare' } } });
    // The app's own `name` does not win over the parts either.
    const parts = await ask(await idp.mint(google('parts', { given_name: 'Ada', family_name: 'Lovelace' })), { name: 'Countess' });
    expect(parts).toMatchObject({ ok: true, data: { user: { displayName: 'Ada Lovelace' } } });
  });

  it('refreshes the avatar at each Google sign-in, and no other sign-in touches it', async () => {
    const pic = (n: string) => `https://lh3.googleusercontent.com/a/${n}`;
    const signIn = async (over: Record<string, unknown>) => {
      const res = await ask(await idp.mint(google('av', over)));
      return res.ok ? res.data.user : expect.fail(res.code);
    };
    const first = await signIn({ picture: pic('one') });
    expect(first.avatarUrl).toBe(pic('one'));
    const same = await signIn({ picture: pic('one') });
    expect(same).toMatchObject({ avatarUrl: pic('one'), profileVersion: first.profileVersion }); // unchanged: nothing written
    const changed = await signIn({ picture: pic('two') });
    expect(changed.avatarUrl).toBe(pic('two'));
    expect(changed.profileVersion).toBeGreaterThan(first.profileVersion); // how a product's mirror notices
    expect((await signIn({})).avatarUrl).toBe(pic('two')); // a token without a picture says nothing about it

    const apple = await books().signInWithIdToken({
      provider: 'apple',
      credential: await idp.mint({
        iss: APPLE_ISS,
        aud: AID,
        sub: 'ap-av',
        email: 'av@example.com',
        email_verified: 'true',
        nonce: await sha256Hex('raw'),
      }),
      nonce: 'raw',
    });
    expect(apple).toMatchObject({ ok: true, data: { user: { id: first.id, avatarUrl: pic('two') } } });
  });

  it('gives an existing account the Google avatar when its e-mail links it', async () => {
    const id = await seedUser({ email: 'avlink@example.com', password: 'right-password' });
    const picture = 'https://lh3.googleusercontent.com/a/link';
    expect(await ask(await idp.mint(google('avlink', { picture })))).toMatchObject({
      ok: true,
      data: { user: { id, avatarUrl: picture } },
    });
  });

  it('stores the name parts Apple shares with the app, composing the display name when none is sent', async () => {
    const claims = {
      iss: APPLE_ISS,
      aud: AID,
      sub: 'ap-n',
      email: 'ap-n@example.com',
      email_verified: 'true',
      nonce: await sha256Hex('raw'),
    };
    const res = await books().signInWithIdToken({
      provider: 'apple',
      credential: await idp.mint(claims),
      nonce: 'raw',
      givenName: '小明',
      familyName: '王',
    });
    expect(res).toMatchObject({ ok: true, data: { user: { displayName: '王小明', givenName: '小明', familyName: '王' } } });
  });

  it('refuses a token that is not valid for this product', async () => {
    const bad = { ok: false, code: 'auth.errIdTokenInvalid', status: 401 };
    expect(await ask(await idp.mint(google('a', { aud: 'someone-else' })))).toMatchObject(bad);
    expect(await ask(await idp.mint(google('b', { iss: 'https://evil.test' })))).toMatchObject(bad);
    expect(await ask(await idp.mint(google('c', { exp: Math.floor(Date.now() / 1000) - 3600 })))).toMatchObject(bad);
    expect(await ask(await idp.mint(google('d'), { key: idp.otherKey }))).toMatchObject(bad); // signed with a key the provider never published
    expect(await ask(await idp.mint(google('e'), { kid: 'unknown' }))).toMatchObject(bad);
    expect(await ask('not.a.jwt')).toMatchObject(bad);
  });

  it('needs a verified e-mail for anything but an already linked account', async () => {
    expect(await ask(await idp.mint(google('u1', { email_verified: false })))).toMatchObject({ code: 'auth.errEmailUnverified' });
    expect(await ask(await idp.mint(google('u2', { email: undefined })))).toMatchObject({ code: 'auth.errEmailUnverified' });
  });

  it('binds the token to the raw nonce when it carries one (and always for Apple)', async () => {
    const claims = google('n1', { nonce: await sha256Hex('raw-nonce') });
    expect(await ask(await idp.mint(claims))).toMatchObject({ code: 'auth.errIdTokenInvalid' });
    expect(await ask(await idp.mint(claims), { nonce: 'other' })).toMatchObject({ code: 'auth.errIdTokenInvalid' });
    expect((await ask(await idp.mint(claims), { nonce: 'raw-nonce' })).ok).toBe(true);

    const apple = { iss: APPLE_ISS, aud: AID, sub: 'ap1', email: 'ap1@example.com', email_verified: 'true' };
    const call = (credential: string, nonce?: string) => books().signInWithIdToken({ provider: 'apple', credential, nonce });
    expect(await call(await idp.mint(apple))).toMatchObject({ code: 'auth.errIdTokenInvalid' });
    const bound = { ...apple, sub: 'ap2', email: 'ap2@example.com', nonce: await sha256Hex('apple-raw') };
    expect(await call(await idp.mint(bound), 'apple-raw')).toMatchObject({ ok: true, data: { ctx: { amr: ['apple'] } } });
  });

  it('links to an existing confirmed account with the same e-mail, keeping its password and id', async () => {
    const id = await seedUser({ email: 'join@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    const res = await ask(await idp.mint(google('join', { sub: 'gj', email: 'join@example.com' })));
    expect(res).toMatchObject({ ok: true, data: { user: { id, hasPassword: true } } });
    const identity = await d1
      .prepare('SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?')
      .bind('google', 'gj')
      .first<{ user_id: string }>();
    expect(identity?.user_id).toBe(id);
  });

  it('strips the password of an unconfirmed look-alike account before linking (pre-registration takeover)', async () => {
    const id = await seedUser({ email: 'victim@example.com', password: 'attacker-chosen', verified: false });
    const res = await ask(await idp.mint(google('vic', { email: 'victim@example.com' })));
    expect(res).toMatchObject({ ok: true, data: { user: { id, hasPassword: false, emailVerified: true, tokenVersion: 1 } } });
    expect((await post('/auth/login', { email: 'victim@example.com', password: 'attacker-chosen', turnstile: 'ok' })).status).toBe(401);
  });

  it('takes the profile from the provider when it claims an unconfirmed registration, not from whoever typed the form', async () => {
    const mail = captureMail();
    const email = 'typed@example.com';
    await books().register({ email, password: 'long-enough-pw', displayName: 'Typed Name', turnstileToken: 'ok', clientIp: '203.0.113.8' });
    expect(mail).toHaveLength(1);
    const claims = { email, name: '恭煥 周', given_name: '恭煥', family_name: '周', picture: 'https://img.test/a.png' };
    const profile = { displayName: '周恭煥', givenName: '恭煥', familyName: '周', avatarUrl: 'https://img.test/a.png' };
    expect(await ask(await idp.mint(google('typed', claims)))).toMatchObject({ ok: true, data: { user: profile } });
    // Neither the old confirmation link nor another sign-up on the now confirmed address brings a typed name back.
    // The link is dead too: it carries the password chosen at sign-up, which must never open the claimed account.
    expect((await post('/auth/email/verify', linkParams(mail[0]))).status).toBe(400);
    expect((await post('/auth/login', { email, password: 'long-enough-pw', turnstile: 'ok' })).status).toBe(401);
    await books().register({
      email,
      password: 'long-enough-pw',
      displayName: 'Typed Again',
      turnstileToken: 'ok',
      clientIp: '203.0.113.8',
    });
    expect(await ask(await idp.mint(google('typed', claims)))).toMatchObject({ ok: true, data: { user: profile } });
  });

  it('without a provider name, a claimed registration gets the default name and a claimed invite keeps its own', async () => {
    captureMail();
    const apple = async (sub: string, email: string) =>
      books().signInWithIdToken({
        provider: 'apple',
        credential: await idp.mint({ iss: APPLE_ISS, aud: AID, sub, email, email_verified: 'true', nonce: await sha256Hex('raw') }),
        nonce: 'raw',
      });
    await books().register({
      email: 'noname@example.com',
      password: 'long-enough-pw',
      displayName: 'Typed Name',
      turnstileToken: 'ok',
      clientIp: '203.0.113.9',
    });
    expect(await apple('nn', 'noname@example.com')).toMatchObject({ ok: true, data: { user: { displayName: 'noname' } } });
    await cou().createInvite({ email: 'roster@example.com', displayName: 'Roster Name' });
    expect(await apple('ro', 'roster@example.com')).toMatchObject({ ok: true, data: { user: { displayName: 'Roster Name' } } });
  });

  it('returns a rebind token when the account already has another Google account, and rebinds only with proof', async () => {
    const id = await seedUser({ email: 'two@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    expect((await ask(await idp.mint(google('old', { email: 'two@example.com' })))).ok).toBe(true);

    const clash = await ask(await idp.mint(google('new', { email: 'two@example.com' })));
    expect(clash).toMatchObject({
      ok: false,
      code: 'auth.errGoogleAccountMismatch',
      status: 409,
      extra: { email: 't***@example.com', methods: ['password', 'google'] },
    });
    const rebindToken = rebindTokenOf(clash);

    const wrong = await books().rebind({ rebindToken, proof: { type: 'password', password: 'nope' } });
    expect(wrong).toMatchObject({ code: 'auth.errInvalidCredentials' });
    const done = await books().rebind({ rebindToken, proof: { type: 'password', password: 'right-password' } });
    expect(done).toMatchObject({ ok: true, data: { user: { id } } });

    expect((await ask(await idp.mint(google('new', { email: 'two@example.com' })))).ok).toBe(true);
    expect(await ask(await idp.mint(google('old', { email: 'two@example.com' })))).toMatchObject({ code: 'auth.errGoogleAccountMismatch' });
    expect(await books().rebind({ rebindToken, proof: { type: 'password', password: 'right-password' } })).toMatchObject({
      code: 'auth.errRebindTokenInvalid',
    });
  });

  it('lets the mailbox owner claim a roster invite with Google', async () => {
    const invited = await cou().createInvite({ email: 'claim@example.com' });
    const id = invited.ok ? invited.data.userId : '';
    const res = await ask(await idp.mint(google('claimer', { email: 'claim@example.com' })));
    expect(res).toMatchObject({ ok: true, data: { user: { id, emailVerified: true } } });
    const row = await d1.prepare('SELECT activated_at FROM users WHERE id = ?').bind(id).first<{ activated_at: number | null }>();
    expect(row?.activated_at).not.toBeNull();
  });

  it('counts wrong rebind passwords toward the same lockout as sign-in', async () => {
    const id = await seedUser({ email: 'guess@example.com', password: 'right-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    await ask(await idp.mint(google('gu-old', { email: 'guess@example.com' })));
    const clash = await ask(await idp.mint(google('gu-new', { email: 'guess@example.com' })));
    const rebindToken = rebindTokenOf(clash);
    for (let i = 0; i < FAIL_LIMIT; i++) {
      expect(await books().rebind({ rebindToken, proof: { type: 'password', password: `wrong-${i}` } })).toMatchObject({
        code: 'auth.errInvalidCredentials',
      });
    }
    expect(await books().rebind({ rebindToken, proof: { type: 'password', password: 'right-password' } })).toMatchObject({
      code: 'common.errThrottled',
    });
    expect((await post('/auth/login', { email: 'guess@example.com', password: 'right-password', turnstile: 'ok' })).status).toBe(429);
  });

  it('can rebind with the currently bound provider account as proof', async () => {
    const id = await seedUser({ email: 'prov@example.com' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    await ask(await idp.mint(google('p-old', { email: 'prov@example.com' })));
    const clash = await ask(await idp.mint(google('p-new', { email: 'prov@example.com' })));
    const rebindToken = rebindTokenOf(clash);
    const proof = { type: 'google', credential: await idp.mint(google('p-old', { email: 'prov@example.com' })), nonce: NONCE };
    expect(await books().rebind({ rebindToken, proof })).toMatchObject({ ok: true, data: { user: { id } } });
  });

  it('with two-step verification on, a password alone does not move the binding to another Google account', async () => {
    const email = 'two-move@example.com';
    const id = await seedUser({ email, password: 'right-password' });
    await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    await ask(await idp.mint(google('mv-old', { email })));
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    const rebindToken = rebindTokenOf(await ask(await idp.mint(google('mv-new', { email }))));
    const refused = await books().rebind({ rebindToken, proof: { type: 'password', password: 'right-password' } });
    expect(refused).toMatchObject({ ok: false, code: 'auth.errSecondFactorRequired' });
    const row = await d1.prepare('SELECT subject FROM user_identities WHERE user_id = ?').bind(id).first<{ subject: string }>();
    expect(row?.subject).toBe('mv-old');
  });

  it('signs in to an account with two-step verification on, but not to a locked one', async () => {
    const first = await ask(await idp.mint(google('lk')));
    const id = first.ok ? first.data.user.id : '';
    await d1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(id).run();
    expect(await ask(await idp.mint(google('lk')))).toMatchObject({ ok: true, data: { user: { id } } });
    await d1.prepare('UPDATE users SET passkey_required = 0, is_active = 0 WHERE id = ?').bind(id).run();
    expect(await ask(await idp.mint(google('lk')))).toMatchObject({ code: 'auth.errAccountDisabled' });
  });

  it('is not configured for a product without audiences', async () => {
    setAudiences([], []);
    try {
      expect(await ask(await idp.mint(google('nc')))).toMatchObject({ code: 'auth.errProviderNotConfigured', status: 503 });
    } finally {
      setAudiences();
    }
  });
});

describe('POST /auth/google (hosted page)', () => {
  let idp: Idp;
  beforeEach(async () => {
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  it('is unavailable until a Google client id is configured, then starts a UniAuth session', async () => {
    const body = JSON.stringify({ credential: await idp.mint(google('web1')), nonce: NONCE });
    const headers = { 'Content-Type': 'application/json' };
    expect((await app.request(`${API}/auth/google`, { method: 'POST', body, headers }, env)).status).toBe(503);

    const configured = { ...env, GOOGLE_CLIENT_IDS: `other,${GID}` };
    const res = await app.request(`${API}/auth/google`, { method: 'POST', body, headers }, configured);
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('__Secure-ua_sid=');
    expect(res.headers.get('set-cookie')).toContain('Path=/account');
  });
});
