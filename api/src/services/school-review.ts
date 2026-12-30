/**
 * Student-ID review, revocation, housekeeping and deletion of school data (docs/06-school-verification.md §5, §7).
 * Everything here is for platform administrators or the daily cron; products only see the results through events and `getSchoolStatus`.
 */
import {
  and,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  lt,
  ne,
  notExists,
  notLike,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  createDb,
  firstRow,
  isUnique,
  outer,
  runBatch,
  schools,
  schoolVerifications,
  type Statement,
  studentIdRequests,
  users,
  userSchools,
  writtenRows,
} from '../db';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { DAY, now } from '../lib/time';
import { resolveMailLang } from '../mail/locales';
import { audit } from './audit';
import { eventIntent, piiOutboxStatements, publishEvent, publishEvents, publishPiiCleared } from './events';
import { getSchool, schoolsStatement } from './schools';
import {
  declaredSchoolStatement,
  deleteRequestImage,
  REQUEST_COLUMNS,
  schoolDisplayName,
  verificationExpiry,
  type RequestRow,
} from './school-verification';
import type { Reach } from './staff';
import { findById, findByIdStatement } from './users';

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
 * What the staff member reaches (docs/07-admin-roles.md): rows of their regions or of their schools. It is part of every WHERE: a
 * single row outside it does not exist for them (404, no hint that it is there).
 */
const inReach = (t: { regionCode: AnyColumn; schoolId: AnyColumn }, reach: Reach): SQL | undefined =>
  reach === null ? undefined : or(inArray(t.regionCode, reach.regions), inArray(t.schoolId, reach.schools));
const reaches = (reach: Reach, regionCode: string, schoolId: string): boolean =>
  reach === null || reach.regions.includes(regionCode) || reach.schools.includes(schoolId);
/** A region asked for by name: somebody with only regions is refused another one (403); school grants simply filter. */
function askedRegion(reach: Reach, asked: string | undefined): void {
  if (asked && reach !== null && reach.schools.length === 0 && !reach.regions.includes(asked.toUpperCase())) {
    throw new AppError('admin.errRegionForbidden');
  }
}

// ── review queue ──

export interface ListRequestsInput {
  status?: string | undefined;
  region?: string | undefined;
  school?: string | undefined;
  before?: number | undefined;
  limit?: number | undefined;
}

const STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];

export async function listStudentIdRequests(env: Env, input: ListRequestsInput, reach: Reach) {
  const db = createDb(env.UNIAUTH_DB);
  const r = studentIdRequests;
  const where: (SQL | undefined)[] = [];
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status)) throw new AppError('common.errValidation', { status: 'invalid' });
    where.push(eq(r.status, input.status as RequestRow['status']));
  }
  if (input.region) where.push(eq(r.regionCode, input.region.toUpperCase()));
  askedRegion(reach, input.region);
  where.push(inReach(r, reach));
  if (input.school) where.push(eq(r.schoolId, input.school));
  if (input.before !== undefined) where.push(lt(r.createdAt, input.before));
  const list = db
    .select({
      id: r.id,
      region_code: r.regionCode,
      school_id: r.schoolId,
      student_number: r.studentNumber,
      status: r.status,
      reject_reason: r.rejectReason,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
      reviewed_at: r.reviewedAt,
      reviewed_by: r.reviewedBy,
      has_image: sql<number>`(${outer(r.imageKey)} IS NOT NULL)::int`,
      user_id: users.id,
      email: users.email,
      display_name: users.displayName,
    })
    .from(r)
    .innerJoin(users, eq(users.id, r.userId))
    .where(and(...where))
    .orderBy(desc(r.createdAt), desc(r.id))
    .limit(clamp(input.limit, 50, 100));
  const waiting = db
    .select({ n: count() })
    .from(r)
    .where(and(eq(r.status, 'pending'), inReach(r, reach)));
  const [results, [pending]] = await runBatch(db, [list, waiting]);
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

async function loadRequest(env: Env, id: string, reach: Reach): Promise<RequestRow> {
  const row = await createDb(env.UNIAUTH_DB)
    .select(REQUEST_COLUMNS)
    .from(studentIdRequests)
    .where(and(eq(studentIdRequests.id, id), inReach(studentIdRequests, reach)))
    .then(firstRow);
  if (!row) throw new AppError('common.errNotFound');
  return row;
}

