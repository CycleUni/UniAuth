/**
 * School verification (docs/06-school-verification.md): the declared school, the campus e-mail / Google verification and the
 * student-ID request a person makes. Rules are carried over from UniBooks (services/accounts/edu.ts, routes/accounts.ts); what is a
 * product's own trust policy (which schools require verification, which allow a student ID) stays out of here.
 * Review, housekeeping and cleanup of this data: services/school-review.ts.
 */
import { and, desc, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  createDb,
  firstRow,
  isUnique,
  oneTimeTokens,
  regions,
  runBatch,
  schools,
  schoolVerifications,
  studentIdRequests,
  userIdentities,
  users,
  userSchools,
  writtenRows,
} from '../db';
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { CONTENT_TYPES, IMAGE_TYPES, MAX_IMAGE_BYTES, sniffImage } from '../lib/image';
import { DAY, HOUR, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { resolveMailLang } from '../mail/locales';
import type { MailLang } from '../mail/types';
import { audit, auditStatement } from './audit';
import { eventIntent, publishEvent, publishEvents, type SchoolMethod } from './events';
import { verifyCredential } from './idsignin';
import { keyLimit, mailCap, windowCap } from './limits';
import {
  getSchool,
  matchSchoolByEmail,
  schoolByEmailStatement,
  schoolIn,
  schoolsStatement,
  toPublicSchool,
  toRecord,
  type PublicSchool,
  type SchoolRecord,
} from './schools';
import { consumeToken, issueToken, voidTokens } from './tokens';
import { findById, userColumns, type UserRow } from './users';
import type { StandingRaw } from './standing';
import { sha256Hex } from '../lib/crypto';

/** How long a verification lasts before the student must prove it again (UniBooks VERIFICATION_TTL_YEARS). */
export const VERIFICATION_TTL_YEARS = 2;
export const STUDENT_ID_SUBMISSIONS_PER_DAY = 5;
export const SCHOOL_MAILS_PER_HOUR = 6;

export function verificationExpiry(fromMs: number): number {
  const d = new Date(fromMs);
  d.setUTCFullYear(d.getUTCFullYear() + VERIFICATION_TTL_YEARS);
  return d.getTime();
}

/** A student number as stored: trimmed, upper-case, 4 to 20 letters, digits or hyphens. Null when it is not one. */
export function normalizeStudentNumber(value: string): string | null {
  const n = value.trim().toUpperCase();
  return /^[A-Z0-9-]{4,20}$/.test(n) ? n : null;
}

/** Who the audit says did it: a product for the person, or the person on the account page. */
const actedBy = (clientId: string | null) =>
  clientId === null ? ({ actorKind: 'user' } as const) : ({ actorKind: 'client', clientId } as const);

// ── shapes the products see ──

export interface VerificationView {
  id: string;
  regionCode: string;
  schoolId: string;
  method: SchoolMethod;
  eduEmail: string | null;
  studentNumber: string | null;
  verifiedAt: number;
  lastReverifiedAt: number | null;
  expiresAt: number | null;
  active: boolean;
  /** Active and not past `expiresAt` right now. */
  live: boolean;
}
export interface StudentIdRequestView {
  id: string;
  regionCode: string;
  schoolId: string;
  studentNumber: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  rejectReason: string;
  createdAt: number;
  updatedAt: number;
  reviewedAt: number | null;
}
export interface SchoolStatus {
  userId: string;
  promptedAt: number | null;
  declared: { regionCode: string; schoolId: string; updatedAt: number }[];
  verifications: VerificationView[];
  /** The newest request per region. */
  studentIdRequests: StudentIdRequestView[];
}

interface VerificationRow {
  id: string;
  user_id: string;
  region_code: string;
  school_id: string;
  edu_email: string | null;
  method: SchoolMethod;
  student_number: string | null;
  verified_at: number;
  last_reverified_at: number | null;
  expires_at: number | null;
  is_active: number;
}
const sv = schoolVerifications;
const VERIFICATION_COLUMNS = {
  id: sv.id,
  user_id: sv.userId,
  region_code: sv.regionCode,
  school_id: sv.schoolId,
  edu_email: sv.eduEmail,
  method: sv.method,
  student_number: sv.studentNumber,
  verified_at: sv.verifiedAt,
  last_reverified_at: sv.lastReverifiedAt,
  expires_at: sv.expiresAt,
  is_active: sv.isActive,
};
/** A verification row that counts at `at`: active and not past its expiry. */
const liveAt = (at: number): SQL => and(eq(sv.isActive, 1), or(isNull(sv.expiresAt), gt(sv.expiresAt, at))) as SQL;

export const isLive = (r: { is_active: number; expires_at: number | null }, at = now()) =>
  r.is_active === 1 && (r.expires_at === null || r.expires_at > at);

const toVerification = (r: VerificationRow, at = now()): VerificationView => ({
  id: r.id,
  regionCode: r.region_code,
  schoolId: r.school_id,
  method: r.method,
  eduEmail: r.edu_email,
  studentNumber: r.student_number,
  verifiedAt: r.verified_at,
  lastReverifiedAt: r.last_reverified_at,
  expiresAt: r.expires_at,
  active: r.is_active === 1,
  live: isLive(r, at),
});

export interface RequestRow {
  id: string;
  user_id: string;
  region_code: string;
  school_id: string;
  student_number: string;
  image_key: string | null;
  status: StudentIdRequestView['status'];
  reject_reason: string;
  reviewed_by: string | null;
  reviewed_at: number | null;
  created_at: number;
  updated_at: number;
}
/** The select object for a whole `student_id_requests` row, as RequestRow. */
export const REQUEST_COLUMNS = {
  id: studentIdRequests.id,
  user_id: studentIdRequests.userId,
  region_code: studentIdRequests.regionCode,
  school_id: studentIdRequests.schoolId,
  student_number: studentIdRequests.studentNumber,
  image_key: studentIdRequests.imageKey,
  status: studentIdRequests.status,
  reject_reason: studentIdRequests.rejectReason,
  reviewed_by: studentIdRequests.reviewedBy,
  reviewed_at: studentIdRequests.reviewedAt,
  created_at: studentIdRequests.createdAt,
  updated_at: studentIdRequests.updatedAt,
};
export const toRequest = (r: RequestRow): StudentIdRequestView => ({
  id: r.id,
  regionCode: r.region_code,
  schoolId: r.school_id,
  studentNumber: r.student_number,
  status: r.status,
  rejectReason: r.reject_reason,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  reviewedAt: r.reviewed_at,
});

// ── small helpers ──

/** The person must exist, be live and active. */
const requireUser = async (env: Env, userId: string): Promise<UserRow> => activeUser(await findById(env, userId));

function activeUser<T extends UserRow>(user: T | null | undefined): T {
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  if (user.is_active !== 1) throw new AppError('auth.errAccountDisabled');
  return user;
}

const regionStatement = (env: Env, code: string) =>
  createDb(env.UNIAUTH_DB)
    .select({ code: regions.code, is_active: regions.isActive })
    .from(regions)
    .where(eq(regions.code, code.trim().toUpperCase()));

function activeRegion([row]: { code: string; is_active: number }[]): string {
  if (row?.is_active !== 1) throw new AppError('common.errValidation', { regionCode: 'unknown_region' });
  return row.code;
}

function activeSchool(school: SchoolRecord | null, regionCode?: string): SchoolRecord {
  if (!school || !school.isActive || (regionCode !== undefined && school.regionCode !== regionCode)) {
    throw new AppError('school.errUnknownSchool');
  }
  return school;
}

/** The school's name in the mail's language (the registry stores `translations: {"zh-TW": {"name": …}}`). */
export function schoolDisplayName(school: Pick<SchoolRecord, 'name' | 'translations'>, lang: MailLang): string {
  const tr = school.translations;
  return tr[lang]?.name ?? (lang === 'zh-HK' ? tr['zh-TW']?.name : undefined) ?? school.name;
}

/** Another account holds `email`: as its (live) sign-in address, or on any verification row, active or not. */
export async function emailTaken(env: Env, email: string, exceptUserId: string): Promise<boolean> {
  return isTaken(await emailTakenStatement(env, email, exceptUserId));
}

const isTaken = ([row]: { hit: number }[]): boolean => row?.hit === 1;

const emailTakenStatement = (env: Env, email: string, exceptUserId: string) =>
  createDb(env.UNIAUTH_DB)
    .select({
      hit: sql<number>`(EXISTS (SELECT 1 FROM ${users} WHERE ${users.email} = ${email} AND ${users.id} != ${exceptUserId} AND ${users.deletedAt} IS NULL)
          OR EXISTS (SELECT 1 FROM ${sv} WHERE ${sv.eduEmail} = ${email} AND ${sv.userId} != ${exceptUserId}))::int`,
    })
    .from(sql`(SELECT 1)`);

/** The person has been asked for a school: the first time is kept, and a later one writes nothing (no row comes back). */
const stampPrompted = (env: Env, userId: string, at: number) =>
  createDb(env.UNIAUTH_DB)
    .update(users)
    .set({ schoolPromptedAt: at })
    .where(and(eq(users.id, userId), isNull(users.schoolPromptedAt)))
    .returning({ prompted_at: users.schoolPromptedAt });

/** The school the user declared in a region. */
export const declaredSchoolStatement = (env: Env, userId: string, regionCode: string) =>
  createDb(env.UNIAUTH_DB)
    .select({ school_id: userSchools.schoolId })
    .from(userSchools)
    .where(and(eq(userSchools.userId, userId), eq(userSchools.regionCode, regionCode)));

const liveVerificationStatement = (env: Env, userId: string, regionCode: string) =>
  createDb(env.UNIAUTH_DB)
    .select(VERIFICATION_COLUMNS)
    .from(sv)
    .where(and(eq(sv.userId, userId), eq(sv.regionCode, regionCode), liveAt(now())));

/**
 * The person's `users` row, locked before their declared school. A trigger on the school rows updates it (the standing version), so
 * declaring, proving, unbinding and reviewing lock `school_verifications`, `users`, `user_schools` in this order: two at once wait
 * instead of deadlocking. (A merge and the invitation cleanup start at `user_schools`.)
 */
const lockedUser = (userId: string) => sql`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;

/** Declare `schoolId` in the region: insert, or replace the school declared there before. */
const declareStatement = (env: Env, userId: string, regionCode: string, schoolId: string, at: number) =>
  createDb(env.UNIAUTH_DB)
    .insert(userSchools)
    .values({ userId: sql`(${lockedUser(userId)})`, regionCode, schoolId, createdAt: at, updatedAt: at })
    .onConflictDoUpdate({
      target: [userSchools.userId, userSchools.regionCode],
      set: { schoolId: sql`excluded.school_id`, updatedAt: sql`excluded.updated_at` },
    });

// ── reading ──

export async function getSchoolStatus(env: Env, userId: string, regionCode?: string): Promise<SchoolStatus> {
  return toStatus(userId, await runBatch(createDb(env.UNIAUTH_DB), statusStatements(env, userId, regionCode)));
}

/** The account row (existence and `school_prompted_at` in a single read) and the three lists. */
function statusStatements(env: Env, userId: string, regionCode?: string) {
  const region = regionCode?.trim().toUpperCase();
  const of = (t: typeof userSchools | typeof schoolVerifications | typeof studentIdRequests) =>
    region ? and(eq(t.userId, userId), eq(t.regionCode, region)) : eq(t.userId, userId);
  const db = createDb(env.UNIAUTH_DB);
  const us = userSchools;
  const sir = studentIdRequests;
  return [
    db.select({ deleted_at: users.deletedAt, school_prompted_at: users.schoolPromptedAt }).from(users).where(eq(users.id, userId)),
    db
      .select({ region_code: us.regionCode, school_id: us.schoolId, updated_at: us.updatedAt })
      .from(us)
      .where(of(us))
      .orderBy(us.regionCode),
    db.select(VERIFICATION_COLUMNS).from(sv).where(of(sv)).orderBy(sv.regionCode),
    db.select(REQUEST_COLUMNS).from(sir).where(of(sir)).orderBy(desc(sir.createdAt), desc(sir.id)),
  ] as const;
}

type RowsOf<T extends readonly unknown[]> = { -readonly [K in keyof T]: Awaited<T[K]> };
type StatusRows = RowsOf<ReturnType<typeof statusStatements>>;
function toStatus(userId: string, [account, declaredRows, verificationRows, requestRows]: StatusRows): SchoolStatus {
  const at = now();
  const prompted = account[0];
  if (!prompted || prompted.deleted_at !== null) throw new AppError('common.errNotFound');
  const newest = new Map<string, RequestRow>();
  for (const r of requestRows) if (!newest.has(r.region_code)) newest.set(r.region_code, r);
  return {
    userId,
    promptedAt: prompted.school_prompted_at,
    declared: declaredRows.map((d) => ({ regionCode: d.region_code, schoolId: d.school_id, updatedAt: d.updated_at })),
    verifications: verificationRows.map((v) => toVerification(v, at)),
    studentIdRequests: [...newest.values()].map(toRequest),
  };
}

/** `GET /me/school`: the person's own status plus the names of every school it mentions, so a page needs no second call. */
export async function getSchoolView(env: Env, userId: string) {
  const mentioned = sql`${schools.id} IN (SELECT school_id FROM user_schools WHERE user_id = ${userId}
      UNION SELECT school_id FROM school_verifications WHERE user_id = ${userId}
      UNION SELECT school_id FROM student_id_requests WHERE user_id = ${userId})`;
  const [account, declared, verifications, requests, named] = await runBatch(createDb(env.UNIAUTH_DB), [
    ...statusStatements(env, userId),
    schoolsStatement(env, mentioned),
  ]);
  const status = toStatus(userId, [account, declared, verifications, requests]);
  // An older request, not shown, may name a school the page does not need.
  const shown = new Set([...status.declared, ...status.verifications, ...status.studentIdRequests].map((x) => x.schoolId));
  const names: Record<string, PublicSchool> = {};
  for (const row of named) if (shown.has(row.id)) names[row.id] = toPublicSchool(toRecord(row));
  return { ...status, schools: names };
}

export interface SchoolBrief {
  declared: { regionCode: string; schoolId: string }[];
  /** Live verifications only. */
  verifications: { regionCode: string; schoolId: string; method: SchoolMethod; expiresAt: number | null }[];
}

/** Bulk read for other people's badges: live verifications and declared schools, no e-mail addresses, no student numbers. */
export async function getSchoolStatuses(env: Env, userIds: string[], regionCode?: string): Promise<Record<string, SchoolBrief>> {
  const out: Record<string, SchoolBrief> = {};
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return out;
  const region = regionCode?.trim().toUpperCase();
  const brief = (id: string) => (out[id] ??= { declared: [], verifications: [] });
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const us = userSchools;
  const [declared, verified] = await runBatch(db, [
    db
      .select({ user_id: us.userId, region_code: us.regionCode, school_id: us.schoolId })
      .from(us)
      .where(and(inArray(us.userId, ids), region ? eq(us.regionCode, region) : undefined)),
    db
      .select({ user_id: sv.userId, region_code: sv.regionCode, school_id: sv.schoolId, method: sv.method, expires_at: sv.expiresAt })
      .from(sv)
      .where(and(inArray(sv.userId, ids), region ? eq(sv.regionCode, region) : undefined, liveAt(at))),
  ]);
  for (const d of declared) brief(d.user_id).declared.push({ regionCode: d.region_code, schoolId: d.school_id });
  for (const v of verified) {
    brief(v.user_id).verifications.push({ regionCode: v.region_code, schoolId: v.school_id, method: v.method, expiresAt: v.expires_at });
  }
  return out;
}

// ── declared school ──

export async function declareSchool(
  env: Env,
  clientId: string,
  input: { userId: string; regionCode: string; schoolId: string | null; skip?: boolean | undefined },
  onStanding?: (raw: StandingRaw) => void,
): Promise<{ declared: { regionCode: string; schoolId: string } | null; promptedAt: number | null }> {
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const asked = input.regionCode.trim().toUpperCase();
  // Read together; what is wrong is said in this order: the account, the region, then what the declaration itself breaks.
  const [[account], regionRows, [live], [current], schoolRows] = await runBatch(db, [
    db
      .select({ ...userColumns, school_prompted_at: users.schoolPromptedAt })
      .from(users)
      .where(eq(users.id, input.userId)),
    regionStatement(env, asked),
    liveVerificationStatement(env, input.userId, asked),
    declaredSchoolStatement(env, input.userId, asked),
    schoolsStatement(env, eq(schools.id, input.schoolId ?? '')),
  ]);
  const user = activeUser(account);
  const regionCode = activeRegion(regionRows);
  /** The stored time: just stamped, or the one read above, or (both empty: another request stamped it in between) read again. */
  const prompted = async ([stamped]: { prompted_at: number | null }[]) =>
    stamped?.prompted_at ??
    user.school_prompted_at ??
    (await db.select({ t: users.schoolPromptedAt }).from(users).where(eq(users.id, user.id)).then(firstRow))?.t ??
    null;

  if (input.skip === true) {
    const stamped = await stampPrompted(env, user.id, at);
    return { declared: current ? { regionCode, schoolId: current.school_id } : null, promptedAt: await prompted(stamped) };
  }

  const before = current?.school_id ?? null;
  const audited = (schoolId: string | null) =>
    auditStatement(env, { actorId: user.id, actorKind: 'client', clientId, action: 'school.declared', detail: { regionCode, schoolId } });
  if (input.schoolId === null) {
    if (live) throw new AppError('school.errLockedByVerification');
    const draft = { type: 'school.declared', userId: input.userId, regionCode, schoolId: null } as const;
    const intent = before !== null ? eventIntent(env, draft) : null;
    const [, stamped] = await runBatch(db, [
      db.delete(userSchools).where(and(sql`${userSchools.userId} = (${lockedUser(input.userId)})`, eq(userSchools.regionCode, regionCode))),
      stampPrompted(env, input.userId, at),
      (await audited(null)).statement,
      ...(intent?.statements ?? []),
    ]);
    if (intent) await publishEvent(env, draft, { intent, ...(onStanding ? { onStanding } : {}) });
    return { declared: null, promptedAt: await prompted(stamped) };
  }

  const school = activeSchool(schoolIn(schoolRows), regionCode);
  if (live && live.school_id !== school.id) throw new AppError('school.errLockedByVerification');
  const draft = { type: 'school.declared', userId: input.userId, regionCode, schoolId: school.id } as const;
  const intent = before !== school.id ? eventIntent(env, draft) : null;
  const [, stamped] = await runBatch(db, [
    declareStatement(env, input.userId, regionCode, school.id, at),
    stampPrompted(env, input.userId, at),
    (await audited(school.id)).statement,
    ...(intent?.statements ?? []),
  ]);
  if (intent) await publishEvent(env, draft, { intent, ...(onStanding ? { onStanding } : {}) });
  return { declared: { regionCode, schoolId: school.id }, promptedAt: await prompted(stamped) };
}

// ── e-mail verification ──

/**
 * Bind `email` (already proven) to the person: one D1 batch writes the verification, the declared school and the "asked" stamp.
 * Proving the same address again while it is bound is a renewal: it keeps `verified_at` and stamps `last_reverified_at`; a new
 * address starts over. A unique clash on the address (another account got there between the check and the write) is `errEmailTaken`.
 */
async function applyEmailVerification(
  env: Env,
  clientId: string | null,
  userId: string,
  school: SchoolRecord,
  email: string,
  method: 'email' | 'google',
  onStanding?: (raw: StandingRaw) => void,
): Promise<VerificationView> {
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  // The `school.verified` event is written by the batch below, so its times are worked out first: a renewal of the same address keeps
  // the first `verified_at` (read here; the snapshot a product gets with the event is the truth should the two ever differ).
  const [[before], [existing]] = await runBatch(db, [
    declaredSchoolStatement(env, userId, school.regionCode),
    db
      .select({ verified_at: sv.verifiedAt, edu_email: sv.eduEmail, is_active: sv.isActive })
      .from(sv)
      .where(and(eq(sv.userId, userId), eq(sv.regionCode, school.regionCode))),
  ]);
  const renewal = existing?.is_active === 1 && existing.edu_email === email;
  const verifiedDraft = {
    type: 'school.verified',
    userId,
    regionCode: school.regionCode,
    schoolId: school.id,
    method,
    verifiedAt: renewal ? existing.verified_at : at,
    expiresAt: verificationExpiry(at),
  } as const;
  const verifiedIntent = eventIntent(env, verifiedDraft);
  const declaredDraft = { type: 'school.declared', userId, regionCode: school.regionCode, schoolId: school.id } as const;
  const declaredIntent = before?.school_id !== school.id ? eventIntent(env, declaredDraft) : null;
  // In ON CONFLICT DO UPDATE the table name is the existing row, `excluded` the new one (Postgres wants the existing row named).
  const same = sql.raw('school_verifications.is_active = 1 AND school_verifications.edu_email = excluded.edu_email');
  const audited = await auditStatement(env, {
    actorId: userId,
    actorKind: clientId ? 'client' : 'user',
    ...(clientId ? { clientId } : {}),
    action: 'school.verified',
    detail: { regionCode: school.regionCode, schoolId: school.id, method },
  });
  let row: VerificationRow | undefined;
  try {
    [[row]] = await runBatch(db, [
      db
        .insert(schoolVerifications)
        .values({
          id: uuidv7(at),
          userId,
          regionCode: school.regionCode,
          schoolId: school.id,
          eduEmail: email,
          method,
          isManual: 0,
          verifiedAt: at,
          expiresAt: verificationExpiry(at),
          isActive: 1,
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: [sv.userId, sv.regionCode],
          set: {
            schoolId: sql`excluded.school_id`,
            verifiedAt: sql`CASE WHEN ${same} THEN school_verifications.verified_at ELSE excluded.verified_at END`,
            lastReverifiedAt: sql`CASE WHEN ${same} THEN excluded.verified_at ELSE NULL END`,
            eduEmail: sql`excluded.edu_email`,
            method: sql`excluded.method`,
            studentNumber: null,
            isManual: 0,
            expiresAt: sql`excluded.expires_at`,
            isActive: 1,
            revokedAt: null,
            revokedBy: null,
            revokedReason: null,
            updatedAt: sql`excluded.updated_at`,
          },
        })
        .returning(VERIFICATION_COLUMNS),
      declareStatement(env, userId, school.regionCode, school.id, at),
      stampPrompted(env, userId, at),
      audited.statement,
      ...verifiedIntent.statements,
      ...(declaredIntent?.statements ?? []),
    ]);
  } catch (e) {
    if (isUnique(e)) throw new AppError('school.errEmailTaken');
    throw e;
  }
  if (!row) throw new Error('verification row missing after write');
  await publishEvents(
    env,
    [{ draft: verifiedDraft, intent: verifiedIntent }, ...(declaredIntent ? [{ draft: declaredDraft, intent: declaredIntent }] : [])],
    onStanding ? { onStanding } : undefined,
  );
  return toVerification(row);
}

export interface StartInput {
  userId: string;
  eduEmail?: string | undefined;
  regionCode?: string | undefined;
  locale?: string | undefined;
}
export type StartResult =
  | { status: 'sent'; eduEmail: string; schoolId: string }
  | { status: 'verified'; eduEmail: string; schoolId: string; verification: VerificationView };

/**
 * Ask for a campus address to be proven. With no `eduEmail`, the address already bound in `regionCode` is renewed (the caller names
 * no address, so the request cannot be pointed at another). An address that is the account's own CONFIRMED sign-in address is
 * proven already and verifies at once; anything else gets a link mailed to the campus address.
 */
export async function startSchoolEmailVerification(
  env: Env,
  /** The product asking for the person; null: the person, on the account page. */
  clientId: string | null,
  input: StartInput,
  onStanding?: (raw: StandingRaw) => void,
): Promise<StartResult> {
  const user = await requireUser(env, input.userId);
  let email: string;
  let renewRegion: string | undefined;
  if (input.eduEmail !== undefined) {
    email = normalizeEmail(input.eduEmail);
  } else {
    if (!input.regionCode) throw new AppError('common.errValidation', { regionCode: 'required' });
    renewRegion = activeRegion(await regionStatement(env, input.regionCode));
    const bound = await createDb(env.UNIAUTH_DB)
      .select({ edu_email: sv.eduEmail })
      .from(sv)
      .where(and(eq(sv.userId, user.id), eq(sv.regionCode, renewRegion), eq(sv.isActive, 1)))
      .then(firstRow);
    if (!bound?.edu_email) throw new AppError('school.errNoEmailToRenew');
    email = bound.edu_email;
  }
  await keyLimit(env, `schoolmail:${user.id}`);
  const [matched, taken] = await runBatch(createDb(env.UNIAUTH_DB), [
    schoolByEmailStatement(env, email),
    emailTakenStatement(env, email, user.id),
  ]);
  const school = schoolIn(matched);
  if (!school || (renewRegion !== undefined && school.regionCode !== renewRegion)) throw new AppError('school.errNotSupported');
  if (isTaken(taken)) throw new AppError('school.errEmailTaken');

  if (email === user.email && user.email_verified_at !== null) {
    const verification = await applyEmailVerification(env, clientId, user.id, school, email, 'email', onStanding);
    return { status: 'verified', eduEmail: email, schoolId: school.id, verification };
  }

  await mailCap(env, email);
  await windowCap(env, `schoolmail:user:${user.id}`, SCHOOL_MAILS_PER_HOUR, HOUR / 1000);
  await voidTokens(env, 'school_email', user.id); // only the newest link counts
  const { id, token } = await issueToken(env, 'school_email', user.id, { eduEmail: email });
  const lang = resolveMailLang({ locale: input.locale }, user.locale);
  await env.UNIAUTH_MAIL_QUEUE.send({
    type: 'account_link',
    kind: 'schoolEmail',
    to: email,
    name: user.display_name,
    lang,
    // `from` only picks the "back to product" link on the page; it carries no authority (the page allowlists it).
    path: `/account/verify-school-email?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}${clientId ? `&from=${encodeURIComponent(clientId)}` : ''}`,
  });
  await audit(env, {
    actorId: user.id,
    ...actedBy(clientId),
    action: 'school.email_requested',
    detail: { schoolId: school.id },
  });
  return { status: 'sent', eduEmail: email, schoolId: school.id };
}

export type ConfirmResult = {
  status: 'verified' | 'already';
  userId: string;
  regionCode: string;
  schoolId: string;
  expiresAt: number | null;
};

/**
 * The link was followed. Everything is checked again now: a day is long enough for another account to have taken the address or
 * for the school to have been retired. A link that is already spent and whose owner is verified answers `already` (so a mail
 * scanner that opened it first does not leave the person with an error).
 */
export async function confirmSchoolEmail(env: Env, input: { id: string; token: string }): Promise<ConfirmResult> {
  const spent = await consumeToken(env, 'school_email', input.id, input.token);
  if (!spent) {
    const db = createDb(env.UNIAUTH_DB);
    const t = oneTimeTokens;
    const old =
      input.id && input.token.length <= 256
        ? await db
            .select({ user_id: t.userId })
            .from(t)
            .where(
              and(
                eq(t.id, input.id),
                eq(t.tokenHash, await sha256Hex(input.token)),
                eq(t.purpose, 'school_email'),
                sql`${t.consumedAt} IS NOT NULL`,
              ),
            )
            .then(firstRow)
        : undefined;
    const live = old
      ? await db
          .select(VERIFICATION_COLUMNS)
          .from(sv)
          .where(and(eq(sv.userId, old.user_id), liveAt(now())))
          .orderBy(desc(sql`COALESCE(${sv.lastReverifiedAt}, ${sv.verifiedAt})`))
          .limit(1)
          .then(firstRow)
      : undefined;
    if (!old || !live) throw new AppError('auth.errTokenInvalid');
    return { status: 'already', userId: live.user_id, regionCode: live.region_code, schoolId: live.school_id, expiresAt: live.expires_at };
  }
  const user = await findById(env, spent.userId);
  if (!user || user.deleted_at !== null || user.is_active !== 1) throw new AppError('auth.errTokenInvalid');
  const email = normalizeEmail(spent.payload.eduEmail ?? '');
  const school = email ? await matchSchoolByEmail(env, email) : null;
  if (!school) throw new AppError('school.errNotSupported');
  if (await emailTaken(env, email, user.id)) throw new AppError('school.errEmailTaken');
  const v = await applyEmailVerification(env, null, user.id, school, email, 'email');
  return { status: 'verified', userId: user.id, regionCode: v.regionCode, schoolId: v.schoolId, expiresAt: v.expiresAt };
}

/** A campus Google account proves the address: the token's e-mail is verified, on one of the school's Google domains, and (a Workspace account) `hd` is the school's. */
export async function verifySchoolEmailWithGoogle(
  env: Env,
  clientId: string,
  input: { userId: string; credential: string; nonce?: string | undefined; audiences: readonly string[] },
  onStanding?: (raw: StandingRaw) => void,
): Promise<VerificationView> {
  const user = await requireUser(env, input.userId);
  await keyLimit(env, `schoolmail:${user.id}`);
  const v = await verifyCredential('google', input.credential, input.nonce, input.audiences);
  if (!v.email || !v.emailVerified) throw new AppError('auth.errEmailUnverified');
  const school = await matchSchoolByEmail(env, v.email);
  if (!school) throw new AppError('school.errNotSupported');
  const domain = v.email.split('@').pop() ?? '';
  const accepted = [school.emailDomain, ...school.emailDomains, ...(school.studentEmailDomain ? [school.studentEmailDomain] : [])];
  const hd = v.hostedDomain;
  // A personal Google account can carry a non-Gmail address without a hosted domain, so `hd` is required, not optional.
  const hdOk = hd !== null && (domain === hd || (domain.endsWith(`.${hd}`) && accepted.includes(hd)));
  if (!school.googleDomains.includes(domain) || !hdOk) throw new AppError('school.errGoogleDomain');
  const owner = await createDb(env.UNIAUTH_DB)
    .select({ user_id: userIdentities.userId })
    .from(userIdentities)
    .where(and(eq(userIdentities.provider, 'google'), eq(userIdentities.subject, v.sub)))
    .then(firstRow);
  if (owner && owner.user_id !== user.id) throw new AppError('school.errEmailTaken');
  if (await emailTaken(env, v.email, user.id)) throw new AppError('school.errEmailTaken');
  return applyEmailVerification(env, clientId, user.id, school, v.email, 'google', onStanding);
}

export async function unbindSchoolVerification(
  env: Env,
  clientId: string,
  input: { userId: string; regionCode: string },
  onStanding?: (raw: StandingRaw) => void,
): Promise<void> {
  await requireUser(env, input.userId);
  const regionCode = input.regionCode.trim().toUpperCase();
  const at = now();
  const db = createDb(env.UNIAUTH_DB);
  const found = await db
    .select({ school_id: sv.schoolId })
    .from(sv)
    .where(and(eq(sv.userId, input.userId), eq(sv.regionCode, regionCode), eq(sv.isActive, 1)))
    .then(firstRow);
  if (!found) throw new AppError('school.errNotVerified');
  const draft = {
    type: 'school.verification_revoked',
    userId: input.userId,
    regionCode,
    schoolId: found.school_id,
    reason: 'unbound',
  } as const;
  // Written by the same batch, and only if this batch is the one that unbound it.
  const intent = eventIntent(env, draft, {
    when: sql`EXISTS (SELECT 1 FROM school_verifications WHERE user_id = ${input.userId} AND region_code = ${regionCode}
              AND revoked_at = ${at} AND revoked_reason = 'unbound')`,
  });
  const [res] = await runBatch(db, [
    db
      .update(schoolVerifications)
      .set({ isActive: 0, revokedAt: at, revokedBy: null, revokedReason: 'unbound', updatedAt: at })
      .where(and(eq(sv.userId, input.userId), eq(sv.regionCode, regionCode), eq(sv.isActive, 1))),
    ...intent.statements,
  ]);
  if (writtenRows(res) === 0) throw new AppError('school.errNotVerified');
  await audit(env, {
    actorId: input.userId,
    actorKind: 'client',
    clientId,
    action: 'school.unbound',
    detail: { regionCode, schoolId: found.school_id },
  });
  await publishEvent(env, draft, { intent, ...(onStanding ? { onStanding } : {}) });
}

// ── student ID ──

/** Delete a decided or cancelled request's photo. If R2 refuses, the key goes back on the row so the daily job retries. */
export async function deleteRequestImage(env: Env, requestId: string, key: string | null): Promise<void> {
  if (!key) return;
  try {
    await env.UNIAUTH_STUDENT_IDS.delete(key);
  } catch (e) {
    console.error('could not delete a student ID photo; left for the daily job', e instanceof Error ? e.message : 'unknown');
    await createDb(env.UNIAUTH_DB)
      .update(studentIdRequests)
      .set({ imageKey: key })
      .where(eq(studentIdRequests.id, requestId))
      .catch(() => undefined);
  }
}

export interface SubmitInput {
  userId: string;
  schoolId: string;
  studentNumber: string;
  contentType: string;
  image: Uint8Array | ArrayBuffer;
}

/**
 * One call uploads and files the request. Order: the school and the number, then whether this person may file at all (not verified in
 * the region yet, nothing pending), then the daily cap, then the image itself (size and magic bytes must agree with the declared
 * type); only then is anything written. The product checks its own policy (whether the school allows student IDs) before calling.
 */
export async function submitStudentIdVerification(env: Env, clientId: string | null, input: SubmitInput): Promise<StudentIdRequestView> {
  const user = await requireUser(env, input.userId);
  const school = activeSchool(await getSchool(env, input.schoolId));
  const studentNumber = normalizeStudentNumber(input.studentNumber);
  if (!studentNumber) throw new AppError('school.errInvalidStudentNumber');
  if ((await liveVerificationStatement(env, user.id, school.regionCode)).length > 0) throw new AppError('school.errAlreadyVerified');
  const db = createDb(env.UNIAUTH_DB);
  const sir = studentIdRequests;
  const pending = await db
    .select({ x: sql`1` })
    .from(sir)
    .where(and(eq(sir.userId, user.id), eq(sir.regionCode, school.regionCode), eq(sir.status, 'pending')))
    .then(firstRow);
  if (pending) throw new AppError('school.errPending');
  await windowCap(env, `studentid:${user.id}`, STUDENT_ID_SUBMISSIONS_PER_DAY, DAY / 1000);

  const ext = IMAGE_TYPES[input.contentType];
  if (!ext) throw new AppError('school.errImageType');
  const bytes = input.image instanceof Uint8Array ? input.image : new Uint8Array(input.image);
  if (bytes.byteLength === 0) throw new AppError('school.errImageInvalid');
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new AppError('school.errImageTooLarge');
  if (sniffImage(bytes) !== ext) throw new AppError('school.errImageType');

  const at = now();
  const id = uuidv7(at);
  const key = `student-ids/${user.id}/${id}.${ext}`;
  const stored = await env.UNIAUTH_STUDENT_IDS.put(key, bytes, {
    httpMetadata: { contentType: CONTENT_TYPES[ext] },
    customMetadata: { requestId: id },
    onlyIf: new Headers({ 'If-None-Match': '*' }),
  });
  if (stored === null) throw new AppError('common.errConflict');
  try {
    await db.insert(studentIdRequests).values({
      id,
      userId: user.id,
      regionCode: school.regionCode,
      schoolId: school.id,
      studentNumber,
      imageKey: key,
      status: 'pending',
      rejectReason: '',
      createdAt: at,
      updatedAt: at,
    });
  } catch (e) {
    await env.UNIAUTH_STUDENT_IDS.delete(key).catch(() => undefined);
    if (isUnique(e)) throw new AppError('school.errPending');
    throw e;
  }
  await audit(env, {
    actorId: user.id,
    ...actedBy(clientId),
    action: 'school.student_id_submitted',
    targetId: id,
    detail: { regionCode: school.regionCode, schoolId: school.id },
  });
  return {
    id,
    regionCode: school.regionCode,
    schoolId: school.id,
    studentNumber,
    status: 'pending',
    rejectReason: '',
    createdAt: at,
    updatedAt: at,
    reviewedAt: null,
  };
}

export async function cancelStudentIdVerification(
  env: Env,
  clientId: string | null,
  input: { userId: string; regionCode: string },
): Promise<void> {
  await requireUser(env, input.userId);
  const regionCode = input.regionCode.trim().toUpperCase();
  const db = createDb(env.UNIAUTH_DB);
  const sir = studentIdRequests;
  const row = await db
    .select({ id: sir.id, image_key: sir.imageKey })
    .from(sir)
    .where(and(eq(sir.userId, input.userId), eq(sir.regionCode, regionCode), eq(sir.status, 'pending')))
    .then(firstRow);
  if (!row) throw new AppError('school.errNoPending');
  const res = await db
    .update(studentIdRequests)
    .set({ status: 'cancelled', imageKey: null, updatedAt: now() })
    .where(and(eq(sir.id, row.id), eq(sir.status, 'pending')));
  if (writtenRows(res) === 0) throw new AppError('school.errNoPending');
  await deleteRequestImage(env, row.id, row.image_key);
  await audit(env, { actorId: input.userId, ...actedBy(clientId), action: 'school.student_id_cancelled', targetId: row.id });
}

/** After a merge: tell the products what the surviving account's school state is now (they acked before UniAuth moved it). */
export async function republishSchoolState(env: Env, userId: string): Promise<void> {
  const status = await getSchoolStatus(env, userId);
  for (const v of status.verifications) {
    if (!v.live) continue;
    await publishEvent(env, {
      type: 'school.verified',
      userId,
      regionCode: v.regionCode,
      schoolId: v.schoolId,
      method: v.method,
      verifiedAt: v.verifiedAt,
      expiresAt: v.expiresAt,
    });
  }
  for (const d of status.declared) {
    await publishEvent(env, { type: 'school.declared', userId, regionCode: d.regionCode, schoolId: d.schoolId });
  }
}
