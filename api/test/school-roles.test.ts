import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../src/lib/errors';
import { PERMISSION_TAG } from '../src/middleware/admin';
import { adminRoutes } from '../src/routes/admin';
import { importSchools } from '../src/services/schools';
import { productsOf, ROLE_NAMES, ROLES, type Permission, type RoleDef } from '../src/services/staff';
import { books, call, captureEvents, cou, login, seedUser, stubTurnstile } from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const A = 'TW-SRA';
const B = 'TW-SRB';
const H = 'HK-SRH';
const SCHOOLS = [
  { name: 'School A', email_domain: 'sr-a.edu.tw', region: 'TW', code: 'SRA', city: 'TPE' },
  { name: 'School B', email_domain: 'sr-b.edu.tw', region: 'TW', code: 'SRB', city: 'TPE' },
  { name: 'School H', email_domain: 'sr-h.hk', region: 'HK', code: 'SRH', city: 'HKI' },
];
const OWNER_COU = ['unicou.school.view', 'unicou.school.sources', 'unicou.school.import', 'unicou.school.teaching', 'unicou.school.audit'];

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r.data;
}

let n = 0;
async function person(label: string) {
  const email = `sr-${label}${++n}@example.com`;
  const id = await seedUser({ email, password: PW });
  await d1.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
  return { id, email };
}

let root: { id: string; cookie: string };
let events: ReturnType<typeof captureEvents>;

const grant = (userId: string, role: string, scopeType?: string, scopeValue?: string) =>
  call('POST', '/admin/staff', { userId, role, ...(scopeType ? { scopeType } : {}), ...(scopeValue ? { scopeValue } : {}) }, root.cookie);

/** A signed-in person with these grants: `[role, scopeType, scopeValue]`. */
async function staff(...grants: [string, string, string][]) {
  const p = await person('s');
  for (const [role, type, value] of grants) expect((await grant(p.id, role, type, value)).status).toBe(201);
  return { ...p, cookie: await login(p.email, PW) };
}

async function applicant(schools: string[]) {
  const p = await person('stu');
  const ids: Record<string, string> = {};
  for (const schoolId of schools) {
    ids[schoolId] = data(
      await books().submitStudentIdVerification({
        userId: p.id,
        schoolId,
        studentNumber: `SR${n}${schoolId.replace(/\W/g, '')}`.slice(0, 18).toUpperCase(),
        contentType: 'image/png',
        image: PNG,
      }),
    ).id;
  }
  return { ...p, ids };
}

async function verification(userId: string, region: string, school: string): Promise<string> {
  const id = `sv-sr-${userId}-${region}`;
  await d1
    .prepare(
      "INSERT INTO school_verifications (id, user_id, region_code, school_id, method, verified_at, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 'email', 1, 1, 1, 1)",
    )
    .bind(id, userId, region, school)
    .run();
  return id;
}

beforeAll(async () => {
  stubTurnstile();
  await importSchools(env, SCHOOLS, true);
  const p = await person('root');
  await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(p.id).run();
  root = { id: p.id, cookie: await login(p.email, PW) };
});
beforeEach(() => {
  stubTurnstile();
  events = captureEvents();
});
afterEach(() => vi.restoreAllMocks());

