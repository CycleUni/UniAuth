/**
 * Hono app. Everything lives under /account/api; the rest of /account/* is static pages (added with web/). The
 * paths outside /account are /.well-known/webauthn (related origins for passkeys) and /.well-known/web-identity (FedCM).
 */
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv } from './env';
import { errorHandler, notFound } from './middleware/error';
import { sameOriginGuard } from './middleware/origin';
import { adminRoutes } from './routes/admin';
import { authRoutes } from './routes/auth';
import { meRoutes } from './routes/me';
import { ssoRoutes } from './routes/sso';
import { staffInviteRoutes } from './routes/staffInvites';
import { authorizeRoutes } from './routes/authorize';
import { fedcmRoutes, webIdentity } from './routes/fedcm';
import { oauthRedirectRoutes } from './routes/oauthRedirect';
import { configRoutes } from './routes/config';
import { FEDCM_PATH } from './lib/sessionCookie';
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

const crossOriginResource: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header('Cross-Origin-Resource-Policy', 'cross-origin');
};

const api = new Hono<AppEnv>()
  // The providers' redirect callbacks are cross-site POSTs: they are bound by state, not by origin (routes/oauthRedirect.ts).
  .route('/', oauthRedirectRoutes)
  // The browser's own FedCM requests are cross-site by design; routes/fedcm.ts has its own checks.
  .route('/', fedcmRoutes)
  .use('*', sameOriginGuard)
  .route('/', configRoutes)
  .route('/', authRoutes)
  .route('/', authorizeRoutes)
  .route('/', adminRoutes)
  .route('/', meRoutes)
  .route('/', ssoRoutes)
  .route('/', staffInviteRoutes)
  .get('/health', (c) => c.json({ ok: true }));

export const app = new Hono<AppEnv>()
  // One database client per request (src/db/index.ts), closed after the response.
  .use('*', (c, next) => withDb(executionCtxOf(c), next))
  // Outside secureHeaders, whose same-origin resource policy would stop the browser from using these answers for a product's page.
  .use(`${FEDCM_PATH}/*`, crossOriginResource)
  .use('/.well-known/web-identity', crossOriginResource)
  .use('*', secureHeaders())
  .use('*', async (c, next) => {
    await next();
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
  })
  // Not under /account: browsers fetch this from the RP ID's origin (docs/02-rpc-api.md §3.5). Public, no cookies, edge-cached.
  .get('/.well-known/webauthn', ipApiLimit, (c) =>
    edgeCached(c, 'well-known/webauthn', async () => c.json({ origins: await relatedOrigins(c.env) }), 'public, max-age=300'),
  )
  // Where a browser checks that cycleuni.com stands behind the FedCM config file (routes/fedcm.ts). Must be on the registrable domain.
  .get('/.well-known/web-identity', ipApiLimit, (c) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(webIdentity(c.env));
  })
  .route(API_PREFIX, api);

app.onError(errorHandler);
app.notFound(notFound);

/**
 * Hono files the routes into its router at the first match. Done here, when the isolate starts: start-up is not part of any request's
 * CPU time, and is often over before the first request arrives.
 */
app.router.match('GET', '/');
