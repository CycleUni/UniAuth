import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildSchoolImport, normalizeStudentNumber as migrateNormalize, type SchoolImportInput } from '../src/migrate/unibooks-school';
import { normalizeStudentNumber } from '../src/services/school-verification';
import { approveStudentIdRequest, schoolHousekeeping } from '../src/services/school-review';
import { importSchools } from '../src/services/schools';
import { books, seedUser } from './helpers';

const school = (code: string, domain: string, region = 'TW') => ({
  name: code,
  email_domain: domain,
  region,
  code,
  city: region === 'TW' ? 'TPE' : 'HKI',
});

const T0 = '2025-03-01T08:00:00.000Z';
const T1 = '2026-03-01T08:00:00.000Z';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

beforeAll(async () => {
  await importSchools(env, [school('MNTU', 'mntu.edu.tw'), school('MNCCU', 'mnccu.edu.tw'), school('MHKU', 'mhku.hk', 'HK')], true);
  for (const id of ['m-a', 'm-b', 'm-c', 'm-gone']) await seedUser({ id, email: `${id}@example.com` });
});

const base = (): SchoolImportInput => ({
  schools: [
    { id: 11, region_code: 'TW', code: 'MNTU' },
    { id: 12, region_code: 'TW', code: 'MNCCU' },
    { id: 13, region_code: 'HK', code: 'MHKU' },
    { id: 14, region_code: 'TW', code: 'NOTINAUTH' },
  ],
  authSchoolIds: ['TW-MNTU', 'TW-MNCCU', 'HK-MHKU'],
  users: [{ id: 'm-a', school_prompted_at: T0 }, { id: 'm-b' }, { id: 'm-c', school_prompted_at: T1 }, { id: 'm-gone', deleted_at: T1 }],
  userSchools: [
    { user_id: 'm-a', region_code: 'TW', school_id: 11, created_at: T0, updated_at: T1 },
    { user_id: 'm-gone', region_code: 'TW', school_id: 11, created_at: T0, updated_at: T0 },
  ],
  regionVerifications: [
    {
      id: 1,
      user_id: 'm-a',
      region_code: 'TW',
      school_id: 11,
      edu_email: 'A@mntu.edu.tw',
      method: 'email',
      verified_at: T0,
      expires_at: '2027-03-01T08:00:00.000Z',
      is_active: 1,
      created_at: T0,
    },
    {
      id: 2,
      user_id: 'm-b',
      region_code: 'HK',
      school_id: 13,
      edu_email: null,
      method: 'student_id',
      student_number: ' b123456 ',
      is_manual_verification: 1,
      verified_at: T0,
      expires_at: null,
      is_active: 0,
    },
    { id: 3, user_id: 'm-gone', region_code: 'TW', school_id: 11, edu_email: 'gone@mntu.edu.tw', method: 'email', verified_at: T0 },
  ],
  studentIdVerifications: [
    {
      id: 'req-pending',
      user_id: 'm-c',
      region_code: 'TW',
      school_id: 12,
      student_number: 'c-100200',
      image_key: 'student-ids/m-c/abc.jpg',
      status: 'pending',
      created_at: T1,
    },
    {
      id: 'req-rejected',
      user_id: 'm-c',
      region_code: 'TW',
      school_id: 12,
      student_number: 'C-100200',
      status: 'rejected',
      reject_reason: "it's blurry",
      reviewed_by_id: 'staff-1',
      reviewed_at: T1,
      created_at: T0,
    },
    {
      id: 'req-gone',
      user_id: 'm-gone',
      region_code: 'TW',
      school_id: 11,
      student_number: 'G-100200',
      status: 'cancelled',
      created_at: T0,
    },
  ],
});

