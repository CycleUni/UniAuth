/** The invited person's side of a school invitation: the page behind the mailed link. The token travels in a POST body only. */
import { Hono } from 'hono';
import * as z from 'zod';
import type { AppEnv } from '../env';
import { parse } from '../lib/validate';
import { ipApiLimit, smallBody, userLimit } from '../middleware/limit';
import { requireSession } from '../middleware/session';
import { acceptStaffInvite, previewStaffInvite } from '../services/school-staff';

const link = z.object({ id: z.string().min(1).max(64), token: z.string().min(1).max(256) });

export const staffInviteRoutes = new Hono<AppEnv>()
  .use('/staff-invites/*', smallBody)
  .post('/staff-invites/preview', ipApiLimit, async (c) => c.json(await previewStaffInvite(c.env, parse(link, await c.req.json()))))
  .post('/staff-invites/accept', ipApiLimit, requireSession, userLimit, async (c) =>
    c.json(await acceptStaffInvite(c.env, c.get('session'), parse(link, await c.req.json()))),
  );
