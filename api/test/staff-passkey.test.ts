/** Staff and passkeys (decision A1) and authorize(require=passkey): production-only rules, exempt elsewhere. */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { staffPasskeyEnforced } from '../src/lib/environment';
import { deletePasskeyFor, setPasskeyRequired } from '../src/services/passkeys';
import { grantRole } from '../src/services/staff';
import { authorize } from '../src/services/authorize';
import type { AuthSession } from '../src/services/sessions';
import {
  books,
  booksIn,
  data,
  pkce,
  production,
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

describe('granting a role to someone who already has a passkey', () => {
  it('in production it turns passkey_required on and ends old tokens; elsewhere it does not', async () => {
    const actor = await person();
    const a = await person();
    await putPasskey(a);
    const t0 = (await row(a))?.t ?? 0;
    await grantRole(production(), actor, { userId: a, role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' });
    expect(await row(a)).toEqual({ r: 1, t: t0 + 1 });

    const b = await person();
    await putPasskey(b);
    await grantRole(env, actor, { userId: b, role: 'unibooks_staff', scopeType: 'region', scopeValue: 'TW' });
    expect((await row(b))?.r).toBe(0);
  });
});

describe('the passkey is a precondition of staff powers in production', () => {
  it('cannot delete the last passkey or switch the requirement off; may when not staff', async () => {
    const prod = production();
    const s = await person();
    await putRole(s, 'unibooks_staff', 'region', 'TW');
    const k = await putPasskey(s);
    await expect(deletePasskeyFor(prod, s, k)).rejects.toMatchObject({ code: 'auth.errStaffPasskeyRequired' });
    await expect(setPasskeyRequired(prod, sess(s), false)).rejects.toMatchObject({ code: 'auth.errStaffPasskeyRequired' });
    const k2 = await putPasskey(s);
    await deletePasskeyFor(prod, s, k); // another remains
    expect(k2).toBeTruthy();

    const o = await person();
    const ok = await putPasskey(o);
    await deletePasskeyFor(prod, o, ok);
  });

  it('outside production the same actions are allowed', async () => {
    const s = await person();
    await putRole(s, 'unibooks_staff', 'region', 'TW');
    const k = await putPasskey(s);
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

describe('staffPasskeyEnforced (lib/environment.ts): one switch for every staff passkey rule', () => {
  const prod = () => ({ ...env, ENVIRONMENT: 'production' as const }) as typeof env;

  it('only production enforces; development and test are exempt', () => {
    expect((['production', 'development', 'test'] as const).map((ENVIRONMENT) => staffPasskeyEnforced({ ENVIRONMENT }))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('keeps the last passkey and the requirement of a staff member, and makes a passkey-less one dormant', async () => {
    const p = prod();
    const s = await person();
    await putRole(s, 'unibooks_staff', 'region', 'TW');
    const k = await putPasskey(s);
    await expect(deletePasskeyFor(p, s, k)).rejects.toMatchObject({ code: 'auth.errStaffPasskeyRequired' });
    await expect(setPasskeyRequired(p, sess(s), false)).rejects.toMatchObject({ code: 'auth.errStaffPasskeyRequired' });

    const d = await person();
    await putRole(d, 'unibooks_staff', 'region', 'TW');
    expect(data(await booksIn(p).getStaffScopes({ userId: d }))).toMatchObject({ roles: [], dormant: true });
  });
});
