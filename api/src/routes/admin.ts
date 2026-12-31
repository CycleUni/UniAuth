import { Hono, type Context } from 'hono';
import * as z from 'zod';
import type { AppEnv } from '../env';
import { parse } from '../lib/validate';
import { anyStaff, requirePermission as need, requireRecentAuth as recent, requireStaff } from '../middleware/admin';
import { adminLimit } from '../middleware/limit';
import { audit } from '../services/audit';
import {
  getUserDetail,
  listClients,
  listSettings,
  listTerms,
  publishTerms,
  termsInput,
  lockUser,
  putSetting,
  queryAudit,
  searchUsers,
  unlockUser,
} from '../services/admin';
import { fetchSchoolList, importSchools, listAdminRegions, listSchools, saveSchool, schoolEdit } from '../services/schools';
import {
  approveStudentIdRequest,
  getStudentIdRequest,
  listSchoolVerifications,
  listStudentIdRequests,
  readStudentIdImage,
  rejectStudentIdRequest,
  revokeSchoolVerification,
} from '../services/school-review';
import { startSchoolTest, takeSchoolTest, testSchoolPassword } from '../services/sso';
import { approveSsoDraft, deleteSso, deleteSsoDraft, discoverSso, getSsoView, putSso, ssoInput } from '../services/sso-settings';
import { setBindingCookie } from './sso';
import {
  createSanction,
  liftSanction,
  listBansDueForReview,
  listSanctions,
  reviewSanction,
  sanctionInput,
  sanctionKindOf,
  type SanctionKind,
} from '../services/sanctions';
import { audiencesOf, proofBody } from '../lib/providers';
import {
  changeSchoolRole,
  inviteSchoolStaff,
  listSchoolStaff,
  removeSchoolStaff,
  resendSchoolInvite,
  schoolRole,
  withdrawSchoolInvite,
} from '../services/school-staff';
import { asAuthentication, authenticationResponse } from '../services/passkeys';
import { stepUpStaff } from '../services/profile';
import { adminMe, grantRole, holdsStaffRole, listStaff, reachOf, revokeGrant, roleCatalogue, type Permission } from '../services/staff';
import { AppError } from '../lib/errors';

const numberOrUndefined = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError('common.errValidation', { query: 'invalid' });
  return n;
};
const importBody = z.object({ action: z.enum(['preview', 'apply']), items: z.array(z.unknown()).min(1).max(500) });

/** `:id` of a school route: another school than the grant's does not exist. A platform-wide grant reaches any (the service checks). */
function schoolInReach(c: Context<AppEnv>): string {
  const id = c.req.param('id') ?? '';
  const scope = c.get('scope');
  if (!scope.global && !scope.schools.includes(id)) throw new AppError('common.errNotFound');
  return id;
}

/** For checks inside a handler: only a global grant counts. */
const holds = (c: Context<AppEnv>, permission: Permission): boolean => c.get('staff').perms.get(permission)?.global === true;

const isPlatformAdmin = (c: Context<AppEnv>): boolean => c.get('staff').grants.some((g) => g.role === 'platform_admin');

/** Locking ends a person's powers (no grants for a locked account), so a lower role must not be able to lock staff: that takes `staff.manage`. */
async function onlyAdminsMayTouchStaff(c: Context<AppEnv>, userId: string = c.req.param('id') ?? ''): Promise<void> {
  if (!holds(c, 'staff.manage') && (await holdsStaffRole(c.env, userId))) {
    throw new AppError('common.errForbidden');
  }
}

/** A security lock takes `users.lock`; a ban or suspension takes `users.ban` (docs/08 C1). The route itself only requires one of them. */
function mayImpose(c: Context<AppEnv>, kind: SanctionKind): void {
  if (!holds(c, kind === 'security_lock' ? 'users.lock' : 'users.ban')) throw new AppError('common.errForbidden');
}

/** `{ reason }` for an action that must say why (lock, lift, reject, revoke): trimmed, 1 to `max` characters. */
const reasonBody = (max: number) => z.object({ reason: z.string().trim().min(1).max(max) });

