/** Staff sign-in (docs/07 §7.1) and authorize(require=passkey): production-only rules, exempt elsewhere. */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { staffSignInEnforced } from '../src/lib/environment';
import { deletePasskeyFor, setPasskeyRequired } from '../src/services/passkeys';
import { app } from '../src/app';
import { unlinkProvider } from '../src/services/profile';
import { grantRole, needsSecondStep, refuseStaffAutoLink } from '../src/services/staff';
import { authorize } from '../src/services/authorize';
import type { AuthSession } from '../src/services/sessions';
import {
  books,
  booksIn,
  data,
  pkce,
  production,
  putIdentity,
  putPasskey,
  putRole,
  registerRedirect,
  REDIRECT,
  seedUser,
  stubTurnstile,
} from './helpers';
import { d1 } from './pg';

let n = 0;
const person = () => seedUser({ email: `pk${++n}@staff-passkey.test`, password: 'right-password' });
const sess = (userId: string) => ({ userId, sidHash: 'h', authTime: Date.now(), amr: ['pwd'] }) as unknown as AuthSession;
const row = (id: string) =>
  d1.prepare('SELECT passkey_required AS r, token_version AS t FROM users WHERE id = ?').bind(id).first<{ r: number; t: number }>();

beforeEach(() => {
  stubTurnstile();
});

describe('granting a role to someone who already has another way in than a password', () => {
  it('in production it ends old tokens, once, and leaves two-step verification to them; elsewhere it does nothing', async () => {
    const actor = await person();
    for (const put of [putPasskey, putIdentity]) {
      const a = await person();
      await put(a);
      const t0 = (await row(a))?.t ?? 0;
      await grantRole(production(), actor, { userId: a, role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' });
      expect(await row(a)).toEqual({ r: 0, t: t0 + 1 });
      await grantRole(production(), actor, { userId: a, role: 'unicou_admin' });
      expect((await row(a))?.t).toBe(t0 + 1);
    }
    const b = await person();
    await putPasskey(b);
    const t0 = (await row(b))?.t;
    await grantRole(env, actor, { userId: b, role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' });
    expect((await row(b))?.t).toBe(t0);
  });
});

describe('a password alone never carries staff powers in production', () => {
  const login = (e: typeof env, email: string) =>
    app.request(
      'http://localhost/account/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: env.SITE_ORIGIN },
        body: JSON.stringify({ email, password: 'right-password', turnstile: 'ok' }),
      },
      e,
    );
  const staffWith = async (put?: (id: string) => Promise<unknown>) => {
    const email = `pk${++n}@staff-passkey.test`;
    const id = await seedUser({ email, password: 'right-password' });
    await putRole(id, 'unibooks_staff', 'region', 'TW');
    await put?.(id);
    return { id, email };
  };

  it('hosted page: a passkey must follow, or the linked provider is used instead; with neither they may sign in, without powers', async () => {
    const prod = production();
    const withKey = await login(prod, (await staffWith(putPasskey)).email);
    expect(await withKey.json()).toHaveProperty('secondFactor');
    expect(withKey.headers.get('Set-Cookie') ?? '').not.toContain('ua_session=');
    const withGoogle = await login(prod, (await staffWith(putIdentity)).email);
    expect(withGoogle.status).toBe(403);
    expect(await withGoogle.json()).toEqual({ error: { code: 'auth.errStaffPasswordSignIn' } });
    expect(await (await login(prod, (await staffWith()).email)).json()).toHaveProperty('user');
    expect(await (await login(env, (await staffWith(putIdentity)).email)).json()).toHaveProperty('user');
  });

  it('products: the password RPC is refused', async () => {
    const { email } = await staffWith(putIdentity);
    expect(await booksIn(production()).signInWithPassword({ email, password: 'right-password', turnstileToken: 'ok' })).toMatchObject({
      ok: false,
      code: 'auth.errStaffPasswordSignIn',
    });
  });

  it('Google and Apple need no second step; a school does when the person switched it on', async () => {
    const { id } = await staffWith(putPasskey);
    for (const method of ['google', 'apple', 'sso'] as const) {
      expect(await needsSecondStep(production(), { id, passkey_required: 0 }, method)).toBe(false);
      expect(await needsSecondStep(production(), { id, passkey_required: 1 }, method)).toBe(method === 'sso');
    }
  });

  it('a matching address is not enough to link a provider to a staff account', async () => {
    await expect(refuseStaffAutoLink(production(), (await staffWith()).id)).rejects.toMatchObject({ code: 'auth.errStaffLinkFirst' });
    await refuseStaffAutoLink(production(), await person());
    await refuseStaffAutoLink(env, (await staffWith()).id);
  });

  it('a linked Google account wakes the powers, and is kept while it is the only such method', async () => {
    const prod = production();
    const { id } = await staffWith();
    expect(data(await booksIn(prod).getStaffScopes({ userId: id })).dormant).toBe(true);
    await putIdentity(id);
    expect(data(await booksIn(prod).getStaffScopes({ userId: id })).dormant).toBe(false);
    expect(data(await booksIn(prod).getStanding({ userId: id })).staff.dormant).toBe(false);
    await expect(unlinkProvider(prod, sess(id), 'google')).rejects.toMatchObject({ code: 'auth.errStaffPasskeyRequired' });
    const k = await putPasskey(id);
    await deletePasskeyFor(prod, id, k); // Google remains
    await putPasskey(id);
    await unlinkProvider(prod, sess(id), 'google'); // the passkey remains
  });

  it("the only passkey cannot be deleted; two-step verification is the person's own choice", async () => {
    const prod = production();
    const s = await person();
    await putRole(s, 'unibooks_staff', 'region', 'TW');
    const k = await putPasskey(s);
    await expect(deletePasskeyFor(prod, s, k)).rejects.toMatchObject({ code: 'auth.errStaffPasskeyRequired' });
    await setPasskeyRequired(prod, sess(s), true);
    await setPasskeyRequired(prod, sess(s), false);
    expect((await row(s))?.r).toBe(0);

    const o = await person();
    await deletePasskeyFor(prod, o, await putPasskey(o));
    await deletePasskeyFor(env, s, k);
  });
});

describe('authorize(require=passkey)', () => {
  const session = (userId: string, amr: string[]) => ({ userId, sidHash: 'h', authTime: Date.now(), amr }) as unknown as AuthSession;
  it('refuses a session without a passkey step with errSecondFactorRequired, accepts one with it', async () => {
    await registerRedirect();
    const u = await person();
    const cur = data(await books().getStanding({ userId: u })).terms.current;
    await books().acceptConsents({
      userId: u,
      documents: Object.entries(cur).map(([document, d]) => ({ document, version: d.version })),
    });
    const { challenge } = await pkce();
    const input = { clientId: 'unibooks', redirectUri: REDIRECT, codeChallenge: challenge, state: 's', require: 'passkey' as const };
    await expect(authorize(env, session(u, ['pwd']), input)).rejects.toMatchObject({ code: 'auth.errSecondFactorRequired' });
    const ok = await authorize(env, session(u, ['pwd', 'passkey']), input);
    expect(ok.redirect).toContain(REDIRECT);
  });
});

describe('staffSignInEnforced (lib/environment.ts): one switch for every staff sign-in rule', () => {
  it('only production enforces; development and test are exempt', () => {
    expect((['production', 'development', 'test'] as const).map((ENVIRONMENT) => staffSignInEnforced({ ENVIRONMENT }))).toEqual([
      true,
      false,
      false,
    ]);
  });
});
