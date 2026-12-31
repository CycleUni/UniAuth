/**
 * /sso/* — sign in with the school's account. `GET start` and `callback` are browser navigations, so a failure is a redirect to
 * the sign-in page with `sso_error=<code>`, not a JSON body. `POST start` is the pages' own: the typed address stays out of URLs.
 * A link from the account page (started at POST /me/identities/sso) comes back through the same callback, to `/account?link=`.
 */
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import * as z from 'zod';
import type { AppEnv } from '../env';
import { AppError } from '../lib/errors';
import { parse } from '../lib/validate';
import { ipApiLimit, smallBody } from '../middleware/limit';
import { ipLimit } from '../services/limits';
import { holdMerge } from '../lib/linkCookie';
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

/** What a start names: the school, and the typed address as a hint for the school's own page. */
export const linkStartBody = z.object({ school: z.string().min(3).max(40), hint: z.string().max(254).optional() });
const startQuery = linkStartBody.omit({ hint: true }).extend({
  return_to: z.string().max(500).optional(),
  lang: z.string().max(16).optional(),
});
const startBody = startQuery.extend({ hint: linkStartBody.shape.hint });
const callbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(4000).optional(),
  error: z.string().max(200).optional(),
});

const toLogin = (error: string) => `/account/login?sso_error=${encodeURIComponent(error)}`;

export const ssoRoutes = new Hono<AppEnv>()
  .get('/sso/schools', ipApiLimit, (c) => edgeCached(c, 'sso/schools', async () => c.json(await listSsoSchools(c.env))))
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
  .post('/sso/start', ipApiLimit, smallBody, async (c) => {
    await ipLimit(c.env, c.req.header('CF-Connecting-IP'));
    const body = parse(startBody, await c.req.json());
    const { location, binding } = await startSchoolSignIn(c.env, {
      schoolId: body.school,
      returnTo: body.return_to,
      hint: body.hint,
      ...(body.lang ? { locale: pickMailLang(body.lang) } : {}),
    });
    setBindingCookie(c, binding);
    return c.json({ location });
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
      if ('link' in res) {
        // Not in the address: the page's own request brings it back (lib/linkCookie.ts).
        if (res.mergeToken) holdMerge(c, res.mergeToken);
        return c.redirect(`/account?link=${encodeURIComponent(`sso:${res.link}`)}`, 302);
      }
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
