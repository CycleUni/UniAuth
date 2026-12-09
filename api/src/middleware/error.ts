import type { ErrorHandler, NotFoundHandler } from 'hono';
import { AppError } from '../lib/errors';
import type { AppEnv } from '../env';

export const errorHandler: ErrorHandler<AppEnv> = (e, c) => {
  if (e instanceof AppError) {
    return c.json({ error: { code: e.code, ...(e.fields ? { fields: e.fields } : {}), ...e.extra } }, e.status);
  }
  console.error('unhandled', e);
  return c.json({ error: { code: 'common.errInternal' } }, 500);
};

export const notFound: NotFoundHandler<AppEnv> = (c) => c.json({ error: { code: 'common.errNotFound' } }, 404);
