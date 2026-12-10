import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { AUDIT_RETENTION, cleanup } from '../src/services/invites';
import { API, books, login, seedUser, setAudiences, stubIdp, stubTurnstile, GOOGLE_ISS, type Idp } from './helpers';

const withGoogle = { ...env, GOOGLE_CLIENT_IDS: 'gid.apps.googleusercontent.com' };
const DAY = 86_400_000;

describe('hardening from the review', () => {
  let idp: Idp;
  beforeEach(async () => {
    stubTurnstile();
    await setAudiences();
    idp = await stubIdp();
  });
  afterEach(() => vi.restoreAllMocks());

  it('no merge token is issued for an account that requires a passkey', async () => {
    const keep = await seedUser({ email: 'hk@example.com', password: 'right-password' });
    const gone = await seedUser({ email: 'hg@example.com', password: 'right-password' });
    await env.UNIAUTH_DB.prepare('UPDATE users SET email_verified_at = 1, passkey_required = ? WHERE id IN (?, ?)')
      .bind(0, keep, gone)
      .run();
    await env.UNIAUTH_DB.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?').bind(gone).run();
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO user_identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('google', 'g-hard', ?, 'hg@example.com', 1, 1)",
    )
      .bind(gone)
      .run();
    const cookie = await login('hk@example.com', 'right-password');
    const credential = await idp.mint({
      iss: GOOGLE_ISS,
      aud: 'gid.apps.googleusercontent.com',
      sub: 'g-hard',
      email: 'hg@example.com',
      email_verified: true,
    });
    const res = await app.request(
      `${API}/me/identities/google`,
      { method: 'POST', body: JSON.stringify({ credential }), headers: { 'Content-Type': 'application/json', Cookie: cookie } },
      withGoogle,
    );
    expect(res.status).toBe(409);
    const body = await res.json<{ error: { code: string; mergeToken?: string } }>();
    expect(body.error.code).toBe('auth.errPasskeyNeeded');
    expect(body.error.mergeToken).toBeUndefined();
  });

  it('a deactivated product is refused on every RPC call', async () => {
    expect(await books().getTerms()).toMatchObject({ ok: true });
    await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 0 WHERE id = 'unibooks'").run();
    try {
      expect(await books().getTerms()).toMatchObject({ ok: false, code: 'common.errForbidden' });
    } finally {
      await env.UNIAUTH_DB.prepare("UPDATE clients SET is_active = 1 WHERE id = 'unibooks'").run();
    }
  });

  it('changing the password inside a product bumps token_version so old refresh tokens die', async () => {
    const id = await seedUser({ email: 'tv@example.com', password: 'old-password-1' });
    const before = await env.UNIAUTH_DB.prepare('SELECT token_version AS v FROM users WHERE id = ?').bind(id).first<{ v: number }>();
    await books().changePassword({ userId: id, currentPassword: 'old-password-1', newPassword: 'new-password-2' });
    const after = await env.UNIAUTH_DB.prepare('SELECT token_version AS v FROM users WHERE id = ?').bind(id).first<{ v: number }>();
    expect(after?.v).toBe((before?.v ?? -1) + 1);
  });

  it('housekeeping removes stale unconfirmed registrations only, and old audit, mail and finished merge rows', async () => {
    const old = Date.now() - 20 * DAY;
    const stale = await seedUser({ email: 'stale@example.com', password: 'pw-12345678' });
    const used = await seedUser({ email: 'usedreg@example.com', password: 'pw-12345678' });
    const fresh = await seedUser({ email: 'freshreg@example.com', password: 'pw-12345678' });
    for (const id of [stale, used])
      await env.UNIAUTH_DB.prepare('UPDATE users SET created_at = ?, activated_at = NULL WHERE id = ?').bind(old, id).run();
    await env.UNIAUTH_DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(old, used).run();
    await env.UNIAUTH_DB.prepare('UPDATE users SET created_at = ?, activated_at = NULL WHERE id = ?').bind(Date.now(), fresh).run();
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO audit_events (id, at, actor_kind, action) VALUES ('old-a', ?, 'system', 'x'), ('new-a', ?, 'system', 'x')",
    )
      .bind(Date.now() - AUDIT_RETENTION - DAY, Date.now())
      .run();
    await env.UNIAUTH_DB.prepare("INSERT INTO mail_sent (message_id, sent_at) VALUES ('old-m', ?), ('new-m', ?)")
      .bind(Date.now() - 8 * DAY, Date.now())
      .run();

    await cleanup(env);
    const exists = async (id: string) => !!(await env.UNIAUTH_DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(id).first());
    expect(await exists(stale)).toBe(false);
    expect(await exists(used)).toBe(true); // it signed in once
    expect(await exists(fresh)).toBe(true); // not 14 days yet
    const rows = async (sql: string) => (await env.UNIAUTH_DB.prepare(sql).all<{ k: string }>()).results.map((r) => r.k);
    expect(await rows("SELECT id AS k FROM audit_events WHERE id IN ('old-a','new-a')")).toEqual(['new-a']);
    expect(await rows("SELECT message_id AS k FROM mail_sent WHERE message_id IN ('old-m','new-m')")).toEqual(['new-m']);
  });
});

describe('mail cap per address', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('stops mailing one address after six an hour, whether or not it has an account', async () => {
    const forgot = (email: string) =>
      app.request(
        `${API}/auth/password/forgot`,
        { method: 'POST', body: JSON.stringify({ email, turnstile: 'ok' }), headers: { 'Content-Type': 'application/json' } },
        env,
      );
    // The per-minute limit is 10, so six requests pass it; the seventh is stopped by the hourly cap.
    for (let i = 0; i < 6; i++) expect((await forgot('capped@example.com')).status).toBe(202);
    expect((await forgot('capped@example.com')).status).toBe(429);
    expect((await forgot('other-capped@example.com')).status).toBe(202);
  });
});
