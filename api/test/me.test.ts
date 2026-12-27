import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAIL_LIMIT_TOTAL } from '../src/services/limits';
import {
  acceptAll,
  call,
  captureEvents,
  captureMail,
  linkParams,
  login,
  post,
  seedUser,
  setAudiences,
  stubIdp,
  stubTurnstile,
  GOOGLE_ISS,
  type Idp,
} from './helpers';
import { app } from '../src/app';
import { shownAvatar } from '../src/lib/avatar';
import { updateProfile } from '../src/services/profile';
import { authUserOf, readStandingRaw } from '../src/services/standing';
import { visibleProfiles } from '../src/services/users';
import { API } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
let n = 0;
async function account(over: { password?: string | null } = {}) {
  const email = `me${++n}@example.com`;
  const id = await seedUser({ email, ...(over.password === null ? {} : { password: over.password ?? PW }) });
  await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  return { id, email, cookie: over.password === null ? '' : await login(email, over.password ?? PW) };
}
const age = (id: string) =>
  d1
    .prepare('UPDATE auth_sessions SET auth_time = ? WHERE user_id = ?')
    .bind(Date.now() - 3_600_000, id)
    .run();

describe('account center', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('needs a UniAuth session', async () => {
    expect((await call('GET', '/me')).status).toBe(401);
    expect((await call('PATCH', '/me', { displayName: 'x' })).status).toBe(401);
  });

  it('reads and edits the profile, and only accepts avatars from the allowed host', async () => {
    const a = await account();
    const me = await (await call('GET', '/me', undefined, a.cookie)).json();
    expect(me).toMatchObject({ id: a.id, email: a.email, hasPassword: true, identities: [], passkeys: 0 });
    const before = (me as { profileVersion: number }).profileVersion;
    const res = await call(
      'PATCH',
      '/me',
      { displayName: 'Ann', givenName: 'A', locale: 'en', avatarUrl: 'https://assets.unibooks.app/a.png' },
      a.cookie,
    );
    expect(await res.json()).toMatchObject({
      user: { displayName: 'A', givenName: 'A', locale: 'en', avatarUrl: 'https://assets.unibooks.app/a.png' },
    });
    expect(
      (await (await call('GET', '/me', undefined, a.cookie)).json<{ profileVersion: number }>()).profileVersion,
    ).toBeGreaterThanOrEqual(before);
    expect((await call('PATCH', '/me', { avatarUrl: 'https://evil.test/a.png' }, a.cookie)).status).toBe(400);
    expect((await call('PATCH', '/me', { displayName: '' }, a.cookie)).status).toBe(400);
    expect((await call('PATCH', '/me', { avatarUrl: null }, a.cookie)).status).toBe(200);
  });

  it('derives the shown name from the family and given name; a display name counts only when both are empty', async () => {
    const a = await account();
    const patch = async (body: unknown) => (await (await call('PATCH', '/me', body, a.cookie)).json<{ user: unknown }>()).user;
    expect(await patch({ displayName: 'Just Me' })).toMatchObject({ displayName: 'Just Me', givenName: null, familyName: null });
    expect(await patch({ displayName: 'Stale', givenName: '恭煥', familyName: '周' })).toMatchObject({ displayName: '周恭煥' });
    expect(await patch({ givenName: '小明' })).toMatchObject({ displayName: '周小明', familyName: '周' }); // one part: the other is kept
    expect(await patch({ displayName: 'Stale' })).toMatchObject({ displayName: '周小明' });
    expect(await patch({ locale: 'en' })).toMatchObject({ displayName: '周小明' });
    expect(await patch({ givenName: null, familyName: '' })).toMatchObject({ displayName: '周小明', givenName: null, familyName: null });
    expect(await patch({ displayName: 'Free', givenName: null, familyName: null })).toMatchObject({ displayName: 'Free' });
    // 50 characters at most, counted as the database counts them (𠮷 is two UTF-16 units).
    expect(await patch({ givenName: '名'.repeat(30), familyName: '𠮷'.repeat(25) })).toMatchObject({
      displayName: '𠮷'.repeat(25) + '名'.repeat(25),
    });
  });

  it('sets a username once, then keeps the cooldown, reserved names and uniqueness', async () => {
    const a = await account();
    const b = await account();
    expect((await call('PUT', '/me/username', { username: '@Ann_01' }, a.cookie)).status).toBe(200);
    expect(await (await call('GET', '/me', undefined, a.cookie)).json()).toMatchObject({ username: 'ann_01' });
    expect((await call('PUT', '/me/username', { username: 'ann_02' }, a.cookie)).status).toBe(429);
    expect(await (await call('PUT', '/me/username', { username: 'ann_01' }, b.cookie)).json()).toEqual({
      error: { code: 'users.errUsernameTaken' },
    });
    expect(await (await call('PUT', '/me/username', { username: 'admin' }, b.cookie)).json()).toEqual({
      error: { code: 'users.errUsernameReserved' },
    });
    expect((await call('PUT', '/me/username', { username: 'no spaces' }, b.cookie)).status).toBe(400);
    await d1.prepare('UPDATE users SET username_changed_at = 1 WHERE id = ?').bind(a.id).run();
    expect((await call('PUT', '/me/username', { username: 'ann_02' }, a.cookie)).status).toBe(200);
  });

  it('asks for a recent sign-in for sensitive changes, and reauth makes the session recent again', async () => {
    const a = await account();
    await age(a.id);
    const res = await call('PUT', '/me/password', { password: 'brand-new-pass', current_password: PW }, a.cookie);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'auth.errRecentSignInRequired' } });
    expect((await call('POST', '/me/reauth', { type: 'password', password: 'wrong-one' }, a.cookie)).status).toBe(401);
    expect((await call('POST', '/me/reauth', { type: 'password', password: PW }, a.cookie)).status).toBe(204);
    expect((await call('PUT', '/me/password', { password: 'brand-new-pass', current_password: PW }, a.cookie)).status).toBe(204);
  });

  it('changes the password: current one required, other browsers signed out, this one kept, products told via token_version', async () => {
    const mail = captureMail();
    const a = await account();
    const other = await login(a.email, PW);
    expect((await call('PUT', '/me/password', { password: 'brand-new-pass', current_password: 'nope-nope' }, a.cookie)).status).toBe(401);
    expect((await call('PUT', '/me/password', { password: 'brand-new-pass' }, a.cookie)).status).toBe(401);
    expect((await call('PUT', '/me/password', { password: 'brand-new-pass', current_password: PW }, a.cookie)).status).toBe(204);
    expect(mail.at(-1)).toMatchObject({ type: 'security_notice', kind: 'passwordChanged', to: a.email });
    expect((await call('GET', '/me', undefined, a.cookie)).status).toBe(200);
    expect((await call('GET', '/me', undefined, other)).status).toBe(401);
    expect((await login(a.email, 'brand-new-pass')).length).toBeGreaterThan(0);
    expect((await d1.prepare('SELECT token_version AS v FROM users WHERE id = ?').bind(a.id).first<{ v: number }>())?.v).toBeGreaterThan(0);
  });

  it('locks the password check of an open session after wrong ones, and counts them toward the total for sign-in', async () => {
    const a = await account();
    for (let i = 0; i < 5; i++) await call('PUT', '/me/password', { password: 'brand-new-pass', current_password: `bad-${i}` }, a.cookie);
    expect((await call('PUT', '/me/password', { password: 'brand-new-pass', current_password: PW }, a.cookie)).status).toBe(429);
    // Other proofs asked of a session share the lock.
    expect((await call('POST', '/me/reauth', { type: 'password', password: PW }, a.cookie)).status).toBe(429);
    const key = `fail:${a.email}`;
    expect(await env.UNIAUTH_KV.get(key, 'json')).toEqual({ total: 5, by: { session: 5 } });
    // The owner still signs in elsewhere, until the total is reached.
    await env.UNIAUTH_KV.put(key, JSON.stringify({ total: FAIL_LIMIT_TOTAL, by: { session: FAIL_LIMIT_TOTAL } }));
    expect((await post('/auth/login', { email: a.email, password: PW, turnstile: 'ok' })).status).toBe(429);
    await env.UNIAUTH_KV.put(key, JSON.stringify({ total: 5, by: { session: 5 } }));
    expect((await post('/auth/login', { email: a.email, password: PW, turnstile: 'ok' })).status).toBe(200);
  });

  it('lists and revokes devices, and ends other sessions when asked', async () => {
    const a = await account();
    const second = await login(a.email, PW);
    const list = await (await call('GET', '/me/sessions', undefined, a.cookie)).json<{ sessions: { id: string; current: boolean }[] }>();
    expect(list.sessions).toHaveLength(2);
    const target = list.sessions.find((s) => !s.current);
    expect(list.sessions.filter((s) => s.current)).toHaveLength(1);
    expect((await call('DELETE', `/me/sessions/${target?.id}`, undefined, a.cookie)).status).toBe(204);
    expect((await call('GET', '/me', undefined, second)).status).toBe(401);
    expect((await call('DELETE', '/me/sessions/nope', undefined, a.cookie)).status).toBe(404);
    const third = await login(a.email, PW);
    expect((await call('POST', '/auth/logout-all', undefined, a.cookie)).status).toBe(204);
    expect((await call('GET', '/me', undefined, third)).status).toBe(401);
    expect((await call('GET', '/me', undefined, a.cookie)).status).toBe(401);
  });

  it('removes the password only when another way to sign in remains', async () => {
    const a = await account();
    const res = await call('DELETE', '/me/password', { current_password: PW }, a.cookie);
    expect(await res.json()).toEqual({ error: { code: 'auth.errLastSignInMethod' } });
    expect((await call('DELETE', '/me/password', {}, a.cookie)).status).toBe(401);
  });

  it('changes the e-mail through a link to the new mailbox, and tells a taken address nothing', async () => {
    const mail = captureMail();
    const a = await account();
    const taken = await account();
    expect((await call('POST', '/me/email', { email: a.email }, a.cookie)).status).toBe(400);
    expect((await call('POST', '/me/email', { email: taken.email }, a.cookie)).status).toBe(202);
    expect(mail.at(-1)).toMatchObject({ type: 'account_exists', to: taken.email });
    expect((await call('POST', '/me/email', { email: 'New.Address@Example.com' }, a.cookie)).status).toBe(202);
    const link = mail.filter((m) => m.type === 'account_link').at(-1);
    expect(link).toMatchObject({ kind: 'emailChange', to: 'new.address@example.com' });
    // The old mailbox hears of the request (with the new address masked), and again when it is done.
    expect(mail.at(-1)).toMatchObject({ type: 'security_notice', kind: 'emailChangeRequested', to: a.email, detail: 'n***@example.com' });
    const params = linkParams(link);
    expect(await (await call('GET', '/me', undefined, a.cookie)).json()).toMatchObject({ email: a.email });
    expect((await post('/auth/email/change', params)).status).toBe(204);
    expect(mail.at(-1)).toMatchObject({ type: 'security_notice', kind: 'emailChanged', to: a.email });
    expect((await post('/auth/email/change', params)).status).toBe(400);
    expect((await login('new.address@example.com', PW)).length).toBeGreaterThan(0);
    expect((await post('/auth/login', { email: a.email, password: PW, turnstile: 'ok' })).status).toBe(401);
    expect((await call('GET', '/me', undefined, a.cookie)).status).toBe(401);
  });

  it('refuses an e-mail change link whose address was taken in the meantime', async () => {
    const mail = captureMail();
    const a = await account();
    await call('POST', '/me/email', { email: 'race@example.com' }, a.cookie);
    await seedUser({ email: 'race@example.com' });
    expect(await (await post('/auth/email/change', linkParams(mail.filter((m) => m.type === 'account_link').at(-1)))).json()).toEqual({
      error: { code: 'users.errEmailTaken' },
    });
  });

  it('overview: the account page data comes in one request, and needs a session', async () => {
    const a = await account();
    await login(a.email, PW);
    const res = await call('GET', '/me/overview', undefined, a.cookie);
    expect(res.status).toBe(200);
    const body = await res.json<{
      me: { id: string; email: string };
      passkeys: unknown[];
      sessions: { current: boolean }[];
      products: unknown[];
    }>();
    expect(body.me).toMatchObject({ id: a.id, email: a.email });
    expect(body.passkeys).toEqual([]);
    expect(body.sessions.filter((s) => s.current)).toHaveLength(1);
    expect(body.products).toEqual([]);
    expect('school' in body).toBe(true);
    expect((await call('GET', '/me/overview')).status).toBe(401);
  });

  it('lists products and consents', async () => {
    const a = await account();
    await d1
      .prepare("INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unibooks', 1, 2)")
      .bind(a.id)
      .run();
    expect(await (await call('GET', '/me/products', undefined, a.cookie)).json()).toMatchObject({
      products: [{ clientId: 'unibooks', firstSeenAt: 1, lastSeenAt: 2 }],
    });
    const version = (await d1.prepare("SELECT value FROM platform_settings WHERE key = 'terms.cycleuni'").first<{ value: string }>())
      ?.value;
    expect((await call('POST', '/me/consents', { document: 'cycleuni', version: 'old' }, a.cookie)).status).toBe(409);
    expect((await call('POST', '/me/consents', { document: 'cycleuni', version }, a.cookie)).status).toBe(204);
    expect(await (await call('GET', '/me/consents', undefined, a.cookie)).json()).toMatchObject({
      consents: [{ document: 'cycleuni', version }],
    });
  });

  it('deletes the account: needs a recent sign-in, releases the address, ends sessions, tells the products', async () => {
    const a = await account();
    await d1
      .prepare("INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unicou', 1, 2)")
      .bind(a.id)
      .run();
    const sent: unknown[] = [];
    vi.spyOn(env.UNIAUTH_EVENTS_UNICOU, 'send').mockImplementation((m) => {
      sent.push(m);
      return Promise.resolve(undefined as never);
    });
    await d1.prepare("UPDATE users SET lock_reason = 'leftover text' WHERE id = ?").bind(a.id).run();
    await age(a.id);
    expect((await call('DELETE', '/me', undefined, a.cookie)).status).toBe(401);
    await call('POST', '/me/reauth', { type: 'password', password: PW }, a.cookie);
    expect((await call('DELETE', '/me', undefined, a.cookie)).status).toBe(204);
    expect(sent).toMatchObject([{ type: 'account.deleted', userId: a.id }]);
    expect((await call('GET', '/me', undefined, a.cookie)).status).toBe(401);
    expect((await post('/auth/login', { email: a.email, password: PW, turnstile: 'ok' })).status).toBe(401);
    const row = await d1
      .prepare('SELECT deleted_at, password_hash, email FROM users WHERE id = ?')
      .bind(a.id)
      .first<{ deleted_at: number | null; password_hash: string | null; email: string }>();
    expect(row?.deleted_at).not.toBeNull();
    expect(row?.password_hash).toBeNull();
    expect(row?.email).not.toBe(a.email);
    expect((await d1.prepare('SELECT lock_reason AS r FROM users WHERE id = ?').bind(a.id).first<{ r: string | null }>())?.r).toBeNull();
    await seedUser({ email: a.email }); // the address is free again
  });

  it('deletes the sessions, consents and product list outright, keeps sanctions and audit ids, and still tells every product', async () => {
    const a = await account();
    const other = await account(); // must stay untouched
    for (const who of [a, other]) {
      await acceptAll(who.cookie, ['cycleuni', 'unibooks']);
      for (const client of ['unibooks', 'unicou']) {
        await d1
          .prepare('INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, ?, 1, 2)')
          .bind(who.id, client)
          .run();
      }
    }
    // Two more sessions of the person: one revoked, one from a school sign-in (carries the school and a hashed IP).
    await d1
      .prepare(
        "INSERT INTO auth_sessions (sid_hash, user_id, auth_time, amr, ip_hash, user_agent, created_at, last_seen_at, expires_at, revoked_at, school_id, affiliation) VALUES ('sid-old', ?1, 1, '[]', 'iphash', 'UA', 1, 1, 9999999999999, 5, NULL, NULL), ('sid-school', ?1, 1, '[\"sso\"]', 'iphash', 'UA', 1, 1, 9999999999999, NULL, 'TW-X', 'student')",
      )
      .bind(a.id)
      .run();
    await d1
      .prepare(
        "INSERT INTO account_sanctions (id, user_id, kind, reason_code, public_note, internal_note, appeal_url, starts_at, created_at) VALUES ('san-del-1', ?, 'ban', 'abuse', 'shown to person', 'staff only', 'https://example.com/appeal', 1, 1)",
      )
      .bind(a.id)
      .run();
    await d1
      .prepare("INSERT INTO audit_events (id, at, actor_id, actor_kind, action) VALUES ('aud-del-1', 1, ?, 'user', 'auth.login')")
      .bind(a.id)
      .run();
    const count = async (table: string, who: string) =>
      (await d1.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).bind(who).first<{ n: number }>())?.n;
    expect(await count('auth_sessions', a.id)).toBe(3);
    expect(await count('user_consents', a.id)).toBeGreaterThan(0);

    const events = captureEvents();
    await call('POST', '/me/reauth', { type: 'password', password: PW }, a.cookie);
    expect((await call('DELETE', '/me', undefined, a.cookie)).status).toBe(204);

    expect(await count('auth_sessions', a.id)).toBe(0); // deleted, not just revoked
    expect(await count('user_consents', a.id)).toBe(0);
    expect(await count('user_products', a.id)).toBe(0);
    expect(await count('account_sanctions', a.id)).toBe(1); // safety: kept
    // free text gone, the rest kept, the open ban closed by the deletion
    const san = await d1
      .prepare(
        "SELECT kind, reason_code, public_note, internal_note, appeal_url, starts_at, lifted_at, lift_reason FROM account_sanctions WHERE id = 'san-del-1'",
      )
      .first();
    expect(san).toMatchObject({
      kind: 'ban',
      reason_code: 'abuse',
      public_note: null,
      internal_note: null,
      appeal_url: 'https://example.com/appeal',
      starts_at: 1,
      lift_reason: 'account_deleted',
    });
    expect(san?.lifted_at).toBeGreaterThan(1);
    expect(
      (
        await d1
          .prepare('SELECT last_login_at, deleted_at FROM users WHERE id = ?')
          .bind(a.id)
          .first<{ last_login_at: number | null; deleted_at: number }>()
      )?.last_login_at,
    ).not.toBeNull();
    expect((await d1.prepare("SELECT actor_id FROM audit_events WHERE id = 'aud-del-1'").first<{ actor_id: string }>())?.actor_id).toBe(
      a.id,
    );
    expect(
      (
        await d1
          .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE actor_id = ? AND action = 'account.deleted'")
          .bind(a.id)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
    // someone else's rows are not touched
    expect(await count('auth_sessions', other.id)).toBe(1);
    expect(await count('user_consents', other.id)).toBeGreaterThan(0);
    expect(await count('user_products', other.id)).toBe(2);
    // the person's product list was read before it was deleted: both products hear account.deleted
    expect(events.books).toMatchObject([{ type: 'account.deleted', userId: a.id }]);
    expect(events.cou).toMatchObject([{ type: 'account.deleted', userId: a.id }]);
    expect(
      (await d1.prepare('SELECT deleted_at FROM users WHERE id = ?').bind(a.id).first<{ deleted_at: number }>())?.deleted_at,
    ).not.toBeNull();
  });
});

