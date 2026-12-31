import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import * as z from 'zod';
import type { AppEnv } from '../env';
import { audiencesOf, proofBody } from '../lib/providers';
import { AppError } from '../lib/errors';
import { dropLink, dropMerge, heldLink, heldMerge } from '../lib/linkCookie';
import { parse } from '../lib/validate';
import { userLimit } from '../middleware/limit';
import { requireSession, requireSessionWith } from '../middleware/session';
import { MAX_IMAGE_BYTES } from '../lib/image';
import {
  cancelStudentIdVerification,
  getSchoolView,
  startSchoolEmailVerification,
  submitStudentIdVerification,
} from '../services/school-verification';
import { getMergeRequest, requestMerge } from '../services/merge';
import { giveUpSchoolRole, listOwnSchoolRoles } from '../services/school-staff';
import { passwordSchema } from '../services/accounts';
import {
  deleteAccount,
  getOverview,
  linkProvider,
  meColumns,
  profilePatch,
  reauthenticate,
  requireRecent,
  removePassword,
  requestEmailChange,
  revokeSessionById,
  setPassword,
  setUsername,
  toMe,
  unlinkProvider,
  updateProfile,
  type MeRow,
} from '../services/profile';
import {
  asRegistration,
  deletePasskey,
  registrationResponse,
  registrationOptions,
  renamePasskey,
  setPasskeyRequired,
  verifyRegistration,
} from '../services/passkeys';
import { announceSession, clearSessionCookie } from '../lib/sessionCookie';
import { COOKIE_NAME } from '../services/sessions';
import { ipLimit } from '../services/limits';
import { linkSchoolByPassword, startSchoolLink } from '../services/sso';
import { linkStartBody, setBindingCookie } from './sso';

const credential = z.object({ credential: z.string().min(1).max(8192), nonce: z.string().max(256).optional() });
const schoolPasswordLink = z.object({ address: z.string().min(3).max(254), password: z.string().min(1).max(256) });

