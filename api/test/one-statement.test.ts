/**
 * Checks and writes that share a statement (docs/09-performance.md): who is refused, in which order, and what is left behind when a
 * request is refused or fails half way. test/perf-budget.test.ts counts the statements.
 */
import { env } from 'cloudflare:workers';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authSessions, createDb, setQueryProbe, users } from '../src/db';
import { app } from '../src/app';
import { oneWrite } from '../src/lib/oneWrite';
import { UniBooksClient } from '../src/rpc';
import { auditStatement } from '../src/services/audit';
import { webauthn } from '../src/services/passkeys';
import { readSession } from '../src/services/sessions';
import {
  acceptAll,
  API,
  books,
  call,
  data,
  GOOGLE_ISS,
  login,
  pkce,
  post,
  putPasskey,
  registerRedirect,
  REDIRECT,
  seedUser,
  setAudiences,
  setOff,
  stubIdp,
  stubTurnstile,
  NONCE,
} from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
let n = 0;
async function person() {
  const email = `one${++n}@one-statement.test`;
  const id = await seedUser({ email, password: PW });
  return { id, email, cookie: await login(email, PW) };
}
const count = async (sql: string, ...bind: string[]) =>
  (
    await d1
      .prepare(sql)
      .bind(...bind)
      .first<{ n: number }>()
  )?.n;
