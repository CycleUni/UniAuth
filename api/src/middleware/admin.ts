import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { requireSession } from './session';

/** Platform administrators only (is_platform_admin). In production the session must also carry a passkey. */
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  await requireSession(c, async () => {
    const row = await c.env.UNIAUTH_DB.prepare('SELECT is_platform_admin FROM users WHERE id = ?')
      .bind(c.get('session').userId)
      .first<{ is_platform_admin: number }>();
    if (row?.is_platform_admin !== 1) throw new AppError('common.errForbidden');
    // Administrators sign in with a passkey in production (a stolen password or Google session is not enough).
    if (c.env.ENVIRONMENT === 'production' && !c.get('session').amr.includes('passkey')) throw new AppError('auth.errSecondFactorRequired');
    await next();
  });
};
