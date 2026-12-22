/**
 * Hono app. Everything lives under /account/api; the rest of /account/* is static pages (added with web/). The one path
 * outside /account is /.well-known/webauthn (related origins for passkeys).
 */
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv } from './env';
import { errorHandler, notFound } from './middleware/error';
import { sameOriginGuard } from './middleware/origin';
import { adminRoutes } from './routes/admin';
import { authRoutes } from './routes/auth';
import { meRoutes } from './routes/me';
import { ssoRoutes } from './routes/sso';
import { authorizeRoutes } from './routes/authorize';
import { oauthRedirectRoutes } from './routes/oauthRedirect';
import { configRoutes } from './routes/config';
import { edgeCached } from './lib/edgeCache';
import { ipApiLimit } from './middleware/limit';
import { relatedOrigins } from './services/wellknown';
import { withDb } from './db';

export const API_PREFIX = '/account/api';

/** `c.executionCtx` throws when the request was made without one (`app.request` in tests). */
function executionCtxOf(c: { readonly executionCtx: { waitUntil(p: Promise<unknown>): void } }) {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

const api = new Hono<AppEnv>()
  // The providers' redirect callbacks are cross-site POSTs: they are bound by state, not by origin (routes/oauthRedirect.ts).
  .route('/', oauthRedirectRoutes)
  .use('*', sameOriginGuard)
  .route('/', configRoutes)
  .route('/', authRoutes)
  .route('/', authorizeRoutes)
  .route('/', adminRoutes)
  .route('/', meRoutes)
  .route('/', ssoRoutes)
  .get('/health', (c) => c.json({ ok: true }));

export const app = new Hono<AppEnv>()
  // One database client per request (src/db/index.ts), closed after the response.
  .use('*', (c, next) => withDb(executionCtxOf(c), next))
  .use('*', secureHeaders())
  .use('*', async (c, next) => {
    await next();
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
  })
  // Not under /account: browsers fetch this from the RP ID's origin (docs/02-rpc-api.md §3.5). Public, no cookies, edge-cached.
  .get('/.well-known/webauthn', ipApiLimit, (c) =>
    edgeCached(c, 'well-known/webauthn', async () => c.json({ origins: await relatedOrigins(c.env) }), 'public, max-age=300'),
  )
  .route(API_PREFIX, api);

app.onError(errorHandler);
app.notFound(notFound);
