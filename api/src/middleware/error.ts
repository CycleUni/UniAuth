import type { ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { describeError } from '../lib/describeError';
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
  console.error('unhandled', describeError(e));
  return c.json({ error: { code: 'common.errInternal' } }, 500);
};

/**
 * The API answers its error envelope. Any other path that begins with /account (the route is `cycleuni.com/account*`, so /accounts too)
 * has no file in the hosted pages (wrangler.jsonc `assets`): a page address gets the "not found" page, a missing file just the status.
 * Never stored: while a deploy spreads, a page of the new version may ask for a bundle where only the old one is known, and the next try
 * must reach the server again.
 */
export const notFound: NotFoundHandler<AppEnv> = async (c) => {
  if (!c.req.path.startsWith('/account') || /^\/account\/api(\/|$)/.test(c.req.path)) {
    return c.json({ error: { code: 'common.errNotFound' } }, 404);
  }
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  const isFile = /\.[a-z0-9]+$/i.test(c.req.path);
  // A fresh request: the visitor's own conditions (If-None-Match, Range) are about another address.
  const page = isFile ? null : await c.env.ASSETS.fetch(new URL('/404', c.req.url));
  if (!page?.ok) return new Response('Not found', { status: 404, headers });
  for (const name of ['Content-Type', 'Content-Security-Policy']) {
    const value = page.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(page.body, { status: 404, headers });
};
