/**
 * School verification (docs/06-school-verification.md): the declared school, the campus e-mail / Google verification and the
 * student-ID request a person makes. Rules are carried over from UniBooks (services/accounts/edu.ts, routes/accounts.ts); what is a
 * product's own trust policy (which schools require verification, which allow a student ID) stays out of here.
 * Review, housekeeping and cleanup of this data: services/school-review.ts.
 */
import type { Env } from '../env';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { CONTENT_TYPES, IMAGE_TYPES, MAX_IMAGE_BYTES, sniffImage } from '../lib/image';
import { DAY, HOUR, now } from '../lib/time';
import { normalizeEmail } from '../lib/validate';
import { resolveMailLang } from '../mail/locales';
import type { MailLang } from '../mail/types';
import { audit } from './audit';
import { publishEvent, type SchoolMethod } from './events';
import { verifyCredential } from './idsignin';
import { keyLimit, mailCap, windowCap } from './limits';
import { getSchool, matchSchoolByEmail, toPublicSchool, type PublicSchool, type SchoolRecord } from './schools';
import { consumeToken, issueToken, voidTokens } from './tokens';
import { findById, type UserRow } from './users';
import { chunk } from '../lib/validate';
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

const isUnique = (e: unknown) => e instanceof Error && /UNIQUE constraint failed/i.test(e.message);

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
const VERIFICATION_COLUMNS =
  'id, user_id, region_code, school_id, edu_email, method, student_number, verified_at, last_reverified_at, expires_at, is_active';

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
async function requireUser(env: Env, userId: string): Promise<UserRow> {
  const user = await findById(env, userId);
  if (!user || user.deleted_at !== null) throw new AppError('common.errNotFound');
  if (user.is_active !== 1) throw new AppError('auth.errAccountDisabled');
  return user;
}

async function requireRegion(env: Env, code: string): Promise<string> {
  const region = code.trim().toUpperCase();
  const row = await env.UNIAUTH_DB.prepare('SELECT is_active FROM regions WHERE code = ?').bind(region).first<{ is_active: number }>();
  if (!row || row.is_active !== 1) throw new AppError('common.errValidation', { regionCode: 'unknown_region' });
  return region;
}

async function requireActiveSchool(env: Env, id: string, regionCode?: string): Promise<SchoolRecord> {
  const school = await getSchool(env, id);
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
  const row = await env.UNIAUTH_DB.prepare(
    `SELECT 1 AS hit FROM users WHERE email = ?1 AND id != ?2 AND deleted_at IS NULL
     UNION ALL
     SELECT 1 FROM school_verifications WHERE edu_email = ?1 AND user_id != ?2
     LIMIT 1`,
  )
    .bind(email, exceptUserId)
    .first();
  return row !== null;
}

const stampPrompted = (env: Env, userId: string, at: number) =>
  env.UNIAUTH_DB.prepare('UPDATE users SET school_prompted_at = COALESCE(school_prompted_at, ?) WHERE id = ?').bind(at, userId);

async function liveVerificationOf(env: Env, userId: string, regionCode: string): Promise<VerificationRow | null> {
  return env.UNIAUTH_DB.prepare(
    `SELECT ${VERIFICATION_COLUMNS} FROM school_verifications WHERE user_id = ? AND region_code = ? AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?)`,
  )
    .bind(userId, regionCode, now())
    .first<VerificationRow>();
}

// ── reading ──

