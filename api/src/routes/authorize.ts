import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { announceSession } from '../lib/sessionCookie';
import { parse } from '../lib/validate';
import { ipApiLimit, userLimit } from '../middleware/limit';
import { requireSession } from '../middleware/session';
import { authorize, cancelAuthorize } from '../services/authorize';
import { DOCUMENTS, acceptConsent } from '../services/consents';
import { COOKIE_NAME } from '../services/sessions';

const authorizeBody = z.object({
  client_id: z.string().min(1).max(32),
  redirect_uri: z.string().min(1).max(2048),
  state: z.string().min(1).max(512),
  code_challenge: z.string(),
  code_challenge_method: z.literal('S256'),
  nonce: z.string().max(256).optional(),
  prompt: z.literal('login').optional(),
  max_age: z.number().int().min(30).max(86_400).optional(),
  require: z.literal('passkey').optional(),
});
const cancelBody = z.object({
  client_id: z.string().min(1).max(32),
  redirect_uri: z.string().min(1).max(2048),
  state: z.string().min(1).max(512),
});
const consentBody = z.object({ document: z.enum(DOCUMENTS), version: z.string().min(1).max(32) });

export const authorizeRoutes = new Hono<AppEnv>()
  .use('/authorize', requireSession, userLimit)
  .use('/consents', requireSession, userLimit)
  .post('/authorize', async (c) => {
    const b = parse(authorizeBody, await c.req.json());
    // The page comes straight here with a session it already has, so this is where the browser learns of it: without it the product's own
    // FedCM prompt stays away until the person happens to open the account page.
    announceSession(c, getCookie(c, COOKIE_NAME) ?? '');
    return c.json(
      await authorize(c.env, c.get('session'), {
        clientId: b.client_id,
        redirectUri: b.redirect_uri,
        state: b.state,
        codeChallenge: b.code_challenge,
        nonce: b.nonce,
        prompt: b.prompt,
        maxAge: b.max_age,
        require: b.require,
      }),
    );
  })
  // No session needed: the answer is only a registered address with an error on it. The platform rate limit costs no D1 or DO call.
  .post('/authorize/cancel', ipApiLimit, async (c) => {
    const b = parse(cancelBody, await c.req.json());
    return c.json(await cancelAuthorize(c.env, { clientId: b.client_id, redirectUri: b.redirect_uri, state: b.state }));
  })
  .post('/consents', async (c) => {
    const b = parse(consentBody, await c.req.json());
    await acceptConsent(c.env, c.get('session').userId, b.document, b.version);
    return c.body(null, 204);
  });
