import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { COOKIE_NAME, readSession } from '../services/sessions';

export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await readSession(c.env, getCookie(c, COOKIE_NAME));
  if (!session) throw new AppError('common.errUnauthorized');
  c.set('session', session);
  await next();
};
