import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY } from '../src/lib/time';
import { importSchools } from '../src/services/schools';
import { approveStudentIdRequest, schoolHousekeeping } from '../src/services/school-review';
import { books, call, login, seedUser, stubTurnstile } from './helpers';

const AT = Date.UTC(2027, 5, 1);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
let n = 0;

beforeAll(async () => {
  await importSchools(env, [{ name: 'Retention U', email_domain: 'rt-u.edu.tw', region: 'TW', code: 'RTU', city: 'TPE' }], true);
});
beforeEach(() => {
  stubTurnstile();
});
afterEach(() => vi.restoreAllMocks());

interface V {
  active?: boolean;
  revokedAgo?: number;
  updatedAgo?: number;
  expiresIn?: number | null;
  method?: 'email' | 'student_id';
  number?: string;
  reason?: string;
}
async function verification(v: V) {
  const id = await seedUser({ email: `rt${++n}@example.com` });
  const email = v.method === 'student_id' ? null : `rt${n}@rt-u.edu.tw`;
  await env.UNIAUTH_DB.prepare(
    `INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, student_number, verified_at, expires_at, is_active, revoked_at, revoked_reason, created_at, updated_at)
     VALUES (?, ?, 'TW', 'TW-RTU', ?, ?, ?, 1, ?, ?, ?, ?, 1, ?)`,
  )
    .bind(
      `rv-${id}`,
      id,
      email,
      v.method ?? 'email',
      v.number ?? null,
      v.expiresIn === null ? null : AT + (v.expiresIn ?? 365 * DAY),
      v.active === false ? 0 : 1,
      v.revokedAgo === undefined ? null : AT - v.revokedAgo,
      v.reason ?? null,
      AT - (v.updatedAgo ?? 1 * DAY),
    )
    .run();
  return { id, vid: `rv-${id}`, email };
}
async function approved(userId: string, number: string, reviewedAgo: number) {
  await env.UNIAUTH_DB.prepare(
    "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, reviewed_at, created_at, updated_at) VALUES (?, ?, 'TW', 'TW-RTU', ?, 'approved', ?, 1, ?)",
  )
    .bind(`rq-${userId}`, userId, number, AT - reviewedAgo, AT - reviewedAgo)
    .run();
  return `rq-${userId}`;
}
const vrow = (vid: string) =>
  env.UNIAUTH_DB.prepare(
    'SELECT edu_email, student_number, revoked_reason, is_active, method, verified_at FROM school_verifications WHERE id = ?',
  )
    .bind(vid)
    .first<{
      edu_email: string | null;
      student_number: string | null;
      revoked_reason: string | null;
      is_active: number;
      method: string;
      verified_at: number;
    }>();
const number = async (rid: string) =>
  (
    await env.UNIAUTH_DB.prepare('SELECT student_number FROM student_id_requests WHERE id = ?')
      .bind(rid)
      .first<{ student_number: string }>()
  )?.student_number;

