import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Result } from '../src/lib/errors';
import { PERMISSION_TAG } from '../src/middleware/admin';
import { adminRoutes } from '../src/routes/admin';
import type { AuthEventMessage } from '../src/services/events';
import { importSchools } from '../src/services/schools';
import { API, books, call, cou, login, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const NTU = { name: 'NTU', email_domain: 'stf-ntu.edu.tw', region: 'TW', code: 'STFNTU', city: 'TPE' };
const HKU = { name: 'HKU', email_domain: 'stf-hku.hk', region: 'HK', code: 'STFHKU', city: 'HKI' };

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r.data;
}

let n = 0;
async function person(label: string) {
  const email = `${label}${++n}@example.com`;
  const id = await seedUser({ email, password: PW });
  await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  return { id, email };
}
const session = async (email: string) => login(email, PW);

let root: { id: string; cookie: string };
let events: AuthEventMessage[];

beforeAll(async () => {
  stubTurnstile();
  await importSchools(env, [NTU, HKU], true);
  const p = await person('root');
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(p.id).run();
  root = { id: p.id, cookie: await session(p.email) };
});
beforeEach(() => {
  stubTurnstile();
  events = [];
  for (const q of [env.UNIAUTH_EVENTS_UNIBOOKS, env.UNIAUTH_EVENTS_UNICOU]) {
    vi.spyOn(q, 'send').mockImplementation((m) => {
      events.push(m);
      return Promise.resolve(undefined as never);
    });
  }
});
afterEach(() => vi.restoreAllMocks());

const grant = (userId: string, role: string, scopeType?: string, scopeValue?: string, cookie = root.cookie) =>
  call('POST', '/admin/staff', { userId, role, ...(scopeType ? { scopeType } : {}), ...(scopeValue ? { scopeValue } : {}) }, cookie);

/** A staff member with one grant, already signed in. */
async function staff(role: string, scopeType?: string, scopeValue?: string) {
  const p = await person(role);
  const res = await grant(p.id, role, scopeType, scopeValue);
  expect(res.status).toBe(201);
  const { id: grantId } = await res.json<{ id: string }>();
  return { ...p, grantId, cookie: await session(p.email) };
}

/** A user with a pending student-ID request in each school. */
async function applicant(schools: string[]) {
  const p = await person('stu');
  const ids: Record<string, string> = {};
  for (const schoolId of schools) {
    const r = data(
      await books().submitStudentIdVerification({
        userId: p.id,
        schoolId,
        studentNumber: `S${n}${schoolId.replace(/\W/g, '')}`.slice(0, 18).toUpperCase(),
        contentType: 'image/png',
        image: PNG,
      }),
    );
    ids[schoolId] = r.id;
  }
  return { ...p, ids };
}

describe('every admin route is guarded by a permission', () => {
  it('has a permission check on each /admin route (default deny)', () => {
    const guarded = new Set<string>();
    for (const r of adminRoutes.routes) {
      if (r.method !== 'ALL' && (r.handler as unknown as Record<symbol, unknown>)[PERMISSION_TAG]) guarded.add(`${r.method} ${r.path}`);
    }
    const all = new Set(
      adminRoutes.routes.filter((r) => r.method !== 'ALL' && r.path.startsWith('/admin')).map((r) => `${r.method} ${r.path}`),
    );
    const missing = [...all].filter((r) => !guarded.has(r));
    expect(missing).toEqual([]);
    expect(all.size).toBeGreaterThan(25);
  });
});