export async function getStudentIdRequest(env: Env, id: string, reach: Reach) {
  const r = await loadRequest(env, id, reach);
  const db = createDb(env.UNIAUTH_DB);
  const q = studentIdRequests;
  // Only within the reviewer's reach: the same person's requests elsewhere are not theirs to see.
  const previousRequests = db
    .select({
      id: q.id,
      status: q.status,
      student_number: q.studentNumber,
      reject_reason: q.rejectReason,
      school_id: q.schoolId,
      created_at: q.createdAt,
      reviewed_at: q.reviewedAt,
    })
    .from(q)
    .where(and(eq(q.userId, r.user_id), ne(q.id, r.id), inReach(q, reach)))
    .orderBy(desc(q.createdAt));
  // Other accounts that filed the same number at the same school (re-use of one card).
  const sameNumber = db
    .select({
      id: q.id,
      status: q.status,
      created_at: q.createdAt,
      user_id: users.id,
      email: users.email,
      display_name: users.displayName,
    })
    .from(q)
    .innerJoin(users, eq(users.id, q.userId))
    .where(and(eq(q.schoolId, r.school_id), eq(q.studentNumber, r.student_number), ne(q.userId, r.user_id)))
    .orderBy(desc(q.createdAt));
  const [[user], [declared], previous, others, school] = await runBatch(db, [
    findByIdStatement(env, r.user_id),
    declaredSchoolStatement(env, r.user_id, r.region_code),
    previousRequests,
    sameNumber,
    schoolsStatement(env, eq(schools.id, r.school_id)),
  ]);
  return {
    id: r.id,
    regionCode: r.region_code,
    schoolId: r.school_id,
    schoolName: school[0]?.name ?? r.school_id,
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
      // Another school in the region is none of a school reviewer's business.
      declaredSchoolId: declared && reaches(reach, r.region_code, declared.school_id) ? declared.school_id : null,
    },
    previousRequests: previous,
    otherAccountsSameStudentNumber: others,
  };
}

