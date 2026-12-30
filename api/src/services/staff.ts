/**
 * Staff roles (docs/07-admin-roles.md). One catalogue of roles and permissions, grants stored in `staff_roles` (plus the
 * `platform_admin` pseudo-role = `users.is_platform_admin`), always read from D1 at the moment of use: no cache here, so a
 * revocation takes effect on the very next request. Products read their own roles through RPC (`getStaffScopes`, `checkStaff`).
 */
import { and, asc, desc, eq, exists, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { createDb, firstRow, outer, regions, runBatch, schools, staffRoles, type Statement, users, writtenRows } from '../db';
import type { Env } from '../env';
import { staffSignInEnforced } from '../lib/environment';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { now } from '../lib/time';
import type { Amr } from '../rpc/types';
import { audit } from './audit';
import { readWithClient } from './clients';
import { eventIntent, publishEvent } from './events';

export type ScopeType = 'global' | 'region' | 'school';
export type Product = 'unibooks' | 'unicou';

/** What a person may do. UniAuth's own admin permissions first; `<product>.*` are enforced by the product, UniAuth only stores them. */
export const PERMISSIONS = [
  'users.read',
  'users.lock',
  'users.ban',
  'clients.read',
  'terms.read',
  'terms.publish',
  'schools.read',
  'schools.write',
  'schools.sso',
  'settings.read',
  'settings.write',
  'audit.read',
  'student_id.review',
  'school_verification.read',
  'school_verification.revoke',
  'staff.read',
  'staff.manage',
  // A school's own administrators: not `staff.*`, because holding `staff.manage` is what lets somebody lock staff accounts.
  'school_staff.read',
  'school_staff.manage',
  'unibooks.admin',
  'unibooks.staff',
  'unicou.admin',
  'unicou.school_admin',
  'unicou.school.view',
  'unicou.school.sources',
  'unicou.school.import',
  'unicou.school.teaching',
  'unicou.school.audit',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export interface RoleDef {
  /** Scope types a grant of this role may carry. */
  scopes: readonly ScopeType[];
  /** A role may carry permissions of UniAuth and of products (`productsOf`). */
  permissions: readonly Permission[];
}

/** The product that enforces a permission (`<product>.*`), or null for UniAuth's own admin. */
const productOfPermission = (p: Permission): Product | null =>
  p.startsWith('unibooks.') ? 'unibooks' : p.startsWith('unicou.') ? 'unicou' : null;
export const isAdminPermission = (p: Permission) => productOfPermission(p) === null;
const ALL_ADMIN: Permission[] = PERMISSIONS.filter(isAdminPermission);
const COU_OWNER: Permission[] = [
  'unicou.school.view',
  'unicou.school.sources',
  'unicou.school.import',
  'unicou.school.teaching',
  'unicou.school.audit',
];

export const ROLES = {
  /** Everything in UniAuth's admin, nothing in the products (they have their own admin roles below). Stored as users.is_platform_admin. */
  platform_admin: { scopes: ['global'], permissions: ALL_ADMIN },
  /** Looks at student-ID photos and decides requests, only in the given regions (or everywhere). */
  student_id_reviewer: { scopes: ['global', 'region'], permissions: ['student_id.review'] },
  /** Looks up and revokes school verifications (support), by region. */
  verification_manager: {
    scopes: ['global', 'region'],
    permissions: ['school_verification.read', 'school_verification.revoke'],
  },
  /** Maintains the school master data (not the sign-in provider secrets: that is platform_admin). */
  school_editor: { scopes: ['global'], permissions: ['schools.read', 'schools.write'] },
  terms_editor: { scopes: ['global'], permissions: ['terms.read', 'terms.publish'] },
  client_admin: { scopes: ['global'], permissions: ['clients.read'] },
  /** Customer support: find an account, lock or unlock it, and (docs/08 C1) ban or suspend it. Staff accounts still need `staff.manage`. */
  user_support: { scopes: ['global'], permissions: ['users.read', 'users.lock', 'users.ban'] },
  /** Read only. No photos, no changes. */
  auditor: {
    scopes: ['global'],
    permissions: [
      'audit.read',
      'users.read',
      'clients.read',
      'terms.read',
      'schools.read',
      'settings.read',
      'school_verification.read',
      'staff.read',
    ],
  },
  // A school's administrators (school scope only), with UniAuth's and UniCou's permissions in one role.
  school_owner: {
    scopes: ['school'],
    permissions: [
      'schools.read',
      'schools.sso',
      'audit.read',
      'school_staff.read',
      'school_staff.manage',
      'student_id.review',
      'school_verification.read',
      'school_verification.revoke',
      ...COU_OWNER,
    ],
  },
  school_it: {
    scopes: ['school'],
    permissions: [
      'schools.read',
      'schools.sso',
      'audit.read',
      'school_staff.read',
      'unicou.school.view',
      'unicou.school.sources',
      'unicou.school.import',
      'unicou.school.audit',
    ],
  },
  school_academic: { scopes: ['school'], permissions: ['unicou.school.view', 'unicou.school.import', 'unicou.school.teaching'] },
  // Product roles: UniAuth only stores them; the product enforces them (checkStaff / getStaffScopes).
  unibooks_admin: { scopes: ['global'], permissions: ['unibooks.admin', 'unibooks.staff'] },
  unibooks_staff: { scopes: ['region'], permissions: ['unibooks.staff'] },
  unicou_admin: { scopes: ['global'], permissions: ['unicou.admin', 'unicou.school_admin', ...COU_OWNER] },
  // Goes away once its rows are moved to `school_owner`.
  unicou_school_admin: { scopes: ['school'], permissions: ['unicou.school_admin', ...COU_OWNER] },
} as const satisfies Record<string, RoleDef>;
export type RoleName = keyof typeof ROLES;
export const ROLE_NAMES = Object.keys(ROLES) as RoleName[];

export const roleDef = (role: string): RoleDef | undefined => (role in ROLES ? ROLES[role as RoleName] : undefined);
/** The products a role concerns: those that see it over RPC and hear when a grant of it changes. */
export const productsOf = (role: string): Product[] => [
  ...new Set((roleDef(role)?.permissions ?? []).flatMap((p) => productOfPermission(p) ?? [])),
];

export interface Grant {
  /** `staff_roles.id`, or `platform_admin:<userId>` for the pseudo-role. */
  id: string;
  userId: string;
  role: string;
  scopeType: ScopeType;
  scopeValue: string;
}

/** Where a permission applies: everywhere, or only these regions / schools. */
export interface Scope {
  global: boolean;
  regions: string[];
  schools: string[];
}

export const platformAdminId = (userId: string) => `platform_admin:${userId}`;

/** A live account and its role rows, for one statement. The role rows are simply ignored when the account is not live. */
function grantStatements(env: Env, userId: string, withStrong = true) {
  const db = createDb(env.UNIAUTH_DB);
  return [
    db
      .select({
        is_platform_admin: users.isPlatformAdmin,
        strong: withStrong ? hasStrongMethod(outer(users.id)) : sql<number>`0`,
      })
      .from(users)
      .where(and(eq(users.id, userId), sql`${users.isActive} = 1`, isNull(users.deletedAt))),
    db
      .select({
        id: staffRoles.id,
        user_id: staffRoles.userId,
        role: staffRoles.role,
        scope_type: staffRoles.scopeType,
        scope_value: staffRoles.scopeValue,
      })
      .from(staffRoles)
      .where(eq(staffRoles.userId, userId))
      .orderBy(asc(staffRoles.createdAt), asc(staffRoles.id)),
  ] as const;
}
type Rows<T> = { [K in keyof T]: Awaited<T[K]> };

/** A live account's grants plus whether the person has a sign-in method besides a password (a product's roles are dormant without one). Not live: no grants. */
function grantsFrom(userId: string, [userRows, results]: Rows<ReturnType<typeof grantStatements>>): { grants: Grant[]; strong: boolean } {
  const user = userRows[0];
  if (!user) return { grants: [], strong: false };
  const grants: Grant[] = results
    // A role removed from the catalogue grants nothing.
    .filter((r) => roleDef(r.role))
    .map((r) => ({ id: r.id, userId: r.user_id, role: r.role, scopeType: r.scope_type, scopeValue: r.scope_value }));
  if (user.is_platform_admin === 1) {
    grants.unshift({ id: platformAdminId(userId), userId, role: 'platform_admin', scopeType: 'global', scopeValue: '' });
  }
  return { grants, strong: user.strong === 1 };
}

/** A live account's grants. An inactive, locked or deleted account has none. */
export async function loadGrants(env: Env, userId: string): Promise<Grant[]> {
  return grantsFrom(userId, await runBatch(createDb(env.UNIAUTH_DB), grantStatements(env, userId, false))).grants;
}

/** permission → scope, unioned over every grant whose role carries it. */
export function scopesOf(grants: Grant[]): Map<Permission, Scope> {
  const out = new Map<Permission, Scope>();
  for (const g of grants) {
    const def = roleDef(g.role);
    if (!def) continue;
    for (const p of def.permissions) {
      const s = out.get(p) ?? { global: false, regions: [], schools: [] };
      if (g.scopeType === 'global') s.global = true;
      else if (g.scopeType === 'region' && !s.regions.includes(g.scopeValue)) s.regions.push(g.scopeValue);
      else if (g.scopeType === 'school' && !s.schools.includes(g.scopeValue)) s.schools.push(g.scopeValue);
      out.set(p, s);
    }
  }
  return out;
}

/** What a scoped permission reaches: rows of these regions' schools and of these schools (they add up). null = everything. */
export type Reach = { regions: string[]; schools: string[] } | null;
export const reachOf = (scope: Scope): Reach => (scope.global ? null : { regions: scope.regions, schools: scope.schools });

const toGrantJson = (g: Grant) => ({ id: g.id, role: g.role, scopeType: g.scopeType, scopeValue: g.scopeValue });

/** What the admin app needs to draw only what is allowed. */
export async function adminMe(env: Env, userId: string, staff: { grants: Grant[]; perms: Map<Permission, Scope> }) {
  const { grants, perms } = staff; // already loaded by requireStaff for this very request
  // How many schools' sign-in changes wait, for the dashboard: a column of the statement that is sent anyway.
  const approves = perms.get('schools.sso')?.global === true;
  const user = await createDb(env.UNIAUTH_DB)
    .select({
      email: users.email,
      display_name: users.displayName,
      drafts: approves ? sql<number>`(SELECT COUNT(*) FROM school_sso_drafts)::int` : sql<number>`0`,
    })
    .from(users)
    .where(eq(users.id, userId))
    .then(firstRow);
  return {
    user: { id: userId, email: user?.email ?? '', displayName: user?.display_name ?? '' },
    roles: grants.map(toGrantJson),
    /** Whether the step-up takes the password (never in production, docs/07 §7.1): the console offers it only then. */
    passwordStepUp: !staffSignInEnforced(env),
    permissions: Object.fromEntries([...perms].filter(([p]) => isAdminPermission(p))),
    /** The products this person has a role in (their permissions stay with them): the console links to those consoles. */
    products: [...new Set(grants.flatMap((g) => productsOf(g.role)))],
    ...(approves ? { draftsWaiting: user?.drafts ?? 0 } : {}),
  };
}

// ── products ──

/** The grants of roles that carry one of the product's permissions, and only those permissions. */
export function productGrants(all: Grant[], product: Product): { grants: Grant[]; scopes: () => Record<string, Scope> } {
  const grants = all.filter((g) => productsOf(g.role).includes(product));
  return {
    grants,
    scopes: () => Object.fromEntries([...scopesOf(grants)].filter(([p]) => productOfPermission(p) === product)),
  };
}

/**
 * Roles and permissions that belong to one product, for its RPC. Nothing about other products leaks. In production a person who
 * holds roles here but can only sign in by password has none of the power (`dormant`, docs/07 §7.1): roles and permissions come back empty.
 */
export async function productStaff(env: Env, product: Product, userId: string) {
  // The product's own row rides in the same statement (the guard of its RPC call).
  const { grants: all, strong } = grantsFrom(userId, (await readWithClient(env, product, grantStatements(env, userId))).rows);
  const { grants, scopes } = productGrants(all, product);
  const dormant = grants.length > 0 && staffSignInEnforced(env) && !strong;
  return {
    roles: dormant ? [] : grants.map((g) => ({ role: g.role, scopeType: g.scopeType, scopeValue: g.scopeValue })),
    permissions: dormant ? {} : scopes(),
    dormant,
  };
}

export async function checkProductStaff(
  env: Env,
  product: Product,
  input: { userId: string; permission: string; regionCode?: string | undefined; schoolId?: string | undefined },
) {
  if (!input.permission.startsWith(`${product}.`) || !(PERMISSIONS as readonly string[]).includes(input.permission)) {
    throw new AppError('common.errForbidden');
  }
  const scope = (await productStaff(env, product, input.userId)).permissions[input.permission] ?? null;
  const region = input.regionCode?.trim().toUpperCase();
  const allowed =
    scope !== null &&
    (scope.global ||
      ((region === undefined || scope.regions.includes(region)) &&
        (input.schoolId === undefined || scope.schools.includes(input.schoolId))));
  return { allowed, scope };
}

// ── listing and changing grants (platform admin) ──

export async function listStaff(env: Env, q: { user?: string | undefined; role?: string | undefined }) {
  const db = createDb(env.UNIAUTH_DB);
  const where: SQL[] = [isNull(users.deletedAt)];
  if (q.user) where.push(eq(users.id, q.user));
  if (q.role) where.push(eq(staffRoles.role, q.role));
  const granted = db
    .select({
      id: staffRoles.id,
      user_id: staffRoles.userId,
      role: staffRoles.role,
      scope_type: staffRoles.scopeType,
      scope_value: staffRoles.scopeValue,
      granted_by: staffRoles.grantedBy,
      created_at: staffRoles.createdAt,
      email: users.email,
      display_name: users.displayName,
    })
    .from(staffRoles)
    .innerJoin(users, eq(users.id, staffRoles.userId))
    .where(and(...where))
    .orderBy(desc(staffRoles.createdAt), asc(staffRoles.id))
    .limit(500);
  const platform = db
    .select({ id: users.id, email: users.email, display_name: users.displayName })
    .from(users)
    .where(
      and(
        sql`${users.isPlatformAdmin} = 1`,
        sql`${users.isActive} = 1`,
        isNull(users.deletedAt),
        q.user ? eq(users.id, q.user) : undefined,
      ),
    );
  // A list of one role other than platform_admin has no administrators in it.
  const [grantedRows, platformRows] = q.role && q.role !== 'platform_admin' ? [await granted, []] : await runBatch(db, [granted, platform]);
  const rows = grantedRows.map((r) => ({
    id: r.id,
    role: r.role,
    scopeType: r.scope_type,
    scopeValue: r.scope_value,
    grantedBy: r.granted_by,
    createdAt: r.created_at,
    user: { id: r.user_id, email: r.email, displayName: r.display_name },
  }));
  const admins = platformRows.map((u) => ({
    id: platformAdminId(u.id),
    role: 'platform_admin',
    scopeType: 'global' as const,
    scopeValue: '',
    grantedBy: null,
    createdAt: null,
    user: { id: u.id, email: u.email, displayName: u.display_name },
  }));
  return [...admins, ...rows];
}

/** The catalogue the admin app offers in its "grant" form. */
export const roleCatalogue = () =>
  ROLE_NAMES.map((name) => ({
    role: name,
    products: productsOf(name),
    scopes: ROLES[name].scopes,
    permissions: ROLES[name].permissions,
  }));

export interface GrantInput {
  userId: string;
  role: string;
  scopeType?: ScopeType | undefined;
  scopeValue?: string | undefined;
}

/** A sign-in that carries staff powers: anything but a password alone (docs/07 §7.1). */
export const strongSignIn = (amr: readonly string[]): boolean => amr.some((m) => m !== 'pwd');

/** Any sign-in method of the account that is not its password: a passkey, or a linked Google / Apple / school identity. */
const strongMethods = (userId: SQL | string): SQL =>
  sql`((SELECT COUNT(*) FROM passkeys pk WHERE pk.user_id = ${userId}) + (SELECT COUNT(*) FROM user_identities ui WHERE ui.user_id = ${userId}))`;
export const hasStrongMethod = (userId: SQL | string): SQL<number> => sql<number>`(${strongMethods(userId)} > 0)::int`;

/** What `staffPassword` decides on, as columns of a read of `users`: the password sign-in reads them with the account. */
export const staffFacts = {
  is_staff: sql<number>`(${users.isPlatformAdmin} = 1 OR EXISTS (SELECT 1 FROM staff_roles r WHERE r.user_id = ${outer(users.id)}))::int`,
  has_passkey: sql<number>`(EXISTS (SELECT 1 FROM passkeys pk WHERE pk.user_id = ${outer(users.id)}))::int`,
  has_strong_method: hasStrongMethod(outer(users.id)),
};
export type StaffFacts = Record<keyof typeof staffFacts, number>;

/**
 * What a right password gets a person (production; elsewhere always 'enough'). Not staff, or staff whose only method it is (dormant):
 * enough. Staff with a passkey: the passkey must follow. Staff with only Google / Apple / a school: refused, they sign in with that.
 */
async function staffPassword(env: Env, user: { id: string; staff?: StaffFacts }): Promise<'enough' | 'second_step' | 'refused'> {
  if (!staffSignInEnforced(env)) return 'enough';
  const facts = user.staff ?? (await createDb(env.UNIAUTH_DB).select(staffFacts).from(users).where(eq(users.id, user.id)).then(firstRow));
  if (facts?.is_staff !== 1 || facts.has_strong_method !== 1) return 'enough';
  return facts.has_passkey === 1 ? 'second_step' : 'refused';
}

/**
 * Whether a passkey must follow this first factor: the account's two-step verification is on, or it is staff and only the password was
 * given. A linked Google or Apple account is enough on its own: those have their own second step. An address that merely matches is not
 * (services/idsignin.ts refuses to link it to an account with two-step verification). `user.staff`: the facts this request already read.
 */
export async function needsSecondStep(
  env: Env,
  user: { id: string; passkey_required: number; staff?: StaffFacts },
  method: Amr,
): Promise<boolean> {
  const rule = method === 'pwd' ? await staffPassword(env, user) : 'enough';
  if (rule === 'refused') throw new AppError('auth.errStaffPasswordSignIn');
  return rule === 'second_step' || (user.passkey_required === 1 && method !== 'google' && method !== 'apple');
}

/** Production: a provider vouching for a matching address does not get linked to a staff account; its owner links it when signed in. */
export async function refuseStaffAutoLink(env: Env, userId: string): Promise<void> {
  if (staffSignInEnforced(env) && (await holdsStaffRole(env, userId))) throw new AppError('auth.errStaffLinkFirst');
}

/**
 * Production only (no-op statement elsewhere): ends the product sessions a password alone may have opened, at the moment staff powers
 * wake up: `first_method` right after a staff member's first passkey or identity was added, `first_role` right after an account that has
 * one got its first role at `at`. ONE statement that does nothing when the conditions are not met, so it can sit in any batch.
 */
export function endPasswordSessionsStatement(env: Env, userId: string, at: number, when: 'first_method' | 'first_role'): Statement {
  const roles = sql`(${users.isPlatformAdmin} + (SELECT COUNT(*) FROM staff_roles r WHERE r.user_id = ${userId}))`;
  return createDb(env.UNIAUTH_DB)
    .update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1`, standingVersion: sql`${users.standingVersion} + 1`, updatedAt: at })
    .where(
      and(
        eq(users.id, userId),
        sql`${staffSignInEnforced(env) ? 1 : 0} = 1`,
        when === 'first_method'
          ? sql`${roles} > 0 AND ${strongMethods(userId)} = 1`
          : sql`${roles} = 1 AND ${strongMethods(userId)} > 0 AND ((${users.isPlatformAdmin} = 1 AND ${users.updatedAt} = ${at})
              OR EXISTS (SELECT 1 FROM staff_roles r WHERE r.user_id = ${userId} AND r.created_at = ${at}))`,
      ),
    );
}

/** One `staff.changed` for each product the role concerns, each written to the outbox only when `when` holds. */
export const staffEvents = (env: Env, userId: string, roles: string | string[], when: SQL) =>
  [...new Set([roles].flat().flatMap(productsOf))].map((product) => {
    const draft = { type: 'staff.changed', userId, product } as const;
    return { draft, intent: eventIntent(env, draft, { when }) };
  });

/** Sends what `staffEvents` wrote, once the batch that wrote it has committed. */
export async function publishStaffEvents(env: Env, events: ReturnType<typeof staffEvents>): Promise<void> {
  for (const e of events) await publishEvent(env, e.draft, { intent: e.intent });
}

/** The audit row of a grant made or removed. */
export const auditGrant = (
  env: Env,
  e: {
    actorId: string;
    actorKind?: 'user' | 'admin';
    action: 'admin.staff_granted' | 'admin.staff_revoked';
    userId: string;
    role: string;
    scopeType: ScopeType;
    scopeValue: string;
  },
) =>
  audit(env, {
    actorId: e.actorId,
    actorKind: e.actorKind ?? 'admin',
    action: e.action,
    targetId: e.userId,
    ...(e.scopeType === 'school' ? { schoolId: e.scopeValue } : {}),
    detail: { role: e.role, scopeType: e.scopeType, scopeValue: e.scopeValue },
  });

/** `also`: more writes for the grant's own batch. */
export async function grantRole(env: Env, actorId: string, input: GrantInput, also: Statement[] = []): Promise<{ id: string }> {
  const def = roleDef(input.role);
  if (!def) throw new AppError('common.errValidation', { role: 'unknown' });
  const scopeType: ScopeType = input.scopeType ?? (def.scopes[0] as ScopeType);
  if (!def.scopes.includes(scopeType)) throw new AppError('common.errValidation', { scopeType: 'not_allowed_for_role' });
  const db = createDb(env.UNIAUTH_DB);
  let scopeValue = '';
  if (scopeType === 'region') {
    scopeValue = (input.scopeValue ?? '').trim().toUpperCase();
    const ok =
      scopeValue &&
      (await db
        .select({ x: sql`1` })
        .from(regions)
        .where(eq(regions.code, scopeValue))
        .then(firstRow));
    if (!ok) throw new AppError('common.errValidation', { scopeValue: 'unknown_region' });
  } else if (scopeType === 'school') {
    scopeValue = (input.scopeValue ?? '').trim();
    const ok =
      scopeValue &&
      (await db
        .select({ x: sql`1` })
        .from(schools)
        .where(eq(schools.id, scopeValue))
        .then(firstRow));
    if (!ok) throw new AppError('common.errValidation', { scopeValue: 'unknown_school' });
  } else if (input.scopeValue) {
    throw new AppError('common.errValidation', { scopeValue: 'not_allowed_for_global' });
  }
  const target = await db
    .select({ x: sql`1` })
    .from(users)
    .where(and(eq(users.id, input.userId), sql`${users.isActive} = 1`, isNull(users.deletedAt)))
    .then(firstRow);
  if (!target) throw new AppError('common.errNotFound');

  const at = now();
  let id: string;
  // Production: sessions from before the first role may rest on a password alone, which staff powers never do (docs/07 §7.1): they end.
  const enforce = endPasswordSessionsStatement(env, input.userId, at, 'first_role');
  // The products' events are written by the same batch, and only if the grant really landed (a conflict writes no row and no event).
  const eventsWhen = (when: SQL) => staffEvents(env, input.userId, input.role, when);
  let events: ReturnType<typeof staffEvents>;
  if (input.role === 'platform_admin') {
    id = platformAdminId(input.userId);
    events = eventsWhen(sql`EXISTS (SELECT 1 FROM users WHERE id = ${input.userId} AND is_platform_admin = 1 AND updated_at = ${at})`);
    const [res] = await runBatch(db, [
      db
        .update(users)
        .set({ isPlatformAdmin: 1, updatedAt: at })
        .where(and(eq(users.id, input.userId), sql`${users.isPlatformAdmin} = 0`)),
      enforce,
      ...events.flatMap((e) => e.intent.statements),
      ...also,
    ]);
    if (writtenRows(res) === 0) throw new AppError('common.errConflict');
  } else {
    id = uuidv7(at);
    events = eventsWhen(sql`EXISTS (SELECT 1 FROM staff_roles WHERE id = ${id})`);
    const [res] = await runBatch(db, [
      db
        .insert(staffRoles)
        .values({ id, userId: input.userId, role: input.role, scopeType, scopeValue, grantedBy: actorId, createdAt: at })
        .onConflictDoNothing(),
      enforce,
      ...events.flatMap((e) => e.intent.statements),
      ...also,
    ]);
    if (writtenRows(res) === 0) throw new AppError('common.errConflict');
  }
  await auditGrant(env, { actorId, action: 'admin.staff_granted', userId: input.userId, role: input.role, scopeType, scopeValue });
  await publishStaffEvents(env, events);
  return { id };
}

export async function revokeGrant(env: Env, actorId: string, grantId: string): Promise<void> {
  const db = createDb(env.UNIAUTH_DB);
  let role: string;
  let userId: string;
  let scopeType: ScopeType = 'global';
  let scopeValue = '';
  let events: ReturnType<typeof staffEvents> = [];
  if (grantId.startsWith('platform_admin:')) {
    userId = grantId.slice('platform_admin:'.length);
    role = 'platform_admin';
    // Never leave UniAuth without an administrator: the break-glass is a SQL statement on the database, not something to need.
    const others = alias(users, 'others');
    const res = await db
      .update(users)
      .set({ isPlatformAdmin: 0, updatedAt: now() })
      .where(
        and(
          eq(users.id, userId),
          sql`${users.isPlatformAdmin} = 1`,
          exists(
            db
              .select({ x: sql`1` })
              .from(others)
              .where(and(sql`${others.isPlatformAdmin} = 1`, sql`${others.isActive} = 1`, isNull(others.deletedAt), ne(others.id, userId))),
          ),
        ),
      );
    if (writtenRows(res) === 0) {
      const found = await db
        .select({ x: sql`1` })
        .from(users)
        .where(and(eq(users.id, userId), sql`${users.isPlatformAdmin} = 1`))
        .then(firstRow);
      throw new AppError(found ? 'admin.errLastPlatformAdmin' : 'common.errNotFound');
    }
  } else {
    // The row is read first: the product's event (named by the role) is written by the same batch as the delete.
    const row = await db
      .select({ user_id: staffRoles.userId, role: staffRoles.role, scope_type: staffRoles.scopeType, scope_value: staffRoles.scopeValue })
      .from(staffRoles)
      .where(eq(staffRoles.id, grantId))
      .then(firstRow);
    if (!row) throw new AppError('common.errNotFound');
    ({ user_id: userId, role, scope_type: scopeType, scope_value: scopeValue } = row);
    events = staffEvents(env, userId, role, sql`NOT EXISTS (SELECT 1 FROM staff_roles WHERE id = ${grantId})`);
    const [res] = await runBatch(db, [
      db.delete(staffRoles).where(eq(staffRoles.id, grantId)),
      ...events.flatMap((e) => e.intent.statements),
    ]);
    if (writtenRows(res) === 0) throw new AppError('common.errNotFound');
  }
  await auditGrant(env, { actorId, action: 'admin.staff_revoked', userId, role, scopeType, scopeValue });
  await publishStaffEvents(env, events);
}

/** Statements that drop a person's grants (account deletion, merge, stale-user cleanup). Returns the products to tell. */
export function staffPurgeStatements(env: Env, userId: string): Statement[] {
  const db = createDb(env.UNIAUTH_DB);
  return [
    db.delete(staffRoles).where(eq(staffRoles.userId, userId)),
    db.update(users).set({ isPlatformAdmin: 0 }).where(eq(users.id, userId)),
  ];
}

/** Products that had a role of this person (read BEFORE the purge) — to publish `staff.changed` after it. */
export async function productsWithRoles(env: Env, userId: string): Promise<Product[]> {
  const results = await createDb(env.UNIAUTH_DB)
    .selectDistinct({ role: staffRoles.role })
    .from(staffRoles)
    .where(eq(staffRoles.userId, userId));
  return [...new Set(results.flatMap((r) => productsOf(r.role)))];
}

/** Whether the account holds any staff role at all (even if locked now): only a platform administrator may lock or unlock such accounts. */
export async function holdsStaffRole(env: Env, userId: string): Promise<boolean> {
  const db = createDb(env.UNIAUTH_DB);
  const [row] = await db
    .select({
      n: sql<number>`(SELECT COUNT(*) FROM ${staffRoles} WHERE ${staffRoles.userId} = ${userId})
        + (SELECT COUNT(*) FROM ${users} WHERE ${users.id} = ${userId} AND ${users.isPlatformAdmin} = 1)`,
    })
    .from(sql`(SELECT 1)`);
  return (row?.n ?? 0) > 0;
}