describe('student-ID review is limited to the reviewer’s regions', () => {
  it('a Taipei reviewer sees, counts and decides only Taipei', async () => {
    const stu = await applicant(['TW-STFNTU', 'HK-STFHKU']);
    const tw = stu.ids['TW-STFNTU'] as string;
    const hk = stu.ids['HK-STFHKU'] as string;
    const rev = await staff('student_id_reviewer', 'region', 'TW');
    const hkRev = await staff('student_id_reviewer', 'region', 'HK');

    const list = await (
      await call('GET', '/admin/student-id-requests?status=pending', undefined, rev.cookie)
    ).json<{
      requests: { id: string; regionCode: string }[];
      pendingCount: number;
    }>();
    expect(list.requests.map((r) => r.id)).toContain(tw);
    expect(list.requests.map((r) => r.id)).not.toContain(hk);
    expect(new Set(list.requests.map((r) => r.regionCode))).toEqual(new Set(['TW']));
    const all = await (
      await call('GET', '/admin/student-id-requests?status=pending', undefined, root.cookie)
    ).json<{
      requests: unknown[];
      pendingCount: number;
    }>();
    expect(list.pendingCount).toBeLessThan(all.pendingCount); // HK's pending ones are not counted for them
    const hkList = await (await call('GET', '/admin/student-id-requests', undefined, hkRev.cookie)).json<{ pendingCount: number }>();
    expect(list.pendingCount + hkList.pendingCount).toBe(all.pendingCount);

    // asking for another region by name is refused; a single object elsewhere does not exist for them
    const asked = await call('GET', '/admin/student-id-requests?region=HK', undefined, rev.cookie);
    expect(asked.status).toBe(403);
    expect(await asked.json()).toEqual({ error: { code: 'admin.errRegionForbidden' } });
    for (const [m, path, body] of [
      ['GET', `/admin/student-id-requests/${hk}`],
      ['GET', `/admin/student-id-requests/${hk}/image`],
      ['POST', `/admin/student-id-requests/${hk}/approve`],
      ['POST', `/admin/student-id-requests/${hk}/reject`, { reason: 'no' }],
    ] as [string, string, unknown?][]) {
      expect((await call(m, path, body, rev.cookie)).status, `${m} ${path}`).toBe(404);
    }
    const viewedBefore = await d1
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'admin.student_id_image_viewed'")
      .first<{ n: number }>();
    expect((await call('GET', `/admin/student-id-requests/${hk}/image`, undefined, rev.cookie)).status).toBe(404);
    const viewedAfter = await d1
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'admin.student_id_image_viewed'")
      .first<{ n: number }>();
    expect(viewedAfter?.n).toBe(viewedBefore?.n); // a refused read leaves no "viewed" trace and never touched the photo
    const still = await d1.prepare('SELECT status FROM student_id_requests WHERE id = ?').bind(hk).first<{ status: string }>();
    expect(still?.status).toBe('pending');

    // the same person's request elsewhere does not leak through the detail of the visible one
    const detail = await (
      await call('GET', `/admin/student-id-requests/${tw}`, undefined, rev.cookie)
    ).json<{ previousRequests: unknown[] }>();
    expect(detail.previousRequests).toEqual([]);
    const full = await (
      await call('GET', `/admin/student-id-requests/${tw}`, undefined, root.cookie)
    ).json<{ previousRequests: unknown[] }>();
    expect(full.previousRequests).toHaveLength(1);

    // in scope: image, approve
    const img = await call('GET', `/admin/student-id-requests/${tw}/image`, undefined, rev.cookie);
    expect(img.status).toBe(200);
    expect(img.headers.get('cache-control')).toBe('private, no-store');
    expect((await call('POST', `/admin/student-id-requests/${tw}/approve`, undefined, rev.cookie)).status).toBe(204);
    expect((await call('POST', `/admin/student-id-requests/${hk}/reject`, { reason: 'blurry' }, hkRev.cookie)).status).toBe(204);
  });

  it('a global reviewer sees every region; a reviewer cannot change roles or touch other admin areas', async () => {
    const stu = await applicant(['TW-STFNTU', 'HK-STFHKU']);
    const rev = await staff('student_id_reviewer', 'global');
    const regions = (
      await (await call('GET', '/admin/student-id-requests', undefined, rev.cookie)).json<{ requests: { regionCode: string }[] }>()
    ).requests.map((r) => r.regionCode);
    expect(regions).toContain('TW');
    expect(regions).toContain('HK');
    expect(Object.keys(stu.ids)).toHaveLength(2);
    for (const [m, p, b] of [
      ['GET', '/admin/users?q=anything', undefined],
      ['GET', '/admin/clients', undefined],
      ['GET', '/admin/audit', undefined],
      ['GET', '/admin/terms', undefined],
      ['GET', '/admin/staff', undefined],
      ['POST', '/admin/staff', { userId: rev.id, role: 'auditor' }],
      ['GET', '/admin/school-verifications', undefined],
    ] as [string, string, unknown][]) {
      expect((await call(m, p, b, rev.cookie)).status, `${m} ${p}`).toBe(403);
    }
  });

  it('verification managers are limited by region too', async () => {
    const tw = await person('v');
    const hkp = await person('v');
    for (const [u, school, region] of [
      [tw, 'TW-STFNTU', 'TW'],
      [hkp, 'HK-STFHKU', 'HK'],
    ] as const) {
      await d1
        .prepare(
          "INSERT INTO school_verifications (id, user_id, region_code, school_id, method, verified_at, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 'email', 1, 1, 1, 1)",
        )
        .bind(`sv-stf-${u.id}`, u.id, region, school)
        .run();
    }
    const mgr = await staff('verification_manager', 'region', 'TW');
    const list = await (
      await call('GET', '/admin/school-verifications', undefined, mgr.cookie)
    ).json<{ verifications: { id: string; regionCode: string }[] }>();
    expect(list.verifications.every((v) => v.regionCode === 'TW')).toBe(true);
    expect(list.verifications.map((v) => v.id)).toContain(`sv-stf-${tw.id}`);
    expect((await call('GET', `/admin/school-verifications?user=${hkp.id}`, undefined, mgr.cookie)).status).toBe(200);
    expect(
      (await (await call('GET', `/admin/school-verifications?user=${hkp.id}`, undefined, mgr.cookie)).json<{ verifications: unknown[] }>())
        .verifications,
    ).toEqual([]);
    expect((await call('GET', '/admin/school-verifications?region=HK', undefined, mgr.cookie)).status).toBe(403);
    expect((await call('POST', `/admin/school-verifications/sv-stf-${hkp.id}/revoke`, { reason: 'x' }, mgr.cookie)).status).toBe(404);
    expect((await call('POST', `/admin/school-verifications/sv-stf-${tw.id}/revoke`, { reason: 'x' }, mgr.cookie)).status).toBe(204);
  });
});

