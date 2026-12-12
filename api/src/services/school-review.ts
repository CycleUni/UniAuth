/**
 * Student-ID review, revocation, housekeeping and deletion of school data (docs/06-school-verification.md §5, §7).
 * Everything here is for platform administrators or the daily cron; products only see the results through events and `getSchoolStatus`.
 */
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { DAY, now } from '../lib/time';
import { resolveMailLang } from '../mail/locales';
import { audit } from './audit';
import { publishEvent, publishPiiCleared } from './events';
import { getSchool } from './schools';
import { deleteRequestImage, schoolDisplayName, verificationExpiry, type RequestRow } from './school-verification';
import { regionAllowed } from './staff';
import { findById } from './users';

const isUnique = (e: unknown) => e instanceof Error && /UNIQUE constraint failed/i.test(e.message);
const clamp = (n: number | undefined, def: number, max: number) => Math.min(Math.max(Math.trunc(n ?? def) || def, 1), max);

export const PENDING_MAX_AGE = 30 * DAY;
export const DECIDED_ROW_RETENTION = 365 * DAY;
/** How long a verification may be inactive (unbound, revoked, expired and not renewed) before its campus address and student number are cleared. */
export const INACTIVE_PII_RETENTION = 90 * DAY;
/** Replaces a student number whose retention ended on a kept `approved` request (the column is NOT NULL and the unique index needs a value). */
export const CLEARED_NUMBER_PREFIX = 'cleared:';
export const REMINDER_LEAD = 30 * DAY;
export const MAX_REMINDERS_PER_RUN = 50;
const ORPHAN_MIN_AGE = DAY;
const ORPHAN_PAGE = 200;

/**
 * Region scope of the staff member (docs/07-admin-roles.md): null = every region, otherwise only these. A region the person asked
 * for outside the scope is refused (403); a single object outside it does not exist for them (404, no hint that it is there).
 */
export type Regions = string[] | null;
const inList = (col: string, regions: string[]) => ({ sql: `${col} IN (${regions.map(() => '?').join(',')})`, binds: regions });
function scopeFilter(regions: Regions, col: string, asked: string | undefined, where: string[], binds: (string | number)[]): void {
  if (asked && !regionAllowed(regions, asked.toUpperCase())) throw new AppError('admin.errRegionForbidden');
  if (regions !== null) {
    const f = inList(col, regions);
    where.push(f.sql);
    binds.push(...f.binds);
  }
}
const requireInScope = (regions: Regions, regionCode: string): void => {
  if (!regionAllowed(regions, regionCode)) throw new AppError('common.errNotFound');
};

// ── review queue ──

export interface ListRequestsInput {
  status?: string | undefined;
  region?: string | undefined;
  school?: string | undefined;
  before?: number | undefined;
  limit?: number | undefined;
}

const STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];

export async function listStudentIdRequests(env: Env, input: ListRequestsInput, regions: Regions) {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status)) throw new AppError('common.errValidation', { status: 'invalid' });
    where.push('r.status = ?');
    binds.push(input.status);
  }
  if (input.region) {
    where.push('r.region_code = ?');
    binds.push(input.region.toUpperCase());
  }
  scopeFilter(regions, 'r.region_code', input.region, where, binds);
  if (input.school) {
    where.push('r.school_id = ?');
    binds.push(input.school);
  }
  if (input.before !== undefined) {
    where.push('r.created_at < ?');
    binds.push(input.before);
  }
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT r.id, r.region_code, r.school_id, r.student_number, r.status, r.reject_reason, r.created_at, r.updated_at, r.reviewed_at,
            r.reviewed_by, r.image_key IS NOT NULL AS has_image, u.id AS user_id, u.email, u.display_name
     FROM student_id_requests r JOIN users u ON u.id = r.user_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
  )
    .bind(...binds, clamp(input.limit, 50, 100))
    .all<{
      id: string;
      region_code: string;
      school_id: string;
      student_number: string;
      status: string;
      reject_reason: string;
      created_at: number;
      updated_at: number;
      reviewed_at: number | null;
      reviewed_by: string | null;
      has_image: number;
      user_id: string;
      email: string;
      display_name: string;
    }>();
  const pf = regions === null ? { sql: '1', binds: [] as string[] } : inList('region_code', regions);
  const pending = await env.UNIAUTH_DB.prepare(`SELECT COUNT(*) AS n FROM student_id_requests WHERE status = 'pending' AND ${pf.sql}`)
    .bind(...pf.binds)
    .first<{ n: number }>();
  return {
    pendingCount: pending?.n ?? 0,
    requests: results.map((r) => ({
      id: r.id,
      regionCode: r.region_code,
      schoolId: r.school_id,
      studentNumber: r.student_number,
      status: r.status,
      rejectReason: r.reject_reason,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      reviewedAt: r.reviewed_at,
      reviewedBy: r.reviewed_by,
      hasImage: r.has_image === 1,
      user: { id: r.user_id, email: r.email, displayName: r.display_name },
    })),
  };
}