describe('retention of personal data on inactive verifications (90 days)', () => {
  it('clears the campus address, number and reason after 90 days inactive, and only then', async () => {
    const unboundOld = await verification({ active: false, revokedAgo: 100 * DAY, reason: 'unbound', updatedAgo: 100 * DAY });
    const revokedOld = await verification({ active: false, revokedAgo: 91 * DAY, reason: 'fake card: details', updatedAgo: 91 * DAY });
    const revokedNew = await verification({ active: false, revokedAgo: 89 * DAY, reason: 'x', updatedAgo: 89 * DAY });
    const noStamp = await verification({ active: false, updatedAgo: 120 * DAY }); // imported inactive row: updated_at decides
    const expiredOld = await verification({ expiresIn: -100 * DAY });
    const expiredNew = await verification({ expiresIn: -10 * DAY });
    const live = await verification({ expiresIn: 30 * DAY });
    const noExpiry = await verification({ expiresIn: null });

    const first = await schoolHousekeeping(env, AT);
    expect(first.clearedVerifications).toBe(4);
    for (const v of [unboundOld, revokedOld, noStamp, expiredOld]) {
      expect(await vrow(v.vid), v.vid).toMatchObject({ edu_email: null, student_number: null, revoked_reason: null });
    }
    for (const v of [revokedNew, expiredNew, live, noExpiry]) expect((await vrow(v.vid))?.edu_email, v.vid).toBe(v.email);
    expect((await vrow(revokedNew.vid))?.revoked_reason).toBe('x');
    // what stays for audit: the row itself, method and dates
    expect(await vrow(unboundOld.vid)).toMatchObject({ method: 'email', is_active: 0, verified_at: 1 });
    // the address is free again
    await expect(
      env.UNIAUTH_DB.prepare(
        "INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, verified_at, created_at, updated_at) VALUES ('rv-reuse', ?, 'HK', 'TW-RTU', ?, 'email', 1, 1, 1)",
      )
        .bind(live.id, unboundOld.email)
        .run(),
    ).resolves.toBeDefined();
    // idempotent
    expect(await schoolHousekeeping(env, AT)).toMatchObject({ clearedVerifications: 0, clearedStudentNumbers: 0 });
  });

  it('neutralises the approved request’s student number with it, but not while a verification still holds it', async () => {
    const dead = await verification({
      method: 'student_id',
      number: 'RT-DEAD1',
      active: false,
      revokedAgo: 100 * DAY,
      updatedAgo: 100 * DAY,
    });
    const deadReq = await approved(dead.id, 'RT-DEAD1', 400 * DAY);
    const recent = await verification({
      method: 'student_id',
      number: 'RT-RECENT1',
      active: false,
      revokedAgo: 10 * DAY,
      updatedAgo: 10 * DAY,
    });
    const recentReq = await approved(recent.id, 'RT-RECENT1', 400 * DAY);
    const live = await verification({ method: 'student_id', number: 'RT-LIVE1' });
    const liveReq = await approved(live.id, 'RT-LIVE1', 400 * DAY);
    const lapsed = await verification({ method: 'student_id', number: 'RT-LAPSED1', expiresIn: -100 * DAY });
    const lapsedReq = await approved(lapsed.id, 'RT-LAPSED1', 800 * DAY);
    // superseded: an approved request whose person is now verified another way (no verification holds its number)
    const sup = await verification({ expiresIn: 100 * DAY });
    const oldSup = await approved(sup.id, 'RT-SUP-OLD', 200 * DAY);
    const sup2 = await verification({ expiresIn: 100 * DAY });
    const newSup = await approved(sup2.id, 'RT-SUP-NEW', 20 * DAY);
    // rejected and cancelled requests are on their own (365-day) clock
    const rej = await seedUser({ email: `rt-rej@example.com` });
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES ('rq-rej', ?, 'TW', 'TW-RTU', 'RT-REJ1', 'rejected', 1, ?)",
    )
      .bind(rej, AT - 200 * DAY)
      .run();

    const report = await schoolHousekeeping(env, AT);
    expect(report.clearedStudentNumbers).toBe(3);
    expect(await number(deadReq)).toBe(`cleared:${deadReq}`);
    expect(await number(lapsedReq)).toBe(`cleared:${lapsedReq}`);
    expect(await number(oldSup)).toBe(`cleared:${oldSup}`);
    expect(await number(recentReq)).toBe('RT-RECENT1');
    expect(await number(liveReq)).toBe('RT-LIVE1');
    expect(await number(newSup)).toBe('RT-SUP-NEW');
    expect(await number('rq-rej')).toBe('RT-REJ1');
    expect((await vrow(dead.vid))?.student_number).toBeNull();
    expect((await vrow(live.vid))?.student_number).toBe('RT-LIVE1');
    // the number can be used again for a new approval (the unique index no longer holds it)
    await expect(
      env.UNIAUTH_DB.prepare(
        "INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, status, created_at, updated_at) VALUES ('rq-again', ?, 'TW', 'TW-RTU', 'RT-DEAD1', 'approved', 1, 1)",
      )
        .bind(rej)
        .run(),
    ).resolves.toBeDefined();
  });
});

