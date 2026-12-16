import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { post, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const attempt = (email: string) => post('/auth/login', { email, password: 'right-password', turnstile: 'ok' });
const state = async (id: string) => ({
  lastLogin: (await d1.prepare('SELECT last_login_at AS t FROM users WHERE id = ?').bind(id).first<{ t: number | null }>())?.t,
  sessions: (await d1.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?').bind(id).first<{ n: number }>())?.n,
  audits: (
    await d1.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE actor_id = ? AND action = 'auth.login'").bind(id).first<{ n: number }>()
  )?.n,
});

describe('sign-in writes are one batch', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('a login records last login, the audit row and the session together, and sets the cookie', async () => {
    const id = await seedUser({ email: 'batch1@example.com', password: 'right-password' });
    expect(await state(id)).toEqual({ lastLogin: null, sessions: 0, audits: 0 });
    const res = await attempt('batch1@example.com');
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('__Secure-ua_sid=');
    const s = await state(id);
    expect(s.lastLogin).toBeGreaterThan(0);
    expect(s).toMatchObject({ sessions: 1, audits: 1 });
    expect(await res.json()).toMatchObject({ user: { id } });
  });

  it('a failing audit insert fails the login and leaves nothing behind (no session, no last login)', async () => {
    const id = await seedUser({ email: 'batch2@example.com', password: 'right-password' });
    await d1.exec(
      `CREATE FUNCTION fail_login_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit down'; END $$;
       CREATE TRIGGER fail_login_audit BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.action = 'auth.login') EXECUTE FUNCTION fail_login_audit();`,
    );
    try {
      const res = await attempt('batch2@example.com');
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await state(id)).toEqual({ lastLogin: null, sessions: 0, audits: 0 });
    } finally {
      await d1.exec('DROP TRIGGER fail_login_audit ON audit_events; DROP FUNCTION fail_login_audit();');
    }
    expect((await attempt('batch2@example.com')).status).toBe(200);
  });
});
