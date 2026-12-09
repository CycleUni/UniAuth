import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { requireSession } from './session';

/** Platform administrators only (is_platform_admin). A passkey second step is added with the passkey work. */
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  await requireSession(c, async () => {
    const row = await c.env.UNIAUTH_DB.prepare('SELECT is_platform_admin FROM users WHERE id = ?')
      .bind(c.get('session').userId)
      .first<{ is_platform_admin: number }>();
    if (row?.is_platform_admin !== 1) throw new AppError('common.errForbidden');
    await next();
  });
};
