/**
 * Staff roles (docs/07-admin-roles.md). One catalogue of roles and permissions, grants stored in `staff_roles` (plus the
 * `platform_admin` pseudo-role = `users.is_platform_admin`), always read from D1 at the moment of use: no cache here, so a
 * revocation takes effect on the very next request. Products read their own roles through RPC (`getStaffScopes`, `checkStaff`).
 */
import type { Env } from '../env';
import { staffPasskeyEnforced } from '../lib/environment';
import { AppError } from '../lib/errors';
import { uuidv7 } from '../lib/ids';
import { now } from '../lib/time';
import { audit } from './audit';
import { publishEvent } from './events';

export type ScopeType = 'global' | 'region' | 'school';
export type Product = 'unibooks' | 'unicou';

/** What a person may do. UniAuth's own admin permissions first; `<product>.*` are enforced by the product, UniAuth only stores them. */
export const PERMISSIONS = [
  'users.read',
  'users.lock',
  'users.ban',
  'clients.read',
  'clients.write',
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
  'unibooks.admin',
  'unibooks.staff',
  'unicou.admin',
  'unicou.school_admin',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export interface RoleDef {
  /** Scope types a grant of this role may carry. */
  scopes: readonly ScopeType[];
  /** The product that enforces it (its roles are readable through that product's RPC), or null for UniAuth's own admin. */
  product: Product | null;
  permissions: readonly Permission[];
}

export const isAdminPermission = (p: Permission) => !p.startsWith('unibooks.') && !p.startsWith('unicou.');
const ALL_ADMIN: Permission[] = PERMISSIONS.filter(isAdminPermission);

export const ROLES = {
  /** Everything in UniAuth's admin, nothing in the products (they have their own admin roles below). Stored as users.is_platform_admin. */
  platform_admin: { scopes: ['global'], product: null, permissions: ALL_ADMIN },
  /** Looks at student-ID photos and decides requests, only in the given regions (or everywhere). */
  student_id_reviewer: { scopes: ['global', 'region'], product: null, permissions: ['student_id.review'] },
  /** Looks up and revokes school verifications (support), by region. */
  verification_manager: {
    scopes: ['global', 'region'],
    product: null,
    permissions: ['school_verification.read', 'school_verification.revoke'],
  },
  /** Maintains the school master data (not the sign-in provider secrets: that is platform_admin). */
  school_editor: { scopes: ['global'], product: null, permissions: ['schools.read', 'schools.write'] },
  terms_editor: { scopes: ['global'], product: null, permissions: ['terms.read', 'terms.publish'] },
  client_admin: { scopes: ['global'], product: null, permissions: ['clients.read', 'clients.write'] },
  /** Customer support: find an account, lock or unlock it, and (docs/08 C1) ban or suspend it. Staff accounts still need `staff.manage`. */
  user_support: { scopes: ['global'], product: null, permissions: ['users.read', 'users.lock', 'users.ban'] },
  /** Read only. No photos, no changes. */
  auditor: {
    scopes: ['global'],
    product: null,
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
  // Product roles: UniAuth only stores them; the product enforces them (checkStaff / getStaffScopes).
  unibooks_admin: { scopes: ['global'], product: 'unibooks', permissions: ['unibooks.admin', 'unibooks.staff'] },
  unibooks_staff: { scopes: ['region'], product: 'unibooks', permissions: ['unibooks.staff'] },
  unicou_admin: { scopes: ['global'], product: 'unicou', permissions: ['unicou.admin', 'unicou.school_admin'] },
  unicou_school_admin: { scopes: ['school'], product: 'unicou', permissions: ['unicou.school_admin'] },
} as const satisfies Record<string, RoleDef>;
export type RoleName = keyof typeof ROLES;
export const ROLE_NAMES = Object.keys(ROLES) as RoleName[];

export const roleDef = (role: string): RoleDef | undefined => (role in ROLES ? ROLES[role as RoleName] : undefined);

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

/** A live account's grants plus whether the person has any passkey (a product's roles are dormant without one). Not live: no grants. */
export async function loadGrantsWithPasskey(env: Env, userId: string): Promise<{ grants: Grant[]; hasPasskey: boolean }> {
  // One round trip for both reads. The role rows are simply ignored when the account is not live.
  const [userRows, roleRows] = await env.UNIAUTH_DB.batch<
    | { is_platform_admin: number; has_passkey: number }
    | { id: string; user_id: string; role: string; scope_type: ScopeType; scope_value: string }
  >([
    env.UNIAUTH_DB.prepare(
      'SELECT is_platform_admin, EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = users.id) AS has_passkey FROM users WHERE id = ? AND is_active = 1 AND deleted_at IS NULL',
    ).bind(userId),
    env.UNIAUTH_DB.prepare(
      'SELECT id, user_id, role, scope_type, scope_value FROM staff_roles WHERE user_id = ? ORDER BY created_at, id',
    ).bind(userId),
  ]);
  const user = userRows?.results[0] as { is_platform_admin: number; has_passkey: number } | undefined;
  if (!user) return { grants: [], hasPasskey: false };
  const results = (roleRows?.results ?? []) as { id: string; user_id: string; role: string; scope_type: ScopeType; scope_value: string }[];
  const grants: Grant[] = results
    // A role removed from the catalogue grants nothing.
    .filter((r) => roleDef(r.role))
    .map((r) => ({ id: r.id, userId: r.user_id, role: r.role, scopeType: r.scope_type, scopeValue: r.scope_value }));
  if (user.is_platform_admin === 1) {
    grants.unshift({ id: platformAdminId(userId), userId, role: 'platform_admin', scopeType: 'global', scopeValue: '' });
  }
  return { grants, hasPasskey: user.has_passkey === 1 };
}

/** A live account's grants. An inactive, locked or deleted account has none. */
export async function loadGrants(env: Env, userId: string): Promise<Grant[]> {
  return (await loadGrantsWithPasskey(env, userId)).grants;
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

/** The regions a region-scoped permission covers: null = every region. */
export const regionsOf = (scope: Scope): string[] | null => (scope.global ? null : scope.regions);
export const regionAllowed = (regions: string[] | null, regionCode: string | null | undefined): boolean =>
  regions === null || (!!regionCode && regions.includes(regionCode));

/** The scope of one permission now, or null when the person does not hold it. */
export async function staffScope(env: Env, userId: string, permission: Permission): Promise<Scope | null> {
  return scopesOf(await loadGrants(env, userId)).get(permission) ?? null;
}

const toGrantJson = (g: Grant) => ({ id: g.id, role: g.role, scopeType: g.scopeType, scopeValue: g.scopeValue });

/** What the admin app needs to draw only what is allowed. */
export async function adminMe(env: Env, userId: string, staff: { grants: Grant[]; perms: Map<Permission, Scope> }) {
  const { grants, perms } = staff; // already loaded by requireStaff for this very request
  const user = await env.UNIAUTH_DB.prepare('SELECT id, email, display_name FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; email: string; display_name: string }>();
  return {
    user: { id: userId, email: user?.email ?? '', displayName: user?.display_name ?? '' },
    roles: grants.map(toGrantJson),
    permissions: Object.fromEntries([...perms].filter(([p]) => isAdminPermission(p))),
  };
}

// ── products ──

/**
 * Roles and permissions that belong to one product, for its RPC. Nothing about other products leaks. In production a person who
 * holds roles here but has no passkey yet has none of the power (`dormant`, docs/08 A1): roles and permissions come back empty.
 */
export async function productStaff(env: Env, product: Product, userId: string) {
  const { grants: all, hasPasskey } = await loadGrantsWithPasskey(env, userId);
  const grants = all.filter((g) => roleDef(g.role)?.product === product);
  const dormant = grants.length > 0 && staffPasskeyEnforced(env) && !hasPasskey;
  return {
    roles: dormant ? [] : grants.map((g) => ({ role: g.role, scopeType: g.scopeType, scopeValue: g.scopeValue })),
    permissions: dormant ? {} : Object.fromEntries([...scopesOf(grants)]),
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
  const where: string[] = ['u.deleted_at IS NULL'];
  const binds: string[] = [];
  if (q.user) {
    where.push('u.id = ?');
    binds.push(q.user);
  }
  const rows = (
    await env.UNIAUTH_DB.prepare(
      `SELECT r.id, r.user_id, r.role, r.scope_type, r.scope_value, r.granted_by, r.created_at, u.email, u.display_name
       FROM staff_roles r JOIN users u ON u.id = r.user_id WHERE ${where.join(' AND ')} ${q.role ? 'AND r.role = ?' : ''} ORDER BY r.created_at DESC, r.id LIMIT 500`,
    )
      .bind(...binds, ...(q.role ? [q.role] : []))
      .all<{
        id: string;
        user_id: string;
        role: string;
        scope_type: ScopeType;
        scope_value: string;
        granted_by: string | null;
        created_at: number;
        email: string;
        display_name: string;
      }>()
  ).results.map((r) => ({
    id: r.id,
    role: r.role,
    scopeType: r.scope_type,
    scopeValue: r.scope_value,
    grantedBy: r.granted_by,
    createdAt: r.created_at,
    user: { id: r.user_id, email: r.email, displayName: r.display_name },
  }));
  if (q.role && q.role !== 'platform_admin') return rows;
  const admins = (
    await env.UNIAUTH_DB.prepare(
      `SELECT id, email, display_name FROM users u WHERE is_platform_admin = 1 AND is_active = 1 AND deleted_at IS NULL ${q.user ? 'AND id = ?' : ''}`,
    )
      .bind(...(q.user ? [q.user] : []))
      .all<{ id: string; email: string; display_name: string }>()
  ).results.map((u) => ({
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
    product: ROLES[name].product,
    scopes: ROLES[name].scopes,
    permissions: ROLES[name].permissions,
  }));

export interface GrantInput {
  userId: string;
  role: string;
  scopeType?: ScopeType | undefined;
  scopeValue?: string | undefined;
}

/**
 * Production only (no-op statement elsewhere): the account holds a staff role and has a passkey → `passkey_required = 1` and a new
 * `token_version`. Written as ONE statement that does nothing when the conditions are not met, so it can sit in any batch.
 */
export function enforcePasskeyStatement(env: Env, userId: string, at: number): D1PreparedStatement {
  return env.UNIAUTH_DB.prepare(
    `UPDATE users SET passkey_required = 1, token_version = token_version + 1, updated_at = ?2
     WHERE id = ?1 AND passkey_required = 0 AND ?3 = 1
       AND EXISTS (SELECT 1 FROM passkeys WHERE user_id = ?1)
       AND (is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles WHERE user_id = ?1))`,
  ).bind(userId, at, staffPasskeyEnforced(env) ? 1 : 0);
}

const touchesProduct = (role: string): Product | null => roleDef(role)?.product ?? null;

export async function grantRole(env: Env, actorId: string, input: GrantInput): Promise<{ id: string }> {
  const def = roleDef(input.role);
  if (!def) throw new AppError('common.errValidation', { role: 'unknown' });
  const scopeType: ScopeType = input.scopeType ?? (def.scopes[0] as ScopeType);
  if (!def.scopes.includes(scopeType)) throw new AppError('common.errValidation', { scopeType: 'not_allowed_for_role' });
  let scopeValue = '';
  if (scopeType === 'region') {
    scopeValue = (input.scopeValue ?? '').trim().toUpperCase();
    const ok = scopeValue && (await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM regions WHERE code = ?').bind(scopeValue).first());
    if (!ok) throw new AppError('common.errValidation', { scopeValue: 'unknown_region' });
  } else if (scopeType === 'school') {
    scopeValue = (input.scopeValue ?? '').trim();
    const ok = scopeValue && (await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM schools WHERE id = ?').bind(scopeValue).first());
    if (!ok) throw new AppError('common.errValidation', { scopeValue: 'unknown_school' });
  } else if (input.scopeValue) {
    throw new AppError('common.errValidation', { scopeValue: 'not_allowed_for_global' });
  }
  const target = await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM users WHERE id = ? AND is_active = 1 AND deleted_at IS NULL')
    .bind(input.userId)
    .first();
  if (!target) throw new AppError('common.errNotFound');

  const at = now();
  let id: string;
  // Production: a person who holds a staff role and has a passkey must sign in with it (docs/08 A1). Anyone granted a role who already
  // has one gets `passkey_required` now and every earlier session of theirs ends (it was not backed by the passkey).
  const enforce = enforcePasskeyStatement(env, input.userId, at);
  if (input.role === 'platform_admin') {
    const [res] = await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 1, updated_at = ? WHERE id = ? AND is_platform_admin = 0').bind(
        at,
        input.userId,
      ),
      enforce,
    ]);
    if (res?.meta.changes === 0) throw new AppError('common.errConflict');
    id = platformAdminId(input.userId);
  } else {
    id = uuidv7(at);
    const [res] = await env.UNIAUTH_DB.batch([
      env.UNIAUTH_DB.prepare(
        'INSERT INTO staff_roles (id, user_id, role, scope_type, scope_value, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      ).bind(id, input.userId, input.role, scopeType, scopeValue, actorId, at),
      enforce,
    ]);
    if (res?.meta.changes === 0) throw new AppError('common.errConflict');
  }
  await audit(env, {
    actorId,
    actorKind: 'admin',
    action: 'admin.staff_granted',
    targetId: input.userId,
    detail: { role: input.role, scopeType, scopeValue },
  });
  const product = touchesProduct(input.role);
  if (product) await publishEvent(env, { type: 'staff.changed', userId: input.userId, product });
  return { id };
}

export async function revokeGrant(env: Env, actorId: string, grantId: string): Promise<void> {
  let role: string;
  let userId: string;
  let scopeType: ScopeType = 'global';
  let scopeValue = '';
  if (grantId.startsWith('platform_admin:')) {
    userId = grantId.slice('platform_admin:'.length);
    role = 'platform_admin';
    // Never leave UniAuth without an administrator: the break-glass is a SQL statement on the database, not something to need.
    const res = await env.UNIAUTH_DB.prepare(
      `UPDATE users SET is_platform_admin = 0, updated_at = ?2 WHERE id = ?1 AND is_platform_admin = 1
         AND (SELECT COUNT(*) FROM users WHERE is_platform_admin = 1 AND is_active = 1 AND deleted_at IS NULL AND id != ?1) > 0`,
    )
      .bind(userId, now())
      .run();
    if (res.meta.changes === 0) {
      const exists = await env.UNIAUTH_DB.prepare('SELECT 1 AS x FROM users WHERE id = ? AND is_platform_admin = 1').bind(userId).first();
      throw new AppError(exists ? 'admin.errLastPlatformAdmin' : 'common.errNotFound');
    }
  } else {
    const row = await env.UNIAUTH_DB.prepare('DELETE FROM staff_roles WHERE id = ? RETURNING user_id, role, scope_type, scope_value')
      .bind(grantId)
      .first<{ user_id: string; role: string; scope_type: ScopeType; scope_value: string }>();
    if (!row) throw new AppError('common.errNotFound');
    ({ user_id: userId, role, scope_type: scopeType, scope_value: scopeValue } = row);
  }
  await audit(env, {
    actorId,
    actorKind: 'admin',
    action: 'admin.staff_revoked',
    targetId: userId,
    detail: { role, scopeType, scopeValue },
  });
  const product = touchesProduct(role);
  if (product) await publishEvent(env, { type: 'staff.changed', userId, product });
}

/** Statements that drop a person's grants (account deletion, merge, stale-user cleanup). Returns the products to tell. */
export function staffPurgeStatements(env: Env, userId: string): D1PreparedStatement[] {
  return [
    env.UNIAUTH_DB.prepare('DELETE FROM staff_roles WHERE user_id = ?').bind(userId),
    env.UNIAUTH_DB.prepare('UPDATE users SET is_platform_admin = 0 WHERE id = ?').bind(userId),
  ];
}

/** Products that had a role of this person (read BEFORE the purge) — to publish `staff.changed` after it. */
export async function productsWithRoles(env: Env, userId: string): Promise<Product[]> {
  const { results } = await env.UNIAUTH_DB.prepare('SELECT DISTINCT role FROM staff_roles WHERE user_id = ?')
    .bind(userId)
    .all<{ role: string }>();
  return [...new Set(results.map((r) => touchesProduct(r.role)).filter((p): p is Product => p !== null))];
}

/** Whether the account holds any staff role at all (even if locked now): only a platform administrator may lock or unlock such accounts. */
export async function holdsStaffRole(env: Env, userId: string): Promise<boolean> {
  const row = await env.UNIAUTH_DB.prepare(
    'SELECT (SELECT COUNT(*) FROM staff_roles WHERE user_id = ?1) + (SELECT COUNT(*) FROM users WHERE id = ?1 AND is_platform_admin = 1) AS n',
  )
    .bind(userId)
    .first<{ n: number }>();
  return (row?.n ?? 0) > 0;
}
