import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildStaffImport, type StaffImportInput } from '../src/migrate/staff-roles';
import { importSchools } from '../src/services/schools';
import { books, cou, seedUser } from './helpers';
import { d1 } from './pg';

beforeAll(async () => {
  const schools = [
    { name: 'MS', email_domain: 'ms-stf.edu.tw', region: 'TW', code: 'MSTF', city: 'TPE' },
    { name: 'MS2', email_domain: 'ms2-stf.edu.tw', region: 'TW', code: 'MSTG', city: 'TPE' },
  ];
  await importSchools(env, schools, true);
  for (const [id, mail] of [
    ['st-admin', 'st-admin@example.com'],
    ['st-staff', 'st-staff@example.com'],
    ['st-cou', 'st-cou@example.com'],
    ['st-sch', 'st-sch@example.com'],
    ['st-ban', 'st-ban@example.com'],
    ['st-it', 'st-it@example.com'],
    ['st-old', 'st-old@example.com'],
    ['st-both', 'st-both@example.com'],
    ['st-super', 'st-super@example.com'],
  ] as const)
    await seedUser({ id, email: mail, active: id !== 'st-ban' }); // st-ban: imported UniBooks ban = UniAuth is_active 0
  await seedUser({ id: 'st-new-cou', email: 'cou-only@example.com' });
});

const base = (): StaffImportInput => ({
  uniauthUsers: [
    { id: 'st-admin', email: 'st-admin@example.com' },
    { id: 'st-staff', email: 'st-staff@example.com' },
    { id: 'st-new-cou', email: 'cou-only@example.com' },
    { id: 'st-sch', email: 'st-sch@example.com' },
    { id: 'st-ban', email: 'st-ban@example.com', is_active: 0 },
  ],
  uniauthRegions: ['TW', 'HK'],
  uniauthSchoolIds: ['TW-MSTF'],
  unibooks: {
    users: [
      { id: 'st-admin', email: 'ST-ADMIN@example.com', role: 'admin' },
      { id: 'st-staff', email: 'st-staff@example.com', role: 'staff' },
      { id: 'st-ban', email: 'st-ban@example.com', role: 'staff' },
    ],
    managedRegions: [
      { user_id: 'st-staff', region_code: 'tw' },
      { user_id: 'st-staff', region_code: 'HK' },
      { user_id: 'st-ban', region_code: 'TW' },
    ],
  },
  unicou: {
    users: [
      { id: 'cou-1', email: 'cou-only@example.com', role: 'admin', admin_scope: 'platform' }, // different id: found by e-mail
      { id: 'cou-2', email: 'st-sch@example.com', role: 'admin', admin_scope: 'school', school_id: 'TW-MSTF' },
    ],
  },
});