describe('school-scoped grants fail closed', () => {
  // The routes that answer a school-scoped grant. A route that declares a scope and is not listed here fails the walk below.
  const SCHOOL_ROUTES = [
    'GET /admin/schools',
    'GET /admin/regions',
    'GET /admin/schools/:id/sso',
    'PUT /admin/schools/:id/sso',
    'DELETE /admin/schools/:id/sso/draft',
    'POST /admin/schools/:id/sso/discover',
    'POST /admin/schools/:id/sso/test',
    'GET /admin/schools/:id/sso/test/:testId',
    'GET /admin/audit',
    'GET /admin/student-id-requests',
    'GET /admin/student-id-requests/:id',
    'GET /admin/student-id-requests/:id/image',
    'POST /admin/student-id-requests/:id/approve',
    'POST /admin/student-id-requests/:id/reject',
    'GET /admin/school-verifications',
    'POST /admin/school-verifications/:id/revoke',
    'GET /admin/schools/:id/staff',
    'POST /admin/schools/:id/staff',
    'PATCH /admin/schools/:id/staff/:grantId',
    'DELETE /admin/schools/:id/staff/:grantId',
    'DELETE /admin/schools/:id/invitations/:inviteId',
    'POST /admin/schools/:id/invitations/:inviteId/resend',
  ];
  // About the person asking, not about data: every member of staff.
  const OWN = ['GET /admin/me', 'POST /admin/reauth', 'GET /admin/staff/roles'];

  it('only the routes declared for schools answer a school-only grant of their own permission', async () => {
    const routes = new Map<string, { method: string; path: string; permission: string }>();
    for (const r of adminRoutes.routes) {
      const permission = (r.handler as unknown as Record<symbol, unknown>)[PERMISSION_TAG];
      if (r.method !== 'ALL' && typeof permission === 'string') {
        routes.set(`${r.method} ${r.path}`, { method: r.method, path: r.path, permission });
      }
    }
    expect(routes.size).toBeGreaterThan(25);
    expect([...routes.keys()]).toEqual(expect.arrayContaining([...SCHOOL_ROUTES, ...OWN]));

    const catalogue = ROLES as unknown as Record<string, RoleDef>;
    const wrong: string[] = [];
    for (const [key, r] of routes) {
      // A role that carries only this permission (no catalogue role need have it): the grant is the person's only one.
      const permission = (r.permission === '*any staff*' ? 'schools.read' : r.permission) as Permission;
      const role = `test_only_${permission}`;
      catalogue[role] = { scopes: ['school'], permissions: [permission] };
      try {
        const p = await person('walk');
        await d1
          .prepare("INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES (?, ?, ?, 'school', ?, 1)")
          .bind(`walk-${p.id}`, p.id, role, A)
          .run();
        const cookie = await login(p.email, PW);
        const path = r.path.replace(':id', A).replace(/:\w+/g, 'x');
        const res = await call(r.method, path, r.method === 'GET' ? undefined : {}, cookie);
        const open = SCHOOL_ROUTES.includes(key) || OWN.includes(key);
        if (open ? res.status === 403 || res.status >= 500 : res.status !== 403) wrong.push(`${key} -> ${res.status}`);
      } finally {
        Reflect.deleteProperty(catalogue, role);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('a school owner cannot lock, unlock or sanction any account', async () => {
    const owner = await staff(['school_owner', 'school', A]);
    const plain = await person('plain');
    const colleague = await staff(['school_it', 'school', A]);
    for (const id of [plain.id, colleague.id, root.id]) {
      for (const [m, path, body] of [
        ['POST', `/admin/users/${id}/lock`, { reason: 'x' }],
        ['POST', `/admin/users/${id}/unlock`, {}],
        ['POST', `/admin/users/${id}/sanctions`, { kind: 'security_lock', reasonCode: 'security' }],
        ['GET', `/admin/users/${id}/sanctions`, undefined],
      ] as [string, string, unknown][]) {
        expect((await call(m, path, body, owner.cookie)).status, `${m} ${path}`).toBe(403);
      }
    }
    for (const path of ['/admin/sanctions/x/lift', '/admin/sanctions/x/review']) {
      expect((await call('POST', path, { reason: 'x' }, owner.cookie)).status, path).toBe(403);
    }
    const active = await d1.prepare('SELECT is_active FROM users WHERE id = ?').bind(plain.id).first<{ is_active: number }>();
    expect(active?.is_active).toBe(1);
    // and support cannot lock a school's administrator either: that takes staff.manage
    const support = await person('support');
    await grant(support.id, 'user_support');
    const cookie = await login(support.email, PW);
    expect((await call('POST', `/admin/users/${owner.id}/lock`, { reason: 'x' }, cookie)).status).toBe(403);
  });
});

describe('a school sees its own school only', () => {
  const list = async (cookie: string) =>
    (await (await call('GET', '/admin/schools', undefined, cookie)).json<{ schools: { id: string }[] }>()).schools.map((s) => s.id).sort();

  it('lists its schools, and another school’s sign-in settings do not exist', async () => {
    for (const id of [A, B]) {
      const res = await call(
        'PUT',
        `/admin/schools/${id}/sso`,
        {
          enabled: false,
          authorizationEndpoint: 'https://idp.school.test/authorize',
          tokenEndpoint: 'https://idp.school.test/token',
          userinfoEndpoint: 'https://idp.school.test/userinfo',
          clientId: `client-${id}`,
          scopes: 'openid email',
          claims: { email: 'email' },
          emailDomains: [],
        },
        root.cookie,
      );
      expect(res.status, id).toBe(200);
    }
    const it1 = await staff(['school_it', 'school', A]);
    expect(await list(it1.cookie)).toEqual([A]);
    expect(await list(root.cookie)).toEqual(expect.arrayContaining([A, B, H]));
    expect((await call('GET', `/admin/schools/${A}/sso`, undefined, it1.cookie)).status).toBe(200);
    for (const id of [B, H, 'TW-NOPE']) {
      expect((await call('GET', `/admin/schools/${id}/sso`, undefined, it1.cookie)).status, id).toBe(404);
    }
    expect((await call('GET', '/admin/regions', undefined, it1.cookie)).status).toBe(200);
    // a school saves its own (test/school-sso.test.ts), but cannot remove the settings or approve a draft
    expect((await call('PUT', `/admin/schools/${A}/sso`, {}, it1.cookie)).status).toBe(400);
    expect((await call('PUT', `/admin/schools/${B}/sso`, {}, it1.cookie)).status).toBe(404);
    expect((await call('DELETE', `/admin/schools/${A}/sso`, undefined, it1.cookie)).status).toBe(403);

    const two = await staff(['school_it', 'school', A], ['school_owner', 'school', H]);
    expect(await list(two.cookie)).toEqual([H, A]);
    expect(await (await call('GET', `/admin/schools/${H}/sso`, undefined, two.cookie)).json()).toMatchObject({ sso: null }); // theirs, nothing stored
    expect((await call('GET', `/admin/schools/${B}/sso`, undefined, two.cookie)).status).toBe(404);
  });

  it('reads only its own audit rows, without the address hash', async () => {
    const owner = await staff(['school_owner', 'school', A]);
    const other = await person('other');
    await grant(other.id, 'school_academic', 'school', B);
    expect((await call('PUT', `/admin/schools/${A}`, { name: 'School A2' }, root.cookie)).status).toBe(200);
    expect((await call('PUT', `/admin/schools/${B}`, { name: 'School B2' }, root.cookie)).status).toBe(200);
    await d1.prepare("UPDATE audit_events SET ip_hash = 'secret-hash' WHERE school_id = ?").bind(A).run();

    const res = await call('GET', '/admin/audit?limit=200', undefined, owner.cookie);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('secret-hash');
    expect(text).not.toContain('ipHash');
    const { events: rows } = JSON.parse(text) as { events: { id: string; action: string; targetId: string | null }[] };
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['admin.staff_granted', 'admin.school_edit']));
    const schools = await d1.prepare('SELECT id, school_id FROM audit_events').all<{ id: string; school_id: string | null }>();
    const of = new Map(schools.results.map((r) => [r.id, r.school_id]));
    expect(new Set(rows.map((r) => of.get(r.id)))).toEqual(new Set([A]));
    expect(rows.map((r) => r.targetId)).not.toContain(other.id);
    // a filter cannot widen it, and a global reader still sees everything
    const asked = await call('GET', `/admin/audit?target=${other.id}`, undefined, owner.cookie);
    expect(await asked.json()).toEqual({ events: [] });
    const all = await (await call('GET', `/admin/audit?target=${other.id}`, undefined, root.cookie)).json<{ events: unknown[] }>();
    expect(all.events).toHaveLength(1);
  });

  it('records the school on sign-in settings, reviews and verifications', async () => {
    const stu = await applicant([B]);
    const sv = await verification((await person('v')).id, 'TW', B);
    const id = stu.ids[B] as string;
    expect((await call('GET', `/admin/student-id-requests/${id}/image`, undefined, root.cookie)).status).toBe(200);
    expect((await call('POST', `/admin/student-id-requests/${id}/reject`, { reason: 'x' }, root.cookie)).status).toBe(204);
    const again = await applicant([B]);
    expect((await call('POST', `/admin/student-id-requests/${again.ids[B]}/approve`, undefined, root.cookie)).status).toBe(204);
    expect((await call('POST', `/admin/school-verifications/${sv}/revoke`, { reason: 'x' }, root.cookie)).status).toBe(204);
    expect((await call('DELETE', `/admin/schools/${B}/sso`, undefined, root.cookie)).status).toBe(204);
    const { results } = await d1.prepare('SELECT DISTINCT action FROM audit_events WHERE school_id = ?').bind(B).all<{ action: string }>();
    expect(results.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'admin.school_sso_updated',
        'admin.school_sso_deleted',
        'admin.student_id_image_viewed',
        'admin.student_id_rejected',
        'admin.student_id_approved',
        'admin.school_verification_revoked',
      ]),
    );
  });
});

