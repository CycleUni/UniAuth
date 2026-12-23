/**
 * Apple and Google sign-in by full-page redirect (no popup, so a product can send the browser straight to a provider):
 *   GET  /auth/{apple|google}/start?return=/account/...   binds state + nonce to this browser, redirects to the provider
 *   POST /auth/{apple|google}/callback                    the provider's form_post: id_token + state; signs in, redirects back
 * The provider's POST is cross-site, so these two routes sit outside sameOriginGuard; what protects them is the `state`
 * bound by a SameSite=None cookie set at /start, and the nonce inside the id token (the same checks as the popup flow).
 * Any failure sends the browser back to the login page with `auth_error=<code>`; the page then shows the error and does not start again.
 * An account that requires a passkey gets no session here: the page asks for it (routes/secondStep.ts).
 * With `link` at /start (the account page's Google button) nobody is signed in: the proven credential goes back to the page in an
 * HttpOnly cookie (lib/linkCookie.ts), and the page links it with POST /me/identities/google/redirected.
 * Cancelling at the provider is not a failure: it comes back as `auth_error=cancelled`, which the page shows as a plain notice.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { randomToken, sha256Hex } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { holdLink } from '../lib/linkCookie';
import { setSessionCookie } from '../lib/sessionCookie';
import { audiencesOf } from '../lib/providers';
import { ipApiLimit } from '../middleware/limit';
import { pickMailLang } from '../mail/locales';
import { idTokenSignIn } from '../services/idsignin';
import { COOKIE_NAME, commitSession, readSession, sessionStatement, type Statement } from '../services/sessions';
import { toSecondStep } from './secondStep';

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
/** The same for linking, which starts and ends on the account page. */
const accountWithError = (c: Ctx, code: string) => c.redirect(`/account?link=${encodeURIComponent(code)}`, 303);
/** The person said no at the provider: Google's `access_denied`, Apple's `user_cancelled_authorize`. Not an error worth a red message. */
const providerCancelled = (error: string): boolean =>
  error === 'access_denied' || error === 'user_cancelled_authorize' || error === 'user_cancelled';
/** `link`: the signed-in account that asked to link the provider, instead of signing in with it. */
type Bound = { provider: string; state: string; nonce: string; ret: string; lang?: string; link?: string };
/** Read and clear the /start binding; `ret` is already narrowed to this site's own account paths. */
const boundOf = (c: Ctx): { bound: Bound | undefined; ret: string } => {
  let bound: Bound | undefined;
  try {
    bound = JSON.parse(getCookie(c, BIND_COOKIE) ?? '') as typeof bound;
  } catch {
    bound = undefined;
  }
  deleteCookie(c, BIND_COOKIE, { path: BIND_PATH, secure: true });
  return { bound, ret: safeReturn(bound?.ret) };
};