describe('revocation and grants', () => {
  it('takes effect on the very next request', async () => {
    const rev = await staff('student_id_reviewer', 'region', 'TW');
    expect((await call('GET', '/admin/student-id-requests', undefined, rev.cookie)).status).toBe(200);
    expect((await call('DELETE', `/admin/staff/${rev.grantId}`, undefined, root.cookie)).status).toBe(204);
    expect((await call('GET', '/admin/student-id-requests', undefined, rev.cookie)).status).toBe(403);
    expect((await call('GET', '/admin/me', undefined, rev.cookie)).status).toBe(403);
    expect((await call('DELETE', `/admin/staff/${rev.grantId}`, undefined, root.cookie)).status).toBe(404);
  });

  it('a locked account has no powers even with its grants intact', async () => {
    const rev = await staff('terms_editor');
    expect((await call('GET', '/admin/terms', undefined, rev.cookie)).status).toBe(200);
    await call('POST', `/admin/users/${rev.id}/lock`, { reason: 'test' }, root.cookie);
    expect((await call('GET', '/admin/terms', undefined, rev.cookie)).status).toBe(401);
    await call('POST', `/admin/users/${rev.id}/unlock`, undefined, root.cookie);
  });

  it('validates what is granted, refuses duplicates and records an audit row', async () => {
    const p = await person('g');
    const bad = async (body: Record<string, string | undefined>) =>
      (await grant(p.id, body.role as string, body.scopeType, body.scopeValue)).status;
    expect(await bad({ role: 'nope' })).toBe(400);
    expect(await bad({ role: 'student_id_reviewer', scopeType: 'region', scopeValue: 'ZZ' })).toBe(400);
    expect(await bad({ role: 'student_id_reviewer', scopeType: 'region' })).toBe(400);
    expect(await bad({ role: 'student_id_reviewer', scopeType: 'school', scopeValue: 'TW-STFNTU' })).toBe(400); // not a school role
    expect(await bad({ role: 'terms_editor', scopeType: 'region', scopeValue: 'TW' })).toBe(400); // global only
    expect(await bad({ role: 'terms_editor', scopeValue: 'TW' })).toBe(400);
    expect(await bad({ role: 'unicou_school_admin', scopeType: 'school', scopeValue: 'TW-NOPE' })).toBe(400);
    expect((await grant('ghost', 'terms_editor')).status).toBe(404);
    expect(await bad({ role: 'student_id_reviewer', scopeType: 'region', scopeValue: 'tw' })).toBe(201); // case-insensitive
    expect(await bad({ role: 'student_id_reviewer', scopeType: 'region', scopeValue: 'TW' })).toBe(409);
    expect(await bad({ role: 'unicou_school_admin', scopeType: 'school', scopeValue: 'TW-STFNTU' })).toBe(201);
    const audited = await d1
      .prepare("SELECT actor_id, detail_json FROM audit_events WHERE action = 'admin.staff_granted' AND target_id = ?")
      .bind(p.id)
      .all<{ actor_id: string; detail_json: string }>();
    expect(audited.results).toHaveLength(2);
    expect(audited.results[0]?.actor_id).toBe(root.id);
    const list = await (
      await call('GET', `/admin/staff?user=${p.id}`, undefined, root.cookie)
    ).json<{ staff: { role: string; user: { id: string } }[] }>();
    expect(list.staff.map((s) => s.role).sort()).toEqual(['student_id_reviewer', 'unicou_school_admin']);
  });

  it('manages platform administrators, never leaving none', async () => {
    const second = await person('adm2');
    expect((await grant(second.id, 'platform_admin')).status).toBe(201);
    expect((await grant(second.id, 'platform_admin')).status).toBe(409);
    const cookie2 = await session(second.email);
    expect((await call('GET', '/admin/staff', undefined, cookie2)).status).toBe(200);
    expect((await call('DELETE', `/admin/staff/platform_admin:${second.id}`, undefined, root.cookie)).status).toBe(204);
    expect((await call('GET', '/admin/staff', undefined, cookie2)).status).toBe(403);
    // the last one cannot go
    const last = await call('DELETE', `/admin/staff/platform_admin:${root.id}`, undefined, root.cookie);
    expect(last.status).toBe(409);
    expect(await last.json()).toEqual({ error: { code: 'admin.errLastPlatformAdmin' } });
  });

  it('GET /admin/me tells the app what is allowed; product-only roles do not open the admin', async () => {
    const rev = await staff('student_id_reviewer', 'region', 'TW');
    const me = await (
      await call('GET', '/admin/me', undefined, rev.cookie)
    ).json<{
      roles: { role: string; scopeType: string; scopeValue: string }[];
      permissions: Record<string, { global: boolean; regions: string[] }>;
    }>();
    expect(me.roles).toMatchObject([{ role: 'student_id_reviewer', scopeType: 'region', scopeValue: 'TW' }]);
    expect(me.permissions).toEqual({ 'student_id.review': { global: false, regions: ['TW'], schools: [] } });
    const rootMe = await (
      await call('GET', '/admin/me', undefined, root.cookie)
    ).json<{ roles: { role: string }[]; permissions: Record<string, unknown> }>();
    expect(rootMe.roles[0]?.role).toBe('platform_admin');
    expect(Object.keys(rootMe.permissions)).toContain('staff.manage');
    expect(Object.keys(rootMe.permissions).some((p) => p.startsWith('unibooks.'))).toBe(false); // no product powers by accident
    const bookAdmin = await staff('unibooks_admin');
    expect((await call('GET', '/admin/me', undefined, bookAdmin.cookie)).status).toBe(403);
    const roles = await (await call('GET', '/admin/staff/roles', undefined, rev.cookie)).json<{ roles: { role: string }[] }>();
    expect(roles.roles.map((r) => r.role)).toContain('auditor');
  });

  it('support can lock ordinary accounts but never staff (that would end their powers around the last-admin guard)', async () => {
    const sup = await staff('user_support');
    const plain = await person('plainlock');
    const reviewer = await staff('student_id_reviewer', 'region', 'TW');
    expect((await call('POST', `/admin/users/${root.id}/lock`, { reason: 'x' }, sup.cookie)).status).toBe(403);
    expect((await call('POST', `/admin/users/${reviewer.id}/lock`, { reason: 'x' }, sup.cookie)).status).toBe(403);
    expect((await call('POST', `/admin/users/${reviewer.id}/unlock`, undefined, sup.cookie)).status).toBe(403);
    expect((await call('GET', '/admin/terms', undefined, root.cookie)).status).toBe(200); // still an administrator
    expect((await call('POST', `/admin/users/${plain.id}/lock`, { reason: 'abuse' }, sup.cookie)).status).toBe(204);
    expect((await call('POST', `/admin/users/${plain.id}/unlock`, undefined, sup.cookie)).status).toBe(204);
    // a platform administrator still can
    expect((await call('POST', `/admin/users/${reviewer.id}/lock`, { reason: 'x' }, root.cookie)).status).toBe(204);
    expect((await call('POST', `/admin/users/${reviewer.id}/unlock`, undefined, root.cookie)).status).toBe(204);
  });

  it('an auditor reads but never changes, and cannot see photos', async () => {
    const aud = await staff('auditor');
    for (const p of [
      '/admin/audit',
      '/admin/users?q=root',
      '/admin/clients',
      '/admin/terms',
      '/admin/settings',
      '/admin/schools',
      '/admin/staff',
      '/admin/school-verifications',
    ]) {
      expect((await call('GET', p, undefined, aud.cookie)).status, p).toBe(200);
    }
    expect((await call('GET', '/admin/student-id-requests', undefined, aud.cookie)).status).toBe(403);
    expect((await call('POST', `/admin/users/${root.id}/lock`, { reason: 'x' }, aud.cookie)).status).toBe(403);
    expect((await call('GET', '/admin/schools/TW-STFNTU/sso', undefined, aud.cookie)).status).toBe(403);
    expect((await call('PUT', '/admin/settings/terms.cycleuni', { value: 'x' }, aud.cookie)).status).toBe(403);
  });
});