export async function getSchoolStatus(env: Env, userId: string, regionCode?: string): Promise<SchoolStatus> {
  const region = regionCode?.trim().toUpperCase();
  const where = region ? 'user_id = ?1 AND region_code = ?2' : 'user_id = ?1';
  const bind = region ? [userId, region] : [userId];
  const at = now();
  // One batch (one round trip): the account row (existence and `school_prompted_at` in a single read) and the three lists.
  const [account, declared, verifications, requests] = await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare('SELECT deleted_at, school_prompted_at FROM users WHERE id = ?').bind(userId),
    env.UNIAUTH_DB.prepare(`SELECT region_code, school_id, updated_at FROM user_schools WHERE ${where} ORDER BY region_code`).bind(...bind),
    env.UNIAUTH_DB.prepare(`SELECT ${VERIFICATION_COLUMNS} FROM school_verifications WHERE ${where} ORDER BY region_code`).bind(...bind),
    env.UNIAUTH_DB.prepare(`SELECT * FROM student_id_requests WHERE ${where} ORDER BY created_at DESC, id DESC`).bind(...bind),
  ]);
  const prompted = (account?.results as { deleted_at: number | null; school_prompted_at: number | null }[])[0];
  if (!prompted || prompted.deleted_at !== null) throw new AppError('common.errNotFound');
  const declaredRows = (declared?.results ?? []) as { region_code: string; school_id: string; updated_at: number }[];
  const verificationRows = (verifications?.results ?? []) as VerificationRow[];
  const requestRows = (requests?.results ?? []) as RequestRow[];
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
  const status = await getSchoolStatus(env, userId);
  const ids = new Set([
    ...status.declared.map((d) => d.schoolId),
    ...status.verifications.map((v) => v.schoolId),
    ...status.studentIdRequests.map((r) => r.schoolId),
  ]);
  const schools: Record<string, PublicSchool> = {};
  for (const id of ids) {
    const s = await getSchool(env, id);
    if (s) schools[id] = toPublicSchool(s);
  }
  return { ...status, schools };
}

export interface SchoolBrief {
  declared: { regionCode: string; schoolId: string }[];
  /** Live verifications only. */
  verifications: { regionCode: string; schoolId: string; method: SchoolMethod; expiresAt: number | null }[];
}

/** Bulk read for other people's badges: live verifications and declared schools, no e-mail addresses, no student numbers. */
export async function getSchoolStatuses(env: Env, userIds: string[], regionCode?: string): Promise<Record<string, SchoolBrief>> {
  const out: Record<string, SchoolBrief> = {};
  const region = regionCode?.trim().toUpperCase();
  const brief = (id: string) => (out[id] ??= { declared: [], verifications: [] });
  const at = now();
  for (const ids of chunk([...new Set(userIds)], 90)) {
    const marks = ids.map(() => '?').join(',');
    const regionSql = region ? ' AND region_code = ?' : '';
    const extra = region ? [region] : [];
    const [declared, verified] = await Promise.all([
      env.UNIAUTH_DB.prepare(`SELECT user_id, region_code, school_id FROM user_schools WHERE user_id IN (${marks})${regionSql}`)
        .bind(...ids, ...extra)
        .all<{ user_id: string; region_code: string; school_id: string }>(),
      env.UNIAUTH_DB.prepare(
        `SELECT user_id, region_code, school_id, method, expires_at FROM school_verifications
         WHERE user_id IN (${marks})${regionSql} AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?)`,
      )
        .bind(...ids, ...extra, at)
        .all<{ user_id: string; region_code: string; school_id: string; method: SchoolMethod; expires_at: number | null }>(),
    ]);
    for (const d of declared.results) brief(d.user_id).declared.push({ regionCode: d.region_code, schoolId: d.school_id });
    for (const v of verified.results) {
      brief(v.user_id).verifications.push({ regionCode: v.region_code, schoolId: v.school_id, method: v.method, expiresAt: v.expires_at });
    }
  }
  return out;
}

// ── declared school ──

