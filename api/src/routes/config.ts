import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { edgeCached } from '../lib/edgeCache';
import { ipApiLimit } from '../middleware/limit';
import { termsVersions } from '../services/consents';
import { listPublicSchools } from '../services/schools';

/** GET /config: public settings the hosted login page needs (docs/02-rpc-api.md §6.1). */
export const configRoutes = new Hono<AppEnv>()
  .get('/config', ipApiLimit, (c) =>
    // Edge-cached for five minutes (publishing a terms version deletes the key of its own data centre).
    edgeCached(c, 'config', async () => {
      const terms = await termsVersions(c.env);
      return c.json({
        about: { cycleuni: c.env.ABOUT_CYCLEUNI, unibooks: c.env.ABOUT_UNIBOOKS, unicou: c.env.ABOUT_UNICOU },
        terms,
        turnstile_site_key: c.env.TURNSTILE_SITE_KEY,
        google_client_ids: c.env.GOOGLE_CLIENT_IDS.split(',').filter(Boolean),
        apple_services_id: c.env.APPLE_SERVICES_ID,
        apple_enabled: c.env.APPLE_CLIENT_IDS !== '' || c.env.APPLE_SERVICES_ID !== '',
      });
    }),
  )
  // Public school names (no domains, no SSO). Cacheable: a school list changes rarely; `version` moves with every change.
  .get('/schools', ipApiLimit, (c) => {
    const region = c.req.query('region')?.trim().toUpperCase() ?? '';
    // Only a region that looks like a code gets a key of its own; anything else is answered without the cache.
    const compute = async () => c.json(await listPublicSchools(c.env, region || undefined));
    if (region && !/^[A-Z]{2,8}$/.test(region)) return compute();
    return edgeCached(c, region ? `schools?region=${region}` : 'schools', compute);
  });