describe('sign-in rule for every staff session', () => {
  it('refuses a password-only session in production, takes any other method, and tells an ordinary account nothing', async () => {
    const prod = { ...env, ENVIRONMENT: 'production' as const };
    const rev = await staff('student_id_reviewer', 'region', 'TW');
    const plain = await person('plain');
    const plainCookie = await session(plain.email);
    const ask = (cookie: string) => app.request(`${API}/admin/student-id-requests`, { headers: { Cookie: cookie } }, prod);
    const a = await ask(rev.cookie);
    expect(a.status).toBe(403);
    expect(await a.json()).toEqual({ error: { code: 'auth.errSecondFactorRequired' } });
    const b = await ask(plainCookie);
    expect(await b.json()).toEqual({ error: { code: 'common.errForbidden' } });
    for (const amr of ['["google"]', '["apple"]', '["sso"]', '["passkey"]']) {
      await d1.prepare('UPDATE auth_sessions SET amr = ? WHERE user_id = ?').bind(amr, rev.id).run();
      expect((await ask(rev.cookie)).status, amr).toBe(200);
    }
    // with a passkey as the second step it goes through
    await d1.prepare('UPDATE auth_sessions SET amr = \'["pwd","passkey"]\' WHERE user_id = ?').bind(rev.id).run();
    expect((await ask(rev.cookie)).status).toBe(200);
  });
});

