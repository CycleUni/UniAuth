import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { pickMailLang } from '../mail/locales';
import { audiencesOf, proofBody } from '../lib/providers';
import { parse } from '../lib/validate';
import { passwordSchema, register, requestPasswordReset, resetPassword, verifyEmail } from '../services/accounts';
import { ipApiLimit } from '../middleware/limit';
import { requireSession } from '../middleware/session';
import { confirmEmailChange } from '../services/profile';
import {
  asAuthentication,
  authenticationResponse,
  beginSecondFactor,
  completeSecondFactor,
  loginOptions,
  loginWithPasskey,
  resumeSecondFactor,
} from '../services/passkeys';
import { idTokenSignIn, rebind } from '../services/idsignin';
import {
  SESSION_TTL,
  COOKIE_NAME,
  commitSession,
  revokeSession,
  sessionStatement,
  type SchoolClaims,
  type Statement,
} from '../services/sessions';
import { passwordSignIn, recordSignIn } from '../services/signin';
import { invalidateAllSessions, toAuthUser, type UserRow } from '../services/users';
import type { Amr } from '../rpc/types';
import { ipLimit } from '../services/limits';
import { confirmSchoolEmail } from '../services/school-verification';
import { getSchool, toPublicSchool } from '../services/schools';
import { publishEvent } from '../services/events';
import { takePendingCookie } from './secondStep';

const loginBody = z.object({
  email: z.string().min(3).max(254),
  password: z.string().min(1).max(256),
  turnstile: z.string().max(2048).optional(),
});
const registerBody = z.object({
  email: z.email().max(254),
  password: passwordSchema,
  display_name: z.string().trim().min(1).max(50),
  given_name: z.string().trim().max(50).optional(),
  family_name: z.string().trim().max(50).optional(),
  turnstile: z.string().max(2048).optional(),
  locale: z.string().max(16).optional(),
});
const forgotBody = z.object({
  email: z.string().min(3).max(254),
  turnstile: z.string().max(2048).optional(),
  locale: z.string().max(16).optional(),
});
const resetBody = z.object({
  id: z.string().min(1).max(64),
  token: z.string().min(1).max(256),
  password: passwordSchema,
  locale: z.string().max(16).optional(),
});
const verifyBody = z.object({
  id: z.string().min(1).max(64),
  token: z.string().min(1).max(256),
  locale: z.string().max(16).optional(),
});
const credentialBody = z.object({
  credential: z.string().min(1).max(8192),
  nonce: z.string().max(256).optional(),
  name: z.string().max(100).optional(),
  given_name: z.string().max(100).optional(),
  family_name: z.string().max(100).optional(),
  locale: z.string().max(16).optional(),
});
const rebindBody = z.object({ rebind_token: z.string().min(1).max(256), proof: proofBody });

const passkeyBody = z.object({ challenge_id: z.string().min(1).max(128), response: authenticationResponse });
const COOKIE = { path: '/account', httpOnly: true, secure: true, sameSite: 'Lax' } as const;

type Ctx = Context<AppEnv>;
const ipOf = (c: Ctx) => c.req.header('CF-Connecting-IP');
const localeOf = (c: Ctx) => pickMailLang(c.req.header('Accept-Language')?.split(',')[0]);

/** Sign in to UniAuth itself: the browser gets a UniAuth session cookie; products only ever see the result through /authorize. */
async function startSession(c: Ctx, user: UserRow, amr: Amr, extra: Amr[] = [], pending: Statement[] = [], school?: SchoolClaims) {
  // An account that requires a passkey is not signed in by its first factor: the page gets a challenge to answer instead.
  if (user.passkey_required === 1 && !extra.includes('passkey')) {
    return c.json({ secondFactor: await beginSecondFactor(c.env, user, amr) });
  }
  // The sign-in's own writes (last login, audit) and the session row go in one batch: one round trip, all or nothing.
  const { sid, statement } = await sessionStatement(c.env, user.id, [amr, ...extra], {
    ip: ipOf(c),
    userAgent: c.req.header('User-Agent'),
    school,
  });
  await commitSession(c.env, [...pending, statement]);
  setCookie(c, COOKIE_NAME, sid, { ...COOKIE, maxAge: SESSION_TTL / 1000 });
  return c.json({ user: toAuthUser(user) });
}

/** Every /auth body is a few hundred bytes (the largest, a WebAuthn response or an ID token, a few KB): anything bigger is refused unread. */
export const AUTH_BODY_LIMIT = 16 * 1024;

