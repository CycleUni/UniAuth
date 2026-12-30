/**
 * /sso/* — sign in with the school's account. `start` and `callback` are browser navigations, so a failure is a redirect to
 * the sign-in page with `sso_error=<code>`, not a JSON body.
 */
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import * as z from 'zod';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { parse } from '../lib/validate';
import { ipApiLimit } from '../middleware/limit';
import { ipLimit } from '../services/limits';
import { setSessionCookie } from '../lib/sessionCookie';
import { COOKIE_NAME, createSession } from '../services/sessions';
import { edgeCached } from '../lib/edgeCache';
import { pickMailLang } from '../mail/locales';
import { finishSchoolSignIn, listSsoSchools, startSchoolSignIn } from '../services/sso';
import { toSecondStep } from './secondStep';

/** Binds a sign-in to the browser that started it; sent back on the provider's top-level redirect (SameSite=Lax). */
const BINDING = '__Secure-ua_sso';
const BINDING_COOKIE = { path: '/account', httpOnly: true, secure: true, sameSite: 'Lax' } as const;
export const setBindingCookie = (c: Context<AppEnv>, binding: string) => {
  setCookie(c, BINDING, binding, { ...BINDING_COOKIE, maxAge: 600 });
};

const startQuery = z.object({
  school: z.string().min(3).max(40),
  return_to: z.string().max(500).optional(),
  lang: z.string().max(16).optional(),
});
const callbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(4000).optional(),
  error: z.string().max(200).optional(),
});

const toLogin = (error: string) => `/account/login?sso_error=${encodeURIComponent(error)}`;

export const ssoRoutes = new Hono<AppEnv>()
  .get('/sso/schools', ipApiLimit, (c) => edgeCached(c, 'sso/schools', async () => c.json({ schools: await listSsoSchools(c.env) })))
  .get('/sso/start', async (c) => {
    try {
      await ipLimit(c.env, c.req.header('CF-Connecting-IP'));
      const q = parse(startQuery, c.req.query());
      const { location, binding } = await startSchoolSignIn(c.env, {
        schoolId: q.school,
        returnTo: q.return_to,
        ...(q.lang ? { locale: pickMailLang(q.lang) } : {}),
      });
      setBindingCookie(c, binding);
      return c.redirect(location, 302);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return c.redirect(toLogin(e.code), 302);
    }
  })
  .get('/sso/callback', async (c) => {
    const binding = getCookie(c, BINDING);
    deleteCookie(c, BINDING, BINDING_COOKIE);
    try {
      const ip = c.req.header('CF-Connecting-IP');
      await ipLimit(c.env, ip);
      const q = parse(callbackQuery, c.req.query());
      const res = await finishSchoolSignIn(c.env, {
        ...q,
        binding,
        ip,
        locale: pickMailLang(c.req.header('Accept-Language')?.split(',')[0]),
        sid: getCookie(c, COOKIE_NAME),
      });
      if ('test' in res) return c.redirect(res.test, 302);
      if (res.needsSecondFactor) return await toSecondStep(c, res.user, 'sso', res.returnTo, res.school);
      const sid = await createSession(c.env, res.user.id, ['sso'], { ip, userAgent: c.req.header('User-Agent'), school: res.school });
      setSessionCookie(c, sid);
      return c.redirect(res.returnTo, 302);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      if (e.status >= 500) console.error('school sign-in failed', e.code);
      return c.redirect(toLogin(e.code), 302);
    }
  });