describe('products read their own roles over RPC', () => {
  it('returns only this product’s roles, live, and answers checkStaff with scope', async () => {
    const p = await person('prod');
    await grant(p.id, 'unibooks_staff', 'region', 'TW');
    await grant(p.id, 'unicou_school_admin', 'school', 'TW-STFNTU');
    await grant(p.id, 'student_id_reviewer', 'global');

    const mine = data(await books().getStaffScopes({ userId: p.id }));
    expect(mine.roles).toEqual([{ role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' }]);
    expect(mine.permissions).toEqual({ 'unibooks.staff': { global: false, regions: ['TW'], schools: [] } });
    const theirs = data(await cou().getStaffScopes({ userId: p.id }));
    expect(theirs.roles).toEqual([{ role: 'unicou_school_admin', scopeType: 'school', scopeValue: 'TW-STFNTU' }]);

    expect(data(await books().checkStaff({ userId: p.id, permission: 'unibooks.staff', regionCode: 'tw' })).allowed).toBe(true);
    expect(data(await books().checkStaff({ userId: p.id, permission: 'unibooks.staff', regionCode: 'HK' })).allowed).toBe(false);
    expect(data(await books().checkStaff({ userId: p.id, permission: 'unibooks.admin' })).allowed).toBe(false);
    expect(data(await cou().checkStaff({ userId: p.id, permission: 'unicou.school_admin', schoolId: 'TW-STFNTU' })).allowed).toBe(true);
    expect(data(await cou().checkStaff({ userId: p.id, permission: 'unicou.school_admin', schoolId: 'TW-OTHER' })).allowed).toBe(false);
    // another product's, or UniAuth's own, permissions are not for them to ask
    expect((await books().checkStaff({ userId: p.id, permission: 'unicou.admin' })).ok).toBe(false);
    expect((await books().checkStaff({ userId: p.id, permission: 'student_id.review' })).ok).toBe(false);

    // each product hears only about its own roles, and revocation is visible at once
    expect(events.filter((e) => e.type === 'staff.changed')).toHaveLength(2);
    const { results } = await d1
      .prepare("SELECT id FROM staff_roles WHERE user_id = ? AND role = 'unibooks_staff'")
      .bind(p.id)
      .all<{ id: string }>();
    events.length = 0;
    await call('DELETE', `/admin/staff/${results[0]?.id}`, undefined, root.cookie);
    expect(events).toMatchObject([{ type: 'staff.changed', userId: p.id, product: 'unibooks' }]);
    expect(data(await books().checkStaff({ userId: p.id, permission: 'unibooks.staff', regionCode: 'TW' })).allowed).toBe(false);
  });

  it('is empty for a locked or deleted account', async () => {
    const p = await person('prod');
    await grant(p.id, 'unibooks_admin');
    expect(data(await books().checkStaff({ userId: p.id, permission: 'unibooks.admin' })).allowed).toBe(true);
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(p.id).run();
    expect(data(await books().checkStaff({ userId: p.id, permission: 'unibooks.admin' })).allowed).toBe(false);
  });

  it('account deletion removes the roles and tells the product', async () => {
    const p = await person('del');
    await grant(p.id, 'unibooks_admin');
    await grant(p.id, 'terms_editor');
    const cookie = await session(p.email);
    events.length = 0;
    expect((await call('DELETE', '/me', undefined, cookie)).status).toBe(204);
    const left = await d1.prepare('SELECT COUNT(*) AS n FROM staff_roles WHERE user_id = ?').bind(p.id).first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect(events.filter((e) => e.type === 'staff.changed')).toMatchObject([{ userId: p.id, product: 'unibooks' }]);
  });
});
