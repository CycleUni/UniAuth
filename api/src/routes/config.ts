import { Hono } from 'hono';
import type { AppEnv } from '../env';

/** GET /config: public settings the hosted login page needs (docs/02-rpc-api.md §6.1). */
export const configRoutes = new Hono<AppEnv>().get('/config', async (c) => {
  const rows = await c.env.UNIAUTH_DB.prepare("SELECT key, value FROM platform_settings WHERE key LIKE 'terms.%'").all<{
    key: string;
    value: string;
  }>();
  return c.json({
    about: { cycleuni: c.env.ABOUT_CYCLEUNI, unibooks: c.env.ABOUT_UNIBOOKS, unicou: c.env.ABOUT_UNICOU },
    terms: Object.fromEntries(rows.results.map((r) => [r.key.slice(6), r.value])),
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY,
    google_client_ids: c.env.GOOGLE_CLIENT_IDS.split(',').filter(Boolean),
    apple_services_id: c.env.APPLE_SERVICES_ID,
    apple_enabled: c.env.APPLE_CLIENT_IDS !== '' || c.env.APPLE_SERVICES_ID !== '',
  });
});
