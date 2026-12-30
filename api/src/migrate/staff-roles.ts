/**
 * UniBooks and UniCou admins → UniAuth staff roles (docs/07-admin-roles.md §9). Pure: exports of each product's admin accounts
 * (plus UniBooks' `staff_managed_regions`) and UniAuth's users / regions / schools / staff_roles in, SQL for UniAuth's database out,
 * together with a report. It never guesses and never escalates:
 *   - UniBooks `admin` → `unibooks_admin` (+ `student_id_reviewer` everywhere: they review student IDs today). NOT `platform_admin`.
 *   - UniBooks `staff` → per managed region `unibooks_staff(region)` + `student_id_reviewer(region)`.
 *   - UniCou `admin`+`platform`/`super` → `unicou_admin`. NOT `platform_admin`. `admin`+`school` → `school_owner(school)`, unless the
 *     person holds a school role there already (kept as it is). The export gives UniAuth's school id, not UniCou's.
 *   - Existing `unicou_school_admin` grants become `school_owner` (only removed when the person holds a school role there).
 *   - `platform_admin` is only ever listed under `platformAdminCandidates` for a person to decide (users.is_platform_admin is untouched).
 * A person is found by id AND e-mail; an id that matches with another e-mail, an e-mail used by two accounts, an unknown region or
 * school, or a school admin without a school is a conflict, not a guess. Banned / inactive / deleted accounts get nothing (noted).
 * Every insert is ON CONFLICT DO NOTHING with a deterministic id, so a re-run is safe.
 */
export interface ProductAdminUser {
  id: string;
  email: string;
  role: string;
  is_active?: number | null;
  /** UniCou only: UniBooks dropped users.is_banned (its bans are UniAuth sanctions, see below), so its export does not select it. */
  is_banned?: number | null;
  deleted_at?: string | null;
}
export interface UniCouAdminUser extends ProductAdminUser {
  admin_scope?: string | null;
  /** UniAuth's id of the person's school (`schools.uniauth_id`); null when there is no school or it is not linked. */
  school_id?: string | null;
  /** The school here, to name one that is not linked. */
  unicou_school_id?: string | null;
  school_name?: string | null;
}
export interface UniAuthStaffRef {
  user_id: string;
  role: string;
  scope_type: string;
  scope_value: string;
}
export interface UniAuthUserRef {
  id: string;
  email: string;
  is_active?: number | null;
  deleted_at?: number | string | null;
}

export interface StaffImportInput {
  uniauthUsers: UniAuthUserRef[];
  uniauthRegions: string[];
  uniauthSchoolIds: string[];
  /** The grants UniAuth holds already; without them existing roles are not looked at. */
  uniauthStaff?: UniAuthStaffRef[];
  unibooks?: { users: ProductAdminUser[]; managedRegions: { user_id: string; region_code: string }[] };
  unicou?: { users: UniCouAdminUser[] };
  now?: number;
}

export interface StaffConflict {
  product: 'unibooks' | 'unicou';
  userId: string;
  reason: string;
}
export interface StaffImportPlan {
  statements: string[];
  counts: { grants: number; people: number; removed: number };
  conflicts: StaffConflict[];
  /** Admins who hold a product admin role and may be UniAuth platform admins: a human decides (grant via the admin API or SQL). */
  platformAdminCandidates: { product: 'unibooks' | 'unicou'; userId: string; email: string }[];
  notes: string[];
}

const SCHOOL_ROLES = ['school_owner', 'school_it', 'school_academic'];

const q = (v: string): string => `'${v.replace(/'/g, "''")}'`;
const key = (s: string) => s.trim().toLowerCase();

