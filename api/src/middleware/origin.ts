import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';

/**
 * CSRF guard for cookie-authenticated writes (docs/02-rpc-api.md §8): a browser-sent Origin must be our own origin, and a
 * request the browser marks cross-site is refused. Requests with neither header (curl, tests) pass; they carry no ambient cookie.
 */
export const sameOriginGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('Origin');
    if (origin !== undefined && origin !== c.env.SITE_ORIGIN) throw new AppError('common.errForbiddenOrigin');
    if (c.req.header('Sec-Fetch-Site') === 'cross-site') throw new AppError('common.errForbiddenOrigin');
  }
  await next();
};
