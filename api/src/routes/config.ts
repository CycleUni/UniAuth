import { Hono } from 'hono';
import type { AppEnv } from '../env';

/** GET /config: public settings the hosted login page needs (docs/02-rpc-api.md §6.1). */
export const configRoutes = new Hono<AppEnv>().get('/config', (c) =>
  c.json({
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY,
    google_client_ids: c.env.GOOGLE_CLIENT_IDS.split(',').filter(Boolean),
    apple_services_id: c.env.APPLE_SERVICES_ID,
    apple_enabled: c.env.APPLE_CLIENT_IDS !== '' || c.env.APPLE_SERVICES_ID !== '',
  }),
);
