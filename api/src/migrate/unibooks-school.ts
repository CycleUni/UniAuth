/**
 * UniBooks → UniAuth school data import (docs/06-school-verification.md §10, docs/03-unibooks-migration.md). Pure: exports of
 * UniBooks `region_verifications`, `student_id_verifications` and `user_schools` (plus `schools` for the integer-id mapping and
 * `users` for deletion and `school_prompted_at`) in, SQL for UniAuth's database out, together with a conflict report and the list of
 * photos to copy. It never guesses: a row that breaks a rule is reported and left out.
 *   - school: UniBooks integer id → region_code + code → UniAuth id `TW-NTU` (must exist in the UniAuth registry);
 *   - ids: verifications `ub-rv-<id>` (deterministic), student-ID requests keep their UUID; every insert is ON CONFLICT DO NOTHING, so a re-run is safe;
 *   - rows of deleted or unknown users are dropped (their data goes with the account, docs/06 §5);
 *   - photos: only PENDING requests have one in UniBooks (decided ones were deleted), copied to `student-ids/<user>/<id>.<ext>`.
 * Apply AFTER the users import (docs/03): the rows reference users, regions and schools.
 */

/** Same rule as services/school-verification.ts `normalizeStudentNumber` (copied: this file must run under plain Node, test/migrate-school.test.ts checks they agree). */
export function normalizeStudentNumber(value: string): string | null {
  const n = value.trim().toUpperCase();
  return /^[A-Z0-9-]{4,20}$/.test(n) ? n : null;
}

export interface UbSchool {
  id: number;
  region_code: string;
  code: string;
}
export interface UbUser {
  id: string;
  deleted_at?: string | null;
  school_prompted_at?: string | null;
}
export interface UbRegionVerification {
  id: number;
  user_id: string;
  region_code: string;
  school_id: number | null;
  edu_email?: string | null;
  method?: string | null;
  student_number?: string | null;
  is_manual_verification?: number | null;
  verified_at: string;
  last_reverified_at?: string | null;
  expires_at?: string | null;
  expiry_reminded_for?: string | null;
  is_active?: number | null;
  created_at?: string | null;
}
export interface UbStudentId {
  id: string;
  user_id: string;
  region_code: string;
  school_id: number;
  student_number: string;
  image_key?: string | null;
  status: string;
  reject_reason?: string | null;
  reviewed_by_id?: string | null;
  reviewed_at?: string | null;
  created_at: string;
  updated_at?: string | null;
}
export interface UbUserSchool {
  user_id: string;
  region_code: string;
  school_id: number;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface SchoolImportInput {
  /** UniBooks `schools` (id, region_code, code). */
  schools: UbSchool[];
  /** UniAuth `SELECT id FROM schools`. */
  authSchoolIds: string[];
  users: UbUser[];
  regionVerifications: UbRegionVerification[];
  studentIdVerifications: UbStudentId[];
  userSchools: UbUserSchool[];
}

export interface PhotoCopy {
  requestId: string;
  userId: string;
  /** The key in UniBooks' private bucket. */
  from: string;
  /** The key in UniAuth's bucket (also written into `student_id_requests.image_key`). */
  to: string;
}
export interface Conflict {
  table: 'region_verifications' | 'student_id_verifications' | 'user_schools';
  id: string;
  reason: string;
}
export interface SchoolImportPlan {
  statements: string[];
  counts: { userSchools: number; verifications: number; studentIdRequests: number; pendingPhotos: number; promptedUsers: number };
  /** Rows that need a human decision; the exit code of the script is non-zero when there are any. */
  conflicts: Conflict[];
  /** Rows left out on purpose (deleted or unknown user): expected, not a problem. */
  skipped: { table: Conflict['table']; id: string; reason: 'user_deleted' | 'user_unknown' }[];
  photos: PhotoCopy[];
  /** Rows where a rule was applied for the migrator (e.g. a missing `method` derived); listed so they can be eyeballed. */
  notes: string[];
}

const q = (v: string | number | null): string =>
  v === null ? 'NULL' : typeof v === 'number' ? String(Math.trunc(v)) : `'${v.replace(/'/g, "''")}'`;
const ms = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};
const METHODS = ['email', 'google', 'staff', 'student_id'];
const STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];