describe('renewing by student ID with the same number', () => {
  it('works: the person’s earlier approval gives the number up to the new one', async () => {
    const id = await seedUser({ email: 'rt-renew@example.com' });
    const file = async () => {
      const r = await books().submitStudentIdVerification({
        userId: id,
        schoolId: 'TW-RTU',
        studentNumber: 'RT-RENEW1',
        contentType: 'image/png',
        image: PNG,
      });
      if (!r.ok) throw new Error(r.code);
      return r.data.id;
    };
    const first = await file();
    await approveStudentIdRequest(env, 'adm', first, null);
    await env.UNIAUTH_DB.prepare('UPDATE school_verifications SET expires_at = 5 WHERE user_id = ?').bind(id).run(); // lapsed
    const second = await file();
    await approveStudentIdRequest(env, 'adm', second, null);
    expect(await number(first)).toBe(`cleared:${first}`);
    expect(await number(second)).toBe('RT-RENEW1');
    expect(await books().getSchoolStatus({ userId: id })).toMatchObject({
      ok: true,
      data: { verifications: [{ method: 'student_id', live: true, studentNumber: 'RT-RENEW1' }] },
    });
    // someone else still cannot take the number
    const other = await seedUser({ email: 'rt-renew2@example.com' });
    const o = await books().submitStudentIdVerification({
      userId: other,
      schoolId: 'TW-RTU',
      studentNumber: 'RT-RENEW1',
      contentType: 'image/png',
      image: PNG,
    });
    if (!o.ok) throw new Error(o.code);
    await expect(approveStudentIdRequest(env, 'adm', o.data.id, null)).rejects.toMatchObject({ code: 'school.errStudentNumberTaken' });
  });
});

describe('account deletion removes the student number (verification and requests, any status) and the photo', () => {
  it('leaves no row and no object behind', async () => {
    const email = 'rt-del@example.com';
    const id = await seedUser({ email, password: 'right-password' });
    await env.UNIAUTH_DB.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    const sub = await books().submitStudentIdVerification({
      userId: id,
      schoolId: 'TW-RTU',
      studentNumber: 'RT-DEL02',
      contentType: 'image/png',
      image: PNG,
    });
    expect(sub.ok).toBe(true);
    await env.UNIAUTH_DB.prepare(
      "INSERT INTO school_verifications (id, user_id, region_code, school_id, method, student_number, verified_at, expires_at, created_at, updated_at) VALUES ('rv-del', ?, 'TW', 'TW-RTU', 'student_id', 'RT-DEL01', 1, ?, 1, 1)",
    )
      .bind(id, AT + 365 * DAY)
      .run();
    await approved(id, 'RT-DEL01', 5 * DAY);
    const key = (
      await env.UNIAUTH_DB.prepare('SELECT image_key FROM student_id_requests WHERE user_id = ? AND status = ?')
        .bind(id, 'pending')
        .first<{ image_key: string }>()
    )?.image_key;
    expect(key && (await env.UNIAUTH_STUDENT_IDS.get(key))).toBeTruthy();

    const cookie = await login(email, 'right-password');
    expect((await call('DELETE', '/me', undefined, cookie)).status).toBe(204);
    const left = await env.UNIAUTH_DB.prepare(
      `SELECT (SELECT COUNT(*) FROM school_verifications WHERE user_id = ?1) + (SELECT COUNT(*) FROM student_id_requests WHERE user_id = ?1)
         + (SELECT COUNT(*) FROM student_id_requests WHERE student_number LIKE 'RT-DEL0%') + (SELECT COUNT(*) FROM school_verifications WHERE student_number LIKE 'RT-DEL0%') AS n`,
    )
      .bind(id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect(await env.UNIAUTH_STUDENT_IDS.get(key as string)).toBeNull();
  });
});