async function loadRequest(env: Env, id: string, regions: Regions): Promise<RequestRow> {
  const row = await env.UNIAUTH_DB.prepare('SELECT * FROM student_id_requests WHERE id = ?').bind(id).first<RequestRow>();
  if (!row) throw new AppError('common.errNotFound');
  requireInScope(regions, row.region_code);
  return row;
}

export async function getStudentIdRequest(env: Env, id: string, regions: Regions) {
  const r = await loadRequest(env, id, regions);
  const [user, declared, previous, others, school] = await Promise.all([
    findById(env, r.user_id),
    env.UNIAUTH_DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ? AND region_code = ?')
      .bind(r.user_id, r.region_code)
      .first<{ school_id: string }>(),
    // Only the reviewer's own regions: the same person's requests elsewhere are not theirs to see.
    env.UNIAUTH_DB.prepare(
      `SELECT id, status, student_number, reject_reason, school_id, created_at, reviewed_at FROM student_id_requests
       WHERE user_id = ? AND id != ? ${regions === null ? '' : `AND ${inList('region_code', regions).sql}`} ORDER BY created_at DESC`,
    )
      .bind(r.user_id, r.id, ...(regions ?? []))
      .all(),
    // Other accounts that filed the same number at the same school (re-use of one card).
    env.UNIAUTH_DB.prepare(
      `SELECT q.id, q.status, q.created_at, u.id AS user_id, u.email, u.display_name
       FROM student_id_requests q JOIN users u ON u.id = q.user_id
       WHERE q.school_id = ? AND q.student_number = ? AND q.user_id != ? ORDER BY q.created_at DESC`,
    )
      .bind(r.school_id, r.student_number, r.user_id)
      .all(),
    getSchool(env, r.school_id),
  ]);
  return {
    id: r.id,
    regionCode: r.region_code,
    schoolId: r.school_id,
    schoolName: school?.name ?? r.school_id,
    studentNumber: r.student_number,
    status: r.status,
    rejectReason: r.reject_reason,
    hasImage: r.image_key !== null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    reviewedAt: r.reviewed_at,
    reviewedBy: r.reviewed_by,
    user: {
      id: r.user_id,
      email: user?.email ?? null,
      displayName: user?.display_name ?? null,
      declaredSchoolId: declared?.school_id ?? null,
    },
    previousRequests: previous.results,
    otherAccountsSameStudentNumber: others.results,
  };
}

/** The photo for the review page. Every read is audited. Null body = no photo (decided, or gone). */
export async function readStudentIdImage(env: Env, adminId: string, id: string, regions: Regions): Promise<R2ObjectBody> {
  // The scope check comes before the photo is read and before the audit row says it was viewed.
  const r = await loadRequest(env, id, regions);
  if (!r.image_key) throw new AppError('common.errNotFound');
  const obj = await env.UNIAUTH_STUDENT_IDS.get(r.image_key);
  if (!obj) throw new AppError('common.errNotFound');
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.student_id_image_viewed', targetId: id });
  return obj;
}