const passwordTest = z.object({ account: z.string().min(1).max(254).optional(), password: z.string().min(1).max(256).optional() });
export const adminRoutes = new Hono<AppEnv>()
  .use('/admin/*', requireStaff, adminLimit)
  // Who am I and what may I do: the admin app draws only what is allowed (the server checks every route again).
  .get('/admin/me', anyStaff, async (c) => c.json(await adminMe(c.env, c.get('session').userId, c.get('staff'))))
  // Reading personal data is recorded too (who looked, at whom). A search stores no query text (it is usually an address), only how many matched.
  // Step-up for the sensitive routes (middleware/admin.ts requireRecentAuth): a fresh passkey assertion (challenge from /auth/passkey/options),
  // or outside production the password / a provider token. It only refreshes the sign-in time of THIS session.
  .post('/admin/reauth', anyStaff, async (c) => {
    const body = parse(
      z.discriminatedUnion('type', [
        ...proofBody.options,
        z.object({ type: z.literal('passkey'), challengeId: z.string().min(1).max(128), response: authenticationResponse }),
      ]),
      await c.req.json(),
    );
    const proof = body.type === 'passkey' ? { ...body, response: asAuthentication(body.response) } : body;
    await stepUpStaff(c.env, c.get('session'), proof, audiencesOf(c.env));
    return c.body(null, 204);
  })
  // A platform administrator reads the whole list; the others who hold users.read only search it (services/admin.ts searchUsers).
  .get('/admin/users', need('users.read'), async (c) => {
    const { q, state, cursor } = c.req.query();
    const found = await searchUsers(c.env, { q, state, cursor }, isPlatformAdmin(c));
    await audit(c.env, {
      actorId: c.get('session').userId,
      actorKind: 'admin',
      action: q?.trim() ? 'admin.users_searched' : 'admin.users_listed',
      detail: { matches: found.users.length, ...(state ? { state } : {}) },
    });
    return c.json(found);
  })
  .get('/admin/users/:id', need('users.read'), async (c) => {
    const detail = await getUserDetail(c.env, c.req.param('id'));
    await audit(c.env, { actorId: c.get('session').userId, actorKind: 'admin', action: 'admin.user_viewed', targetId: c.req.param('id') });
    return c.json(detail);
  })
  .post('/admin/users/:id/lock', need('users.lock'), async (c) => {
    await onlyAdminsMayTouchStaff(c);
    const { reason } = parse(reasonBody(200), await c.req.json());
    await lockUser(c.env, c.get('session').userId, c.req.param('id'), reason);
    return c.body(null, 204);
  })
  .post('/admin/users/:id/unlock', need('users.lock'), async (c) => {
    await onlyAdminsMayTouchStaff(c);
    await unlockUser(c.env, c.get('session').userId, c.req.param('id'));
    return c.body(null, 204);
  })
  // ── sanctions (docs/08 §C): security lock, ban, suspension. The two routes above are the security_lock shortcut. ──
  // Internal notes are for the people who may impose sanctions (users.lock / users.ban); read-only support staff see none.
  .get('/admin/users/:id/sanctions', need('users.read'), async (c) => {
    const perms = c.get('staff').perms;
    const seesNotes = perms.has('users.ban') || perms.has('users.lock');
    const sanctions = await listSanctions(c.env, c.req.param('id'));
    return c.json({ sanctions: seesNotes ? sanctions : sanctions.map((x) => ({ ...x, internalNote: null })) });
  })
  // Tagged users.lock because every holder of users.ban also holds users.lock today; the kind decides the permission checked below.
  .post('/admin/users/:id/sanctions', need('users.lock'), async (c) => {
    const body = parse(sanctionInput, await c.req.json());
    mayImpose(c, body.kind);
    await onlyAdminsMayTouchStaff(c);
    return c.json(await createSanction(c.env, c.get('session').userId, c.req.param('id'), body), 201);
  })
  .post('/admin/sanctions/:id/lift', need('users.lock'), async (c) => {
    const { reason } = parse(reasonBody(300), await c.req.json());
    const target = await sanctionKindOf(c.env, c.req.param('id'));
    mayImpose(c, target.kind);
    await onlyAdminsMayTouchStaff(c, target.userId);
    await liftSanction(c.env, c.get('session').userId, c.req.param('id'), reason);
    return c.body(null, 204);
  })
  // Permanent bans are reviewed at least every two years (docs/08 C5): the list of the ones that are due, and the action that records a review.
  .get('/admin/sanctions/review-due', need('users.ban'), async (c) => c.json({ bans: await listBansDueForReview(c.env) }))
  .post('/admin/sanctions/:id/review', need('users.ban'), async (c) => {
    const target = await sanctionKindOf(c.env, c.req.param('id'));
    await onlyAdminsMayTouchStaff(c, target.userId);
    await reviewSanction(c.env, c.get('session').userId, c.req.param('id'));
    return c.body(null, 204);
  })
  .get('/admin/clients', need('clients.read'), async (c) => c.json({ clients: await listClients(c.env) }))
  // A school's own rows only for a school grant. The answer never carries the address hash (queryAudit).
  .get('/admin/audit', need('audit.read', ['school']), async (c) => {
    const scope = c.get('scope');
    const q = c.req.query();
    const before = q.before === undefined ? undefined : Number(q.before);
    if (before !== undefined && !Number.isFinite(before)) throw new AppError('common.errValidation', { before: 'invalid' });
    // `school`: one of those the person reaches, for the console's school picker.
    if (q.school && !scope.global && !scope.schools.includes(q.school)) throw new AppError('common.errNotFound');
    return c.json({
      events: await queryAudit(c.env, {
        actorId: q.actor,
        action: q.action,
        targetId: q.target,
        before,
        limit: q.limit ? Number(q.limit) || undefined : undefined,
        schoolIds: q.school ? [q.school] : scope.global ? undefined : scope.schools,
      }),
    });
  })
  .get('/admin/terms', need('terms.read'), async (c) => c.json({ terms: await listTerms(c.env) }))
  .post('/admin/terms/:document', need('terms.publish'), async (c) => {
    await publishTerms(c.env, c.get('session').userId, c.req.param('document'), parse(termsInput, await c.req.json()));
    return c.body(null, 204);
  })
  .get('/admin/settings', need('settings.read'), async (c) => c.json({ settings: await listSettings(c.env) }))
  .put('/admin/settings/:key', need('settings.write'), async (c) => {
    const { value } = parse(z.object({ value: z.string().max(64) }), await c.req.json());
    await putSetting(c.env, c.get('session').userId, c.req.param('key'), value);
    return c.body(null, 204);
  })
  .get('/admin/schools', need('schools.read', ['school']), async (c) => {
    const scope = c.get('scope');
    const ids = scope.global ? undefined : scope.schools;
    return c.json(await listSchools(c.env, { regionCode: c.req.query('region'), since: 0, ids, marks: scope.global }));
  })
  // Regions and cities are public reference data: nothing about any school.
  .get('/admin/regions', need('schools.read', ['school']), async (c) => c.json({ regions: await listAdminRegions(c.env) }))
  // The items of a list CycleUni publishes on GitHub, for the import form; nothing is written.
  .get('/admin/schools/source', need('schools.write'), async (c) => c.json({ items: await fetchSchoolList(c.req.query('url') ?? '') }))
  // ── a school's sign-in settings (services/sso-settings.ts) ──
  .get('/admin/schools/:id/sso', need('schools.sso', ['school']), async (c) =>
    c.json(await getSsoView(c.env, schoolInReach(c), c.get('scope').global)),
  )
  // A platform-wide grant saves live; a school's change of what decides whom to trust becomes a draft.
  .put('/admin/schools/:id/sso', need('schools.sso', ['school']), recent, async (c) => {
    const school = schoolInReach(c);
    const body = parse(ssoInput, await c.req.json());
    return c.json(await putSso(c.env, school, body, c.get('session').userId, c.get('scope').global));
  })
  .delete('/admin/schools/:id/sso', need('schools.sso'), recent, async (c) => {
    await deleteSso(c.env, c.req.param('id'), c.get('session').userId);
    return c.body(null, 204);
  })
  .post('/admin/schools/:id/sso/draft/approve', need('schools.sso'), recent, async (c) => {
    const { version } = parse(z.object({ version: z.number().int() }), await c.req.json());
    return c.json(await approveSsoDraft(c.env, c.req.param('id'), version, c.get('session').userId));
  })
  .delete('/admin/schools/:id/sso/draft', need('schools.sso', ['school']), recent, async (c) => {
    await deleteSsoDraft(c.env, schoolInReach(c), c.get('session').userId);
    return c.body(null, 204);
  })
  .post('/admin/schools/:id/sso/discover', need('schools.sso', ['school']), async (c) => {
    schoolInReach(c);
    const { issuer } = parse(z.object({ issuer: z.string().max(500) }), await c.req.json());
    return c.json(await discoverSso(c.env, issuer, c.get('session').userId));
  })
  // A sign-in that signs nobody in: the school's answer is kept for its starter (services/sso.ts finishTest). A password way
  // is tested here and now, with the account and password the administrator typed (testSchoolPassword).
  .post('/admin/schools/:id/sso/test', need('schools.sso', ['school']), recent, async (c) => {
    const body = parse(passwordTest, await c.req.json().catch(() => ({})));
    if (body.password !== undefined) {
      const input = { account: body.account ?? '', password: body.password };
      return c.json({ result: await testSchoolPassword(c.env, schoolInReach(c), c.get('session').userId, input) });
    }
    const { location, binding, testId } = await startSchoolTest(c.env, schoolInReach(c), c.get('session').userId);
    setBindingCookie(c, binding);
    return c.json({ location, testId });
  })
  .get('/admin/schools/:id/sso/test/:testId', need('schools.sso', ['school']), async (c) =>
    c.json(await takeSchoolTest(c.env, schoolInReach(c), c.get('session').userId, c.req.param('testId'))),
  )
  // ── a school's administrators and invitations (services/school-staff.ts) ──
  .get('/admin/schools/:id/staff', need('school_staff.read', ['school']), async (c) =>
    c.json(await listSchoolStaff(c.env, schoolInReach(c))),
  )
  .post('/admin/schools/:id/staff', need('school_staff.manage', ['school']), recent, async (c) => {
    const school = schoolInReach(c);
    const body = parse(z.object({ email: z.string().trim().max(254).pipe(z.email()), role: schoolRole }), await c.req.json());
    const made = await inviteSchoolStaff(c.env, c.get('session').userId, school, body, {
      direct: c.get('scope').global,
      acceptLanguage: c.req.header('Accept-Language'),
    });
    return c.json(made, 201);
  })
  .patch('/admin/schools/:id/staff/:grantId', need('school_staff.manage', ['school']), recent, async (c) => {
    const school = schoolInReach(c);
    const { role } = parse(z.object({ role: schoolRole }), await c.req.json());
    await changeSchoolRole(c.env, c.get('session').userId, school, c.req.param('grantId'), role, c.get('scope').global);
    return c.body(null, 204);
  })
  .delete('/admin/schools/:id/staff/:grantId', need('school_staff.manage', ['school']), recent, async (c) => {
    await removeSchoolStaff(c.env, c.get('session').userId, schoolInReach(c), c.req.param('grantId'), c.get('scope').global);
    return c.body(null, 204);
  })
  .delete('/admin/schools/:id/invitations/:inviteId', need('school_staff.manage', ['school']), recent, async (c) => {
    await withdrawSchoolInvite(c.env, c.get('session').userId, schoolInReach(c), c.req.param('inviteId'));
    return c.body(null, 204);
  })
  .post('/admin/schools/:id/invitations/:inviteId/resend', need('school_staff.manage', ['school']), recent, async (c) =>
    c.json({
      invitation: await resendSchoolInvite(
        c.env,
        c.get('session').userId,
        schoolInReach(c),
        c.req.param('inviteId'),
        c.req.header('Accept-Language'),
      ),
    }),
  )
  // ── student-ID review and school verifications (docs/06-school-verification.md §7) ──
  .get('/admin/student-id-requests', need('student_id.review', ['region', 'school']), async (c) => {
    const q = c.req.query();
    return c.json(
      await listStudentIdRequests(
        c.env,
        {
          status: q.status,
          region: q.region,
          school: q.school,
          before: numberOrUndefined(q.before),
          limit: numberOrUndefined(q.limit),
        },
        reachOf(c.get('scope')),
      ),
    );
  })
  .get('/admin/student-id-requests/:id', need('student_id.review', ['region', 'school']), async (c) =>
    c.json(await getStudentIdRequest(c.env, c.req.param('id'), reachOf(c.get('scope')))),
  )
  .get('/admin/student-id-requests/:id/image', need('student_id.review', ['region', 'school']), recent, async (c) => {
    const obj = await readStudentIdImage(c.env, c.get('session').userId, c.req.param('id'), reachOf(c.get('scope')));
    // A private photo: never cached, never sniffed, never allowed to run anything even if the bytes were not an image.
    return new Response(obj.body, {
      headers: {
        'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  })
  .post('/admin/student-id-requests/:id/approve', need('student_id.review', ['region', 'school']), async (c) => {
    await approveStudentIdRequest(c.env, c.get('session').userId, c.req.param('id'), reachOf(c.get('scope')));
    return c.body(null, 204);
  })
  .post('/admin/student-id-requests/:id/reject', need('student_id.review', ['region', 'school']), async (c) => {
    const { reason } = parse(reasonBody(500), await c.req.json());
    await rejectStudentIdRequest(c.env, c.get('session').userId, c.req.param('id'), reason, reachOf(c.get('scope')));
    return c.body(null, 204);
  })
  .get('/admin/school-verifications', need('school_verification.read', ['region', 'school']), async (c) => {
    const q = c.req.query();
    return c.json(
      await listSchoolVerifications(
        c.env,
        {
          user: q.user,
          region: q.region,
          school: q.school,
          active: q.active,
          before: numberOrUndefined(q.before),
          limit: numberOrUndefined(q.limit),
        },
        reachOf(c.get('scope')),
      ),
    );
  })
  .post('/admin/school-verifications/:id/revoke', need('school_verification.revoke', ['region', 'school']), async (c) => {
    const { reason } = parse(reasonBody(200), await c.req.json());
    await revokeSchoolVerification(c.env, c.get('session').userId, c.req.param('id'), reason, reachOf(c.get('scope')));
    return c.body(null, 204);
  })
  // ── staff roles (docs/07-admin-roles.md): platform administrators only ──
  .get('/admin/staff/roles', anyStaff, (c) => c.json({ roles: roleCatalogue() }))
  .get('/admin/staff', need('staff.read'), async (c) =>
    c.json({ staff: await listStaff(c.env, { user: c.req.query('user'), role: c.req.query('role') }) }),
  )
  .post('/admin/staff', need('staff.manage'), recent, async (c) => {
    const body = parse(
      z.object({
        userId: z.string().min(1).max(64),
        role: z.string().min(1).max(40),
        scopeType: z.enum(['global', 'region', 'school']).optional(),
        scopeValue: z.string().max(40).optional(),
      }),
      await c.req.json(),
    );
    return c.json(await grantRole(c.env, c.get('session').userId, body), 201);
  })
  .delete('/admin/staff/:id', need('staff.manage'), recent, async (c) => {
    await revokeGrant(c.env, c.get('session').userId, decodeURIComponent(c.req.param('id')));
    return c.body(null, 204);
  })
  // One school at a time (docs/00 §5.3): same planner and writer as the import, plus one audit row per edit. Never a delete: close it with is_active false.
  .post('/admin/schools', need('schools.write'), async (c) => {
    const r = await saveSchool(c.env, { create: await c.req.json() });
    if (r.report.errors.length > 0 || !r.school) return c.json(r.report, 422);
    await audit(c.env, {
      actorId: c.get('session').userId,
      actorKind: 'admin',
      action: 'admin.school_create',
      targetId: r.school.id,
      schoolId: r.school.id,
      detail: { active: r.school.isActive },
    });
    return c.json({ school: r.school }, 201);
  })
  .put('/admin/schools/:id', need('schools.write'), async (c) => {
    const r = await saveSchool(c.env, { id: c.req.param('id'), edit: parse(schoolEdit, await c.req.json()) });
    if (r.report.errors.length > 0 || !r.school) return c.json(r.report, 422);
    if (r.changes.length > 0) {
      await audit(c.env, {
        actorId: c.get('session').userId,
        actorKind: 'admin',
        action: 'admin.school_edit',
        targetId: r.school.id,
        schoolId: r.school.id,
        detail: { changes: r.changes },
      });
    }
    return c.json({ school: r.school, changes: r.changes });
  })
  // Same shape as the old SchoolList bulk import; `preview` plans without writing, `apply` writes only when nothing in the batch is invalid.
  .post('/admin/schools/import', need('schools.write'), async (c) => {
    const body = parse(importBody, await c.req.json());
    const report = await importSchools(c.env, body.items, body.action === 'apply');
    if (report.applied) {
      // One row for the whole batch: it belongs to a school only when the batch changed just one.
      const changed = [...report.created, ...report.modified.map((m) => m.id)];
      await audit(c.env, {
        actorId: c.get('session').userId,
        actorKind: 'admin',
        action: 'admin.schools_import',
        ...(changed.length === 1 && changed[0] ? { schoolId: changed[0] } : {}),
        detail: { created: report.created.length, modified: report.modified.length },
      });
    }
    return c.json(report, report.errors.length > 0 ? 422 : 200);
  });