export function buildSchoolImport(input: SchoolImportInput): SchoolImportPlan {
  const plan: SchoolImportPlan = {
    statements: [],
    counts: { userSchools: 0, verifications: 0, studentIdRequests: 0, pendingPhotos: 0, promptedUsers: 0 },
    conflicts: [],
    skipped: [],
    photos: [],
    notes: [],
  };
  const auth = new Set(input.authSchoolIds);
  const schoolOf = new Map<number, { id: string; region: string }>();
  for (const s of input.schools)
    schoolOf.set(s.id, {
      id: `${s.region_code.trim().toUpperCase()}-${s.code.trim().toUpperCase()}`,
      region: s.region_code.trim().toUpperCase(),
    });
  const users = new Map(input.users.map((u) => [u.id, u]));

  const conflict = (table: Conflict['table'], id: string, reason: string) => plan.conflicts.push({ table, id, reason });

  /** The user and school of a row, or null after recording why the row is left out. */
  const resolve = (table: Conflict['table'], id: string, userId: string, region: string, schoolIntId: number | null) => {
    const u = users.get(userId);
    if (!u) {
      plan.skipped.push({ table, id, reason: 'user_unknown' });
      return null;
    }
    if (u.deleted_at) {
      plan.skipped.push({ table, id, reason: 'user_deleted' });
      return null;
    }
    const regionCode = region.trim().toUpperCase();
    const school = schoolIntId === null ? undefined : schoolOf.get(schoolIntId);
    const bad = !school
      ? `unknown UniBooks school id ${String(schoolIntId)}`
      : !auth.has(school.id)
        ? `school ${school.id} is not in the UniAuth registry`
        : school.region !== regionCode
          ? `row region ${regionCode} differs from school ${school.id}`
          : null;
    if (bad !== null || !school) {
      conflict(table, id, bad ?? 'unknown school');
      return null;
    }
    return { userId, regionCode, schoolId: school.id };
  };

  // ── user_schools ──
  for (const r of input.userSchools) {
    const id = `${r.user_id}/${r.region_code}`;
    const x = resolve('user_schools', id, r.user_id, r.region_code, r.school_id);
    if (!x) continue;
    const created = ms(r.created_at) ?? Date.now();
    plan.statements.push(
      `INSERT INTO user_schools (user_id, region_code, school_id, created_at, updated_at) VALUES (${q(x.userId)}, ${q(x.regionCode)}, ${q(x.schoolId)}, ${created}, ${ms(r.updated_at) ?? created}) ON CONFLICT DO NOTHING;`,
    );
    plan.counts.userSchools++;
  }

  // ── region_verifications ──
  const emails = new Map<string, string>();
  const perRegion = new Set<string>();
  for (const r of [...input.regionVerifications].sort((a, b) => a.id - b.id)) {
    const id = `ub-rv-${r.id}`;
    const x = resolve('region_verifications', id, r.user_id, r.region_code, r.school_id);
    if (!x) continue;
    const slot = `${x.userId}/${x.regionCode}`;
    if (perRegion.has(slot)) {
      conflict('region_verifications', id, `second verification for ${slot}`);
      continue;
    }
    const email = r.edu_email ? r.edu_email.trim().toLowerCase() : null;
    if (email && emails.has(email)) {
      conflict('region_verifications', id, `edu_email also used by ${emails.get(email)}`);
      continue;
    }
    const verified = ms(r.verified_at);
    if (verified === null) {
      conflict('region_verifications', id, 'verified_at missing or not a date');
      continue;
    }
    let method = r.method ?? null;
    if (method !== null && !METHODS.includes(method)) {
      conflict('region_verifications', id, `unknown method ${method}`);
      continue;
    }
    if (method === null) {
      method = email ? 'email' : r.student_number ? 'student_id' : 'staff';
      plan.notes.push(`${id}: method missing, derived as ${method}`);
    }
    const number = method === 'student_id' && r.student_number ? normalizeStudentNumber(r.student_number) : null;
    if (method === 'student_id' && r.student_number && !number) {
      conflict('region_verifications', id, `student number ${JSON.stringify(r.student_number)} is not valid`);
      continue;
    }
    perRegion.add(slot);
    if (email) emails.set(email, id);
    const active = r.is_active === 0 ? 0 : 1;
    const created = ms(r.created_at) ?? verified;
    const expires = r.expires_at ? ms(r.expires_at) : null;
    if (r.expires_at && expires === null) {
      conflict('region_verifications', id, 'expires_at is not a date');
      continue;
    }
    plan.statements.push(
      `INSERT INTO school_verifications (id, user_id, region_code, school_id, edu_email, method, student_number, is_manual, verified_at, last_reverified_at, expires_at, expiry_reminded_for, is_active, revoked_reason, created_at, updated_at) VALUES (${q(id)}, ${q(x.userId)}, ${q(x.regionCode)}, ${q(x.schoolId)}, ${q(email)}, ${q(method)}, ${q(number)}, ${r.is_manual_verification === 1 ? 1 : 0}, ${verified}, ${q(ms(r.last_reverified_at))}, ${q(expires)}, ${q(ms(r.expiry_reminded_for))}, ${active}, ${active ? 'NULL' : "'migrated: unbound or revoked in UniBooks'"}, ${created}, ${created}) ON CONFLICT DO NOTHING;`,
    );
    plan.counts.verifications++;
  }

  // ── student_id_verifications ──
  const pending = new Set<string>();
  const approved = new Map<string, string>();
  for (const r of [...input.studentIdVerifications].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const x = resolve('student_id_verifications', r.id, r.user_id, r.region_code, r.school_id);
    if (!x) continue;
    if (!STATUSES.includes(r.status)) {
      conflict('student_id_verifications', r.id, `unknown status ${r.status}`);
      continue;
    }
    const number = normalizeStudentNumber(r.student_number);
    if (!number) {
      conflict('student_id_verifications', r.id, `student number ${JSON.stringify(r.student_number)} is not valid`);
      continue;
    }
    const created = ms(r.created_at);
    if (created === null) {
      conflict('student_id_verifications', r.id, 'created_at missing or not a date');
      continue;
    }
    if (r.status === 'pending') {
      const slot = `${x.userId}/${x.regionCode}`;
      if (pending.has(slot)) {
        conflict('student_id_verifications', r.id, `second pending request for ${slot}`);
        continue;
      }
      pending.add(slot);
    }
    if (r.status === 'approved') {
      const slot = `${x.schoolId}/${number}`;
      if (approved.has(slot)) {
        conflict('student_id_verifications', r.id, `student number approved twice at ${x.schoolId} (also ${approved.get(slot)})`);
        continue;
      }
      approved.set(slot, r.id);
    }
    let imageKey: string | null = null;
    if (r.status === 'pending') {
      if (r.image_key) {
        const ext = /\.([a-z0-9]{2,5})$/i.exec(r.image_key)?.[1]?.toLowerCase() ?? 'jpg';
        imageKey = `student-ids/${x.userId}/${r.id}.${ext}`;
        plan.photos.push({ requestId: r.id, userId: x.userId, from: r.image_key, to: imageKey });
        plan.counts.pendingPhotos++;
      } else {
        plan.notes.push(`${r.id}: pending without a photo (the reviewer will see no image)`);
      }
    }
    plan.statements.push(
      `INSERT INTO student_id_requests (id, user_id, region_code, school_id, student_number, image_key, status, reject_reason, reviewed_by, reviewed_at, created_at, updated_at) VALUES (${q(r.id)}, ${q(x.userId)}, ${q(x.regionCode)}, ${q(x.schoolId)}, ${q(number)}, ${q(imageKey)}, ${q(r.status)}, ${q(r.reject_reason ?? '')}, ${q(r.reviewed_by_id ?? null)}, ${q(ms(r.reviewed_at))}, ${created}, ${ms(r.updated_at) ?? created}) ON CONFLICT DO NOTHING;`,
    );
    plan.counts.studentIdRequests++;
  }

  // ── school_prompted_at ──
  for (const u of input.users) {
    const at = ms(u.school_prompted_at);
    if (u.deleted_at || at === null) continue;
    plan.statements.push(`UPDATE users SET school_prompted_at = ${at} WHERE id = ${q(u.id)} AND school_prompted_at IS NULL;`);
    plan.counts.promptedUsers++;
  }
  return plan;
}