async function userMailTarget(env: Env, userId: string) {
  const user = await findById(env, userId);
  return user && user.deleted_at === null && user.is_active === 1 && user.email ? user : null;
}

async function sendSchoolNotice(
  env: Env,
  userId: string,
  schoolId: string,
  kind: 'studentIdApproved' | 'studentIdRejected' | 'verificationRevoked' | 'verificationExpiring',
  extra: { reason?: string; expiresAt?: number } = {},
): Promise<void> {
  try {
    const user = await userMailTarget(env, userId);
    const school = await getSchool(env, schoolId);
    if (!user || !school) return;
    const lang = resolveMailLang(undefined, user.locale);
    await env.UNIAUTH_MAIL_QUEUE.send({
      type: 'school_notice',
      kind,
      to: user.email,
      name: user.display_name,
      lang,
      schoolName: schoolDisplayName(school, lang),
      ...(extra.reason ? { reason: extra.reason } : {}),
      ...(extra.expiresAt !== undefined ? { expiresAt: extra.expiresAt } : {}),
    });
  } catch (e) {
    // The decision is made; a mail that cannot be queued must not undo it.
    console.error('school notice not queued', e instanceof Error ? e.message : 'unknown');
  }
}

/**
 * Approve: ONE batch conditionally marks the request approved and writes the verification, the declared school and the "asked" stamp
 * (UniBooks did these separately). The partial unique index on (school, number) rejects a number approved for someone else in the
 * same instant and rolls the whole batch back.
 */
export async function approveStudentIdRequest(env: Env, adminId: string, id: string, regions: Regions): Promise<void> {
  const r = await loadRequest(env, id, regions);
  if (r.status !== 'pending') throw new AppError('school.errAlreadyDecided');
  const other = await env.UNIAUTH_DB.prepare(
    "SELECT 1 AS x FROM student_id_requests WHERE school_id = ? AND student_number = ? AND status = 'approved' AND user_id != ?",
  )
    .bind(r.school_id, r.student_number, r.user_id)
    .first();
  if (other) throw new AppError('school.errStudentNumberTaken');
  const declaredBefore = await env.UNIAUTH_DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ? AND region_code = ?')
    .bind(r.user_id, r.region_code)
    .first<{ school_id: string }>();
  const at = now();
  const guard = "FROM student_id_requests WHERE id = ?1 AND status = 'approved' AND reviewed_at = ?2 AND reviewed_by = ?3";
  let results;
  try {
    results = await env.UNIAUTH_DB.batch([
      // A renewal with the same number: the same person's earlier approval gives the number up (the unique index holds it for one row).
      env.UNIAUTH_DB.prepare(
        `UPDATE student_id_requests SET student_number = '${CLEARED_NUMBER_PREFIX}' || id
         WHERE school_id = ?1 AND student_number = ?2 AND user_id = ?3 AND status = 'approved' AND id != ?4
           AND EXISTS (SELECT 1 FROM student_id_requests WHERE id = ?4 AND status = 'pending')`,
      ).bind(r.school_id, r.student_number, r.user_id, id),
      env.UNIAUTH_DB.prepare(
        "UPDATE student_id_requests SET status = 'approved', image_key = NULL, reviewed_by = ?3, reviewed_at = ?2, updated_at = ?2 WHERE id = ?1 AND status = 'pending'",
      ).bind(id, at, adminId),
      env.UNIAUTH_DB.prepare(
        `INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, student_number, is_manual, verified_at, expires_at, is_active, created_at, updated_at)
         SELECT 'sv-' || id, user_id, region_code, school_id, NULL, 'student_id', student_number, 1, ?2, ?4, 1, ?2, ?2 ${guard}
         ON CONFLICT (user_id, region_code) DO UPDATE SET
           school_id = excluded.school_id, edu_email = NULL, method = 'student_id', student_number = excluded.student_number, is_manual = 1,
           verified_at = excluded.verified_at, last_reverified_at = NULL, expires_at = excluded.expires_at, is_active = 1,
           revoked_at = NULL, revoked_by = NULL, revoked_reason = NULL, updated_at = excluded.updated_at`,
      ).bind(id, at, adminId, verificationExpiry(at)),
      env.UNIAUTH_DB.prepare(
        `INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at)
         SELECT user_id, region_code, school_id, ?2, ?2 ${guard}
         ON CONFLICT (user_id, region_code) DO UPDATE SET school_id = excluded.school_id, updated_at = excluded.updated_at`,
      ).bind(id, at, adminId),
      env.UNIAUTH_DB.prepare(
        `UPDATE users SET school_prompted_at = COALESCE(school_prompted_at, ?2) WHERE id = (SELECT user_id ${guard})`,
      ).bind(id, at, adminId),
    ]);
  } catch (e) {
    if (isUnique(e)) throw new AppError('school.errStudentNumberTaken');
    throw e;
  }
  if ((results[1]?.meta.changes ?? 0) === 0) throw new AppError('school.errAlreadyDecided');
  await deleteRequestImage(env, id, r.image_key);
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.student_id_approved',
    targetId: id,
    detail: { userId: r.user_id, regionCode: r.region_code, schoolId: r.school_id },
  });
  await publishEvent(env, {
    type: 'school.verified',
    userId: r.user_id,
    regionCode: r.region_code,
    schoolId: r.school_id,
    method: 'student_id',
    verifiedAt: at,
    expiresAt: verificationExpiry(at),
  });
  if (declaredBefore?.school_id !== r.school_id)
    await publishEvent(env, { type: 'school.declared', userId: r.user_id, regionCode: r.region_code, schoolId: r.school_id });
  await publishEvent(env, {
    type: 'school.student_id_decided',
    userId: r.user_id,
    regionCode: r.region_code,
    requestId: id,
    status: 'approved',
  });
  await sendSchoolNotice(env, r.user_id, r.school_id, 'studentIdApproved', { expiresAt: verificationExpiry(at) });
}