export function buildStaffImport(input: StaffImportInput): StaffImportPlan {
  const at = input.now ?? Date.now();
  const plan: StaffImportPlan = {
    statements: [],
    counts: { grants: 0, people: 0, removed: 0 },
    conflicts: [],
    platformAdminCandidates: [],
    notes: [],
  };
  const regions = new Set(input.uniauthRegions.map((r) => r.toUpperCase()));
  const schools = new Set(input.uniauthSchoolIds);
  const byId = new Map(input.uniauthUsers.map((u) => [u.id, u]));
  const emailCount = new Map<string, number>();
  for (const u of input.uniauthUsers) if (!u.deleted_at) emailCount.set(key(u.email), (emailCount.get(key(u.email)) ?? 0) + 1);
  const byEmail = new Map(input.uniauthUsers.filter((u) => !u.deleted_at).map((u) => [key(u.email), u]));
  const seen = new Set<string>();
  const people = new Set<string>();

  const grant = (userId: string, role: string, scopeType: 'global' | 'region' | 'school', scopeValue: string) => {
    const id = `mig-${role}-${scopeType}-${scopeValue}-${userId}`;
    if (seen.has(id)) return;
    seen.add(id);
    people.add(userId);
    plan.counts.grants++;
    plan.statements.push(
      `INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, granted_by, created_at) VALUES (${q(id)}, ${q(userId)}, ${q(role)}, ${q(scopeType)}, ${q(scopeValue)}, 'migration', ${Math.trunc(at)}) ON CONFLICT DO NOTHING;`,
    );
  };

  /** `<userId> <schoolId>` → the school role held there already. */
  const held = new Map<string, string>();
  /** Pairs whose old `unicou_school_admin` grant is already in the notes. */
  const replaced = new Set<string>();
  if (!input.uniauthStaff) plan.notes.push('uniauth-staff.json not given: existing roles were not looked at');
  else {
    const atSchools = input.uniauthStaff.filter((r) => r.scope_type === 'school');
    for (const r of atSchools) if (SCHOOL_ROLES.includes(r.role)) held.set(`${r.user_id} ${r.scope_value}`, r.role);
    for (const r of atSchools) {
      if (r.role !== 'unicou_school_admin') continue;
      const pair = `${r.user_id} ${r.scope_value}`;
      const kept = held.get(pair);
      if (!kept) grant(r.user_id, 'school_owner', 'school', r.scope_value);
      replaced.add(pair);
      plan.notes.push(
        `uniauth ${r.user_id}: unicou_school_admin of ${r.scope_value} ${kept ? `removed, ${kept} held there is kept` : 'becomes school_owner'}`,
      );
      plan.counts.removed++;
      plan.statements.push(
        `DELETE FROM staff_roles WHERE user_id = ${q(r.user_id)} AND role = 'unicou_school_admin' AND scope_type = 'school' AND scope_value = ${q(r.scope_value)};`,
      );
    }
  }

  /** The UniAuth account of a product account, or null after recording why not. */
  const resolve = (product: 'unibooks' | 'unicou', u: ProductAdminUser): UniAuthUserRef | null => {
    const conflict = (reason: string) => plan.conflicts.push({ product, userId: u.id, reason });
    const usable = (t: UniAuthUserRef): UniAuthUserRef | null => {
      if (t.is_active !== 0 && !t.deleted_at) return t;
      plan.notes.push(`${product} ${u.id}: UniAuth account is inactive (sanction in force) or deleted: nothing granted`);
      return null;
    };
    if (u.deleted_at || u.is_active === 0 || u.is_banned === 1) {
      plan.notes.push(`${product} ${u.id}: ${u.role} account is deleted, inactive or banned: nothing granted`);
      return null;
    }
    const direct = byId.get(u.id);
    if (direct) {
      if (key(direct.email) !== key(u.email)) {
        conflict(`id exists in UniAuth with another e-mail (${product} ${u.email})`);
        return null;
      }
      return usable(direct);
    }
    const mail = byEmail.get(key(u.email));
    if (!mail || (emailCount.get(key(u.email)) ?? 0) > 1) {
      conflict(mail ? 'e-mail belongs to several UniAuth accounts' : 'no UniAuth account with this id or e-mail');
      return null;
    }
    plan.notes.push(`${product} ${u.id}: matched UniAuth account ${mail.id} by e-mail`);
    return usable(mail);
  };

  const ub = input.unibooks;
  if (ub) {
    const regionsOf = new Map<string, string[]>();
    for (const r of ub.managedRegions) regionsOf.set(r.user_id, [...(regionsOf.get(r.user_id) ?? []), r.region_code.trim().toUpperCase()]);
    for (const u of ub.users) {
      if (u.role !== 'admin' && u.role !== 'staff') {
        if (regionsOf.has(u.id)) plan.notes.push(`unibooks ${u.id}: has managed regions but role "${u.role}": ignored`);
        continue;
      }
      const target = resolve('unibooks', u);
      if (!target) continue;
      if (u.role === 'admin') {
        grant(target.id, 'unibooks_admin', 'global', '');
        grant(target.id, 'student_id_reviewer', 'global', '');
        plan.platformAdminCandidates.push({ product: 'unibooks', userId: target.id, email: target.email });
        continue;
      }
      const own = [...new Set(regionsOf.get(u.id) ?? [])];
      if (own.length === 0) {
        plan.notes.push(`unibooks ${u.id}: staff without managed regions: nothing to grant (they saw no region)`);
        continue;
      }
      const unknown = own.filter((r) => !regions.has(r));
      if (unknown.length > 0) {
        plan.conflicts.push({ product: 'unibooks', userId: u.id, reason: `managed region(s) not in UniAuth: ${unknown.join(', ')}` });
        continue;
      }
      for (const r of own) {
        grant(target.id, 'unibooks_staff', 'region', r);
        grant(target.id, 'student_id_reviewer', 'region', r);
      }
    }
  }

  const uc = input.unicou;
  if (uc) {
    for (const u of uc.users) {
      if (u.role !== 'admin') continue;
      const target = resolve('unicou', u);
      if (!target) continue;
      if (u.admin_scope === 'school') {
        const school = (u.school_id ?? '').trim();
        const conflict = (reason: string) => plan.conflicts.push({ product: 'unicou', userId: u.id, reason });
        if (!school && u.unicou_school_id)
          conflict(`school ${u.unicou_school_id}${u.school_name ? ` (${u.school_name})` : ''} is not linked to UniAuth`);
        else if (!school) conflict('school admin without a school');
        else if (!schools.has(school)) conflict(`school ${school} is not in the UniAuth registry`);
        else {
          const pair = `${target.id} ${school}`;
          const kept = held.get(pair);
          if (!kept) grant(target.id, 'school_owner', 'school', school);
          else if (!replaced.has(pair)) plan.notes.push(`unicou ${u.id}: holds ${kept} on ${school} already: kept, nothing granted`);
        }
      } else if (u.admin_scope === 'platform' || u.admin_scope === 'super' || u.admin_scope === undefined || u.admin_scope === null) {
        grant(target.id, 'unicou_admin', 'global', '');
        plan.platformAdminCandidates.push({ product: 'unicou', userId: target.id, email: target.email });
      } else {
        plan.conflicts.push({ product: 'unicou', userId: u.id, reason: `unknown admin_scope "${u.admin_scope}"` });
      }
    }
  }
  plan.counts.people = people.size;
  return plan;
}
