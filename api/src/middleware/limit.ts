import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { ipKey } from '../services/limits';

/** Every /auth body is a few hundred bytes (the largest, a WebAuthn response or an ID token, a few KB): anything bigger is refused unread. */
export const AUTH_BODY_LIMIT = 16 * 1024;

export const smallBody = bodyLimit({
  maxSize: AUTH_BODY_LIMIT,
  onError: (c) => c.json({ error: { code: 'common.errValidation', fields: { _: 'too_big' } } }, 413),
});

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

/**
 * Per client address for endpoints that need no session (token links, public settings, school lists): reads 1500 a minute, changes
 * 300 (campus-NAT sized, far above one person, far below a script). Keyed by `ipKey` (an IPv6 /64). No address (local runs) = no limit.
 * The platform counter costs no D1, KV or Durable Object call.
 */
export const ipApiLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const ip = c.req.header('CF-Connecting-IP');
  if (ip) {
    const write = c.req.method !== 'GET' && c.req.method !== 'HEAD';
    const binding = write ? c.env.UNIAUTH_API_WRITE_LIMIT : c.env.UNIAUTH_API_READ_LIMIT;
    if (!(await binding.limit({ key: `${write ? 'w' : 'r'}:${ipKey(ip)}` })).success) throw new AppError('common.errThrottled');
  }
  await next();
};