describe('staff role migration', () => {
  it('maps product admins to product roles, never to platform admin, and lists the candidates', async () => {
    const plan = buildStaffImport(base());
    expect(plan.conflicts).toEqual([]);
    expect(plan.notes).toContain('uniauth-staff.json not given: existing roles were not looked at');
    for (const s of plan.statements) await d1.prepare(s).run();
    for (const s of plan.statements) await d1.prepare(s).run(); // re-run: nothing changes, nothing fails
    const rows = await d1
      .prepare(
        "SELECT user_id, role, scope_type, scope_value FROM staff_roles WHERE granted_by = 'migration' ORDER BY user_id, role, scope_value",
      )
      .all();
    expect(rows.results).toEqual([
      { user_id: 'st-admin', role: 'student_id_reviewer', scope_type: 'global', scope_value: '' },
      { user_id: 'st-admin', role: 'unibooks_admin', scope_type: 'global', scope_value: '' },
      { user_id: 'st-new-cou', role: 'unicou_admin', scope_type: 'global', scope_value: '' },
      { user_id: 'st-sch', role: 'school_owner', scope_type: 'school', scope_value: 'TW-MSTF' },
      { user_id: 'st-staff', role: 'student_id_reviewer', scope_type: 'region', scope_value: 'HK' },
      { user_id: 'st-staff', role: 'student_id_reviewer', scope_type: 'region', scope_value: 'TW' },
      { user_id: 'st-staff', role: 'unibooks_staff', scope_type: 'region', scope_value: 'HK' },
      { user_id: 'st-staff', role: 'unibooks_staff', scope_type: 'region', scope_value: 'TW' },
    ]);
    const pa = await d1
      .prepare('SELECT COUNT(*) AS n FROM users WHERE is_platform_admin = 1 AND id LIKE ?')
      .bind('st-%')
      .first<{ n: number }>();
    expect(pa?.n).toBe(0);
    expect(plan.platformAdminCandidates.map((c) => `${c.product}:${c.userId}`).sort()).toEqual(['unibooks:st-admin', 'unicou:st-new-cou']);
    expect(plan.notes.join('\n')).toContain('matched UniAuth account st-new-cou by e-mail');
    // a UniBooks-banned staff member is a UniAuth sanction (is_active 0): nothing granted, noted
    expect(plan.notes.join('\n')).toContain('unibooks st-ban: UniAuth account is inactive');
    expect(rows.results.some((r) => r.user_id === 'st-ban')).toBe(false);
    // the products read exactly what was imported
    expect(await books().getStaffScopes({ userId: 'st-staff' })).toMatchObject({
      ok: true,
      data: { permissions: { 'unibooks.staff': { global: false, regions: ['HK', 'TW'] } } },
    });
    const only = { global: false, regions: [], schools: ['TW-MSTF'] };
    const owner = await cou().getStaffScopes({ userId: 'st-sch' });
    expect(owner.ok && owner.data.permissions).toEqual({
      'unicou.school.view': only,
      'unicou.school.sources': only,
      'unicou.school.import': only,
      'unicou.school.teaching': only,
      'unicou.school.audit': only,
    });
  });

  it('reports instead of guessing', () => {
    const input = base();
    input.unibooks?.users.push(
      { id: 'st-staff', email: 'other@example.com', role: 'admin' }, // same id, different e-mail
      { id: 'nobody', email: 'nobody@example.com', role: 'admin' },
    );
    input.unibooks?.managedRegions.push({ user_id: 'st-admin', region_code: 'ZZ' });
    input.unibooks?.users.push({ id: 'st-sch', email: 'st-sch@example.com', role: 'staff' });
    input.unibooks?.managedRegions.push({ user_id: 'st-sch', region_code: 'ZZ' });
    input.unicou?.users.push(
      { id: 'cou-3', email: 'st-admin@example.com', role: 'admin', admin_scope: 'school', school_id: null },
      { id: 'cou-4', email: 'st-staff@example.com', role: 'admin', admin_scope: 'school', school_id: 'JP-NOPE' },
      { id: 'cou-5', email: 'st-admin@example.com', role: 'admin', admin_scope: 'weird' },
    );
    const plan = buildStaffImport(input);
    const reasons = plan.conflicts.map((c) => `${c.product}:${c.userId}:${c.reason}`).join('\n');
    expect(reasons).toContain('unibooks:st-staff:id exists in UniAuth with another e-mail');
    expect(reasons).toContain('unibooks:nobody:no UniAuth account');
    expect(reasons).toContain('unibooks:st-sch:managed region(s) not in UniAuth: ZZ');
    expect(reasons).toContain('unicou:cou-3:school admin without a school');
    expect(reasons).toContain('unicou:cou-4:school JP-NOPE is not in the UniAuth registry');
    expect(reasons).toContain('unicou:cou-5:unknown admin_scope');
  });

  it('treats a super admin like a platform admin', () => {
    const input = base();
    input.uniauthUsers.push({ id: 'st-super', email: 'st-super@example.com' });
    input.unicou = { users: [{ id: 'st-super', email: 'st-super@example.com', role: 'admin', admin_scope: 'super' }] };
    const plan = buildStaffImport(input);
    expect(plan.conflicts).toEqual([]);
    expect(plan.statements.join('\n')).toContain("'st-super', 'unicou_admin', 'global'");
    expect(plan.statements.join('\n')).not.toContain('platform_admin');
    expect(plan.platformAdminCandidates.map((c) => c.userId)).toContain('st-super');
  });

  it('names the school that is not linked to UniAuth', () => {
    const input = base();
    input.unicou = {
      users: [
        {
          id: 'st-sch',
          email: 'st-sch@example.com',
          role: 'admin',
          admin_scope: 'school',
          school_id: null,
          unicou_school_id: 'cou-school-1',
          school_name: 'Unlinked',
        },
      ],
    };
    expect(buildStaffImport(input).conflicts).toEqual([
      { product: 'unicou', userId: 'st-sch', reason: 'school cou-school-1 (Unlinked) is not linked to UniAuth' },
    ]);
  });

  it('keeps school roles held already and moves the old role to school_owner', async () => {
    const at = 'TW-MSTF';
    for (const [i, [user, role, school]] of [
      ['st-it', 'school_it', at],
      ['st-old', 'unicou_school_admin', 'TW-MSTG'],
      ['st-both', 'unicou_school_admin', at],
      ['st-both', 'school_academic', at],
    ].entries())
      await d1
        .prepare("INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, created_at) VALUES (?, ?, ?, 'school', ?, 1)")
        .bind(`held-${i}`, user, role, school)
        .run();
    const mine = () =>
      d1
        .prepare(
          "SELECT user_id, role, scope_value FROM staff_roles WHERE user_id IN ('st-it', 'st-old', 'st-both') ORDER BY user_id, role, scope_value",
        )
        .all();
    const input = base();
    delete input.unibooks;
    input.uniauthUsers = ['st-it', 'st-old', 'st-both'].map((id) => ({ id, email: `${id}@example.com` }));
    input.uniauthSchoolIds = [at, 'TW-MSTG'];
    input.uniauthStaff = (
      await d1
        .prepare('SELECT user_id, role, scope_type, scope_value FROM staff_roles')
        .all<NonNullable<typeof input.uniauthStaff>[number]>()
    ).results;
    // st-it holds a role on one school only: the other one is still granted. st-old is in the export too: granted once.
    const admin = (id: string, school_id: string) => ({
      id,
      email: `${id}@example.com`,
      role: 'admin',
      admin_scope: 'school',
      school_id,
    });
    input.unicou = {
      users: [admin('st-it', at), admin('st-old', 'TW-MSTG'), admin('st-both', at)],
    };
    const plan = buildStaffImport(input);
    expect(plan.conflicts).toEqual([]);
    expect(plan.counts).toEqual({ grants: 1, people: 1, removed: 2 });
    expect(plan.notes).toEqual([
      'uniauth st-old: unicou_school_admin of TW-MSTG becomes school_owner',
      `uniauth st-both: unicou_school_admin of ${at} removed, school_academic held there is kept`,
      `unicou st-it: holds school_it on ${at} already: kept, nothing granted`,
    ]);
    const expected = [
      { user_id: 'st-both', role: 'school_academic', scope_value: at },
      { user_id: 'st-it', role: 'school_it', scope_value: at },
      { user_id: 'st-old', role: 'school_owner', scope_value: 'TW-MSTG' },
    ];
    for (let run = 0; run < 2; run++) {
      for (const s of plan.statements) await d1.prepare(s).run();
      expect((await mine()).results).toEqual(expected);
    }
  });
});