const authorizeBody = async (over: Record<string, unknown> = {}) => {
  const { verifier, challenge } = await pkce();
  const body = { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' };
  return { verifier, body: { ...body, ...over } };
};
async function issue(cookie: string) {
  const { verifier, body } = await authorizeBody();
  const res = await post('/authorize', body, cookie);
  expect(res.status).toBe(200);
  return {
    code: new URL((await res.json<{ redirect: string }>()).redirect).searchParams.get('code') ?? '',
    codeVerifier: verifier,
    redirectUri: REDIRECT,
  };
}
const codeOf = async (res: Response) => (await res.json<{ error: { code: string } }>()).error.code;

beforeEach(() => {
  stubTurnstile();
  registerRedirect();
});
afterEach(() => {
  setOff();
  setQueryProbe(undefined);
  vi.restoreAllMocks();
});

describe('oneWrite', () => {
  it('writes every part, or none when one of them fails', async () => {
    const { id } = await person();
    const db = createDb(env.UNIAUTH_DB);
    const state = async () => ({
      name: (await d1.prepare('SELECT display_name AS x FROM users WHERE id = ?').bind(id).first<{ x: string }>())?.x,
      audits: await count("SELECT COUNT(*) AS n FROM audit_events WHERE actor_id = ? AND action = 'test.one'", id),
      sessions: await count('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', id),
    });
    const parts = async (name: string, owner: string) => [
      db.update(users).set({ displayName: name }).where(eq(users.id, id)),
      (await auditStatement(env, { actorId: id, actorKind: 'user', action: 'test.one', detail: { q: "it's $1" } })).statement,
      db.insert(authSessions).values({
        sidHash: crypto.randomUUID(),
        userId: owner,
        authTime: 1,
        amr: '[]',
        createdAt: 1,
        lastSeenAt: 1,
        expiresAt: 2,
      }),
    ];
    const before = await state();
    await expect(oneWrite(db, await parts('lost', 'nobody'))).rejects.toMatchObject({ code: '23503' });
    expect(await state()).toEqual(before);
    await oneWrite(db, await parts('kept', id));
    expect(await state()).toEqual({ name: 'kept', audits: 1, sessions: (before.sessions ?? 0) + 1 });
    const detail = await d1
      .prepare("SELECT detail_json AS d FROM audit_events WHERE actor_id = ? AND action = 'test.one'")
      .bind(id)
      .first<{ d: string }>();
    expect(JSON.parse(detail?.d ?? '')).toEqual({ q: "it's $1" });
  });
});

describe('a refused product', () => {
  /** A product with no `clients` row. */
  class Unknown extends UniBooksClient {
    // @ts-expect-error no such client
    override readonly clientId = 'nobody';
  }
  const calls = (rpc: Omit<UniBooksClient, 'clientId'>, userId: string) => ({
    checkSession: () => rpc.checkSession({ userId }),
    getStaffScopes: () => rpc.getStaffScopes({ userId }),
    checkStaff: () => rpc.checkStaff({ userId, permission: 'unibooks.admin' }),
    getProfiles: () => rpc.getProfiles({ userIds: [userId] }),
    'getProfiles of nobody': () => rpc.getProfiles({ userIds: [] }),
    getTerms: () => rpc.getTerms(),
    listSsoSchools: () => rpc.listSsoSchools(),
    acceptConsents: () => rpc.acceptConsents({ userId, documents: [{ document: 'cycleuni', version: '2026-12-01' }] }),
  });

  it('switched off: refused before the input is looked at, nothing sent, and a code is not spent', async () => {
    const p = await person();
    await acceptAll(p.cookie, ['cycleuni', 'unibooks']);
    const code = await issue(p.cookie);
    setOff('unibooks');
    let sent = 0;
    setQueryProbe({ query: () => sent++, batch: () => undefined });
    const refused = { ok: false, code: 'common.errForbidden' };
    for (const [name, ask] of Object.entries(calls(books(), p.id))) expect([name, await ask()]).toMatchObject([name, refused]);
    expect(await books().checkSession({})).toMatchObject(refused);
    expect(await books().signInWithIdToken({})).toMatchObject(refused);
    expect(await books().exchangeCode(code)).toMatchObject(refused);
    expect(sent).toBe(0);
    setQueryProbe(undefined);
    setOff();
    expect(await books().exchangeCode(code)).toMatchObject({ ok: true });
  });

  it('without a row: refused, and nothing is written', async () => {
    const { id } = await person();
    const rpc = new Unknown((books() as unknown as { ctx: ExecutionContext }).ctx, env);
    for (const [name, ask] of Object.entries(calls(rpc, id)))
      expect([name, await ask()]).toMatchObject([name, { ok: false, code: 'common.errForbidden' }]);
    expect(await count('SELECT COUNT(*) AS n FROM user_consents WHERE user_id = ?', id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM user_products WHERE user_id = ?', id)).toBe(0);
  });
});

describe('POST /authorize', () => {
  const raw = (body: string, cookie?: string) =>
    app.request(
      `${API}/authorize`,
      {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'application/json', Origin: env.SITE_ORIGIN, ...(cookie ? { Cookie: cookie } : {}) },
      },
      env,
    );

  it('asks for a session before it looks at the body, then for a valid body, then for the client', async () => {
    const { cookie } = await person();
    const { body } = await authorizeBody();
    const bad = ['{', 'null', '5', '{}', JSON.stringify({ ...body, client_id: 7 }), JSON.stringify({ ...body, client_id: '\u0000' })];
    for (const b of bad) {
      expect([b, (await raw(b)).status]).toEqual([b, 401]);
      expect([b, (await raw(b, `${cookie}x`)).status]).toEqual([b, 401]);
    }
    for (const b of bad.slice(0, 5)) expect([b, (await raw(b, cookie)).status]).toEqual([b, 400]);
    const nobody = await post('/authorize', { ...body, client_id: 'nobody' }, cookie);
    expect([nobody.status, await codeOf(nobody)]).toEqual([400, 'auth.errInvalidRedirect']);
    setOff('unibooks');
    expect(await codeOf(await post('/authorize', body, cookie))).toBe('auth.errInvalidRedirect');
  });

  it('counts a session against the limiter before the client and the terms', async () => {
    const { cookie } = await person();
    vi.spyOn(env.UNIAUTH_LIMIT_30_PER_MIN, 'limit').mockResolvedValue({ success: false });
    expect((await post('/authorize', (await authorizeBody({ client_id: 'nobody' })).body, cookie)).status).toBe(429);
  });

  it('refuses in the same order: redirect, challenge, recent sign-in, passkey, terms', async () => {
    const { id, cookie } = await person();
    await d1.prepare('UPDATE auth_sessions SET auth_time = 1 WHERE user_id = ?').bind(id).run();
    const all = { redirect_uri: 'https://evil.example/', code_challenge: 'short', max_age: 60, require: 'passkey' };
    const ask = async (over: Record<string, unknown>) => codeOf(await post('/authorize', (await authorizeBody(over)).body, cookie));
    expect(await ask(all)).toBe('auth.errInvalidRedirect');
    expect(await ask({ code_challenge: 'short', max_age: 60, require: 'passkey' })).toBe('common.errValidation');
    expect(await ask({ max_age: 60, require: 'passkey' })).toBe('auth.errRecentSignInRequired');
    expect(await ask({ require: 'passkey' })).toBe('auth.errSecondFactorRequired');
    expect(await ask({})).toBe('auth.errConsentRequired');
  });

  it('lists the missing terms in order, for the product that asks, and a document with no setting counts as version 0', async () => {
    const { id, cookie } = await person();
    const missing = async () => {
      const res = await post('/authorize', (await authorizeBody()).body, cookie);
      return res.status === 200 ? [] : (await res.json<{ error: { documents: string[] } }>()).error.documents;
    };
    expect(await missing()).toEqual(['cycleuni', 'unibooks']);
    await acceptAll(cookie, ['cycleuni', 'unicou']);
    expect(await missing()).toEqual(['unibooks']);
    await acceptAll(cookie, ['unibooks']);
    expect(await missing()).toEqual([]);
    await d1.prepare("UPDATE platform_settings SET key = 'was.unibooks' WHERE key = 'terms.unibooks'").run();
    try {
      expect(await missing()).toEqual(['unibooks']);
      await d1.prepare("INSERT INTO user_consents (user_id, document, version, accepted_at) VALUES (?, 'unibooks', '0', 1)").bind(id).run();
      expect(await missing()).toEqual([]);
    } finally {
      await d1.prepare("UPDATE platform_settings SET key = 'terms.unibooks' WHERE key = 'was.unibooks'").run();
    }
  });
});

describe('the session read', () => {
  const at = (id: string) =>
    d1
      .prepare('SELECT last_seen_at AS t FROM auth_sessions WHERE user_id = ?')
      .bind(id)
      .first<{ t: number }>()
      .then((r) => r?.t ?? 0);
  const set = (id: string, t: number) => d1.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE user_id = ?').bind(t, id).run();

  it('moves last_seen_at on when it is due, answers the value from before, and leaves a dead session alone', async () => {
    const { id, cookie } = await person();
    const sid = cookie.split('=')[1];
    const recent = Date.now() - 60_000;
    await set(id, recent);
    expect((await readSession(env, sid))?.lastSeenAt).toBe(recent);
    expect(await at(id)).toBe(recent);
    const old = Date.now() - 600_000;
    await set(id, old);
    expect((await readSession(env, sid))?.lastSeenAt).toBe(old);
    expect(await at(id)).toBeGreaterThan(Date.now() - 60_000);
    const idle = Date.now() - 8 * 86_400_000;
    await set(id, idle);
    expect(await readSession(env, sid)).toBeNull();
    expect(await at(id)).toBe(idle);
    await set(id, old);
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    expect(await readSession(env, sid)).toBeNull();
    expect((await call('GET', '/me', undefined, cookie)).status).toBe(401);
    expect(await at(id)).toBe(old);
  });
});

describe('exchangeCode', () => {
  it('answers the standing from after an ended suspension was settled', async () => {
    const p = await person();
    await acceptAll(p.cookie, ['cycleuni', 'unibooks']);
    const code = await issue(p.cookie);
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(p.id).run();
    await d1
      .prepare(
        "INSERT INTO account_sanctions (id, user_id, kind, reason_code, starts_at, expires_at, created_at) VALUES (?, ?, 'suspension', 'spam', 1, 2, 1)",
      )
      .bind(crypto.randomUUID(), p.id)
      .run();
    const { standing } = data(await books().exchangeCode(code));
    const now = data(await books().getStanding({ userId: p.id }));
    expect(standing).toMatchObject({ status: 'ok', version: now.version, tokenVersion: now.tokenVersion });
  });

  it('redeems a code once, also when it is sent twice at the same moment', async () => {
    const p = await person();
    await acceptAll(p.cookie, ['cycleuni', 'unibooks']);
    const code = await issue(p.cookie);
    const both = await Promise.all([books().exchangeCode(code), books().exchangeCode(code)]);
    expect(both.map((r) => (r.ok ? 'ok' : r.code)).sort()).toEqual(['auth.errInvalidCode', 'ok']);
    expect(await books().exchangeCode(code)).toMatchObject({ ok: false, code: 'auth.errInvalidCode' });
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE actor_id = ? AND action = 'auth.code_exchanged'", p.id)).toBe(1);
  });

  it('refuses a person switched off since the code was issued, and marks no visit', async () => {
    const p = await person();
    await acceptAll(p.cookie, ['cycleuni', 'unibooks']);
    const code = await issue(p.cookie);
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(p.id).run();
    expect(await books().exchangeCode(code)).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
    expect(await count('SELECT COUNT(*) AS n FROM user_products WHERE user_id = ?', p.id)).toBe(0);
  });
});

describe('acceptConsents', () => {
  it('keeps what came before an outdated version, and refuses an unknown person and a foreign document', async () => {
    const { id } = await person();
    const documents = [
      { document: 'cycleuni', version: '2026-12-01' },
      { document: 'unibooks', version: 'old' },
    ];
    expect(await books().acceptConsents({ userId: id, documents })).toMatchObject({ ok: false, code: 'common.errConflict' });
    const held = await d1.prepare('SELECT document FROM user_consents WHERE user_id = ?').bind(id).all<{ document: string }>();
    expect(held.results.map((r) => r.document)).toEqual(['cycleuni']);
    expect(await books().acceptConsents({ userId: 'nobody', documents })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    const foreign = [{ document: 'unicou', version: '2026-12-01' }];
    expect(await books().acceptConsents({ userId: 'nobody', documents: foreign })).toMatchObject({
      ok: false,
      code: 'common.errForbidden',
    });
    const again = [documents[0], documents[0], { document: 'unibooks', version: '2026-12-01' }];
    const done = data(await books().acceptConsents({ userId: id, documents: again }));
    expect(done.missing).toEqual([]);
    expect(done.standing.version).toBe(data(await books().getStanding({ userId: id })).version);
  });
});

describe('sign-in with a provider or a passkey', () => {
  it('Google: the identity is marked as used by a sign-in that goes through, not by one that is refused', async () => {
    setAudiences();
    const idp = await stubIdp();
    const sub = crypto.randomUUID();
    const claims = { iss: GOOGLE_ISS, aud: 'gid.apps.googleusercontent.com', sub, email: `${sub}@example.com`, email_verified: true };
    const ask = async () => books().signInWithIdToken({ provider: 'google', credential: await idp.mint(claims), nonce: NONCE });
    const id = data(await ask()).user.id;
    const used = () =>
      d1
        .prepare('SELECT last_used_at AS t FROM user_identities WHERE user_id = ?')
        .bind(id)
        .first<{ t: number }>()
        .then((r) => r?.t);
    await d1.prepare('UPDATE user_identities SET last_used_at = 1 WHERE user_id = ?').bind(id).run();
    expect(await ask()).toMatchObject({ ok: true, data: { isNewToProduct: false } });
    expect(await used()).toBeGreaterThan(1);
    await d1.prepare('UPDATE user_identities SET last_used_at = 1 WHERE user_id = ?').bind(id).run();
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    expect(await ask()).toMatchObject({ ok: false, code: 'auth.errAccountDisabled' });
    expect(await used()).toBe(1);
  });

  it('a passkey: its counter moves with the sign-in, and also when the account is then refused', async () => {
    const id = await seedUser({ email: `pk-${crypto.randomUUID()}@one-statement.test` });
    const key = await putPasskey(id);
    const verify = async (newCounter: number) => {
      vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({
        verified: true,
        authenticationInfo: { newCounter, credentialBackedUp: true, credentialDeviceType: 'multiDevice' },
      } as never);
      const { challengeId } = await (await post('/auth/passkey/options', {})).json<{ challengeId: string }>();
      const response = {
        id: key,
        rawId: key,
        type: 'public-key',
        response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
        clientExtensionResults: {},
      };
      return post('/auth/passkey/verify', { challenge_id: challengeId, response });
    };
    const counter = () =>
      d1
        .prepare('SELECT counter AS c FROM passkeys WHERE id = ?')
        .bind(key)
        .first<{ c: number }>()
        .then((r) => r?.c);
    expect((await verify(5)).status).toBe(200);
    expect(await counter()).toBe(5);
    await d1.prepare('UPDATE users SET is_active = 0 WHERE id = ?').bind(id).run();
    expect(await codeOf(await verify(6))).toBe('auth.errAccountDisabled');
    expect(await counter()).toBe(6);
    expect(await count('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', id)).toBe(1);
  });

  // Nothing mocked: the library compares the signed counter with the one the last sign-in stored.
  it('a passkey: a replayed answer and a counter that did not move on are refused, and leave nothing behind', async () => {
    const id = await seedUser({ email: `clone-${crypto.randomUUID()}@one-statement.test` });
    const key = await putPasskey(id);
    const bytes = (...parts: (ArrayBuffer | Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((x) => [...new Uint8Array(x)]));
    const b64 = (x: Uint8Array) =>
      btoa(String.fromCharCode(...x))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    const sha = async (x: string | Uint8Array) =>
      new Uint8Array(await crypto.subtle.digest('SHA-256', typeof x === 'string' ? new TextEncoder().encode(x) : x));
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const point = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
    // COSE key: EC2, ES256, P-256, x, y.
    const cose = bytes([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32], point.slice(1, 33), [0x22, 0x58, 32], point.slice(33));
    await d1.prepare('UPDATE passkeys SET public_key = ? WHERE id = ?').bind(b64(cose), key).run();

    const integer = (x: Uint8Array) => {
      const from = x.findIndex((v) => v !== 0);
      const v = [...((x[from] ?? 0) > 127 ? [0] : []), ...x.slice(from)];
      return [2, v.length, ...v];
    };
    const answer = async (counter: number) => {
      const o = await (await post('/auth/passkey/options', {})).json<{ challengeId: string; options: { challenge: string } }>();
      const clientData = new TextEncoder().encode(
        JSON.stringify({ type: 'webauthn.get', challenge: o.options.challenge, origin: env.SITE_ORIGIN, crossOrigin: false }),
      );
      // rpIdHash, flags (user present and verified), counter.
      const authData = bytes(await sha(env.RP_ID), [0x05], [0, 0, 0, counter]);
      const signed = bytes(authData, await sha(clientData));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, signed));
      const der = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
      return {
        challenge_id: o.challengeId,
        response: {
          id: key,
          rawId: key,
          type: 'public-key',
          response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(bytes([0x30, der.length], der)) },
          clientExtensionResults: {},
        },
      };
    };
    const state = async () => ({
      counter: (await d1.prepare('SELECT counter AS c FROM passkeys WHERE id = ?').bind(key).first<{ c: number }>())?.c,
      sessions: await count('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', id),
      logins: await count("SELECT COUNT(*) AS n FROM audit_events WHERE actor_id = ? AND action = 'auth.login'", id),
    });

    const first = await answer(5);
    expect((await post('/auth/passkey/verify', first)).status).toBe(200);
    expect(await state()).toEqual({ counter: 5, sessions: 1, logins: 1 });
    expect(await codeOf(await post('/auth/passkey/verify', first))).toBe('auth.errPasskeyChallenge');
    for (const counter of [5, 4]) {
      expect(await codeOf(await post('/auth/passkey/verify', await answer(counter)))).toBe('auth.errPasskeyFailed');
    }
    expect(await state()).toEqual({ counter: 5, sessions: 1, logins: 1 });
    expect((await post('/auth/passkey/verify', await answer(6))).status).toBe(200);
    expect(await state()).toEqual({ counter: 6, sessions: 2, logins: 2 });
  });
});
