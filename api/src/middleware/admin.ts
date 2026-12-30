import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { staffLimits, staffSignInEnforced } from '../lib/environment';
import { now } from '../lib/time';
import { AppError } from '../lib/errors';
import { isAdminPermission, loadGrants, scopesOf, strongSignIn, type Permission } from '../services/staff';
import { requireSession } from './session';

/**
 * Every /admin/* request: a session, then the person's grants read from D1 NOW (no cache: a revoked role stops working at once),
 * at least one UniAuth admin permission, and in production a session made with something other than a password alone (passkey, Google, Apple, school), for ALL staff.
 * Not being staff is answered before the sign-in method question so an ordinary account learns nothing.
 */
export const requireStaff: MiddlewareHandler<AppEnv> = async (c, next) => {
  await requireSession(c, async () => {
    const grants = await loadGrants(c.env, c.get('session').userId);
    const perms = scopesOf(grants);
    if (![...perms.keys()].some(isAdminPermission)) throw new AppError('common.errForbidden');
    const session = c.get('session');
    if (staffSignInEnforced(c.env) && !strongSignIn(session.amr)) throw new AppError('auth.errSecondFactorRequired');
    // Staff sessions are shorter than the account's 30 days / 7 days idle: the console wants a sign-in from this work shift. Only /admin
    // is refused; the account page keeps working, and signing in again starts a new session.
    const limits = staffLimits(c.env);
    const at = now();
    if (
      (session.createdAt !== undefined && at - session.createdAt > limits.ttl) ||
      (session.lastSeenAt !== undefined && at - session.lastSeenAt > limits.idle)
    ) {
      throw new AppError('auth.errStaffSessionExpired');
    }
    c.set('staff', { grants, perms });
    await next();
  });
};

/** Marks a handler as a permission check so a test can prove that every admin route has one. */
export const PERMISSION_TAG = Symbol('uniauth.permission');

/**
 * Per route, after requireStaff: the person must hold `permission` globally, or in a scope the route names in `scopes`. A grant of a
 * scope the route does not name does not count there. `c.get('scope')` is where the permission applies, of the named kinds only;
 * a route that names any filters by it (routes/admin.ts).
 */
export const requirePermission = (permission: Permission, scopes: readonly ('region' | 'school')[] = []): MiddlewareHandler<AppEnv> => {
  const handler: MiddlewareHandler<AppEnv> = async (c, next) => {
    const held = c.get('staff').perms.get(permission);
    const scope = held && {
      global: held.global,
      regions: scopes.includes('region') ? held.regions : [],
      schools: scopes.includes('school') ? held.schools : [],
    };
    if (!scope || (!scope.global && scope.regions.length === 0 && scope.schools.length === 0)) throw new AppError('common.errForbidden');
    c.set('scope', scope);
    await next();
  };
  return Object.assign(handler, { [PERMISSION_TAG]: permission });
};

/**
 * For the sensitive routes (client settings, SSO secrets, role grants, student-ID photos), after `requirePermission`: the sign-in
 * (or the last step-up through POST /admin/reauth) must be at most STAFF_STEPUP_MINUTES old. The console answers the refusal with a
 * dialog and repeats the call, so nothing the person typed is lost.
 */
export const requireRecentAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (now() - c.get('session').authTime > staffLimits(c.env).stepUp) throw new AppError('auth.errRecentSignInRequired');
  await next();
};

/** Any signed-in staff member (the admin app asks "who am I and what may I do"). */
export const anyStaff: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('scope', { global: false, regions: [], schools: [] });
  await next();
};
Object.assign(anyStaff, { [PERMISSION_TAG]: '*any staff*' });