describe('linking sign-in methods', () => {
  let idp: Idp;
  beforeEach(async () => {
    stubTurnstile();
    setAudiences();
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());
  const claims = (sub: string) => ({
    iss: GOOGLE_ISS,
    aud: 'gid.apps.googleusercontent.com',
    sub,
    email: `${sub}@example.com`,
    email_verified: true,
  });
  const withGoogle = { ...env, GOOGLE_CLIENT_IDS: 'gid.apps.googleusercontent.com' };
  const send = async (method: string, path: string, body: unknown, cookie: string) =>
    app.request(
      `${API}${path}`,
      { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Cookie: cookie } },
      withGoogle,
    );

  it('links Google, refuses one that belongs to someone else, and keeps the last method', async () => {
    const a = await account();
    const res = await send('POST', '/me/identities/google', { credential: await idp.mint(claims('lnk-a')) }, a.cookie);
    expect(await res.json()).toMatchObject({ identities: [{ provider: 'google' }] });
    expect((await send('POST', '/me/identities/google', { credential: await idp.mint(claims('lnk-b')) }, a.cookie)).status).toBe(409);

    const b = await account();
    expect(
      await (await send('POST', '/me/identities/google', { credential: await idp.mint(claims('lnk-a')) }, b.cookie)).json(),
    ).toMatchObject({
      error: { code: 'auth.errIdentityTaken' },
    });

    expect(await (await call('DELETE', '/me/identities/google', undefined, a.cookie)).json()).toMatchObject({ identities: [] }); // password remains
    await send('POST', '/me/identities/google', { credential: await idp.mint(claims('lnk-a')) }, a.cookie);
    await call('DELETE', '/me/password', { current_password: PW }, a.cookie); // google remains
    expect(await (await call('DELETE', '/me/identities/google', undefined, a.cookie)).json()).toEqual({
      error: { code: 'auth.errLastSignInMethod' },
    });
    expect((await call('DELETE', '/me/identities/apple', undefined, a.cookie)).status).toBe(404);
  });

  it('linking Google sets the avatar, unlinking clears one that came from Google and leaves any other', async () => {
    const a = await account();
    const avatar = async () => {
      const me = await (await call('GET', '/me', undefined, a.cookie)).json<{ avatarUrl: string | null; profileVersion: number }>();
      const { me: seen } = await (await call('GET', '/me/overview', undefined, a.cookie)).json<{ me: { avatarUrl: string | null } }>();
      expect(seen.avatarUrl).toBe(me.avatarUrl);
      return me;
    };
    const picture = 'https://lh3.googleusercontent.com/a/me';
    const link = async () =>
      send('POST', '/me/identities/google', { credential: await idp.mint({ ...claims('av-a'), picture }) }, a.cookie);
    const unlink = () => call('DELETE', '/me/identities/google', undefined, a.cookie);
    expect((await link()).status).toBe(200);
    const linked = await avatar();
    expect(linked.avatarUrl).toBe(picture);
    expect((await unlink()).status).toBe(200);
    const unlinked = await avatar();
    expect(unlinked.avatarUrl).toBeNull();
    expect(unlinked.profileVersion).toBeGreaterThan(linked.profileVersion);

    for (const other of ['https://assets.unibooks.app/a.png', 'https://evilgoogleusercontent.com/a']) {
      await link();
      await d1.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').bind(other, a.id).run();
      expect((await unlink()).status).toBe(200);
      expect((await avatar()).avatarUrl).toBe(other);
    }
  });

  it('the picture is for its owner, their friends or everyone; only the last is given out without saying whom it is for', async () => {
    const a = await account();
    const picture = 'https://lh3.googleusercontent.com/a/me';
    const minted = await idp.mint({ ...claims('show-a'), picture });
    expect((await send('POST', '/me/identities/google', { credential: minted }, a.cookie)).status).toBe(200);
    const set = async (patch: object) => (await call('PATCH', '/me', patch, a.cookie)).status;
    const seen = async () => {
      const me = await (
        await call('GET', '/me', undefined, a.cookie)
      ).json<{ avatarUrl: string | null; picture: string | null; avatarVisibility: string; showAvatar: boolean; profileVersion: number }>();
      const [other] = await visibleProfiles(env, [a.id]);
      const { user } = await readStandingRaw(env, a.id);
      if (!other || !user) throw new Error('the account is missing');
      const given = authUserOf(user);
      expect(given).toMatchObject({ picture: me.picture, avatarVisibility: me.avatarVisibility });
      return { me, open: [me.avatarUrl, shownAvatar(other), given.avatarUrl] };
    };
    const before = await seen();
    expect(before.open).toEqual([picture, picture, picture]);
    expect(before.me).toMatchObject({ picture, avatarVisibility: 'everyone', showAvatar: true });

    expect(await set({ avatarVisibility: 'nobody' })).toBe(400);
    let version = before.me.profileVersion;
    for (const avatarVisibility of ['friends', 'self'] as const) {
      expect(await set({ avatarVisibility })).toBe(200);
      const now = await seen();
      expect(now.open).toEqual([null, null, null]);
      expect(now.me).toMatchObject({ picture, avatarVisibility, showAvatar: false });
      expect(now.me.profileVersion).toBeGreaterThan(version); // what makes the products' copies follow
      version = now.me.profileVersion;
    }

    // A new picture from Google does not change who sees it.
    const again = await idp.mint({ ...claims('show-a'), picture: `${picture}2` });
    expect((await send('POST', '/me/identities/google', { credential: again }, a.cookie)).status).toBe(200);
    expect((await seen()).me).toMatchObject({ avatarUrl: null, picture: `${picture}2`, avatarVisibility: 'self' });

    // An account page still open from when this was a switch.
    expect(await set({ showAvatar: 'no' })).toBe(400);
    expect(await set({ showAvatar: true })).toBe(200);
    expect((await seen()).open).toEqual([`${picture}2`, `${picture}2`, `${picture}2`]);
    expect(await set({ showAvatar: false })).toBe(200);
    expect((await seen()).me.avatarVisibility).toBe('self');
  });

  it('a change of who sees the picture is told to the products that know the person; other edits and a repeat are not', async () => {
    const a = await account();
    await d1
      .prepare("INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unicou', 1, 1)")
      .bind(a.id)
      .run();
    const sent: unknown[] = [];
    const queue = { send: (m: unknown) => Promise.resolve(void sent.push(m)) } as unknown as Queue;
    const other = { send: () => Promise.reject(new Error('does not know the person')) } as unknown as Queue;
    const told = { ...env, UNIAUTH_EVENTS_UNICOU: queue, UNIAUTH_EVENTS_UNIBOOKS: other };
    await updateProfile(told, a.id, { givenName: 'New', avatarVisibility: 'everyone' });
    expect(sent).toEqual([]);
    await updateProfile(told, a.id, { avatarVisibility: 'friends' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'profile.changed', userId: a.id, v: 1 });
    expect(sent[0]).not.toHaveProperty('standing');
    expect((await d1.prepare('SELECT COUNT(*)::int AS n FROM event_outbox').first<{ n: number }>())?.n).toBe(0);
  });

  it('refuses to bind Google or a passkey to an account whose address was never confirmed (pre-registration takeover)', async () => {
    const a = await account();
    await d1.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?').bind(a.id).run();
    const link = await send('POST', '/me/identities/google', { credential: await idp.mint(claims('pre-a')) }, a.cookie);
    expect(link.status).toBe(403);
    expect(await link.json()).toMatchObject({ error: { code: 'auth.errEmailUnverified' } });
    const options = await call('POST', '/me/passkeys/register/options', undefined, a.cookie);
    expect(options.status).toBe(403);
    expect(await d1.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?').bind(a.id).first()).toEqual({ n: 0 });
  });

  it('reauthenticates with the linked Google account', async () => {
    const a = await account();
    await send('POST', '/me/identities/google', { credential: await idp.mint(claims('re-a')) }, a.cookie);
    await age(a.id);
    const stranger = await send('POST', '/me/reauth', { type: 'google', credential: await idp.mint(claims('re-other')) }, a.cookie);
    expect(stranger.status).toBe(401);
    const ok = await send('POST', '/me/reauth', { type: 'google', credential: await idp.mint(claims('re-a')) }, a.cookie);
    expect(ok.status).toBe(204);
    expect((await call('PUT', '/me/password', { password: 'brand-new-pass', current_password: PW }, a.cookie)).status).toBe(204);
  });
});
