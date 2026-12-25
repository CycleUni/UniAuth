/**
 * Statements and round trips of the account, school, invite and console paths that perf-budget.test.ts does not pin: the same rules (upper
 * bounds equal to what was measured; lower them when a path gets cheaper). `sent` counts BEGIN and COMMIT, as Hyperdrive does.
 */
import { env } from 'cloudflare:workers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setQueryProbe } from '../src/db';
import { DAY } from '../src/lib/time';
import { register } from '../src/services/accounts';
import { approveStudentIdRequest, schoolHousekeeping } from '../src/services/school-review';
import { importSchools } from '../src/services/schools';
import { call, captureEvents, captureMail, cou, data, login, post, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
let sent = 0;
let trips = 0;
async function cost(fn: () => Promise<unknown>): Promise<{ sent: number; trips: number }> {
  sent = trips = 0;
  await fn();
  return { sent, trips };
}
const ok = async (res: Response | Promise<Response>, status = 200) => {
  expect((await res).status).toBe(status);
};
const uses = (userId: string) =>
  d1.batch(['unibooks', 'unicou'].map((p) => d1.prepare('INSERT INTO user_products VALUES (?, ?, 1, 1)').bind(userId, p)));
const request = (id: string, userId: string, number: string) =>
  d1
    .prepare(
      "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES (?, ?, 'TW', 'TW-PFB', ?, 'pending', ?, ?)",
    )
    .bind(id, userId, number, Date.now(), Date.now())
    .run();

beforeAll(async () => {
  await importSchools(
    env,
    ['PFA', 'PFB'].map((code) => ({ name: code, email_domain: `${code.toLowerCase()}.edu.tw`, region: 'TW', code, city: 'TPE' })),
    true,
  );
  setQueryProbe({
    query: () => {
      sent++;
      trips++;
    },
    batch: (n) => {
      trips -= n - 1;
    },
  });
});
afterAll(() => {
  setQueryProbe(undefined);
});
beforeEach(() => {
  stubTurnstile();
  captureEvents();
});
afterEach(() => vi.restoreAllMocks());

describe('account centre', () => {
  it('GET /me and the account page', async () => {
    const id = await seedUser({ email: 'perf-me@example.com', password: PW });
    const cookie = await login('perf-me@example.com', PW);
    await d1.prepare("INSERT INTO user_schools VALUES (?, 'TW', 'TW-PFA', 1, 1)").bind(id).run();
    await request('perf-me-request', id, 'M1');
    expect(await cost(() => ok(call('GET', '/me', undefined, cookie)))).toEqual({ sent: 1, trips: 1 });
    // The session, the account's five lists together, the school part (its own statement: a failure there hides only that part).
    expect(await cost(() => ok(call('GET', '/me/overview', undefined, cookie)))).toEqual({ sent: 3, trips: 3 });
  });

  it('password change, password removal, address change', async () => {
    const id = await seedUser({ email: 'perf-pw@example.com', password: PW });
    const cookie = await login('perf-pw@example.com', PW);
    const mails = captureMail();
    expect(await cost(() => ok(call('PUT', '/me/password', { password: 'another-long-one', current_password: PW }, cookie), 204))).toEqual({
      sent: 7,
      trips: 3,
    });

    await ok(call('POST', '/me/email', { email: 'perf-pw2@example.com' }, cookie), 202);
    const link = new URL(`https://x${mails.flatMap((m) => ('path' in m ? [m.path] : []))[0]}`).searchParams;
    expect(await cost(() => ok(post('/auth/email/change', { id: link.get('id'), token: link.get('token') }), 204))).toEqual({
      sent: 9,
      trips: 5,
    });

    const again = await login('perf-pw2@example.com', 'another-long-one');
    await d1
      .prepare(
        "INSERT INTO passkeys (id, user_id, public_key, counter, device_type, name, rp_id, created_at) VALUES ('pk-perf', ?, 'k', 0, 'singleDevice', 'T', 'cycleuni.com', 1)",
      )
      .bind(id)
      .run();
    expect(await cost(() => ok(call('DELETE', '/me/password', { current_password: 'another-long-one' }, again), 204))).toEqual({
      sent: 9,
      trips: 5,
    });
  });

  it('sign-up of a new address', async () => {
    captureMail();
    const m = await cost(() =>
      register(env, { email: 'perf-new@example.com', password: PW, displayName: 'N', turnstileToken: 'ok', ip: '192.0.2.9' }),
    );
    // The setting, then (after the limits and the hash) the account, the account made, its audit row and what the link needs.
    expect(m).toEqual({ sent: 5, trips: 5 });
  });
});

describe('products', () => {
  it('roster invites: 100 people cost the same as one', async () => {
    const at = Date.now() + 30 * DAY;
    const people = Array.from({ length: 100 }, (_, i) => ({ email: `perf-inv-${i}@example.com` }));
    expect(await cost(async () => data(await cou().createInvites({ invites: people, expiresAt: at })))).toEqual({ sent: 6, trips: 2 });
    expect(await cost(async () => data(await cou().createInvites({ invites: people, expiresAt: at })))).toEqual({ sent: 6, trips: 2 });
    expect(await cost(async () => data(await cou().createInvite({ email: 'perf-one@example.com' })))).toEqual({ sent: 3, trips: 3 });
    expect(await cost(async () => data(await cou().createInvite({ email: 'perf-one@example.com' })))).toEqual({ sent: 3, trips: 3 });
  });

  it('declaring a school and proving the campus address', async () => {
    const userId = await seedUser({ email: 'perf-s@pfa.edu.tw' });
    await uses(userId);
    expect(await cost(async () => data(await cou().declareSchool({ userId, regionCode: 'TW', schoolId: 'TW-PFA' })))).toEqual({
      sent: 11,
      trips: 6,
    });
    expect(await cost(async () => data(await cou().startSchoolEmailVerification({ userId, eduEmail: 'perf-s@pfa.edu.tw' })))).toEqual({
      sent: 14,
      trips: 8,
    });
  });
});

describe('staff console', () => {
  it('its lists', async () => {
    const admin = await seedUser({ email: 'perf-admin@example.com', password: PW });
    await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(admin).run();
    const cookie = await login('perf-admin@example.com', PW);
    const student = await seedUser({ email: 'perf-student@example.com' });
    await request('perf-list', student, 'L1');
    const at = async (path: string) => (await cost(() => ok(call('GET', path, undefined, cookie)))).sent;
    // The session and the grants, then one statement for the page.
    for (const path of ['/admin/terms', '/admin/regions', '/admin/schools', '/admin/staff', '/admin/student-id-requests'])
      expect([path, await at(path)]).toEqual([path, 3]);
    expect(await at('/admin/student-id-requests/perf-list')).toBe(4); // the request first: the rest depends on it
  });

  it('approving a student ID: one standing read and one outbox delete for its three events', async () => {
    const userId = await seedUser({ email: 'perf-approve@example.com' });
    await uses(userId);
    await request('perf-approve', userId, 'A1');
    captureMail();
    expect(await cost(() => approveStudentIdRequest(env, 'admin', 'perf-approve', null))).toEqual({ sent: 18, trips: 9 });
  });

  it('the photo sweep asks once, however many photos', async () => {
    await schoolHousekeeping(env);
    const without = await cost(() => schoolHousekeeping(env, Date.now() + 2 * DAY));
    for (let i = 0; i < 20; i++) await env.UNIAUTH_STUDENT_IDS.put(`student-ids/perf/${i}`, 'x');
    const withPhotos = await cost(() => schoolHousekeeping(env, Date.now() + 2 * DAY));
    expect(withPhotos.sent - without.sent).toBe(1);
  });
});