export const meRoutes = new Hono<AppEnv>()
  // Before the '/me/*' middleware: it brings its own, whose session read answers the whole request.
  .get(
    '/me',
    requireSessionWith(() => meColumns),
    userLimit,
    (c) => {
      announceSession(c, getCookie(c, COOKIE_NAME) ?? '');
      return c.json(toMe(c.get('carried') as MeRow));
    },
  )
  // One registration: '/me/*' also matches '/me' itself, so a second one for '/me' ran the session read and the limiter twice.
  .use('/me/*', requireSession, userLimit)
  .patch('/me', async (c) => c.json({ user: await updateProfile(c.env, c.get('session').userId, parse(profilePatch, await c.req.json())) }))
  .put('/me/username', async (c) => {
    const { username } = parse(z.object({ username: z.string().max(40).nullable() }), await c.req.json());
    return c.json({ user: await setUsername(c.env, c.get('session').userId, username) });
  })
  .post('/me/reauth', async (c) => {
    await reauthenticate(c.env, c.get('session'), parse(proofBody, await c.req.json()), audiencesOf(c.env));
    return c.body(null, 204);
  })
  // The account page's data in one request (it used to be five reads in a row).
  .get('/me/overview', async (c) => {
    const session = c.get('session');
    announceSession(c, getCookie(c, COOKIE_NAME) ?? '');
    // Two reads, one after the other (awaited together they stay pending through Hyperdrive): the account's own, then the school part,
    // whose failure must not take the page down.
    const account = await getOverview(c.env, session);
    const school = await getSchoolView(c.env, session.userId).catch(() => null);
    return c.json({ ...account, school });
  })
  // Before '/:provider', which would take it. The school's answer comes back through /sso/callback (routes/sso.ts); a school that
  // checks passwords is asked here and now, with the address and the school's password.
  .post('/me/identities/sso', async (c) => {
    await ipLimit(c.env, c.req.header('CF-Connecting-IP'));
    const input = await c.req.json<Record<string, unknown> | null>();
    if (input?.password !== undefined) {
      await linkSchoolByPassword(c.env, c.get('session'), parse(schoolPasswordLink, input));
      return c.json({ linked: true });
    }
    const body = parse(linkStartBody, input);
    const { location, binding } = await startSchoolLink(c.env, c.get('session'), { schoolId: body.school, hint: body.hint });
    setBindingCookie(c, binding);
    return c.json({ location });
  })
  .post('/me/identities/:provider', async (c) => {
    const provider = parse(z.enum(['google', 'apple']), c.req.param('provider'));
    const body = parse(credential, await c.req.json());
    return c.json({
      identities: await linkProvider(c.env, c.get('session'), provider, body.credential, body.nonce, audiencesOf(c.env)[provider]),
    });
  })
  // The provider's answer came by redirect and waits in this browser's cookie (lib/linkCookie.ts).
  .post('/me/identities/:provider/redirected', async (c) => {
    const provider = parse(z.enum(['google', 'apple']), c.req.param('provider'));
    const held = heldLink(c, c.get('session').userId, provider);
    if (!held) throw new AppError('auth.errIdTokenInvalid');
    const identities = await linkProvider(c.env, c.get('session'), provider, held.credential, held.nonce, audiencesOf(c.env)[provider]);
    dropLink(c);
    return c.json({ identities });
  })
  .delete('/me/identities/:provider', async (c) =>
    c.json({ identities: await unlinkProvider(c.env, c.get('session'), c.req.param('provider')) }),
  )
  .put('/me/password', async (c) => {
    const body = parse(z.object({ password: passwordSchema, current_password: z.string().max(256).optional() }), await c.req.json());
    await setPassword(
      c.env,
      c.get('session'),
      { password: body.password, currentPassword: body.current_password },
      { acceptLanguage: c.req.header('Accept-Language') },
    );
    return c.body(null, 204);
  })
  .delete('/me/password', async (c) => {
    const body = parse(z.object({ current_password: z.string().max(256).optional() }), await c.req.json().catch(() => ({})));
    await removePassword(c.env, c.get('session'), body.current_password);
    return c.body(null, 204);
  })
  .post('/me/email', async (c) => {
    const body = parse(z.object({ email: z.string().min(3).max(254), locale: z.string().max(16).optional() }), await c.req.json());
    await requestEmailChange(c.env, c.get('session'), body.email, {
      locale: body.locale,
      acceptLanguage: c.req.header('Accept-Language'),
    });
    return c.json({ status: 'pending' }, 202);
  })
  .post('/me/passkeys/register/options', async (c) => c.json(await registrationOptions(c.env, c.get('session'))))
  .post('/me/passkeys/register/verify', async (c) => {
    const body = parse(
      z.object({
        challenge_id: z.string().min(1).max(128),
        response: registrationResponse,
        name: z.string().max(60).optional(),
      }),
      await c.req.json(),
    );
    return c.json(
      await verifyRegistration(c.env, c.get('session'), {
        challengeId: body.challenge_id,
        response: asRegistration(body.response),
        name: body.name,
        acceptLanguage: c.req.header('Accept-Language'),
      }),
      201,
    );
  })
  .patch('/me/passkeys/:id', async (c) => {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(60) }), await c.req.json());
    return c.json(await renamePasskey(c.env, c.get('session').userId, c.req.param('id'), name));
  })
  .delete('/me/passkeys/:id', async (c) => {
    await deletePasskey(c.env, c.get('session'), c.req.param('id'));
    return c.body(null, 204);
  })
  .put('/me/passkey-required', async (c) => {
    await setPasskeyRequired(c.env, c.get('session'), parse(z.object({ required: z.boolean() }), await c.req.json()).required);
    return c.body(null, 204);
  })
  .post('/me/merge', async (c) => {
    const body = parse(z.object({ merge_token: z.string().min(1).max(256).optional() }), await c.req.json());
    // Without one in the body: the token a school's redirect answer left in this browser.
    const token = body.merge_token ?? heldMerge(c);
    if (!token) throw new AppError('auth.errTokenInvalid');
    const res = await requestMerge(c.env, c.get('session'), token);
    dropMerge(c);
    return c.json(res, res.status === 'done' ? 200 : 202);
  })
  .get('/me/merge/:id', async (c) => c.json(await getMergeRequest(c.env, c.get('session').userId, c.req.param('id'))))
  .delete('/me/sessions/:id', async (c) => {
    await revokeSessionById(c.env, c.get('session'), c.req.param('id'));
    return c.body(null, 204);
  })
  // School verification from the account page: the same services and limits as the products' RPCs (docs/06-school-verification.md).
  .post('/me/school/email', async (c) => {
    const session = c.get('session');
    requireRecent(session);
    const body = parse(z.object({ address: z.email().max(254), locale: z.string().max(16).optional() }), await c.req.json());
    const res = await startSchoolEmailVerification(c.env, null, { userId: session.userId, eduEmail: body.address, locale: body.locale });
    return c.json({ status: res.status, eduEmail: res.eduEmail }, res.status === 'sent' ? 202 : 200);
  })
  // The photo is the body itself (decoding it out of JSON would cost CPU); the school and the number travel in headers, never the URL.
  .post(
    '/me/school/student-id',
    bodyLimit({
      maxSize: MAX_IMAGE_BYTES,
      onError: () => {
        throw new AppError('school.errImageTooLarge');
      },
    }),
    async (c) => {
      const session = c.get('session');
      requireRecent(session);
      const head = parse(z.object({ schoolId: z.string().min(3).max(40), studentNumber: z.string().max(40) }), {
        schoolId: c.req.header('X-School-Id'),
        studentNumber: c.req.header('X-Student-Number'),
      });
      await submitStudentIdVerification(c.env, null, {
        userId: session.userId,
        ...head,
        contentType: c.req.header('Content-Type') ?? '',
        image: await c.req.arrayBuffer(),
      });
      return c.json({ status: 'pending' }, 201);
    },
  )
  .delete('/me/school/student-id/:region', async (c) => {
    const session = c.get('session');
    requireRecent(session);
    await cancelStudentIdVerification(c.env, null, { userId: session.userId, regionCode: c.req.param('region') });
    return c.body(null, 204);
  })
  // A school's administrators see and give up their own role here: not every job reaches /admin (docs/07-admin-roles.md).
  .get('/me/school-roles', async (c) => c.json({ roles: await listOwnSchoolRoles(c.env, c.get('session').userId) }))
  .delete('/me/school-roles/:grantId', async (c) => {
    await giveUpSchoolRole(c.env, c.get('session'), c.req.param('grantId'));
    return c.body(null, 204);
  })
  .delete('/me', async (c) => {
    await deleteAccount(c.env, c.get('session'));
    clearSessionCookie(c);
    return c.body(null, 204);
  });
