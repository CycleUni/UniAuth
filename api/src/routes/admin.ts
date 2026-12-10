import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { parse } from '../lib/validate';
import { requireAdmin } from '../middleware/admin';
import { adminLimit } from '../middleware/limit';
import { audit } from '../services/audit';
import {
  clientPatch,
  getUserDetail,
  listClients,
  listSettings,
  listTerms,
  publishTerms,
  termsInput,
  lockUser,
  patchClient,
  putSetting,
  queryAudit,
  searchUsers,
  unlockUser,
} from '../services/admin';
import { importSchools, listSchools } from '../services/schools';
import {
  approveStudentIdRequest,
  getStudentIdRequest,
  listSchoolVerifications,
  listStudentIdRequests,
  readStudentIdImage,
  rejectStudentIdRequest,
  revokeSchoolVerification,
} from '../services/school-review';
import { deleteSso, getSso, putSso, ssoInput } from '../services/sso';
import { AppError } from '../lib/errors';

const numberOrUndefined = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError('common.errValidation', { query: 'invalid' });
  return n;
};
const importBody = z.object({ action: z.enum(['preview', 'apply']), items: z.array(z.unknown()).min(1).max(500) });

export const adminRoutes = new Hono<AppEnv>()
  .use('/admin/*', requireAdmin, adminLimit)
  .get('/admin/users', async (c) => c.json({ users: await searchUsers(c.env, c.req.query('q') ?? '') }))
  .get('/admin/users/:id', async (c) => c.json(await getUserDetail(c.env, c.req.param('id'))))
  .post('/admin/users/:id/lock', async (c) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(1).max(200) }), await c.req.json());
    await lockUser(c.env, c.get('session').userId, c.req.param('id'), reason);
    return c.body(null, 204);
  })
  .post('/admin/users/:id/unlock', async (c) => {
    await unlockUser(c.env, c.get('session').userId, c.req.param('id'));
    return c.body(null, 204);
  })
  .get('/admin/clients', async (c) => c.json({ clients: await listClients(c.env) }))
  .patch('/admin/clients/:id', async (c) =>
    c.json({ client: await patchClient(c.env, c.get('session').userId, c.req.param('id'), parse(clientPatch, await c.req.json())) }),
  )
  .get('/admin/audit', async (c) => {
    const q = c.req.query();
    const before = q.before === undefined ? undefined : Number(q.before);
    if (before !== undefined && !Number.isFinite(before)) throw new AppError('common.errValidation', { before: 'invalid' });
    return c.json({
      events: await queryAudit(c.env, {
        actorId: q.actor,
        action: q.action,
        targetId: q.target,
        before,
        limit: q.limit ? Number(q.limit) || undefined : undefined,
      }),
    });
  })
  .get('/admin/terms', async (c) => c.json({ terms: await listTerms(c.env) }))
  .post('/admin/terms/:document', async (c) => {
    await publishTerms(c.env, c.get('session').userId, c.req.param('document'), parse(termsInput, await c.req.json()));
    return c.body(null, 204);
  })
  .get('/admin/settings', async (c) => c.json({ settings: await listSettings(c.env) }))
  .put('/admin/settings/:key', async (c) => {
    const { value } = parse(z.object({ value: z.string().max(64) }), await c.req.json());
    await putSetting(c.env, c.get('session').userId, c.req.param('key'), value);
    return c.body(null, 204);
  })
  .get('/admin/schools', async (c) => c.json(await listSchools(c.env, { regionCode: c.req.query('region'), since: 0 })))
  .get('/admin/schools/:id/sso', async (c) => {
    const config = await getSso(c.env, c.req.param('id'));
    if (!config) throw new AppError('common.errNotFound');
    return c.json({ sso: config });
  })
  .put('/admin/schools/:id/sso', async (c) =>
    c.json({ sso: await putSso(c.env, c.req.param('id'), parse(ssoInput, await c.req.json()), c.get('session').userId) }),
  )
  .delete('/admin/schools/:id/sso', async (c) => {
    await deleteSso(c.env, c.req.param('id'), c.get('session').userId);
    return c.body(null, 204);
  })
  // ── student-ID review and school verifications (docs/06-school-verification.md §7) ──
  .get('/admin/student-id-requests', async (c) => {
    const q = c.req.query();
    return c.json(
      await listStudentIdRequests(c.env, {
        status: q.status,
        region: q.region,
        school: q.school,
        before: numberOrUndefined(q.before),
        limit: numberOrUndefined(q.limit),
      }),
    );
  })
  .get('/admin/student-id-requests/:id', async (c) => c.json(await getStudentIdRequest(c.env, c.req.param('id'))))
  .get('/admin/student-id-requests/:id/image', async (c) => {
    const obj = await readStudentIdImage(c.env, c.get('session').userId, c.req.param('id'));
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
  .post('/admin/student-id-requests/:id/approve', async (c) => {
    await approveStudentIdRequest(c.env, c.get('session').userId, c.req.param('id'));
    return c.body(null, 204);
  })
  .post('/admin/student-id-requests/:id/reject', async (c) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(1).max(500) }), await c.req.json());
    await rejectStudentIdRequest(c.env, c.get('session').userId, c.req.param('id'), reason);
    return c.body(null, 204);
  })
  .get('/admin/school-verifications', async (c) => {
    const q = c.req.query();
    return c.json(
      await listSchoolVerifications(c.env, {
        user: q.user,
        region: q.region,
        school: q.school,
        active: q.active,
        before: numberOrUndefined(q.before),
        limit: numberOrUndefined(q.limit),
      }),
    );
  })
  .post('/admin/school-verifications/:id/revoke', async (c) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(1).max(200) }), await c.req.json());
    await revokeSchoolVerification(c.env, c.get('session').userId, c.req.param('id'), reason);
    return c.body(null, 204);
  })
  // Same shape as the old SchoolList bulk import; `preview` plans without writing, `apply` writes only when nothing in the batch is invalid.
  .post('/admin/schools/import', async (c) => {
    const body = parse(importBody, await c.req.json());
    const report = await importSchools(c.env, body.items, body.action === 'apply');
    if (report.applied) {
      await audit(c.env, {
        actorId: c.get('session').userId,
        actorKind: 'admin',
        action: 'admin.schools_import',
        detail: { created: report.created.length, modified: report.modified.length },
      });
    }
    return c.json(report, report.errors.length > 0 ? 422 : 200);
  });