export const oauthRedirectRoutes = new Hono<AppEnv>()
  .get('/auth/:provider/start', ipApiLimit, async (c) => {
    const provider = c.req.param('provider');
    const ret = safeReturn(c.req.query('return'));
    if (!isProvider(provider)) return c.notFound();
    const clientId = provider === 'apple' ? c.env.APPLE_SERVICES_ID : (c.env.GOOGLE_CLIENT_IDS.split(',').filter(Boolean)[0] ?? '');
    const linking = c.req.query('link') !== undefined;
    if (!clientId) return linking ? accountWithError(c, 'common.errNotFound') : loginWithError(c, ret, 'common.errNotFound');
    let link: string | undefined;
    if (linking) {
      // Only the account page's own button starts a link: another site must not send a signed-in person through it.
      const site = c.req.header('Sec-Fetch-Site');
      if (site !== undefined && site !== 'same-origin') return c.redirect('/account', 303);
      link = (await readSession(c.env, getCookie(c, COOKIE_NAME)))?.userId;
      if (!link) return c.redirect('/account/login?return=%2Faccount', 303);
    }
    const state = randomToken();
    const nonce = randomToken();
    // The page language rides in the binding: a sign-in that creates or claims the account stores it as the locale.
    const lang = c.req.query('lang')?.slice(0, 16);
    setCookie(
      c,
      BIND_COOKIE,
      JSON.stringify({ provider, state, nonce, ret, ...(lang ? { lang } : {}), ...(link ? { link } : {}) } satisfies Bound),
      {
        path: BIND_PATH,
        httpOnly: true,
        secure: true,
        sameSite: 'None', // the provider's form_post is a cross-site POST: Lax would not send it
        maxAge: BIND_TTL,
      },
    );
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
  // A provider that reports the refusal by redirect instead of form_post still lands somewhere useful. This never signs in:
  // an id_token in a URL query would end up in logs, so only the error side is handled here.
  .get('/auth/:provider/callback', ipApiLimit, (c) => {
    const provider = c.req.param('provider');
    if (!isProvider(provider)) return c.notFound();
    const { bound, ret } = boundOf(c);
    const state = c.req.query('state') ?? '';
    if (!bound || bound.provider !== provider || !state || state !== bound.state) return loginWithError(c, ret, 'auth.errIdTokenInvalid');
    const code = providerCancelled(c.req.query('error') ?? '') ? 'cancelled' : 'auth.errIdTokenInvalid';
    return bound.link ? accountWithError(c, code) : loginWithError(c, ret, code);
  })
  .post('/auth/:provider/callback', ipApiLimit, async (c) => {
    const provider = c.req.param('provider');
    if (!isProvider(provider)) return c.notFound();
    const { bound, ret } = boundOf(c);
    const form = await c.req.parseBody();
    const idToken = typeof form.id_token === 'string' ? form.id_token : '';
    const state = typeof form.state === 'string' ? form.state : '';
    if (!bound || bound.provider !== provider || !state || state !== bound.state) return loginWithError(c, ret, 'auth.errIdTokenInvalid');
    // Refusing at the provider comes back as `error` with no id_token (Google `access_denied`, Apple `user_cancelled_authorize`):
    // a cancellation, shown as a notice the person can simply retry from — not a verification failure.
    const providerError = typeof form.error === 'string' ? form.error : '';
    const failed = (code: string) => (bound.link ? accountWithError(c, code) : loginWithError(c, ret, code));
    if (providerCancelled(providerError)) return failed('cancelled');
    if (!idToken) return failed('auth.errIdTokenInvalid');
    if (bound.link) {
      holdLink(c, { user: bound.link, provider, credential: idToken, nonce: bound.nonce });
      return c.redirect('/account?link=ready', 303);
    }
    let name: { givenName?: string | undefined; familyName?: string | undefined } = {};
    if (provider === 'apple' && typeof form.user === 'string') {
      try {
        const n = (JSON.parse(form.user) as { name?: { firstName?: string; lastName?: string } }).name;
        const part = (x: unknown) => (typeof x === 'string' ? x.slice(0, 100) : undefined);
        name = { givenName: part(n?.firstName), familyName: part(n?.lastName) };
      } catch {
        // An unreadable name is no reason to refuse the sign-in.
      }
    }
    try {
      const pending: Statement[] = [];
      const ip = c.req.header('CF-Connecting-IP');
      const { user } = await idTokenSignIn(c.env, {
        provider,
        credential: idToken,
        nonce: bound.nonce,
        ...name,
        audiences: audiencesOf(c.env)[provider],
        ip,
        locale: bound.lang ? pickMailLang(bound.lang) : pickMailLang(c.req.header('Accept-Language')?.split(',')[0]),
        deferSecondFactor: true,
        pending,
      });
      if (user.passkey_required === 1) return await toSecondStep(c, user, provider, ret);
      const { sid, statement } = await sessionStatement(c.env, user.id, [provider], {
        ip,
        userAgent: c.req.header('User-Agent'),
      });
      await commitSession(c.env, [...pending, statement]);
      setSessionCookie(c, sid);
      return c.redirect(ret, 303);
    } catch (e) {
      if (e instanceof AppError) return loginWithError(c, ret, e.code);
      throw e;
    }
  });