describe('reviews and verifications by school, by region, and both', () => {
  type Listed = { requests: { id: string; schoolId: string }[]; pendingCount: number };
  const requests = async (cookie: string, query = '') =>
    (await call('GET', `/admin/student-id-requests?status=pending&limit=100${query}`, undefined, cookie)).json<Listed>();

  it('a school owner reviews only their school; a region grant adds up with it', async () => {
    const stu = await applicant([A, H]);
    const otherSchool = await applicant([B]);
    const a = stu.ids[A] as string;
    const h = stu.ids[H] as string;
    const b = otherSchool.ids[B] as string;
    const owner = await staff(['school_owner', 'school', A]);
    const region = await staff(['student_id_reviewer', 'region', 'HK']);
    const both = await staff(['student_id_reviewer', 'region', 'HK'], ['school_owner', 'school', A]);

    const mine = await requests(owner.cookie);
    expect(mine.requests.map((r) => r.id)).toContain(a);
    expect(new Set(mine.requests.map((r) => r.schoolId))).toEqual(new Set([A]));
    expect(mine.pendingCount).toBe(mine.requests.length);
    expect((await requests(owner.cookie, `&school=${B}`)).requests).toEqual([]);

    const hk = await requests(region.cookie);
    expect(hk.requests.map((r) => r.id)).toContain(h);
    const sum = await requests(both.cookie);
    expect(sum.requests.map((r) => r.id)).toEqual(expect.arrayContaining([a, h]));
    expect(sum.requests.map((r) => r.id)).not.toContain(b);
    expect(sum.pendingCount).toBe(mine.pendingCount + hk.pendingCount);
    expect((await call('GET', '/admin/student-id-requests?region=HK', undefined, both.cookie)).status).toBe(200);
    // a region grant alone is still refused another region by name
    expect((await call('GET', '/admin/student-id-requests?region=TW', undefined, region.cookie)).status).toBe(403);

    for (const id of [h, b]) {
      for (const [m, path, body] of [
        ['GET', `/admin/student-id-requests/${id}`],
        ['GET', `/admin/student-id-requests/${id}/image`],
        ['POST', `/admin/student-id-requests/${id}/approve`],
        ['POST', `/admin/student-id-requests/${id}/reject`, { reason: 'no' }],
      ] as [string, string, unknown?][]) {
        expect((await call(m, path, body, owner.cookie)).status, `${m} ${path}`).toBe(404);
      }
    }
    type Detail = { previousRequests: { school_id: string }[] };
    const detail = async (cookie: string) =>
      (await (await call('GET', `/admin/student-id-requests/${a}`, undefined, cookie)).json<Detail>()).previousRequests.map(
        (r) => r.school_id,
      );
    expect(await detail(owner.cookie)).toEqual([]);
    expect(await detail(both.cookie)).toEqual([H]);
    expect((await call('GET', `/admin/student-id-requests/${a}/image`, undefined, owner.cookie)).status).toBe(200);
    expect((await call('POST', `/admin/student-id-requests/${a}/approve`, undefined, owner.cookie)).status).toBe(204);
    expect((await call('POST', `/admin/student-id-requests/${h}/reject`, { reason: 'no' }, both.cookie)).status).toBe(204);
  });

  it('does not tell a school where else in its region the person declared', async () => {
    const stu = await applicant([A]);
    await d1.prepare('UPDATE user_schools SET school_id = ? WHERE user_id = ? AND region_code = ?').bind(B, stu.id, 'TW').run();
    await d1
      .prepare(
        "INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, 'TW', ?, 1, 1) ON CONFLICT DO NOTHING",
      )
      .bind(stu.id, B)
      .run();
    const owner = await staff(['school_owner', 'school', A]);
    const seen = async (cookie: string) =>
      (
        await (
          await call('GET', `/admin/student-id-requests/${stu.ids[A]}`, undefined, cookie)
        ).json<{ user: { declaredSchoolId: string | null } }>()
      ).user.declaredSchoolId;
    expect(await seen(owner.cookie)).toBeNull();
    expect(await seen(root.cookie)).toBe(B);
  });

  it('verifications are listed and revoked within reach only', async () => {
    const [p, q, r] = [await person('v'), await person('v'), await person('v')];
    const a = await verification(p.id, 'TW', A);
    const b = await verification(q.id, 'TW', B);
    const h = await verification(r.id, 'HK', H);
    const owner = await staff(['school_owner', 'school', A]);
    const both = await staff(['verification_manager', 'region', 'HK'], ['school_owner', 'school', A]);
    const ids = async (cookie: string) =>
      (
        await (await call('GET', '/admin/school-verifications?limit=100', undefined, cookie)).json<{ verifications: { id: string }[] }>()
      ).verifications.map((v) => v.id);
    expect(await ids(owner.cookie)).toContain(a);
    expect(await ids(owner.cookie)).not.toContain(b);
    expect(await ids(owner.cookie)).not.toContain(h);
    expect(await ids(both.cookie)).toEqual(expect.arrayContaining([a, h]));
    expect(await ids(both.cookie)).not.toContain(b);
    for (const id of [b, h]) {
      expect((await call('POST', `/admin/school-verifications/${id}/revoke`, { reason: 'x' }, owner.cookie)).status, id).toBe(404);
    }
    expect((await call('POST', `/admin/school-verifications/${a}/revoke`, { reason: 'x' }, owner.cookie)).status).toBe(204);
    const again = await call('POST', `/admin/school-verifications/${a}/revoke`, { reason: 'x' }, owner.cookie);
    expect(await again.json()).toEqual({ error: { code: 'school.errNotVerified' } });
    expect((await call('POST', `/admin/school-verifications/${h}/revoke`, { reason: 'x' }, both.cookie)).status).toBe(204);
  });
});