/** The photo for the review page. Every read is audited. Null body = no photo (decided, or gone). */
export async function readStudentIdImage(env: Env, adminId: string, id: string, reach: Reach): Promise<R2ObjectBody> {
  // The scope check comes before the photo is read and before the audit row says it was viewed.
  const r = await loadRequest(env, id, reach);
  if (!r.image_key) throw new AppError('common.errNotFound');
  const obj = await env.UNIAUTH_STUDENT_IDS.get(r.image_key);
  if (!obj) throw new AppError('common.errNotFound');
  await audit(env, { actorId: adminId, actorKind: 'admin', action: 'admin.student_id_image_viewed', targetId: id, schoolId: r.school_id });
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
export async function approveStudentIdRequest(env: Env, adminId: string, id: string, reach: Reach): Promise<void> {
  const r = await loadRequest(env, id, reach);
  if (r.status !== 'pending') throw new AppError('school.errAlreadyDecided');
  const db = createDb(env.UNIAUTH_DB);
  const q = studentIdRequests;
  const other = await db
    .select({ x: sql`1` })
    .from(q)
    .where(and(eq(q.schoolId, r.school_id), eq(q.studentNumber, r.student_number), eq(q.status, 'approved'), ne(q.userId, r.user_id)))
    .then(firstRow);
  if (other) throw new AppError('school.errStudentNumberTaken');
  const [declaredBefore] = await declaredSchoolStatement(env, r.user_id, r.region_code);
  const at = now();
  const expires = verificationExpiry(at);
  // The approved row, once this batch has marked it: the writes below copy from it, and do nothing if it was decided meanwhile.
  const guard = sql`FROM student_id_requests WHERE id = ${id} AND status = 'approved' AND reviewed_at = ${at} AND reviewed_by = ${adminId}`;
  // The three events join the batch, each only if this batch is the one that approved the request (`guard`).
  const when = sql`EXISTS (SELECT 1 ${guard})`;
  const verifiedDraft = {
    type: 'school.verified',
    userId: r.user_id,
    regionCode: r.region_code,
    schoolId: r.school_id,
    method: 'student_id',
    verifiedAt: at,
    expiresAt: expires,
  } as const;
  const declaredDraft = { type: 'school.declared', userId: r.user_id, regionCode: r.region_code, schoolId: r.school_id } as const;
  const decidedDraft = {
    type: 'school.student_id_decided',
    userId: r.user_id,
    regionCode: r.region_code,
    requestId: id,
    status: 'approved',
  } as const;
  const verifiedIntent = eventIntent(env, verifiedDraft, { when });
  const declaredIntent = declaredBefore?.school_id !== r.school_id ? eventIntent(env, declaredDraft, { when }) : null;
  const decidedIntent = eventIntent(env, decidedDraft, { when });
  const pendingRow = alias(studentIdRequests, 'pending_row');
  let results: unknown[];
  try {
    results = await runBatch(db, [
      // A renewal with the same number: the same person's earlier approval gives the number up (the unique index holds it for one row).
      db
        .update(q)
        .set({ studentNumber: sql`${CLEARED_NUMBER_PREFIX} || ${q.id}` })
        .where(
          and(
            eq(q.schoolId, r.school_id),
            eq(q.studentNumber, r.student_number),
            eq(q.userId, r.user_id),
            eq(q.status, 'approved'),
            ne(q.id, id),
            exists(
              db
                .select({ x: sql`1` })
                .from(pendingRow)
                .where(and(eq(pendingRow.id, id), eq(pendingRow.status, 'pending'))),
            ),
          ),
        ),
      db
        .update(q)
        .set({ status: 'approved', imageKey: null, reviewedBy: adminId, reviewedAt: at, updatedAt: at })
        .where(and(eq(q.id, id), eq(q.status, 'pending'))),
      // Every column, in the table's order (drizzle's INSERT … SELECT lists them all).
      db
        .insert(schoolVerifications)
        .select(
          sql`SELECT 'sv-' || id, user_id, region_code, school_id, NULL, 'student_id', student_number, 1, ${at}, NULL, ${expires}, NULL,
                1, NULL, NULL, NULL, ${at}, ${at} ${guard}`,
        )
        .onConflictDoUpdate({
          target: [schoolVerifications.userId, schoolVerifications.regionCode],
          set: {
            schoolId: sql`excluded.school_id`,
            eduEmail: null,
            method: 'student_id',
            studentNumber: sql`excluded.student_number`,
            isManual: 1,
            verifiedAt: sql`excluded.verified_at`,
            lastReverifiedAt: null,
            expiresAt: sql`excluded.expires_at`,
            isActive: 1,
            revokedAt: null,
            revokedBy: null,
            revokedReason: null,
            updatedAt: sql`excluded.updated_at`,
          },
        }),
      db
        .insert(userSchools)
        .select(sql`SELECT user_id, region_code, school_id, ${at}, ${at} ${guard}`)
        .onConflictDoUpdate({
          target: [userSchools.userId, userSchools.regionCode],
          set: { schoolId: sql`excluded.school_id`, updatedAt: sql`excluded.updated_at` },
        }),
      db
        .update(users)
        .set({ schoolPromptedAt: sql`COALESCE(${users.schoolPromptedAt}, ${at})` })
        .where(eq(users.id, sql`(SELECT user_id ${guard})`)),
      ...verifiedIntent.statements,
      ...(declaredIntent?.statements ?? []),
      ...decidedIntent.statements,
    ]);
  } catch (e) {
    if (isUnique(e)) throw new AppError('school.errStudentNumberTaken');
    throw e;
  }
  if (writtenRows(results[1]) === 0) throw new AppError('school.errAlreadyDecided');
  await deleteRequestImage(env, id, r.image_key);
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.student_id_approved',
    targetId: id,
    schoolId: r.school_id,
    detail: { userId: r.user_id, regionCode: r.region_code, schoolId: r.school_id },
  });
  await publishEvents(env, [
    { draft: verifiedDraft, intent: verifiedIntent },
    ...(declaredIntent ? [{ draft: declaredDraft, intent: declaredIntent }] : []),
    { draft: decidedDraft, intent: decidedIntent },
  ]);
  await sendSchoolNotice(env, r.user_id, r.school_id, 'studentIdApproved', { expiresAt: expires });
}