export async function rejectStudentIdRequest(env: Env, adminId: string, id: string, reason: string, regions: Regions): Promise<void> {
  const r = await loadRequest(env, id, regions);
  if (r.status !== 'pending') throw new AppError('school.errAlreadyDecided');
  const at = now();
  const res = await env.UNIAUTH_DB.prepare(
    "UPDATE student_id_requests SET status = 'rejected', reject_reason = ?, image_key = NULL, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(reason, adminId, at, at, id)
    .run();
  if (res.meta.changes === 0) throw new AppError('school.errAlreadyDecided');
  await deleteRequestImage(env, id, r.image_key);
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.student_id_rejected',
    targetId: id,
    detail: { userId: r.user_id, regionCode: r.region_code, schoolId: r.school_id },
  });
  await publishEvent(env, {
    type: 'school.student_id_decided',
    userId: r.user_id,
    regionCode: r.region_code,
    requestId: id,
    status: 'rejected',
    rejectReason: reason,
  });
  await sendSchoolNotice(env, r.user_id, r.school_id, 'studentIdRejected', { reason });
}

// ── verifications ──

export async function listSchoolVerifications(
  env: Env,
  input: {
    user?: string | undefined;
    region?: string | undefined;
    school?: string | undefined;
    active?: string | undefined;
    before?: number | undefined;
    limit?: number | undefined;
  },
  regions: Regions,
) {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (input.user) {
    where.push('v.user_id = ?');
    binds.push(input.user);
  }
  if (input.region) {
    where.push('v.region_code = ?');
    binds.push(input.region.toUpperCase());
  }
  scopeFilter(regions, 'v.region_code', input.region, where, binds);
  if (input.school) {
    where.push('v.school_id = ?');
    binds.push(input.school);
  }
  if (input.active === '0' || input.active === '1') {
    where.push('v.is_active = ?');
    binds.push(Number(input.active));
  }
  if (input.before !== undefined) {
    where.push('v.created_at < ?');
    binds.push(input.before);
  }
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT v.id, v.user_id, v.region_code, v.school_id, v.method, v.verified_at, v.expires_at, v.is_active, v.revoked_at, v.revoked_reason,
            v.created_at, u.email, u.display_name
     FROM school_verifications v JOIN users u ON u.id = v.user_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY v.created_at DESC, v.id DESC LIMIT ?`,
  )
    .bind(...binds, clamp(input.limit, 50, 100))
    .all<Record<string, string | number | null>>();
  return {
    verifications: results.map((v) => ({
      id: v.id,
      user: { id: v.user_id, email: v.email, displayName: v.display_name },
      regionCode: v.region_code,
      schoolId: v.school_id,
      method: v.method,
      verifiedAt: v.verified_at,
      expiresAt: v.expires_at,
      active: v.is_active === 1,
      revokedAt: v.revoked_at,
      revokedReason: v.revoked_reason,
      createdAt: v.created_at,
    })),
  };
}

export async function revokeSchoolVerification(env: Env, adminId: string, id: string, reason: string, regions: Regions): Promise<void> {
  if (regions !== null) {
    const own = await env.UNIAUTH_DB.prepare('SELECT region_code FROM school_verifications WHERE id = ?')
      .bind(id)
      .first<{ region_code: string }>();
    if (own) requireInScope(regions, own.region_code);
  }
  const at = now();
  const row = await env.UNIAUTH_DB.prepare(
    `UPDATE school_verifications SET is_active = 0, revoked_at = ?, revoked_by = ?, revoked_reason = ?, updated_at = ?
     WHERE id = ? AND is_active = 1 RETURNING user_id, region_code, school_id`,
  )
    .bind(at, adminId, reason, at, id)
    .first<{ user_id: string; region_code: string; school_id: string }>();
  if (!row) {
    const exists = await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM school_verifications WHERE id = ?').bind(id).first();
    throw new AppError(exists ? 'school.errNotVerified' : 'common.errNotFound');
  }
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.school_verification_revoked',
    targetId: id,
    detail: { userId: row.user_id, regionCode: row.region_code, schoolId: row.school_id },
  });
  await publishEvent(env, {
    type: 'school.verification_revoked',
    userId: row.user_id,
    regionCode: row.region_code,
    schoolId: row.school_id,
    reason: 'admin',
  });
  await sendSchoolNotice(env, row.user_id, row.school_id, 'verificationRevoked', { reason });
}

// ── deletion ──

/** Statements that remove a person's school data; part of the account-deletion batch (and of the stale-user cleanup). */
export function schoolPurgeStatements(env: Env, userId: string): D1PreparedStatement[] {
  return [
    env.UNIAUTH_DB.prepare('DELETE FROM student_id_requests WHERE user_id = ?').bind(userId),
    env.UNIAUTH_DB.prepare('DELETE FROM school_verifications WHERE user_id = ?').bind(userId),
    env.UNIAUTH_DB.prepare('DELETE FROM user_schools WHERE user_id = ?').bind(userId),
  ];
}

/** Photo keys on a person's rows (read BEFORE the rows are deleted; a moved request keeps the old owner's key prefix). */
export async function studentIdKeysOf(env: Env, userId: string): Promise<string[]> {
  const { results } = await env.UNIAUTH_DB.prepare('SELECT image_key FROM student_id_requests WHERE user_id = ? AND image_key IS NOT NULL')
    .bind(userId)
    .all<{ image_key: string }>();
  return results.map((r) => r.image_key);
}

/** After the rows are gone: delete the objects, by key and by the person's prefix. A failure is left to the orphan sweep. */
export async function deleteStudentIdObjects(env: Env, userId: string, keys: string[]): Promise<void> {
  try {
    const all = new Set(keys);
    let cursor: string | undefined;
    do {
      const page = await env.UNIAUTH_STUDENT_IDS.list({ prefix: `student-ids/${userId}/`, ...(cursor ? { cursor } : {}) });
      for (const o of page.objects) all.add(o.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (all.size > 0) await env.UNIAUTH_STUDENT_IDS.delete([...all]);
  } catch (e) {
    console.error('student ID objects not deleted; the orphan sweep will remove them', e instanceof Error ? e.message : 'unknown');
  }
}

// ── daily housekeeping ──

export interface HousekeepingReport {
  expiredPending: number;
  retriedImages: number;
  deletedRows: number;
  clearedVerifications: number;
  clearedStudentNumbers: number;
  /** `school.pii_cleared` messages handed to a queue. */
  piiEvents: number;
  orphans: number;
  reminded: number;
}

/**
 * Daily (docs/06-school-verification.md §5): pending requests older than 30 days are cancelled and their photo deleted; photos whose
 * delete failed earlier are retried; rejected/cancelled rows older than a year go; objects no row points at (older than a day) are
 * swept; expiry reminders go out 30 days ahead, once per expiry.
 */
export async function schoolHousekeeping(env: Env, at: number = now()): Promise<HousekeepingReport> {
  const report: HousekeepingReport = {
    expiredPending: 0,
    retriedImages: 0,
    deletedRows: 0,
    clearedVerifications: 0,
    clearedStudentNumbers: 0,
    piiEvents: 0,
    orphans: 0,
    reminded: 0,
  };

  const stale = await env.UNIAUTH_DB.prepare(
    "UPDATE student_id_requests SET status = 'cancelled', updated_at = ?1 WHERE status = 'pending' AND created_at < ?2 RETURNING id, image_key",
  )
    .bind(at, at - PENDING_MAX_AGE)
    .all<{ id: string; image_key: string | null }>();
  for (const r of stale.results) {
    // The key stays on the row until the object is gone, so a failed delete is retried below.
    if (r.image_key) await clearImage(env, r.id, r.image_key);
  }
  report.expiredPending = stale.results.length;

  const leftovers = await env.UNIAUTH_DB.prepare(
    "SELECT id, image_key FROM student_id_requests WHERE status != 'pending' AND image_key IS NOT NULL LIMIT 100",
  ).all<{
    id: string;
    image_key: string;
  }>();
  for (const r of leftovers.results) if (await clearImage(env, r.id, r.image_key)) report.retriedImages++;

  const gone = await env.UNIAUTH_DB.prepare(
    "DELETE FROM student_id_requests WHERE status IN ('rejected', 'cancelled') AND image_key IS NULL AND updated_at < ?",
  )
    .bind(at - DECIDED_ROW_RETENTION)
    .run();
  report.deletedRows = gone.meta.changes;

  const cleared = await clearInactivePii(env, at);
  report.clearedVerifications = cleared.clearedVerifications;
  report.clearedStudentNumbers = cleared.clearedStudentNumbers;
  // Products that keep a copy drop it (no personal data in the event, one message per person, batched).
  report.piiEvents = await publishPiiCleared(env, cleared.userIds, at);
  report.orphans = await sweepOrphans(env, at);
  report.reminded = await remindExpiring(env, at);
  return report;
}

/**
 * Retention of personal data on inactive verifications (docs/06-school-verification.md §5.1). When a verification has been inactive
 * for 90 days — unbound or revoked (`COALESCE(revoked_at, updated_at)`), or expired and not renewed (`expires_at`) — its campus
 * address, student number and free-text revoke reason are cleared; the row stays, without anything that identifies the person's
 * school account, for audit. An approved request keeps its student number only while a verification still holds that same number
 * (live, or inactive for less than 90 days); otherwise the number becomes `cleared:<id>`. Set-based and idempotent, in one batch.
 */
async function clearInactivePii(
  env: Env,
  at: number,
): Promise<{ clearedVerifications: number; clearedStudentNumbers: number; userIds: string[] }> {
  const cut = at - INACTIVE_PII_RETENTION;
  const [verifications, numbers] = await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare(
      `UPDATE school_verifications SET edu_email = NULL, student_number = NULL, revoked_reason = NULL
       WHERE (edu_email IS NOT NULL OR student_number IS NOT NULL OR revoked_reason IS NOT NULL)
         AND ((is_active = 0 AND COALESCE(revoked_at, updated_at) < ?1) OR (is_active = 1 AND expires_at IS NOT NULL AND expires_at < ?1))
       RETURNING user_id`,
    ).bind(cut),
    env.UNIAUTH_DB.prepare(
      `UPDATE student_id_requests SET student_number = '${CLEARED_NUMBER_PREFIX}' || id
       WHERE status = 'approved' AND student_number NOT LIKE '${CLEARED_NUMBER_PREFIX}%' AND COALESCE(reviewed_at, updated_at) < ?1
         AND NOT EXISTS (SELECT 1 FROM school_verifications v WHERE v.user_id = student_id_requests.user_id
           AND v.region_code = student_id_requests.region_code AND v.student_number = student_id_requests.student_number)
       RETURNING user_id`,
    ).bind(cut),
  ]);
  const rows = [...(verifications?.results ?? []), ...(numbers?.results ?? [])] as { user_id: string }[];
  return {
    clearedVerifications: verifications?.results.length ?? 0,
    clearedStudentNumbers: numbers?.results.length ?? 0,
    // One entry per person, however many rows were cleared.
    userIds: [...new Set(rows.map((r) => r.user_id))],
  };
}

/** Delete the object, then clear the key; false (key kept) when R2 refuses. */
async function clearImage(env: Env, id: string, key: string): Promise<boolean> {
  try {
    await env.UNIAUTH_STUDENT_IDS.delete(key);
  } catch {
    return false;
  }
  await env.UNIAUTH_DB.prepare('UPDATE student_id_requests SET image_key = NULL WHERE id = ? AND image_key = ?').bind(id, key).run();
  return true;
}

const CURSOR_KEY = 'school:orphan-cursor';

async function sweepOrphans(env: Env, at: number): Promise<number> {
  const cursor = (await env.UNIAUTH_KV.get(CURSOR_KEY)) ?? undefined;
  const page = await env.UNIAUTH_STUDENT_IDS.list({ prefix: 'student-ids/', limit: ORPHAN_PAGE, ...(cursor ? { cursor } : {}) });
  const doomed: string[] = [];
  for (const o of page.objects) {
    if (at - o.uploaded.getTime() < ORPHAN_MIN_AGE) continue;
    const row = await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM student_id_requests WHERE image_key = ?').bind(o.key).first();
    if (!row) doomed.push(o.key);
  }
  if (doomed.length > 0) await env.UNIAUTH_STUDENT_IDS.delete(doomed);
  if (page.truncated) await env.UNIAUTH_KV.put(CURSOR_KEY, page.cursor);
  else await env.UNIAUTH_KV.delete(CURSOR_KEY);
  return doomed.length;
}

async function remindExpiring(env: Env, at: number): Promise<number> {
  const { results } = await env.UNIAUTH_DB.prepare(
    `SELECT v.id, v.user_id, v.school_id, v.expires_at FROM school_verifications v JOIN users u ON u.id = v.user_id
     WHERE v.is_active = 1 AND v.expires_at > ?1 AND v.expires_at <= ?2
       AND (v.expiry_reminded_for IS NULL OR v.expiry_reminded_for != v.expires_at)
       AND u.is_active = 1 AND u.deleted_at IS NULL AND u.email != ''
     ORDER BY v.expires_at LIMIT ?3`,
  )
    .bind(at, at + REMINDER_LEAD, MAX_REMINDERS_PER_RUN)
    .all<{ id: string; user_id: string; school_id: string; expires_at: number }>();
  let n = 0;
  for (const v of results) {
    await sendSchoolNotice(env, v.user_id, v.school_id, 'verificationExpiring', { expiresAt: v.expires_at });
    // Only while it is still the expiry reminded about: a renewal meanwhile is left due for its own cycle.
    await env.UNIAUTH_DB.prepare('UPDATE school_verifications SET expiry_reminded_for = ?1 WHERE id = ?2 AND expires_at = ?1')
      .bind(v.expires_at, v.id)
      .run();
    n++;
  }
  return n;
}