describe('the three jobs and their products', () => {
  it('each job has exactly its permissions', () => {
    expect(ROLES.school_owner.permissions.toSorted()).toEqual(
      [
        'audit.read',
        'school_staff.manage',
        'school_staff.read',
        'school_verification.read',
        'school_verification.revoke',
        'schools.read',
        'schools.sso',
        'student_id.review',
        ...OWNER_COU,
      ].toSorted(),
    );
    expect(ROLES.school_it.permissions.toSorted()).toEqual(
      [
        'audit.read',
        'school_staff.read',
        'schools.read',
        'schools.sso',
        'unicou.school.audit',
        'unicou.school.import',
        'unicou.school.sources',
        'unicou.school.view',
      ].toSorted(),
    );
    expect(ROLES.school_academic.permissions.toSorted()).toEqual(['unicou.school.import', 'unicou.school.teaching', 'unicou.school.view']);
    for (const role of ['school_owner', 'school_it', 'school_academic'] as const) expect(ROLES[role].scopes).toEqual(['school']);
    expect(ROLES.unicou_school_admin.permissions.toSorted()).toEqual(['unicou.school_admin', ...OWNER_COU].toSorted());
    expect(ROLES.unicou_admin.permissions.toSorted()).toEqual(['unicou.admin', 'unicou.school_admin', ...OWNER_COU].toSorted());
    expect(ROLES.platform_admin.permissions).toEqual(expect.arrayContaining(['school_staff.read', 'school_staff.manage']));
    expect(productsOf('platform_admin')).toEqual([]);
    expect(productsOf('school_owner')).toEqual(['unicou']);
    expect(productsOf('unibooks_admin')).toEqual(['unibooks']);
    expect(productsOf('nope')).toEqual([]);
    expect(ROLE_NAMES.every((r) => !r.startsWith('test_'))).toBe(true);
  });

  it('IT reaches no review; academic affairs does not reach UniAuth’s console', async () => {
    const it1 = await staff(['school_it', 'school', A]);
    for (const path of ['/admin/student-id-requests', '/admin/school-verifications', '/admin/users?q=ab', '/admin/staff']) {
      expect((await call('GET', path, undefined, it1.cookie)).status, path).toBe(403);
    }
    const me = await (await call('GET', '/admin/me', undefined, it1.cookie)).json<{ permissions: Record<string, unknown> }>();
    expect(Object.keys(me.permissions).sort()).toEqual(['audit.read', 'school_staff.read', 'schools.read', 'schools.sso']);
    const academic = await staff(['school_academic', 'school', A]);
    expect((await call('GET', '/admin/me', undefined, academic.cookie)).status).toBe(403);
    expect(data(await cou().getStaffScopes({ userId: academic.id })).permissions).toEqual(
      Object.fromEntries(
        ['unicou.school.view', 'unicou.school.import', 'unicou.school.teaching'].map((p) => [
          p,
          { global: false, regions: [], schools: [A] },
        ]),
      ),
    );
  });

  it('each product sees only its own part of a role, and hears about its own roles', async () => {
    const p = await person('mix');
    expect((await grant(p.id, 'school_owner', 'school', A)).status).toBe(201);
    expect(events.cou).toMatchObject([{ type: 'staff.changed', userId: p.id }]);
    expect(events.books).toEqual([]);
    const theirs = data(await cou().getStaffScopes({ userId: p.id }));
    expect(theirs.roles).toEqual([{ role: 'school_owner', scopeType: 'school', scopeValue: A }]);
    expect(Object.keys(theirs.permissions).sort()).toEqual(OWNER_COU.toSorted());
    const mine = data(await books().getStaffScopes({ userId: p.id }));
    expect(mine).toEqual({ roles: [], permissions: {}, dormant: false });
    const standing = data(await cou().getStanding({ userId: p.id }));
    expect(Object.keys(standing.staff.permissions).sort()).toEqual(OWNER_COU.toSorted());
    expect(data(await books().getStanding({ userId: p.id })).staff.roles).toEqual([]);
    expect(data(await cou().checkStaff({ userId: p.id, permission: 'unicou.school.sources', schoolId: B })).allowed).toBe(false);

    events.clear();
    const row = await d1.prepare('SELECT id FROM staff_roles WHERE user_id = ?').bind(p.id).first<{ id: string }>();
    expect((await call('DELETE', `/admin/staff/${row?.id}`, undefined, root.cookie)).status).toBe(204);
    expect(events.cou).toMatchObject([{ type: 'staff.changed', userId: p.id }]);
    expect(events.books).toEqual([]);
  });

  it('tells every product a role concerns, on grant, revoke and account deletion', async () => {
    const catalogue = ROLES as unknown as Record<string, RoleDef>;
    catalogue.test_both = { scopes: ['school'], permissions: ['unibooks.staff', 'unicou.school.view'] };
    try {
      const p = await person('both');
      const res = await grant(p.id, 'test_both', 'school', A);
      expect(res.status).toBe(201);
      expect([events.books.length, events.cou.length]).toEqual([1, 1]);
      events.clear();
      expect((await call('DELETE', `/admin/staff/${(await res.json<{ id: string }>()).id}`, undefined, root.cookie)).status).toBe(204);
      expect([events.books.length, events.cou.length]).toEqual([1, 1]);
      await grant(p.id, 'test_both', 'school', A);
      const cookie = await login(p.email, PW);
      events.clear();
      expect((await call('DELETE', '/me', undefined, cookie)).status).toBe(204);
      const told = (list: Record<string, unknown>[]) => list.filter((e) => e.type === 'staff.changed').length;
      expect([told(events.books), told(events.cou)]).toEqual([1, 1]);
    } finally {
      Reflect.deleteProperty(catalogue, 'test_both');
    }
  });

  it('the role catalogue names each role’s products', async () => {
    const { roles } = await (
      await call('GET', '/admin/staff/roles', undefined, root.cookie)
    ).json<{ roles: { role: string; products: string[] }[] }>();
    const by = Object.fromEntries(roles.map((r) => [r.role, r.products]));
    expect(by.school_it).toEqual(['unicou']);
    expect(by.auditor).toEqual([]);
    expect(by.unibooks_staff).toEqual(['unibooks']);
  });
});

