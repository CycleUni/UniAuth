import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOUR, MINUTE } from '../src/lib/time';
import { app } from '../src/app';
import { API, call, login, production, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

// The staff console is stricter than the account: its own shorter lifetime, and a recent sign-in for the sensitive routes.
let n = 0;
async function staff() {
  const email = `stepup${++n}@example.com`;
  const id = await seedUser({ email, password: 'right-password' });
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(id).run();
  return { id, cookie: await login(email, 'right-password') };
}
const age = (id: string, col: 'created_at' | 'last_seen_at' | 'auth_time', ms: number) =>
  d1.prepare(`UPDATE auth_sessions SET ${col} = ${col} - ? WHERE user_id = ?`).bind(ms, id).run();
const code = async (res: Response) => (await res.json<{ error?: { code: string } }>()).error?.code;

describe('staff sessions and step-up', () => {
  beforeEach(() => {
    stubTurnstile();
  });
  afterEach(() => vi.restoreAllMocks());

  it('a staff session is refused on /admin after 8 hours, or 1 hour unused, while the account side keeps working', async () => {
    const a = await staff();
    expect((await call('GET', '/admin/me', undefined, a.cookie)).status).toBe(200);
    await age(a.id, 'created_at', 9 * HOUR);
    const res = await call('GET', '/admin/me', undefined, a.cookie);
    expect([res.status, await code(res)]).toEqual([401, 'auth.errStaffSessionExpired']);
    expect((await call('GET', '/me', undefined, a.cookie)).status).toBe(200);

    const b = await staff();
    await age(b.id, 'last_seen_at', 2 * HOUR);
    expect(await code(await call('GET', '/admin/me', undefined, b.cookie))).toBe('auth.errStaffSessionExpired');
    // A person who is not staff learns nothing from this: the answer is the same forbidden as before.
    const email = `plain${++n}@example.com`;
    const plain = await seedUser({ email, password: 'right-password' });
    const cookie = await login(email, 'right-password');
    await age(plain, 'created_at', 9 * HOUR);
    expect((await call('GET', '/admin/me', undefined, cookie)).status).toBe(403);
  });

  it('sensitive routes want a sign-in from the last 15 minutes; a step-up renews it; reads do not', async () => {
    const a = await staff();
    await age(a.id, 'auth_time', 20 * MINUTE);
    const patch = () => call('DELETE', `/admin/staff/${crypto.randomUUID()}`, undefined, a.cookie);
    expect(await code(await patch())).toBe('auth.errRecentSignInRequired');
    expect((await call('GET', '/admin/clients', undefined, a.cookie)).status).toBe(200);
    expect(await code(await call('POST', '/admin/staff', { userId: 'x', role: 'auditor' }, a.cookie))).toBe('auth.errRecentSignInRequired');
    expect(await code(await call('PUT', '/admin/schools/x/sso', {}, a.cookie))).toBe('auth.errRecentSignInRequired');
    expect(await code(await call('GET', '/admin/student-id-requests/x/image', undefined, a.cookie))).toBe('auth.errRecentSignInRequired');

    // A wrong password does not renew it; the right one (outside production) does, and only for this session.
    expect((await call('POST', '/admin/reauth', { type: 'password', password: 'wrong-password' }, a.cookie)).status).toBe(401);
    expect(await code(await patch())).toBe('auth.errRecentSignInRequired');
    expect((await call('POST', '/admin/reauth', { type: 'password', password: 'right-password' }, a.cookie)).status).toBe(204);
    expect(await code(await patch())).not.toBe('auth.errRecentSignInRequired');
    expect(
      (
        await d1
          .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'admin.step_up' AND actor_id = ?")
          .bind(a.id)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
  });

  it("in production a staff member's password does not renew it through the account page either", async () => {
    const a = await staff();
    await age(a.id, 'auth_time', 20 * MINUTE);
    const before = await d1.prepare('SELECT auth_time FROM auth_sessions WHERE user_id = ?').bind(a.id).first('auth_time');
    const reauth = (cookie: string) =>
      app.request(
        `${API}/me/reauth`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://cycleuni.com', Cookie: cookie },
          body: JSON.stringify({ type: 'password', password: 'right-password' }),
        },
        production(),
      );
    const res = await reauth(a.cookie);
    expect([res.status, await code(res)]).toEqual([403, 'auth.errSecondFactorRequired']);
    expect(await d1.prepare('SELECT auth_time FROM auth_sessions WHERE user_id = ?').bind(a.id).first('auth_time')).toBe(before);

    const email = `plain${++n}@example.com`;
    await seedUser({ email, password: 'right-password' });
    expect((await reauth(await login(email, 'right-password'))).status).toBe(204);
  });

  it('the limits are configurable', async () => {
    const { staffLimits } = await import('../src/lib/environment');
    expect(staffLimits({})).toEqual({ ttl: 8 * HOUR, idle: 60 * MINUTE, stepUp: 15 * MINUTE });
    expect(staffLimits({ STAFF_SESSION_HOURS: '2', STAFF_IDLE_MINUTES: '10', STAFF_STEPUP_MINUTES: '5' })).toEqual({
      ttl: 2 * HOUR,
      idle: 10 * MINUTE,
      stepUp: 5 * MINUTE,
    });
    expect(staffLimits({ STAFF_SESSION_HOURS: 'oops', STAFF_STEPUP_MINUTES: '-1' }).stepUp).toBe(15 * MINUTE);
  });
});