export const authRoutes = new Hono<AppEnv>()
  .use(
    '/auth/*',
    bodyLimit({
      maxSize: AUTH_BODY_LIMIT,
      onError: (c) => c.json({ error: { code: 'common.errValidation', fields: { _: 'too_big' } } }, 413),
    }),
  )
  .post('/auth/login', async (c) => {
    const body = parse(loginBody, await c.req.json());
    const pending: Statement[] = [];
    const user = await passwordSignIn(c.env, {
      email: body.email,
      password: body.password,
      turnstileToken: body.turnstile,
      ip: ipOf(c),
      deferSecondFactor: true,
      pending,
    });
    return startSession(c, user, 'pwd', [], pending);
  })
  .post('/auth/google', async (c) => {
    const body = parse(credentialBody, await c.req.json());
    const pending: Statement[] = [];
    const { user } = await idTokenSignIn(c.env, {
      provider: 'google',
      ...body,
      audiences: audiencesOf(c.env).google,
      ip: ipOf(c),
      locale: body.locale ? pickMailLang(body.locale) : localeOf(c),
      deferSecondFactor: true,
      pending,
    });
    return startSession(c, user, 'google', [], pending);
  })
  .post('/auth/apple', async (c) => {
    const body = parse(credentialBody, await c.req.json());
    const pending: Statement[] = [];
    const { user } = await idTokenSignIn(c.env, {
      provider: 'apple',
      ...body,
      givenName: body.given_name,
      familyName: body.family_name,
      audiences: audiencesOf(c.env).apple,
      ip: ipOf(c),
      locale: body.locale ? pickMailLang(body.locale) : localeOf(c),
      deferSecondFactor: true,
      pending,
    });
    return startSession(c, user, 'apple', [], pending);
  })
  .post('/auth/rebind', async (c) => {
    const body = parse(rebindBody, await c.req.json());
    const pending: Statement[] = [];
    const user = await rebind(c.env, {
      rebindToken: body.rebind_token,
      proof: body.proof,
      audiences: audiencesOf(c.env),
      ip: ipOf(c),
      deferSecondFactor: true,
      pending,
    });
    return startSession(c, user, body.proof.type === 'password' ? 'pwd' : body.proof.type, [], pending);
  })
  // Sign-up and password reset answer the same way whatever the address is (a mail goes out in every case that matters).
  .post('/auth/register', async (c) => {
    const body = parse(registerBody, await c.req.json());
    await register(c.env, {
      email: body.email,
      password: body.password,
      displayName: body.display_name,
      givenName: body.given_name,
      familyName: body.family_name,
      turnstileToken: body.turnstile,
      ip: ipOf(c),
      locale: body.locale,
      acceptLanguage: c.req.header('Accept-Language'),
    });
    return c.json({ status: 'pending' }, 202);
  })
  .post('/auth/email/verify', ipApiLimit, async (c) => {
    await verifyEmail(c.env, parse(verifyBody, await c.req.json()));
    return c.body(null, 204);
  })
  // The page behind the mailed school-email link calls this (POST, never GET: a mail scanner opening the link must not spend it).
  .post('/school/email/confirm', async (c) => {
    await ipLimit(c.env, ipOf(c));
    const done = await confirmSchoolEmail(c.env, parse(verifyBody, await c.req.json()));
    const school = await getSchool(c.env, done.schoolId);
    // The page shows the school's name (translations included) next to the success message.
    return c.json({ ...done, school: school ? toPublicSchool(school) : null });
  })
  .post('/auth/password/forgot', async (c) => {
    const body = parse(forgotBody, await c.req.json());
    await requestPasswordReset(c.env, {
      email: body.email,
      turnstileToken: body.turnstile,
      ip: ipOf(c),
      locale: body.locale,
      acceptLanguage: c.req.header('Accept-Language'),
    });
    return c.json({ status: 'pending' }, 202);
  })
  .post('/auth/password/reset', ipApiLimit, async (c) => {
    await resetPassword(c.env, parse(resetBody, await c.req.json()));
    return c.body(null, 204);
  })
  .post('/auth/passkey/options', async (c) => {
    await ipLimit(c.env, ipOf(c));
    return c.json(await loginOptions(c.env));
  })
  .post('/auth/passkey/verify', async (c) => {
    await ipLimit(c.env, ipOf(c));
    const body = parse(passkeyBody, await c.req.json());
    const user = await loginWithPasskey(c.env, { challengeId: body.challenge_id, response: asAuthentication(body.response) });
    const pending: Statement[] = [];
    await recordSignIn(c.env, user, ['passkey'], { ip: ipOf(c), pending });
    return startSession(c, user, 'passkey', ['passkey'], pending);
  })
  // After Google, Apple or a school by redirect: the browser that proved the first factor picks up its challenge, once.
  .post('/auth/second-factor/options', async (c) => {
    await ipLimit(c.env, ipOf(c));
    return c.json({ secondFactor: await resumeSecondFactor(c.env, takePendingCookie(c)) });
  })
  .post('/auth/second-factor/verify', async (c) => {
    await ipLimit(c.env, ipOf(c));
    const body = parse(passkeyBody, await c.req.json());
    const { user, first, school } = await completeSecondFactor(c.env, {
      challengeId: body.challenge_id,
      response: asAuthentication(body.response),
    });
    const pending: Statement[] = [];
    await recordSignIn(c.env, user, [first, 'passkey'], { ip: ipOf(c), pending });
    return startSession(c, user, first, ['passkey'], pending, school);
  })
  .post('/auth/email/change', ipApiLimit, async (c) => {
    await confirmEmailChange(c.env, parse(verifyBody, await c.req.json()), { acceptLanguage: c.req.header('Accept-Language') });
    return c.body(null, 204);
  })
  .post('/auth/logout-all', requireSession, async (c) => {
    const userId = c.get('session').userId;
    await invalidateAllSessions(c.env, userId);
    // Products end their sessions now, not at the next refresh (publishEvent never throws).
    await publishEvent(c.env, { type: 'account.signed_out', userId, scope: 'all' });
    deleteCookie(c, COOKIE_NAME, COOKIE);
    return c.body(null, 204);
  })
  .post('/auth/logout', async (c) => {
    const sid = getCookie(c, COOKIE_NAME);
    if (sid) await revokeSession(c.env, sid);
    deleteCookie(c, COOKIE_NAME, COOKIE);
    return c.body(null, 204);
  });
