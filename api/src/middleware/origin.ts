import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { COOKIE_NAME } from '../services/sessions';

/**
 * CSRF guard for cookie-authenticated writes (docs/02-rpc-api.md §8; docs/16-hardening.md §6):
 *  - a browser-sent Origin must be our own origin, and a request the browser marks cross-site is refused;
 *  - a write that carries the session cookie must say where it comes from: a browser (it identifies itself with `Mozilla/`) that sends
 *    neither Origin nor Sec-Fetch-Site is refused (modern browsers always send one of them on a write);
 *  - a write that carries the session cookie and a body must be `application/json`: a plain HTML form or a text/plain fetch cannot make
 *    that request without a CORS preflight, which this API never grants.
 * Requests without the session cookie, and non-browser callers (curl, tests), pass: they have no ambient credential to abuse.
 */
export const sameOriginGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  const method = c.req.method;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const origin = c.req.header('Origin');
    const site = c.req.header('Sec-Fetch-Site');
    if (origin !== undefined && origin !== c.env.SITE_ORIGIN) throw new AppError('common.errForbiddenOrigin');
    if (site === 'cross-site') throw new AppError('common.errForbiddenOrigin');
    if (c.req.header('Cookie')?.includes(`${COOKIE_NAME}=`)) {
      if (origin === undefined && site === undefined && /\bMozilla\//.test(c.req.header('User-Agent') ?? '')) {
        throw new AppError('common.errForbiddenOrigin');
      }
      // An empty body carries nothing to forge: browsers send Content-Length: 0 (and no Content-Type) for a bodyless
      // write such as sign-out, while the runtime still exposes a body stream — that must not read as a form post.
      const hasBody = c.req.raw.body !== null && c.req.header('Content-Length') !== '0';
      if (hasBody && !/^application\/json\s*(;|$)/i.test(c.req.header('Content-Type') ?? '')) {
        throw new AppError('common.errUnsupportedMediaType');
      }
    }
  }
  await next();
};
