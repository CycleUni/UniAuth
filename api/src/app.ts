/** Hono app. Everything lives under /account/api/v1; the rest of /account/* is static pages (added with web/). */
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
import { configRoutes } from './routes/config';

export const API_PREFIX = '/account/api/v1';

const api = new Hono<AppEnv>()
  .use('*', sameOriginGuard)
  .route('/', configRoutes)
  .route('/', authRoutes)
  .route('/', authorizeRoutes)
  .route('/', adminRoutes)
  .route('/', meRoutes)
  .route('/', ssoRoutes)
  .get('/health', (c) => c.json({ ok: true }));

export const app = new Hono<AppEnv>()
  .use('*', secureHeaders())
  .use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  })
  .route(API_PREFIX, api);

app.onError(errorHandler);
app.notFound(notFound);
