/** What must stay true where reads were merged and writes moved into one batch (test/perf-account.test.ts pins what that saves). */
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY } from '../src/lib/time';
import { approveStudentIdRequest, schoolHousekeeping } from '../src/services/school-review';
import { importSchools, matchSchoolByEmail } from '../src/services/schools';
import { call, captureEvents, cou, data, login, post, seedUser, stubTurnstile, versionOf } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
const run = (sql: string) => d1.prepare(sql).run();
/** The table is missing while `fn` runs: every statement that names it fails. */
async function without(table: string, fn: () => Promise<void>): Promise<void> {
  await run(`ALTER TABLE ${table} RENAME TO ${table}_away`);
  try {
    await fn();
  } finally {
    await run(`ALTER TABLE ${table}_away RENAME TO ${table}`);
  }
}
const uses = (userId: string) =>
  d1.batch(['unibooks', 'unicou'].map((p) => d1.prepare('INSERT INTO user_products VALUES (?, ?, 1, 1)').bind(userId, p)));
const outbox = async (): Promise<{ product: string; type: string; attempts: number }[]> =>
  (
    await d1
      .prepare(
        "SELECT product, COALESCE(payload::json->'draft'->>'type', payload::json->>'type') AS type, attempts FROM event_outbox ORDER BY 2, 1",
      )
      .all<{ product: string; type: string; attempts: number }>()
  ).results;
async function pendingRequest(id: string): Promise<string> {
  const userId = await seedUser({ email: `${id}@example.com` });
  await uses(userId);
  await d1
    .prepare(
      "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES (?, ?, 'TW', 'TW-PBA', ?, 'pending', ?, ?)",
    )
    .bind(id, userId, id.toUpperCase(), Date.now(), Date.now())
    .run();
  return userId;
}

beforeAll(async () => {
  const school = (code: string, email_domain: string) => ({ name: code, email_domain, region: 'TW', code, city: 'TPE' });
  await importSchools(env, [school('PBA', 'pba.edu.tw'), school('PBB', 'med.pba.edu.tw')], true);
});
beforeEach(stubTurnstile);
afterEach(async () => {
  vi.restoreAllMocks();
  await run('DELETE FROM event_outbox');
});

describe('the account page', () => {
  it('a school part that cannot be read is null and the rest of the page stays', async () => {
    await seedUser({ email: 'pb-page@example.com', password: PW });
    const cookie = await login('pb-page@example.com', PW);
    await without('user_schools', async () => {
      const res = await call('GET', '/me/overview', undefined, cookie);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        school: null,
        me: { email: 'pb-page@example.com', passkeys: 0 },
        sessions: [{ current: true }],
      });
    });
  });

  it('names every school shown, and only those', async () => {
    const id = await seedUser({ email: 'pb-names@example.com', password: PW });
    const cookie = await login('pb-names@example.com', PW);
    await d1.prepare("INSERT INTO user_schools VALUES (?, 'TW', 'TW-PBA', 1, 1)").bind(id).run();
    const add = d1.prepare(
      "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES (?, ?, 'TW', ?, 'X', 'cancelled', ?, 1)",
    );
    await d1.batch([add.bind('pb-old', id, 'TW-PBB', 1), add.bind('pb-new', id, 'TW-PBA', 2)]);
    const { school } = await (await call('GET', '/me/overview', undefined, cookie)).json<{ school: { schools: object } }>();
    expect(Object.keys(school.schools)).toEqual(['TW-PBA']); // the older request is not shown, so its school is not named
  });
});

describe('a password change is one unit', () => {
  it('nothing changes when its audit row cannot be written', async () => {
    await seedUser({ email: 'pb-atomic@example.com', password: PW });
    const other = await login('pb-atomic@example.com', PW);
    const cookie = await login('pb-atomic@example.com', PW);
    await without('audit_events', async () => {
      const res = await call('PUT', '/me/password', { password: 'another-long-one', current_password: PW }, cookie);
      expect(res.status).toBe(500);
    });
    expect((await call('GET', '/me', undefined, other)).status).toBe(200);
    expect((await post('/auth/login', { email: 'pb-atomic@example.com', password: PW, turnstile: 'ok' })).status).toBe(200);
  });

  it('ends the other browsers, keeps this one and moves token_version once', async () => {
    const id = await seedUser({ email: 'pb-revoke@example.com', password: PW });
    const other = await login('pb-revoke@example.com', PW);
    const cookie = await login('pb-revoke@example.com', PW);
    expect((await call('PUT', '/me/password', { password: 'another-long-one', current_password: PW }, cookie)).status).toBe(204);
    expect((await call('GET', '/me', undefined, other)).status).toBe(401);
    expect((await call('GET', '/me', undefined, cookie)).status).toBe(200);
    expect(await d1.prepare('SELECT token_version AS v FROM users WHERE id = ?').bind(id).first()).toEqual({ v: 1 });
  });
});