export async function rejectStudentIdRequest(env: Env, adminId: string, id: string, reason: string, reach: Reach): Promise<void> {
  const r = await loadRequest(env, id, reach);
  if (r.status !== 'pending') throw new AppError('school.errAlreadyDecided');
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const draft = {
    type: 'school.student_id_decided',
    userId: r.user_id,
    regionCode: r.region_code,
    requestId: id,
    status: 'rejected',
    rejectReason: reason,
  } as const;
  const intent = eventIntent(env, draft, {
    when: sql`EXISTS (SELECT 1 FROM student_id_requests WHERE id = ${id} AND status = 'rejected' AND reviewed_at = ${at} AND reviewed_by = ${adminId})`,
  });
  const [res] = await runBatch(db, [
    db
      .update(studentIdRequests)
      .set({ status: 'rejected', rejectReason: reason, imageKey: null, reviewedBy: adminId, reviewedAt: at, updatedAt: at })
      .where(and(eq(studentIdRequests.id, id), eq(studentIdRequests.status, 'pending'))),
    ...intent.statements,
  ]);
  if (writtenRows(res) === 0) throw new AppError('school.errAlreadyDecided');
  await deleteRequestImage(env, id, r.image_key);
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.student_id_rejected',
    targetId: id,
    schoolId: r.school_id,
    detail: { userId: r.user_id, regionCode: r.region_code, schoolId: r.school_id },
  });
  await publishEvent(env, draft, { intent });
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
  reach: Reach,
) {
  const v = schoolVerifications;
  const where: (SQL | undefined)[] = [];
  if (input.user) where.push(eq(v.userId, input.user));
  if (input.region) where.push(eq(v.regionCode, input.region.toUpperCase()));
  askedRegion(reach, input.region);
  where.push(inReach(v, reach));
  if (input.school) where.push(eq(v.schoolId, input.school));
  if (input.active === '0' || input.active === '1') where.push(eq(v.isActive, Number(input.active)));
  if (input.before !== undefined) where.push(lt(v.createdAt, input.before));
  const results = await createDb(env.UNIAUTH_DB)
    .select({
      id: v.id,
      user_id: v.userId,
      region_code: v.regionCode,
      school_id: v.schoolId,
      method: v.method,
      verified_at: v.verifiedAt,
      expires_at: v.expiresAt,
      is_active: v.isActive,
      revoked_at: v.revokedAt,
      revoked_reason: v.revokedReason,
      created_at: v.createdAt,
      email: users.email,
      display_name: users.displayName,
    })
    .from(v)
    .innerJoin(users, eq(users.id, v.userId))
    .where(and(...where))
    .orderBy(desc(v.createdAt), desc(v.id))
    .limit(clamp(input.limit, 50, 100));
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

export async function revokeSchoolVerification(env: Env, adminId: string, id: string, reason: string, reach: Reach): Promise<void> {
  const db = createDb(env.UNIAUTH_DB);
  const v = schoolVerifications;
  const at = now();
  const reached = and(eq(v.id, id), inReach(v, reach));
  const row = await db
    .select({ user_id: v.userId, region_code: v.regionCode, school_id: v.schoolId, is_active: v.isActive })
    .from(v)
    .where(reached)
    .then(firstRow);
  if (!row) throw new AppError('common.errNotFound');
  if (row.is_active !== 1) throw new AppError('school.errNotVerified');
  const draft = {
    type: 'school.verification_revoked',
    userId: row.user_id,
    regionCode: row.region_code,
    schoolId: row.school_id,
    reason: 'admin',
  } as const;
  const intent = eventIntent(env, draft, {
    when: sql`EXISTS (SELECT 1 FROM school_verifications WHERE id = ${id} AND is_active = 0 AND revoked_at = ${at} AND revoked_by = ${adminId})`,
  });
  const [res] = await runBatch(db, [
    db
      .update(schoolVerifications)
      .set({ isActive: 0, revokedAt: at, revokedBy: adminId, revokedReason: reason, updatedAt: at })
      // The reach again: a new verification may have moved the row to another school since it was read.
      .where(and(reached, eq(v.isActive, 1))),
    ...intent.statements,
  ]);
  if (writtenRows(res) === 0) throw new AppError('school.errNotVerified');
  await audit(env, {
    actorId: adminId,
    actorKind: 'admin',
    action: 'admin.school_verification_revoked',
    targetId: id,
    schoolId: row.school_id,
    detail: { userId: row.user_id, regionCode: row.region_code, schoolId: row.school_id },
  });
  await publishEvent(env, draft, { intent });
  await sendSchoolNotice(env, row.user_id, row.school_id, 'verificationRevoked', { reason });
}

// ── deletion ──

/** Statements that remove a person's school data; part of the account-deletion batch (and of the stale-user cleanup). */
export function schoolPurgeStatements(env: Env, userId: string): Statement[] {
  const db = createDb(env.UNIAUTH_DB);
  return [
    db.delete(studentIdRequests).where(eq(studentIdRequests.userId, userId)),
    db.delete(schoolVerifications).where(eq(schoolVerifications.userId, userId)),
    db.delete(userSchools).where(eq(userSchools.userId, userId)),
  ];
}

/** Photo keys on a person's rows (read BEFORE the rows are deleted; a moved request keeps the old owner's key prefix). */
export async function studentIdKeysOf(env: Env, userId: string): Promise<string[]> {
  const results = await createDb(env.UNIAUTH_DB)
    .select({ image_key: studentIdRequests.imageKey })
    .from(studentIdRequests)
    .where(and(eq(studentIdRequests.userId, userId), isNotNull(studentIdRequests.imageKey)));
  return results.flatMap((r) => (r.image_key === null ? [] : [r.image_key]));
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

  const db = createDb(env.UNIAUTH_DB);
  const q = studentIdRequests;
  const stale = await db
    .update(q)
    .set({ status: 'cancelled', updatedAt: at })
    .where(and(eq(q.status, 'pending'), lt(q.createdAt, at - PENDING_MAX_AGE)))
    .returning({ id: q.id, image_key: q.imageKey });
  for (const r of stale) {
    // The key stays on the row until the object is gone, so a failed delete is retried below.
    if (r.image_key) await clearImage(env, r.id, r.image_key);
  }
  report.expiredPending = stale.length;

  const leftovers = await db
    .select({ id: q.id, image_key: q.imageKey })
    .from(q)
    .where(and(ne(q.status, 'pending'), isNotNull(q.imageKey)))
    .limit(100);
  for (const r of leftovers) if (r.image_key !== null && (await clearImage(env, r.id, r.image_key))) report.retriedImages++;

  const gone = await db
    .delete(q)
    .where(and(inArray(q.status, ['rejected', 'cancelled']), sql`${q.imageKey} IS NULL`, lt(q.updatedAt, at - DECIDED_ROW_RETENTION)));
  report.deletedRows = writtenRows(gone);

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
  const db = createDb(env.UNIAUTH_DB);
  const v = schoolVerifications;
  const q = studentIdRequests;
  const verificationsDue = and(
    or(isNotNull(v.eduEmail), isNotNull(v.studentNumber), isNotNull(v.revokedReason)),
    or(
      and(eq(v.isActive, 0), sql`COALESCE(${v.revokedAt}, ${v.updatedAt}) < ${cut}`),
      and(eq(v.isActive, 1), isNotNull(v.expiresAt), lt(v.expiresAt, cut)),
    ),
  );
  const numbersDue = and(
    eq(q.status, 'approved'),
    notLike(q.studentNumber, `${CLEARED_NUMBER_PREFIX}%`),
    sql`COALESCE(${q.reviewedAt}, ${q.updatedAt}) < ${cut}`,
    notExists(
      db
        .select({ x: sql`1` })
        .from(v)
        .where(and(eq(v.userId, q.userId), eq(v.regionCode, q.regionCode), eq(v.studentNumber, q.studentNumber))),
    ),
  );
  // The outbox rows of `school.pii_cleared` go in the same transaction and BEFORE the updates (they select the people the updates are
  // about to change): the data cannot be cleared without the products' copies being owed an event, even if the Worker dies right after.
  const outbox = [
    ...piiOutboxStatements(env, at, sql`SELECT ${v.userId} FROM ${v} WHERE ${verificationsDue}`),
    ...piiOutboxStatements(env, at, sql`SELECT ${q.userId} FROM ${q} WHERE ${numbersDue}`),
  ];
  const results = await runBatch(db, [
    ...outbox,
    db
      .update(schoolVerifications)
      .set({ eduEmail: null, studentNumber: null, revokedReason: null })
      .where(verificationsDue)
      .returning({ user_id: v.userId }),
    db
      .update(q)
      .set({ studentNumber: sql`${CLEARED_NUMBER_PREFIX} || ${q.id}` })
      .where(numbersDue)
      .returning({ user_id: q.userId }),
  ]);
  const verifications = results[outbox.length] as { user_id: string }[];
  const numbers = results[outbox.length + 1] as { user_id: string }[];
  const rows = [...verifications, ...numbers];
  return {
    clearedVerifications: verifications.length,
    clearedStudentNumbers: numbers.length,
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
  await createDb(env.UNIAUTH_DB)
    .update(studentIdRequests)
    .set({ imageKey: null })
    .where(and(eq(studentIdRequests.id, id), eq(studentIdRequests.imageKey, key)));
  return true;
}

const CURSOR_KEY = 'school:orphan-cursor';

async function sweepOrphans(env: Env, at: number): Promise<number> {
  const cursor = (await env.UNIAUTH_KV.get(CURSOR_KEY)) ?? undefined;
  const page = await env.UNIAUTH_STUDENT_IDS.list({ prefix: 'student-ids/', limit: ORPHAN_PAGE, ...(cursor ? { cursor } : {}) });
  const old = page.objects.filter((o) => at - o.uploaded.getTime() >= ORPHAN_MIN_AGE).map((o) => o.key);
  const rows =
    old.length === 0
      ? []
      : await createDb(env.UNIAUTH_DB)
          .select({ key: studentIdRequests.imageKey })
          .from(studentIdRequests)
          .where(inArray(studentIdRequests.imageKey, old));
  const kept = new Set(rows.map((r) => r.key));
  const doomed = old.filter((key) => !kept.has(key));
  if (doomed.length > 0) await env.UNIAUTH_STUDENT_IDS.delete(doomed);
  if (page.truncated) await env.UNIAUTH_KV.put(CURSOR_KEY, page.cursor);
  else await env.UNIAUTH_KV.delete(CURSOR_KEY);
  return doomed.length;
}

async function remindExpiring(env: Env, at: number): Promise<number> {
  const db = createDb(env.UNIAUTH_DB);
  const sv = schoolVerifications;
  const results = await db
    .select({ id: sv.id, user_id: sv.userId, school_id: sv.schoolId, expires_at: sql<number>`${outer(sv.expiresAt)}` })
    .from(sv)
    .innerJoin(users, eq(users.id, sv.userId))
    .where(
      and(
        eq(sv.isActive, 1),
        sql`${sv.expiresAt} > ${at}`,
        sql`${sv.expiresAt} <= ${at + REMINDER_LEAD}`,
        sql`(${sv.expiryRemindedFor} IS NULL OR ${sv.expiryRemindedFor} != ${sv.expiresAt})`,
        sql`${users.isActive} = 1`,
        sql`${users.deletedAt} IS NULL`,
        ne(users.email, ''),
      ),
    )
    .orderBy(sv.expiresAt)
    .limit(MAX_REMINDERS_PER_RUN);
  let n = 0;
  for (const v of results) {
    await sendSchoolNotice(env, v.user_id, v.school_id, 'verificationExpiring', { expiresAt: v.expires_at });
    // Only while it is still the expiry reminded about: a renewal meanwhile is left due for its own cycle.
    await db
      .update(schoolVerifications)
      .set({ expiryRemindedFor: v.expires_at })
      .where(and(eq(sv.id, v.id), eq(sv.expiresAt, v.expires_at)));
    n++;
  }
  return n;
}
