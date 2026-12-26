import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { COOKIE_NAME, readSessionWith } from '../services/sessions';

type Columns = Parameters<typeof readSessionWith>[2];

/** The session, with the route's own `columns` read by the same statement (`readSessionWith`): the handler finds them in `c.get('carried')`. */
export const requireSessionWith =
  (columns: (c: Context<AppEnv>) => Columns | Promise<Columns>): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const sid = getCookie(c, COOKIE_NAME);
    const read = sid ? await readSessionWith(c.env, sid, await columns(c)) : null;
    if (!read) throw new AppError('common.errUnauthorized');
    c.set('session', read.session);
    c.set('carried', read.carried);
    await next();
  };

export const requireSession = requireSessionWith(() => ({}));
