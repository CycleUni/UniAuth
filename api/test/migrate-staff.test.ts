import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildStaffImport, type StaffImportInput } from '../src/migrate/staff-roles';
import { importSchools } from '../src/services/schools';
import { books, cou, seedUser } from './helpers';
import { d1 } from './pg';

beforeAll(async () => {
  await importSchools(env, [{ name: 'MS', email_domain: 'ms-stf.edu.tw', region: 'TW', code: 'MSTF', city: 'TPE' }], true);
  for (const [id, mail] of [
    ['st-admin', 'st-admin@example.com'],
    ['st-staff', 'st-staff@example.com'],
    ['st-cou', 'st-cou@example.com'],
    ['st-sch', 'st-sch@example.com'],
    ['st-ban', 'st-ban@example.com'],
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
      { user_id: 'st-sch', role: 'unicou_school_admin', scope_type: 'school', scope_value: 'TW-MSTF' },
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
    expect(await cou().checkStaff({ userId: 'st-sch', permission: 'unicou.school_admin', schoolId: 'TW-MSTF' })).toMatchObject({
      ok: true,
      data: { allowed: true },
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
});