describe('UniBooks school data import', () => {
  it('maps ids, converts times, drops deleted users, lists photos to copy, and the SQL runs on the real schema', async () => {
    const plan = buildSchoolImport(base());
    expect(plan.conflicts).toEqual([]);
    expect(plan.counts).toEqual({ userSchools: 1, verifications: 2, studentIdRequests: 2, pendingPhotos: 1, promptedUsers: 2 });
    expect(plan.skipped.map((s) => `${s.table}:${s.reason}`).sort()).toEqual([
      'region_verifications:user_deleted',
      'student_id_verifications:user_deleted',
      'user_schools:user_deleted',
    ]);
    expect(plan.photos).toEqual([
      { requestId: 'req-pending', userId: 'm-c', from: 'student-ids/m-c/abc.jpg', to: 'student-ids/m-c/req-pending.jpg' },
    ]);
    for (const s of plan.statements) await env.UNIAUTH_DB.prepare(s).run();

    const a = await books().getSchoolStatus({ userId: 'm-a' });
    expect(a).toMatchObject({
      ok: true,
      data: {
        promptedAt: Date.parse(T0),
        declared: [{ regionCode: 'TW', schoolId: 'TW-MNTU', updatedAt: Date.parse(T1) }],
        verifications: [
          {
            id: 'ub-rv-1',
            eduEmail: 'a@mntu.edu.tw',
            method: 'email',
            verifiedAt: Date.parse(T0),
            expiresAt: Date.parse('2027-03-01T08:00:00.000Z'),
          },
        ],
      },
    });
    const b = await books().getSchoolStatus({ userId: 'm-b' });
    expect(b).toMatchObject({
      ok: true,
      data: { verifications: [{ method: 'student_id', studentNumber: 'B123456', active: false, live: false, expiresAt: null }] },
    });
    const row = await env.UNIAUTH_DB.prepare('SELECT is_manual, revoked_reason FROM school_verifications WHERE id = ?')
      .bind('ub-rv-2')
      .first();
    expect(row).toMatchObject({ is_manual: 1 });
    expect(String(row?.revoked_reason)).toContain('migrated');
    const c = await env.UNIAUTH_DB.prepare(
      'SELECT status, image_key, student_number, reject_reason FROM student_id_requests WHERE id IN (?, ?) ORDER BY id',
    )
      .bind('req-pending', 'req-rejected')
      .all();
    expect(c.results).toEqual([
      { status: 'pending', image_key: 'student-ids/m-c/req-pending.jpg', student_number: 'C-100200', reject_reason: '' },
      { status: 'rejected', image_key: null, student_number: 'C-100200', reject_reason: "it's blurry" },
    ]);
    expect(await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM school_verifications WHERE user_id = ?').bind('m-gone').first()).toBeNull();
    expect(
      (
        await env.UNIAUTH_DB.prepare('SELECT school_prompted_at FROM users WHERE id = ?')
          .bind('m-c')
          .first<{ school_prompted_at: number }>()
      )?.school_prompted_at,
    ).toBe(Date.parse(T1));
  });

  it('keeps a live student-ID verification and its approved request in step, so the first retention run clears neither', async () => {
    await seedUser({ id: 'm-d', email: 'm-d@example.com' });
    const input = base();
    input.users.push({ id: 'm-d' });
    input.regionVerifications.push({
      id: 40,
      user_id: 'm-d',
      region_code: 'TW',
      school_id: 11,
      edu_email: null,
      method: 'student_id',
      student_number: '  d-7770 ',
      is_manual_verification: 1,
      verified_at: T0,
      expires_at: '2099-01-01T00:00:00.000Z',
      is_active: 1,
    });
    input.studentIdVerifications.push({
      id: 'req-live-approved',
      user_id: 'm-d',
      region_code: 'TW',
      school_id: 11,
      student_number: 'D-7770',
      status: 'approved',
      reviewed_at: T0, // far more than 90 days ago
      created_at: T0,
    });
    for (const s of buildSchoolImport(input).statements) await env.UNIAUTH_DB.prepare(s).run();
    await schoolHousekeeping(env);
    expect(await env.UNIAUTH_DB.prepare("SELECT student_number FROM student_id_requests WHERE id = 'req-live-approved'").first()).toEqual({
      student_number: 'D-7770',
    });
    expect(await env.UNIAUTH_DB.prepare("SELECT student_number FROM school_verifications WHERE id = 'ub-rv-40'").first()).toEqual({
      student_number: 'D-7770',
    });
    for (const t of ['school_verifications', 'student_id_requests', 'user_schools'])
      await env.UNIAUTH_DB.prepare(`DELETE FROM ${t} WHERE user_id = 'm-d'`).run();
  });

  it('is idempotent: running the same SQL again changes nothing and fails nothing', async () => {
    const plan = buildSchoolImport(base());
    for (const s of plan.statements) await env.UNIAUTH_DB.prepare(s).run();
    for (const s of plan.statements) await env.UNIAUTH_DB.prepare(s).run();
    const n = await env.UNIAUTH_DB.prepare("SELECT COUNT(*) AS n FROM school_verifications WHERE id LIKE 'ub-rv-%'").first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it('after the photo is copied, an imported pending request can be reviewed like any other', async () => {
    await env.UNIAUTH_DB.prepare("DELETE FROM student_id_requests WHERE id = 'req-pending'").run();
    for (const s of buildSchoolImport(base()).statements) await env.UNIAUTH_DB.prepare(s).run();
    await env.UNIAUTH_STUDENT_IDS.put('student-ids/m-c/req-pending.jpg', PNG);
    await approveStudentIdRequest(env, 'admin-x', 'req-pending', null);
    expect(await env.UNIAUTH_STUDENT_IDS.get('student-ids/m-c/req-pending.jpg')).toBeNull();
    expect(await books().getSchoolStatus({ userId: 'm-c' })).toMatchObject({
      ok: true,
      data: { verifications: [{ method: 'student_id', schoolId: 'TW-MNCCU', live: true }] },
    });
  });

  it('reports instead of guessing: unmapped or unknown schools, region mismatch, duplicates, bad numbers and dates', () => {
    const input = base();
    input.regionVerifications.push(
      { id: 10, user_id: 'm-a', region_code: 'TW', school_id: 12, edu_email: 'second@mnccu.edu.tw', verified_at: T0 }, // 2nd for the same user+region
      { id: 11, user_id: 'm-b', region_code: 'TW', school_id: 11, edu_email: 'a@MNTU.edu.tw', verified_at: T0 }, // same address as #1
      { id: 12, user_id: 'm-c', region_code: 'TW', school_id: 14, edu_email: 'x@notinauth.edu.tw', verified_at: T0 }, // not in the registry
      { id: 13, user_id: 'm-c', region_code: 'HK', school_id: 11, edu_email: 'y@mntu.edu.tw', verified_at: T0 }, // region mismatch
      { id: 14, user_id: 'm-c', region_code: 'TW', school_id: 99, edu_email: 'z@z.edu.tw', verified_at: T0 }, // unknown school id
      { id: 15, user_id: 'm-c', region_code: 'TW', school_id: 11, edu_email: 'w@mntu.edu.tw', verified_at: 'not a date' },
      { id: 16, user_id: 'm-c', region_code: 'TW', school_id: 11, edu_email: 'v@mntu.edu.tw', method: 'carrier-pigeon', verified_at: T0 },
    );
    input.studentIdVerifications.push(
      {
        id: 'dup-pending',
        user_id: 'm-c',
        region_code: 'TW',
        school_id: 12,
        student_number: 'C-300',
        status: 'pending',
        created_at: '2026-04-01T00:00:00.000Z',
      },
      { id: 'ok-1', user_id: 'm-a', region_code: 'TW', school_id: 11, student_number: 'SAME-001', status: 'approved', created_at: T0 },
      { id: 'ok-2', user_id: 'm-b', region_code: 'TW', school_id: 11, student_number: 'same-001', status: 'approved', created_at: T1 },
      { id: 'bad-number', user_id: 'm-a', region_code: 'TW', school_id: 11, student_number: 'a b', status: 'rejected', created_at: T0 },
      { id: 'bad-status', user_id: 'm-a', region_code: 'TW', school_id: 11, student_number: 'ABCD1234', status: 'maybe', created_at: T0 },
    );
    input.userSchools.push({ user_id: 'm-b', region_code: 'TW', school_id: 13 });
    const plan = buildSchoolImport(input);
    const why = Object.fromEntries(plan.conflicts.map((c) => [c.id, c.reason]));
    expect(Object.keys(why).sort()).toEqual(
      [
        'bad-number',
        'bad-status',
        'dup-pending',
        'm-b/TW',
        'ok-2',
        'ub-rv-10',
        'ub-rv-11',
        'ub-rv-12',
        'ub-rv-13',
        'ub-rv-14',
        'ub-rv-15',
        'ub-rv-16',
      ].sort(),
    );
    const parts: Record<string, string> = {
      'ub-rv-10': 'second verification',
      'ub-rv-11': 'edu_email also used by ub-rv-1',
      'ub-rv-12': 'not in the UniAuth registry',
      'ub-rv-13': 'differs from school TW-MNTU',
      'ub-rv-14': 'unknown UniBooks school id 99',
      'ub-rv-15': 'verified_at',
      'ub-rv-16': 'unknown method',
      'dup-pending': 'second pending',
      'ok-2': 'approved twice',
      'bad-number': 'not valid',
      'bad-status': 'unknown status',
      'm-b/TW': 'differs from school HK-MHKU',
    };
    for (const [id, part] of Object.entries(parts)) expect(why[id], id).toContain(part);
    // the rest still goes through
    expect(plan.counts.verifications).toBe(2);
    expect(plan.statements.join('\n')).not.toContain('ub-rv-10');
  });

  it('derives a missing method and says so, and escapes quotes', () => {
    const input = base();
    input.regionVerifications = [
      { id: 20, user_id: 'm-a', region_code: 'TW', school_id: 11, edu_email: "o'brien@mntu.edu.tw", method: null, verified_at: T0 },
    ];
    input.studentIdVerifications = [];
    input.userSchools = [];
    const plan = buildSchoolImport(input);
    expect(plan.notes).toEqual(['ub-rv-20: method missing, derived as email']);
    expect(plan.statements.join('\n')).toContain("o''brien@mntu.edu.tw");
  });

  it('uses the same student-number rule as the service', () => {
    for (const v of [' b123456 ', 'ABC', 'a b', 'X'.repeat(20), 'X'.repeat(21), 'ab-12', ''])
      expect(migrateNormalize(v)).toBe(normalizeStudentNumber(v));
  });
});
