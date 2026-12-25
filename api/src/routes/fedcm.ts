/**
 * UniAuth as a FedCM identity provider (docs/02-rpc-api.md §4.4): a product's page can show the browser's own account chooser with the
 * person signed in at cycleuni.com, and gets an authorization code without leaving the page.
 *   GET  /.well-known/web-identity       (app.ts) names the one config file
 *   GET  /fedcm/config.json              the endpoints below
 *   GET  /fedcm/accounts                 who is signed in in this browser; the browser does not say which product asks
 *   GET  /fedcm/client-metadata          the product's terms and privacy pages
 *   POST /fedcm/assertion                the person chose the account: a code, by the same rules as POST /authorize
 * The browser itself makes these requests, cross-site, so they sit outside sameOriginGuard. What protects them is
 * `Sec-Fetch-Dest: webidentity`, a header no page can set, and for the code the product's origin, registered redirect URI and PKCE.
 */
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { outer, users } from '../db';
import type { AppEnv, Env } from '../env';
import { shownAvatar } from '../lib/avatar';
import { AppError } from '../lib/errors';
import { FEDCM_COOKIE, FEDCM_PATH } from '../lib/sessionCookie';
import { ipApiLimit } from '../middleware/limit';
import { authorize, authorizeColumns, type AuthorizeRead } from '../services/authorize';
import { clientActive, clientRedirectUris } from '../lib/client-config';
import { readClient } from '../services/clients';
import { readSessionWith } from '../services/sessions';
import { userColumns, type UserRow } from '../services/users';

const CONFIG_PATH = `${FEDCM_PATH}/config.json`;
const LOGIN_PATH = `/account/login?return=${encodeURIComponent('/account/fedcm')}`;
const PUBLIC = 'public, max-age=300';

/** /.well-known/web-identity. The two extra members must equal the config file's; browsers want them once there are several. */
export const webIdentity = (env: Env) => ({
  provider_urls: [`${env.SITE_ORIGIN}${CONFIG_PATH}`],
  accounts_endpoint: `${env.SITE_ORIGIN}${FEDCM_PATH}/accounts`,
  login_url: `${env.SITE_ORIGIN}${LOGIN_PATH}`,
});

/** Only the browser's FedCM code may ask: `Sec-Fetch-Dest` is set by the browser and out of reach of any page. */
const browserOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.header('Sec-Fetch-Dest') !== 'webidentity') throw new AppError('common.errForbiddenOrigin');
  await next();
};

const params = z.object({
  redirect_uri: z.string().min(1).max(2048),
  code_challenge: z.string().max(256),
  nonce: z.string().max(256).optional(),
});
const jsonOf = (raw: unknown): unknown => {
  try {
    return JSON.parse(typeof raw === 'string' ? raw : '');
  } catch {
    return undefined;
  }
};
const originOf = (uri: string): string | null => {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
};
const refuse = (c: Context<AppEnv>, status: 400 | 401 | 403, code: string) => c.json({ error: { code } }, status);

export const fedcmRoutes = new Hono<AppEnv>()
  .use('/fedcm/*', ipApiLimit)
  .get('/fedcm/config.json', (c) => {
    c.header('Cache-Control', PUBLIC);
    return c.json({
      accounts_endpoint: `${FEDCM_PATH}/accounts`,
      client_metadata_endpoint: `${FEDCM_PATH}/client-metadata`,
      id_assertion_endpoint: `${FEDCM_PATH}/assertion`,
      login_url: LOGIN_PATH,
      supports_use_other_account: false,
      branding: {
        background_color: '#1C2140',
        color: '#ffffff',
        icons: [{ url: `${c.env.SITE_ORIGIN}/account/fedcm-icon.png`, size: 128 }],
      },
    });
  })
  .get('/fedcm/client-metadata', (c) => {
    const about: Record<string, string> = { unibooks: c.env.ABOUT_UNIBOOKS, unicou: c.env.ABOUT_UNICOU };
    const base = about[c.req.query('client_id') ?? ''];
    if (!base) throw new AppError('common.errNotFound');
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Cache-Control', PUBLIC);
    return c.json({ privacy_policy_url: `${base}privacy`, terms_of_service_url: `${base}terms` });
  })
  .get('/fedcm/accounts', browserOnly, async (c) => {
    const read = await readSessionWith<UserRow & { used: string }>(c.env, getCookie(c, FEDCM_COOKIE), {
      ...userColumns,
      used: sql`(SELECT COALESCE(json_agg(p.client_id ORDER BY p.first_seen_at), '[]')::text FROM user_products p WHERE p.user_id = ${outer(users.id)})`,
    });
    if (!read) {
      c.header('Set-Login', 'logged-out');
      return c.json({ accounts: [] }, 401);
    }
    const user = read.carried;
    return c.json({
      accounts: [
        {
          id: user.id,
          name: user.display_name,
          email: user.email,
          ...(user.given_name ? { given_name: user.given_name } : {}),
          ...(shownAvatar(user) ? { picture: shownAvatar(user) } : {}),
          login_hints: [user.id, user.email],
          approved_clients: JSON.parse(user.used) as string[],
        },
      ],
    });
  })
  .post('/fedcm/assertion', browserOnly, bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    const form = await c.req.parseBody();
    const clientId = typeof form.client_id === 'string' ? form.client_id : '';
    const asked = params.safeParse(jsonOf(form.params));
    const origin = c.req.header('Origin') ?? '';
    // The page that asks must be the one the code is made for: its origin is the registered redirect URI's.
    const origins = clientActive(c.env, clientId) ? clientRedirectUris(c.env, clientId).map(originOf) : [];
    if (!origin || !origins.includes(origin)) return refuse(c, 403, 'unauthorized_client');
    // The product's row and what `authorize` asks come with the session; without one the row alone tells 403 from 401.
    const read = await readSessionWith<AuthorizeRead>(c.env, getCookie(c, FEDCM_COOKIE), authorizeColumns(c.env, clientId));
    if (read ? !read.carried.document : !(await readClient(c.env, clientId))) return refuse(c, 403, 'unauthorized_client');
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Vary', 'Origin');
    if (!asked.success || originOf(asked.data.redirect_uri) !== origin) return refuse(c, 400, 'invalid_request');

    if (!read || read.session.userId !== form.account_id) return refuse(c, 401, 'access_denied');
    const p = asked.data;
    try {
      const { redirect } = await authorize(
        c.env,
        read.session,
        {
          clientId,
          redirectUri: p.redirect_uri,
          state: 'fedcm',
          codeChallenge: p.code_challenge,
          nonce: p.nonce,
        },
        read.carried,
      );
      return c.json({ token: new URL(redirect).searchParams.get('code') });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      if (e.code !== 'auth.errConsentRequired') return refuse(c, 400, 'invalid_request');
      // Terms to accept first: the browser opens the usual consent page in a window, which hands the code back (scripts/authorize.ts).
      const url = new URL('/account/authorize', c.env.SITE_ORIGIN);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: p.redirect_uri,
        state: 'fedcm',
        code_challenge: p.code_challenge,
        code_challenge_method: 'S256',
        ...(p.nonce ? { nonce: p.nonce } : {}),
        fedcm: '1',
      }).toString();
      return c.json({ continue_on: url.toString() });
    }
  });
