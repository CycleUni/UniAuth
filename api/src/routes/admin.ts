import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { parse } from '../lib/validate';
import { requireAdmin } from '../middleware/admin';
import { audit } from '../services/audit';
import { importSchools, listSchools } from '../services/schools';
import { deleteSso, getSso, putSso, ssoInput } from '../services/sso';
import { AppError } from '../lib/errors';

const importBody = z.object({ action: z.enum(['preview', 'apply']), items: z.array(z.unknown()).min(1).max(500) });

export const adminRoutes = new Hono<AppEnv>()
  .use('/admin/*', requireAdmin)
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
