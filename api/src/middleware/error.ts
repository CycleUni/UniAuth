import type { ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { AppError } from '../lib/errors';
import type { AppEnv } from '../env';

export const errorHandler: ErrorHandler<AppEnv> = (e, c) => {
  // c.req.json() on a malformed body: the client's mistake, not ours.
  if (e instanceof SyntaxError || (e instanceof HTTPException && e.status === 400)) {
    return c.json({ error: { code: 'common.errValidation', fields: { _: 'invalid_json' } } }, 400);
  }
  if (e instanceof AppError) {
    return c.json({ error: { code: e.code, ...(e.fields ? { fields: e.fields } : {}), ...e.extra } }, e.status);
  }
  if (e instanceof HTTPException)
    return c.json({ error: { code: e.status === 404 ? 'common.errNotFound' : 'common.errValidation' } }, e.status);
  console.error('unhandled', e);
  return c.json({ error: { code: 'common.errInternal' } }, 500);
};

export const notFound: NotFoundHandler<AppEnv> = (c) => c.json({ error: { code: 'common.errNotFound' } }, 404);
