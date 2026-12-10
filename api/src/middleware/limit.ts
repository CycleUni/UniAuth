import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';

/**
 * Per signed-in user, after requireSession: reads 60 a minute, changes 30 (the account center never needs more by hand).
 * The platform counter is per key and per location, so a hit costs no Durable Object or D1 call.
 */
export const userLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const write = c.req.method !== 'GET' && c.req.method !== 'HEAD';
  const binding = write ? c.env.UNIAUTH_LIMIT_30_PER_MIN : c.env.UNIAUTH_LIMIT_60_PER_MIN;
  const key = `${write ? 'w' : 'r'}:${c.get('session').userId}`;
  if (!(await binding.limit({ key })).success) throw new AppError('common.errThrottled');
  await next();
};

/** Per administrator, after requireAdmin: 60 a minute, reads and changes together. */
export const adminLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!(await c.env.UNIAUTH_LIMIT_60_PER_MIN.limit({ key: `admin:${c.get('session').userId}` })).success) {
    throw new AppError('common.errThrottled');
  }
  await next();
};