describe('declareSchool', () => {
  const declare = (userId: string, regionCode: string, schoolId: string | null, skip?: boolean) =>
    cou().declareSchool({ userId, regionCode, schoolId, ...(skip === undefined ? {} : { skip }) });

  it('says what is wrong in the same order as before: account, region, school, verification', async () => {
    const locked = await seedUser({ email: 'pb-locked@example.com', active: false });
    const userId = await seedUser({ email: 'pb-order@pba.edu.tw' });
    expect(await declare('nobody', 'XX', 'nope')).toMatchObject({ ok: false, code: 'common.errNotFound' });
    expect(await declare(locked, 'XX', 'nope')).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
    expect(await declare(userId, 'XX', 'nope')).toMatchObject({
      ok: false,
      code: 'common.errValidation',
      fields: { regionCode: 'unknown_region' },
    });
    expect(await declare(userId, 'XX', null, true)).toMatchObject({ ok: false, code: 'common.errValidation' });
    data(await cou().startSchoolEmailVerification({ userId, eduEmail: 'pb-order@pba.edu.tw' }));
    expect(await declare(userId, 'TW', 'nope')).toMatchObject({ ok: false, code: 'school.errUnknownSchool' });
    expect(await declare(userId, 'TW', 'TW-PBB')).toMatchObject({ ok: false, code: 'school.errLockedByVerification' });
    expect(await declare(userId, 'TW', null)).toMatchObject({ ok: false, code: 'school.errLockedByVerification' });
    expect(await declare(userId, ' tw ', 'TW-PBA')).toMatchObject({ ok: true });
  });

  it('keeps the first "asked" time, and asking again does not write the account', async () => {
    const userId = await seedUser({ email: 'pb-asked@example.com' });
    const first = data(await declare(userId, 'TW', null, true));
    expect(first).toMatchObject({ declared: null });
    expect(first.promptedAt).toBeGreaterThan(Date.now() - 60_000);
    const row = () => d1.prepare('SELECT xmin::text AS x, school_prompted_at AS at FROM users WHERE id = ?').bind(userId).first();
    const before = await row();
    const version = await versionOf(userId);
    expect(data(await declare(userId, 'TW', null, true)).promptedAt).toBe(first.promptedAt);
    expect(await row()).toEqual(before);
    expect(await versionOf(userId)).toBe(version);
    expect(data(await declare(userId, 'TW', 'TW-PBA'))).toMatchObject({
      declared: { regionCode: 'TW', schoolId: 'TW-PBA' },
      promptedAt: first.promptedAt,
    });
  });
});

it('an address belongs to the school with the nearest domain', async () => {
  const idOf = async (email: string) => (await matchSchoolByEmail(env, email))?.id ?? null;
  expect(await idOf('a@pba.edu.tw')).toBe('TW-PBA');
  expect(await idOf('a@cs.pba.edu.tw')).toBe('TW-PBA');
  expect(await idOf('a@x.med.pba.edu.tw')).toBe('TW-PBB');
  expect(await idOf('a@edu.tw')).toBeNull();
  expect(await idOf('nonsense')).toBeNull();
});

describe('several events of one approval', () => {
  it('a message the queue refuses stays in the outbox, alone', async () => {
    const userId = await pendingRequest('pb-refused');
    const events = captureEvents();
    vi.spyOn(env.UNIAUTH_EVENTS_UNIBOOKS, 'send').mockImplementation((m) => {
      if (m.type === 'school.declared') return Promise.reject(new Error('queue down'));
      events.books.push(m as never);
      return Promise.resolve(undefined as never);
    });
    await approveStudentIdRequest(env, 'admin', 'pb-refused', null);
    const types = ['school.verified', 'school.declared', 'school.student_id_decided'];
    expect(events.cou.map((m) => m.type)).toEqual(types);
    expect(events.books.map((m) => m.type)).toEqual(types.filter((t) => t !== 'school.declared'));
    expect(new Set(events.cou.map((m) => (m.standing as { version: number }).version))).toEqual(new Set([await versionOf(userId)]));
    expect(await outbox()).toEqual([{ product: 'unibooks', type: 'school.declared', attempts: 1 }]);
  });

  it('when the standing cannot be read, nothing is sent and every row stays, due for the retry', async () => {
    await pendingRequest('pb-unread');
    const events = captureEvents();
    // `platform_settings` is read for the standing and by nothing before it in this action.
    await without('platform_settings', () => approveStudentIdRequest(env, 'admin', 'pb-unread', null));
    expect(events.all).toEqual([]);
    const rows = await outbox();
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.attempts === 1)).toBe(true);
  });
});

it('the photo sweep deletes nothing when it cannot ask which photos are in use', async () => {
  const key = 'student-ids/pb/orphan.png';
  await env.UNIAUTH_STUDENT_IDS.put(key, 'x');
  const at = Date.now() + 2 * DAY;
  const list = env.UNIAUTH_STUDENT_IDS.list.bind(env.UNIAUTH_STUDENT_IDS);
  vi.spyOn(env.UNIAUTH_STUDENT_IDS, 'list').mockImplementationOnce(async (o) => {
    const page = await list(o);
    await run('ALTER TABLE student_id_requests RENAME COLUMN image_key TO image_key_away');
    return page;
  });
  try {
    await expect(schoolHousekeeping(env, at)).rejects.toThrow();
  } finally {
    await run('ALTER TABLE student_id_requests RENAME COLUMN image_key_away TO image_key');
  }
  expect(await env.UNIAUTH_STUDENT_IDS.head(key)).not.toBeNull();
  await schoolHousekeeping(env, at);
  expect(await env.UNIAUTH_STUDENT_IDS.head(key)).toBeNull();
});