export async function declareSchool(
  env: Env,
  clientId: string,
  input: { userId: string; regionCode: string; schoolId: string | null; skip?: boolean | undefined },
): Promise<{ declared: { regionCode: string; schoolId: string } | null; promptedAt: number | null }> {
  await requireUser(env, input.userId);
  const regionCode = await requireRegion(env, input.regionCode);
  const at = now();
  const prompted = async () =>
    (
      await env.UNIAUTH_DB.prepare('SELECT school_prompted_at FROM users WHERE id = ?')
        .bind(input.userId)
        .first<{ school_prompted_at: number | null }>()
    )?.school_prompted_at ?? null;
  const current = async () =>
    env.UNIAUTH_DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ? AND region_code = ?')
      .bind(input.userId, regionCode)
      .first<{ school_id: string }>();

  if (input.skip === true) {
    await stampPrompted(env, input.userId, at).run();
    const cur = await current();
    return { declared: cur ? { regionCode, schoolId: cur.school_id } : null, promptedAt: await prompted() };
  }

  const live = await liveVerificationOf(env, input.userId, regionCode);
  const before = (await current())?.school_id ?? null;
  if (input.schoolId === null) {
    if (live) throw new AppError('school.errLockedByVerification');
    await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare('DELETE FROM user_schools WHERE user_id = ? AND region_code = ?').bind(input.userId, regionCode),
      stampPrompted(env, input.userId, at),
    ]);
    if (before !== null) await publishEvent(env, { type: 'school.declared', userId: input.userId, regionCode, schoolId: null });
    await audit(env, {
      actorId: input.userId,
      actorKind: 'client',
      clientId,
      action: 'school.declared',
      detail: { regionCode, schoolId: null },
    });
    return { declared: null, promptedAt: await prompted() };
  }

  const school = await requireActiveSchool(env, input.schoolId, regionCode);
  if (live && live.school_id !== school.id) throw new AppError('school.errLockedByVerification');
  await env.UNIAUTH_DB.batch([
    env.UNIAUTH_DB.prepare(
      `INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, region_code) DO UPDATE SET school_id = excluded.school_id, updated_at = excluded.updated_at`,
    ).bind(input.userId, regionCode, school.id, at, at),
    stampPrompted(env, input.userId, at),
  ]);
  if (before !== school.id) {
    await publishEvent(env, { type: 'school.declared', userId: input.userId, regionCode, schoolId: school.id });
  }
  await audit(env, {
    actorId: input.userId,
    actorKind: 'client',
    clientId,
    action: 'school.declared',
    detail: { regionCode, schoolId: school.id },
  });
  return { declared: { regionCode, schoolId: school.id }, promptedAt: await prompted() };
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
): Promise<VerificationView> {
  const at = now();
  const before = await env.UNIAUTH_DB.prepare('SELECT school_id FROM user_schools WHERE user_id = ? AND region_code = ?')
    .bind(userId, school.regionCode)
    .first<{ school_id: string }>();
  const same = 'is_active = 1 AND edu_email = excluded.edu_email';
  try {
    await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare(
        `INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, is_manual, verified_at, expires_at, is_active, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, 1, ?7, ?7)
         ON CONFLICT (user_id, region_code) DO UPDATE SET
           school_id = excluded.school_id,
           verified_at = CASE WHEN ${same} THEN verified_at ELSE excluded.verified_at END,
           last_reverified_at = CASE WHEN ${same} THEN excluded.verified_at ELSE NULL END,
           edu_email = excluded.edu_email, method = excluded.method, student_number = NULL, is_manual = 0,
           expires_at = excluded.expires_at, is_active = 1, revoked_at = NULL, revoked_by = NULL, revoked_reason = NULL,
           updated_at = excluded.updated_at`,
      ).bind(uuidv7(at), userId, school.regionCode, school.id, email, method, at, verificationExpiry(at)),
      env.UNIAUTH_DB.prepare(
        `INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, region_code) DO UPDATE SET school_id = excluded.school_id, updated_at = excluded.updated_at`,
      ).bind(userId, school.regionCode, school.id, at, at),
      stampPrompted(env, userId, at),
    ]);
  } catch (e) {
    if (isUnique(e)) throw new AppError('school.errEmailTaken');
    throw e;
  }
  const row = await env.UNIAUTH_DB.prepare(`SELECT ${VERIFICATION_COLUMNS} FROM school_verifications WHERE user_id = ? AND region_code = ?`)
    .bind(userId, school.regionCode)
    .first<VerificationRow>();
  if (!row) throw new Error('verification row missing after write');
  await audit(env, {
    actorId: userId,
    actorKind: clientId ? 'client' : 'user',
    ...(clientId ? { clientId } : {}),
    action: 'school.verified',
    detail: { regionCode: school.regionCode, schoolId: school.id, method },
  });
  await publishEvent(env, {
    type: 'school.verified',
    userId,
    regionCode: school.regionCode,
    schoolId: school.id,
    method,
    verifiedAt: row.verified_at,
    expiresAt: row.expires_at,
  });
  if (before?.school_id !== school.id) {
    await publishEvent(env, { type: 'school.declared', userId, regionCode: school.regionCode, schoolId: school.id });
  }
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
export async function startSchoolEmailVerification(env: Env, clientId: string, input: StartInput): Promise<StartResult> {
  const user = await requireUser(env, input.userId);
  let email: string;
  let renewRegion: string | undefined;
  if (input.eduEmail !== undefined) {
    email = normalizeEmail(input.eduEmail);
  } else {
    if (!input.regionCode) throw new AppError('common.errValidation', { regionCode: 'required' });
    renewRegion = await requireRegion(env, input.regionCode);
    const bound = await env.UNIAUTH_DB.prepare(
      'SELECT edu_email FROM school_verifications WHERE user_id = ? AND region_code = ? AND is_active = 1',
    )
      .bind(user.id, renewRegion)
      .first<{ edu_email: string | null }>();
    if (!bound?.edu_email) throw new AppError('school.errNoEmailToRenew');
    email = bound.edu_email;
  }
  await keyLimit(env, `schoolmail:${user.id}`);
  const school = await matchSchoolByEmail(env, email);
  if (!school || (renewRegion !== undefined && school.regionCode !== renewRegion)) throw new AppError('school.errNotSupported');
  if (await emailTaken(env, email, user.id)) throw new AppError('school.errEmailTaken');

  if (email === user.email && user.email_verified_at !== null) {
    const verification = await applyEmailVerification(env, clientId, user.id, school, email, 'email');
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
    path: `/account/verify-school-email?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}&from=${encodeURIComponent(clientId)}`,
  });
  await audit(env, {
    actorId: user.id,
    actorKind: 'client',
    clientId,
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
    const old =
      input.id && input.token.length <= 256
        ? await env.UNIAUTH_DB.prepare(
            "SELECT user_id FROM one_time_tokens WHERE id = ? AND token_hash = ? AND purpose = 'school_email' AND consumed_at IS NOT NULL",
          )
            .bind(input.id, await sha256Hex(input.token))
            .first<{ user_id: string }>()
        : null;
    const live = old
      ? await env.UNIAUTH_DB.prepare(
          `SELECT ${VERIFICATION_COLUMNS} FROM school_verifications WHERE user_id = ? AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY COALESCE(last_reverified_at, verified_at) DESC LIMIT 1`,
        )
          .bind(old.user_id, now())
          .first<VerificationRow>()
      : null;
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
  const owner = await env.UNIAUTH_DB.prepare("SELECT user_id FROM user_identities WHERE provider = 'google' AND subject = ?")
    .bind(v.sub)
    .first<{ user_id: string }>();
  if (owner && owner.user_id !== user.id) throw new AppError('school.errEmailTaken');
  if (await emailTaken(env, v.email, user.id)) throw new AppError('school.errEmailTaken');
  return applyEmailVerification(env, clientId, user.id, school, v.email, 'google');
}

export async function unbindSchoolVerification(env: Env, clientId: string, input: { userId: string; regionCode: string }): Promise<void> {
  await requireUser(env, input.userId);
  const regionCode = input.regionCode.trim().toUpperCase();
  const at = now();
  const row = await env.UNIAUTH_DB.prepare(
    `UPDATE school_verifications SET is_active = 0, revoked_at = ?, revoked_by = NULL, revoked_reason = 'unbound', updated_at = ?
     WHERE user_id = ? AND region_code = ? AND is_active = 1 RETURNING school_id`,
  )
    .bind(at, at, input.userId, regionCode)
    .first<{ school_id: string }>();
  if (!row) throw new AppError('school.errNotVerified');
  await audit(env, {
    actorId: input.userId,
    actorKind: 'client',
    clientId,
    action: 'school.unbound',
    detail: { regionCode, schoolId: row.school_id },
  });
  await publishEvent(env, {
    type: 'school.verification_revoked',
    userId: input.userId,
    regionCode,
    schoolId: row.school_id,
    reason: 'unbound',
  });
}

// ── student ID ──

/** Delete a decided or cancelled request's photo. If R2 refuses, the key goes back on the row so the daily job retries. */
export async function deleteRequestImage(env: Env, requestId: string, key: string | null): Promise<void> {
  if (!key) return;
  try {
    await env.UNIAUTH_STUDENT_IDS.delete(key);
  } catch (e) {
    console.error('could not delete a student ID photo; left for the daily job', e instanceof Error ? e.message : 'unknown');
    await env.UNIAUTH_DB.prepare('UPDATE student_id_requests SET image_key = ? WHERE id = ?')
      .bind(key, requestId)
      .run()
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
export async function submitStudentIdVerification(env: Env, clientId: string, input: SubmitInput): Promise<StudentIdRequestView> {
  const user = await requireUser(env, input.userId);
  const school = await requireActiveSchool(env, input.schoolId);
  const studentNumber = normalizeStudentNumber(input.studentNumber);
  if (!studentNumber) throw new AppError('school.errInvalidStudentNumber');
  if (await liveVerificationOf(env, user.id, school.regionCode)) throw new AppError('school.errAlreadyVerified');
  const pending = () =>
    env.UNIAUTH_DB.prepare("SELECT 1 AS x FROM student_id_requests WHERE user_id = ? AND region_code = ? AND status = 'pending'")
      .bind(user.id, school.regionCode)
      .first();
  if (await pending()) throw new AppError('school.errPending');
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
    await env.UNIAUTH_DB.prepare(
      `INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, image_key, status, reject_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', '', ?, ?)`,
    )
      .bind(id, user.id, school.regionCode, school.id, studentNumber, key, at, at)
      .run();
  } catch (e) {
    await env.UNIAUTH_STUDENT_IDS.delete(key).catch(() => undefined);
    if (isUnique(e)) throw new AppError('school.errPending');
    throw e;
  }
  await audit(env, {
    actorId: user.id,
    actorKind: 'client',
    clientId,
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
  clientId: string,
  input: { userId: string; regionCode: string },
): Promise<void> {
  await requireUser(env, input.userId);
  const regionCode = input.regionCode.trim().toUpperCase();
  const row = await env.UNIAUTH_DB.prepare(
    "SELECT id, image_key FROM student_id_requests WHERE user_id = ? AND region_code = ? AND status = 'pending'",
  )
    .bind(input.userId, regionCode)
    .first<{ id: string; image_key: string | null }>();
  if (!row) throw new AppError('school.errNoPending');
  const res = await env.UNIAUTH_DB.prepare(
    "UPDATE student_id_requests SET status = 'cancelled', image_key = NULL, updated_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(now(), row.id)
    .run();
  if (res.meta.changes === 0) throw new AppError('school.errNoPending');
  await deleteRequestImage(env, row.id, row.image_key);
  await audit(env, { actorId: input.userId, actorKind: 'client', clientId, action: 'school.student_id_cancelled', targetId: row.id });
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
