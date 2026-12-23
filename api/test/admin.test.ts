import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { API, call, login, post, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

let adminCookie: string | undefined;
async function admin() {
  if (adminCookie) return adminCookie;
  const id = await seedUser({ email: 'ops@example.com', password: 'right-password' });
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
  adminCookie = await login('ops@example.com', 'right-password');
  return adminCookie;
}

describe('administration', () => {
  let cookie: string;
  let events: unknown[];
  beforeEach(async () => {
    stubTurnstile();
    cookie = await admin();
    events = [];
    for (const q of [env.UNIAUTH_EVENTS_UNIBOOKS, env.UNIAUTH_EVENTS_UNICOU]) {
      vi.spyOn(q, 'send').mockImplementation((m) => {
        events.push(m);
        return Promise.resolve(undefined as never);
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('finds users by e-mail prefix, username or id, and shows details without secrets', async () => {
    const id = await seedUser({ email: 'findme@example.com', password: 'right-password', username: 'findme' });
    await d1
      .prepare("INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unibooks', 1, 2)")
      .bind(id)
      .run();
    for (const q of ['findme@exa', '@findme', id]) {
      expect(await (await call('GET', `/admin/users?q=${encodeURIComponent(q)}`, undefined, cookie)).json()).toMatchObject({
        users: [{ id, email: 'findme@example.com' }],
      });
    }
    expect((await call('GET', '/admin/users?q=a', undefined, cookie)).status).toBe(400);
    expect(await (await call('GET', '/admin/users?q=%25%25', undefined, cookie)).json()).toEqual({
      users: [],
      total: 0,
      nextCursor: null,
    }); // % is not a wildcard

    const res = await call('GET', `/admin/users/${id}`, undefined, cookie);
    const body = await res.json<{ user: Record<string, unknown>; products: unknown[] }>();
    expect(body.user).toMatchObject({ id, has_password: 1 });
    expect(JSON.stringify(body)).not.toContain('pbkdf2');
    expect(body.products).toHaveLength(1);
    expect((await call('GET', '/admin/users/nope', undefined, cookie)).status).toBe(404);
  });

  it('records who looked at an account, and a search stores no query text', async () => {
    const id = await seedUser({ email: 'looked-at@example.com', password: 'right-password' });
    const count = async (action: string, target?: string) =>
      (
        await d1
          .prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = ? ${target ? 'AND target_id = ?' : ''}`)
          .bind(...(target ? [action, target] : [action]))
          .first<{ n: number }>()
      )?.n;
    await call('GET', '/admin/users?q=looked-at@exa', undefined, cookie);
    await call('GET', `/admin/users/${id}`, undefined, cookie);
    expect(await count('admin.users_searched')).toBeGreaterThanOrEqual(1);
    expect(await count('admin.user_viewed', id)).toBe(1);
    const rows = await d1
      .prepare("SELECT detail_json FROM audit_events WHERE action = 'admin.users_searched'")
      .all<{ detail_json: string }>();
    expect(JSON.stringify(rows.results)).not.toContain('looked-at');
  });

  it('locks an account: sessions end, products are told, it cannot sign in, and unlocking restores it', async () => {
    const id = await seedUser({ email: 'lockme@example.com', password: 'right-password' });
    await d1
      .prepare("INSERT INTO user_products (user_id, client_id, first_seen_at, last_seen_at) VALUES (?, 'unicou', 1, 2)")
      .bind(id)
      .run();
    const theirs = await login('lockme@example.com', 'right-password');
    expect((await call('POST', `/admin/users/${id}/lock`, { reason: 'phishing report' }, cookie)).status).toBe(204);
    expect(events).toMatchObject([{ type: 'account.locked', userId: id }]);
    expect((await call('GET', '/me', undefined, theirs)).status).toBe(401);
    expect((await post('/auth/login', { email: 'lockme@example.com', password: 'right-password', turnstile: 'ok' })).status).toBe(403);
    expect((await call('POST', `/admin/users/${id}/unlock`, undefined, cookie)).status).toBe(204);
    expect((await login('lockme@example.com', 'right-password')).length).toBeGreaterThan(0);
    const logged = await (await call('GET', `/admin/audit?target=${id}`, undefined, cookie)).json<{ events: { action: string }[] }>();
    expect(logged.events.map((e) => e.action)).toEqual(['admin.user_unlocked', 'admin.user_locked']);
  });

  it('will not lock the administrator themselves, and ordinary users get nothing', async () => {
    const me = await (await call('GET', '/me', undefined, cookie)).json<{ id: string }>();
    expect((await call('POST', `/admin/users/${me.id}/lock`, { reason: 'x' }, cookie)).status).toBe(409);
    await seedUser({ email: 'nobody@example.com', password: 'right-password' });
    const plain = await login('nobody@example.com', 'right-password');
    for (const path of ['/admin/users?q=ab', '/admin/clients', '/admin/audit', '/admin/settings'])
      expect((await call('GET', path, undefined, plain)).status).toBe(403);
  });

  it('edits a product client: redirect URIs are validated, audiences and the active flag change', async () => {
    const ok = await call(
      'PATCH',
      '/admin/clients/unibooks',
      {
        redirectUris: ['https://unibooks.app/auth/callback', 'http://localhost:5173/cb'],
        googleAudiences: ['gid.apps.googleusercontent.com'],
        isActive: true,
      },
      cookie,
    );
    expect(await ok.json()).toMatchObject({
      client: {
        id: 'unibooks',
        redirectUris: ['https://unibooks.app/auth/callback', 'http://localhost:5173/cb'],
        googleAudiences: ['gid.apps.googleusercontent.com'],
      },
    });
    for (const bad of ['http://evil.test/cb', 'javascript:alert(1)', 'https://x.test/cb#frag', 'not a url']) {
      expect((await call('PATCH', '/admin/clients/unibooks', { redirectUris: [bad] }, cookie)).status).toBe(400);
    }
    expect((await call('PATCH', '/admin/clients/nope', {}, cookie)).status).toBe(404);
    expect(await (await call('GET', '/admin/clients', undefined, cookie)).json()).toMatchObject({
      clients: [{ id: 'unibooks' }, { id: 'unicou' }],
    });
    await d1.prepare("UPDATE clients SET redirect_uris = '[]', google_audiences = '[]' WHERE id = 'unibooks'").run();
  });

  it('changes settings from a whitelist (terms versions have their own endpoint)', async () => {
    expect((await call('PUT', '/admin/settings/username.cooldown_days', { value: 'abc' }, cookie)).status).toBe(400);
    expect((await call('PUT', '/admin/settings/signup.paused', { value: '2' }, cookie)).status).toBe(400);
    expect((await call('PUT', '/admin/settings/secret.thing', { value: '1' }, cookie)).status).toBe(404);
    expect((await call('PUT', '/admin/settings/terms.unibooks', { value: '2027-01-01' }, cookie)).status).toBe(404);
    const listed = await (await call('GET', '/admin/settings', undefined, cookie)).json<{ settings: { key: string; value: string }[] }>();
    expect(listed.settings.find((x) => x.key === 'signup.paused')?.value).toBe('0');
  });

  it('publishes a terms version: history is kept, the products are told, people must accept again, repeats are refused', async () => {
    const before = await (
      await call('GET', '/admin/terms', undefined, cookie)
    ).json<{ terms: { document: string; current: string; history: unknown[] }[] }>();
    const ub = before.terms.find((t) => t.document === 'unibooks');
    expect(ub?.history.length).toBeGreaterThan(0);

    expect((await call('POST', '/admin/terms/unibooks', { version: '2027-01-01', note: 'new refund rules' }, cookie)).status).toBe(204);
    expect(events).toMatchObject([{ type: 'consent.changed', document: 'unibooks', version: '2027-01-01' }, { type: 'consent.changed' }]);
    expect((await call('POST', '/admin/terms/unibooks', { version: '2027-01-01' }, cookie)).status).toBe(409);
    expect((await call('POST', '/admin/terms/unibooks', { version: 'bad version!' }, cookie)).status).toBe(400);
    expect((await call('POST', '/admin/terms/other', { version: 'x1' }, cookie)).status).toBe(404);

    const after = await (
      await call('GET', '/admin/terms', undefined, cookie)
    ).json<{
      terms: { document: string; current: string; accepted: number; history: { version: string; note: string | null }[] }[];
    }>();
    const now = after.terms.find((t) => t.document === 'unibooks');
    expect(now?.current).toBe('2027-01-01');
    expect(now?.accepted).toBe(0);
    expect(now?.history[0]).toMatchObject({ version: '2027-01-01', note: 'new refund rules' });
    expect(
      await d1.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'admin.terms_published'").first<{ n: number }>(),
    ).toMatchObject({ n: 1 });
    await d1.prepare("UPDATE platform_settings SET value = '2026-12-01' WHERE key = 'terms.unibooks'").run();
  });

  it('queries the audit log by action prefix and pages backwards', async () => {
    const all = await (
      await call('GET', '/admin/audit?action=auth.&limit=2', undefined, cookie)
    ).json<{ events: { at: number; action: string }[] }>();
    expect(all.events).toHaveLength(2);
    expect(all.events.every((e) => e.action.startsWith('auth.'))).toBe(true);
    const older = await (
      await call('GET', `/admin/audit?action=auth.&before=${all.events[1]?.at}`, undefined, cookie)
    ).json<{ events: { at: number }[] }>();
    expect(older.events.every((e) => e.at < (all.events[1]?.at ?? 0))).toBe(true);
    expect((await call('GET', '/admin/audit?before=abc', undefined, cookie)).status).toBe(400);
  });

  it('refuses administrators who signed in with a password alone in production', async () => {
    const prod = { ...env, ENVIRONMENT: 'production' };
    const res = await app.request(`${API}/admin/clients`, { headers: { Cookie: cookie } }, prod);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'auth.errSecondFactorRequired' } });
  });
});