describe('what the console’s menu and lists ask for', () => {
  const me = async (cookie: string) =>
    (await call('GET', '/admin/me', undefined, cookie)).json<{ products: string[]; draftsWaiting?: number }>();
  const marks = async (cookie: string) =>
    Object.fromEntries(
      (
        await (
          await call('GET', '/admin/schools', undefined, cookie)
        ).json<{
          schools: { id: string; noOwner?: boolean; draftWaiting?: boolean }[];
        }>()
      ).schools.map((s) => [s.id, [s.noOwner, s.draftWaiting]]),
    );
  const sso = {
    enabled: false,
    authorizationEndpoint: 'https://idp.sr-a.test/a',
    tokenEndpoint: 'https://idp.sr-a.test/t',
    userinfoEndpoint: 'https://idp.sr-a.test/u',
    clientId: 'c',
    claims: { subject: 'sub', email: 'email', name: 'name' },
    emailDomains: ['sr-a.edu.tw'],
  };

  it('names the products of the roles, counts waiting drafts for who approves, and marks schools for a platform-wide grant', async () => {
    await d1.exec("DELETE FROM school_sso_drafts; DELETE FROM school_sso; DELETE FROM staff_roles WHERE scope_type = 'school'");
    const it1 = await staff(['school_it', 'school', A]);
    expect(await me(it1.cookie)).toMatchObject({ products: ['unicou'] });
    expect((await me(it1.cookie)).draftsWaiting).toBeUndefined();
    expect((await me(root.cookie)).draftsWaiting).toBe(0);
    expect((await call('PUT', `/admin/schools/${A}/sso`, sso, it1.cookie)).status).toBe(200);
    expect((await me(root.cookie)).draftsWaiting).toBe(1);

    // A has an administrator and no owner; B has neither; a school sees no marks.
    expect(await marks(root.cookie)).toMatchObject({ [A]: [true, true], [B]: [false, false] });
    expect(await marks(it1.cookie)).toEqual({ [A]: [undefined, undefined] });
    const owner = await staff(['school_owner', 'school', A]);
    expect(await marks(root.cookie)).toMatchObject({ [A]: [false, true] });
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(owner.id).run();
    expect(await marks(root.cookie)).toMatchObject({ [A]: [true, true] });
  });

  it('narrows the log to one school of the person’s, and no other', async () => {
    const both = await staff(['school_it', 'school', A], ['school_it', 'school', B]);
    const schoolsIn = async (query: string, cookie: string) => {
      const res = await call('GET', `/admin/audit${query}`, undefined, cookie);
      expect(res.status).toBe(200);
      const { events } = await res.json<{ events: { id: string }[] }>();
      // The answer does not say which school a row is about: the table does.
      const rows = await d1.prepare('SELECT id, school_id FROM audit_events').all<{ id: string; school_id: string | null }>();
      const schoolOf = new Map(rows.results.map((r) => [r.id, r.school_id]));
      return [...new Set(events.map((e) => schoolOf.get(e.id)))].sort();
    };
    expect(await schoolsIn('', both.cookie)).toEqual([A, B]);
    expect(await schoolsIn(`?school=${B}`, both.cookie)).toEqual([B]);
    expect(await schoolsIn(`?school=${B}`, root.cookie)).toEqual([B]);
    expect((await call('GET', `/admin/audit?school=${H}`, undefined, both.cookie)).status).toBe(404);
  });
});
