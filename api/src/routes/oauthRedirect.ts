/**
 * Apple and Google sign-in by full-page redirect (no popup, so a product can send the browser straight to a provider):
 *   GET  /auth/{apple|google}/start?return=/account/...   binds state + nonce to this browser, redirects to the provider
 *   POST /auth/{apple|google}/callback                    the provider's form_post: id_token + state; signs in, redirects back
 * The provider's POST is cross-site, so these two routes sit outside sameOriginGuard; what protects them is the `state`
 * bound by a SameSite=None cookie set at /start, and the nonce inside the id token (the same checks as the popup flow).
 * Any failure sends the browser back to the login page with `auth_error=<code>`; the page then shows the error and does not start again.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { audiencesOf } from '../lib/providers';
import { ipApiLimit } from '../middleware/limit';
import { pickMailLang } from '../mail/locales';
import { idTokenSignIn } from '../services/idsignin';
import { SESSION_TTL, COOKIE_NAME, commitSession, sessionStatement, type Statement } from '../services/sessions';

const BIND_COOKIE = '__Secure-ua_oauth';
const BIND_PATH = '/account/api/auth';
const BIND_TTL = 600;
type Provider = 'apple' | 'google';
type Ctx = Context<AppEnv>;

const isProvider = (p: string): p is Provider => p === 'apple' || p === 'google';
/** Only a path of this site's own account pages: never an open redirect. */
const safeReturn = (r: string | undefined): string =>
  r && r.startsWith('/account') && !r.startsWith('//') && !r.includes('\\') ? r : '/account';
const loginWithError = (c: Ctx, ret: string, code: string) =>
  c.redirect(`/account/login?return=${encodeURIComponent(ret)}&auth_error=${encodeURIComponent(code)}`, 303);

export const oauthRedirectRoutes = new Hono<AppEnv>()
  .get('/auth/:provider/start', ipApiLimit, async (c) => {
    const provider = c.req.param('provider');
    const ret = safeReturn(c.req.query('return'));
    if (!isProvider(provider)) return c.notFound();
    const clientId = provider === 'apple' ? c.env.APPLE_SERVICES_ID : (c.env.GOOGLE_CLIENT_IDS.split(',').filter(Boolean)[0] ?? '');
    if (!clientId) return loginWithError(c, ret, 'common.errNotFound');
    const state = randomToken();
    const nonce = randomToken();
    setCookie(c, BIND_COOKIE, JSON.stringify({ provider, state, nonce, ret }), {
      path: BIND_PATH,
      httpOnly: true,
      secure: true,
      sameSite: 'None', // the provider's form_post is a cross-site POST: Lax would not send it
      maxAge: BIND_TTL,
    });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: `${c.env.SITE_ORIGIN}${BIND_PATH}/${provider}/callback`,
      response_mode: 'form_post',
      state,
      nonce: await sha256Hex(nonce),
    });
    if (provider === 'apple') {
      params.set('response_type', 'code id_token');
      params.set('scope', 'name email');
      return c.redirect(`https://appleid.apple.com/auth/authorize?${params.toString()}`, 302);
    }
    params.set('response_type', 'id_token');
    params.set('scope', 'openid email profile');
    params.set('prompt', 'select_account');
    return c.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`, 302);
  })
  .post('/auth/:provider/callback', ipApiLimit, async (c) => {
    const provider = c.req.param('provider');
    if (!isProvider(provider)) return c.notFound();
    let bound: { provider: string; state: string; nonce: string; ret: string } | undefined;
    try {
      bound = JSON.parse(getCookie(c, BIND_COOKIE) ?? '') as typeof bound;
    } catch {
      bound = undefined;
    }
    deleteCookie(c, BIND_COOKIE, { path: BIND_PATH, secure: true });
    const ret = safeReturn(bound?.ret);
    const form = await c.req.parseBody();
    const idToken = typeof form.id_token === 'string' ? form.id_token : '';
    const state = typeof form.state === 'string' ? form.state : '';
    if (!bound || bound.provider !== provider || !state || state !== bound.state) return loginWithError(c, ret, 'auth.errIdTokenInvalid');
    // Closing or refusing at the provider comes back as `error` (Google) / no id_token.
    if (!idToken) return loginWithError(c, ret, 'auth.errIdTokenInvalid');
    let name: string | undefined;
    if (provider === 'apple' && typeof form.user === 'string') {
      try {
        const n = (JSON.parse(form.user) as { name?: { firstName?: string; lastName?: string } }).name;
        name = [n?.firstName, n?.lastName].filter(Boolean).join(' ') || undefined;
      } catch {
        name = undefined;
      }
    }
    try {
      const pending: Statement[] = [];
      const ip = c.req.header('CF-Connecting-IP');
      const { user } = await idTokenSignIn(c.env, {
        provider,
        credential: idToken,
        nonce: bound.nonce,
        ...(name ? { name } : {}),
        audiences: audiencesOf(c.env)[provider],
        ip,
        locale: pickMailLang(c.req.header('Accept-Language')?.split(',')[0]),
        deferSecondFactor: true,
        pending,
      });
      // An account that requires a passkey needs the page's second step, which a redirect cannot carry: sign in on the page.
      if (user.passkey_required === 1) return loginWithError(c, ret, 'auth.errSecondFactorRequired');
      const { sid, statement } = await sessionStatement(c.env, user.id, [provider], {
        ip,
        userAgent: c.req.header('User-Agent'),
      });
      await commitSession(c.env, [...pending, statement]);
      setCookie(c, COOKIE_NAME, sid, { path: '/account', httpOnly: true, secure: true, sameSite: 'Lax', maxAge: SESSION_TTL / 1000 });
      return c.redirect(ret, 303);
    } catch (e) {
      if (e instanceof AppError) return loginWithError(c, ret, e.code);
      throw e;
    }
  });
