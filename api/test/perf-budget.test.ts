/**
 * Round-trip budget (docs/09-performance.md appendix A, docs/10-perf-changes.md).
 *
 * Counts what a request costs in the two metered backends and fails when someone adds one:
 *   sent  = every statement sent to Postgres, BEGIN and COMMIT included (Hyperdrive counts each toward its daily allowance)
 *   db    = one per query awaited alone                 (each is a round trip to Postgres in production)
 *   batch = one per runBatch([...])                    (one round trip however many statements)
 *   kv    = get / put / delete on UNIAUTH_KV
 * The numbers are upper bounds equal to what was measured. If a change makes a path cheaper, lower the bound in the same
 * commit; if it must get dearer, say why in the commit and raise it here, so the cost is a decision, not an accident.
 * Not counted (as in the audit): rate-limit bindings, Durable Object calls, Turnstile fetch, Queue sends.
 */
import { env } from 'cloudflare:workers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptAll,
  API,
  books,
  booksIn,
  call,
  data,
  GOOGLE_ISS,
  login,
  pkce,
  post,
  production,
  registerRedirect,
  REDIRECT,
  seedUser,
  setAudiences,
  stubIdp,
  stubTurnstile,
  NONCE,
} from './helpers';
import { app } from '../src/app';
import { setQueryProbe } from '../src/db';
import { webauthn } from '../src/services/passkeys';
import { d1 } from './pg';

interface Counts {
  sent: number;
  db: number;
  batch: number;
  kvGet: number;
  kvPut: number;
  kvDel: number;
}
const zero = (): Counts => ({ sent: 0, db: 0, batch: 0, kvGet: 0, kvPut: 0, kvDel: 0 });
let counts = zero();

type Methods = Record<string, (...a: unknown[]) => unknown>;
/** The method or a loud failure: a missing one means the binding changed shape and the counts would silently be zero. */
const method = (o: Methods, name: string) => {
  const fn = o[name];
  if (!fn) throw new Error(`no ${name} to count`);
  return fn;
};

function installSpies(): void {
  // Every statement the clients send, and every runBatch with how many of them were its own (one round trip together): the rest are
  // single round trips.
  setQueryProbe({
    query: () => {
      counts.sent++;
      counts.db++;
    },
    batch: (sent) => {
      counts.batch++;
      counts.db -= sent;
    },
  });
  const kv = env.UNIAUTH_KV as unknown as Methods;
  for (const [m, k] of [
    ['get', 'kvGet'],
    ['put', 'kvPut'],
    ['delete', 'kvDel'],
  ] as const) {
    const orig = method(kv, m).bind(kv);
    kv[m] = (...a: unknown[]) => {
      counts[k]++;
      return orig(...a);
    };
  }
}

/** Every counter at or under its bound (a lower number is good news: tighten the bound in the same commit). */
function within(m: Counts, bound: Counts): void {
  expect({ ...m, roundTrips: m.db + m.batch }).toEqual(
    Object.fromEntries(
      Object.entries({ ...bound, roundTrips: bound.db + bound.batch }).map(([k, max]) => [
        k,
        expect.toSatisfy((v: number) => v <= max, `<= ${max}`),
      ]),
    ),
  );
}

async function measure(name: string, fn: () => Promise<unknown>): Promise<Counts> {
  counts = zero();
  await fn();
  const out = counts;
  console.log(`statements ${name}: ${out.sent} (${out.db + out.batch} round trips)`);
  counts = zero();
  return out;
}

const PW = 'right-password';
let userId: string;
let cookie: string;
let adminCookie: string;

const postIn = (e: typeof env, path: string, body: unknown) =>
  app.request(
    `${API}${path}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.SITE_ORIGIN }, body: JSON.stringify(body) },
    e,
  );

async function issueCode(): Promise<{ code: string; verifier: string }> {
  const { verifier, challenge } = await pkce();
  const res = await post(
    '/authorize',
    { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' },
    cookie,
  );
  expect(res.status).toBe(200);
  const url = new URL((await res.json<{ redirect: string }>()).redirect);
  return { code: url.searchParams.get('code') ?? '', verifier };
}

describe('round-trip budget', () => {
  beforeAll(async () => {
    installSpies();
    stubTurnstile();
    registerRedirect();
    userId = await seedUser({ email: 'budget@example.com', password: PW });
    cookie = await login('budget@example.com', PW);
    await acceptAll(cookie, ['cycleuni', 'unibooks']);
    const adminId = await seedUser({ email: 'budget-admin@example.com', password: PW });
    await d1.prepare('UPDATE users SET is_platform_admin = 1 WHERE id = ?').bind(adminId).run();
    adminCookie = await login('budget-admin@example.com', PW);
  });
  afterAll(() => {
    setQueryProbe(undefined);
  });
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('password login', async () => {
    const m = await measure('password login', async () => {
      expect((await post('/auth/login', { email: 'budget@example.com', password: PW, turnstile: 'ok' })).status).toBe(200);
    });
    within(m, BUDGET.login);
  });

  // The staff rules of a password sign-in run in production only (lib/environment.ts): the same bound there.
  it('password login in production', async () => {
    const m = await measure('password login (production)', async () => {
      const res = await postIn(production(), '/auth/login', { email: 'budget@example.com', password: PW, turnstile: 'ok' });
      expect(res.status).toBe(200);
    });
    within(m, BUDGET.login);
    const rpc = await measure('RPC signInWithPassword (production)', async () => {
      const input = { email: 'budget@example.com', password: PW, turnstileToken: 'ok' };
      expect(await booksIn(production()).signInWithPassword(input)).toMatchObject({ ok: true });
    });
    within(rpc, BUDGET.passwordRpc);
  });

  it('a returning Google sign-in', async () => {
    setAudiences();
    const withGoogle = { ...env, GOOGLE_CLIENT_IDS: 'gid.apps.googleusercontent.com' };
    const idp = await stubIdp();
    const credential = () =>
      idp.mint({
        iss: GOOGLE_ISS,
        aud: 'gid.apps.googleusercontent.com',
        sub: 'bg',
        email: 'bg@example.com',
        email_verified: true,
        name: 'B G',
      });
    data(await books().signInWithIdToken({ provider: 'google', credential: await credential(), nonce: NONCE }));
    const again = await credential();
    const web = await measure('POST /auth/google', async () => {
      expect((await postIn(withGoogle, '/auth/google', { credential: again, nonce: NONCE })).status).toBe(200);
    });
    within(web, BUDGET.google);
    const third = await credential();
    const rpc = await measure('RPC signInWithIdToken', async () => {
      expect(await books().signInWithIdToken({ provider: 'google', credential: third, nonce: NONCE })).toMatchObject({ ok: true });
    });
    within(rpc, BUDGET.googleRpc);
  });

  it('a passkey sign-in', async () => {
    const id = await seedUser({ email: 'budget-pk@example.com' });
    await d1
      .prepare(
        "INSERT INTO passkeys (id, user_id, public_key, counter, device_type, backed_up, name, rp_id, created_at) VALUES ('budget-pk', ?, 'AAAA', 0, 'singleDevice', 0, 'Key', 'cycleuni.com', 1)",
      )
      .bind(id)
      .run();
    vi.spyOn(webauthn, 'verifyAuthenticationResponse').mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 5, credentialBackedUp: true, credentialDeviceType: 'multiDevice' },
    } as never);
    const response = {
      id: 'budget-pk',
      rawId: 'budget-pk',
      type: 'public-key',
      response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
      clientExtensionResults: {},
    };
    const { challengeId } = await (await post('/auth/passkey/options', {})).json<{ challengeId: string }>();
    const web = await measure('POST /auth/passkey/verify', async () => {
      expect((await post('/auth/passkey/verify', { challenge_id: challengeId, response })).status).toBe(200);
    });
    within(web, BUDGET.passkey);
    const options = data(await books().passkeyLoginOptions({}));
    const rpc = await measure('RPC signInWithPasskey', async () => {
      const input = { challengeId: options.challengeId, response, origin: env.SITE_ORIGIN };
      expect(await books().signInWithPasskey(input)).toMatchObject({ ok: true });
    });
    within(rpc, BUDGET.passkeyRpc);
  });

  it('POST /authorize', async () => {
    const m = await measure('POST /authorize', async () => {
      await issueCode();
    });
    within(m, BUDGET.authorize);
    // A session not used for a while is moved on by the same statement that reads it.
    await d1.prepare('UPDATE auth_sessions SET last_seen_at = last_seen_at - 600000 WHERE user_id = ?').bind(userId).run();
    const idle = await measure('POST /authorize, session idle', async () => {
      await issueCode();
    });
    within(idle, BUDGET.authorize);
  });

  it('FedCM', async () => {
    const headers = {
      Cookie: cookie.replace('__Secure-ua_sid', '__Secure-ua_fedcm'),
      'Sec-Fetch-Dest': 'webidentity',
      Origin: new URL(REDIRECT).origin,
    };
    const accounts = await measure('GET /fedcm/accounts', async () => {
      expect((await app.request(`${API}/fedcm/accounts`, { headers }, env)).status).toBe(200);
    });
    within(accounts, BUDGET.fedcmAccounts);
    const { challenge } = await pkce();
    const params = JSON.stringify({ redirect_uri: REDIRECT, code_challenge: challenge });
    const body = new URLSearchParams({ client_id: 'unibooks', account_id: userId, params });
    const assertion = await measure('POST /fedcm/assertion', async () => {
      const res = await app.request(`${API}/fedcm/assertion`, { method: 'POST', body, headers }, env);
      expect(await res.json()).toHaveProperty('token');
    });
    within(assertion, BUDGET.fedcmAssertion);
  });

  it('RPC reads whose first read carries the product row', async () => {
    const reads = {
      getProfiles: () => books().getProfiles({ userIds: [userId] }),
      listSsoSchools: () => books().listSsoSchools(),
      getTerms: () => books().getTerms(),
    };
    for (const [name, read] of Object.entries(reads)) {
      const m = await measure(`RPC ${name}`, async () => {
        expect(await read()).toMatchObject({ ok: true });
      });
      within(m, BUDGET[name as keyof typeof reads]);
    }
  });

  it('RPC acceptConsents', async () => {
    const { documents } = data(await books().getTerms());
    const m = await measure('RPC acceptConsents', async () => {
      expect(await books().acceptConsents({ userId, documents })).toMatchObject({ ok: true, data: { missing: [] } });
    });
    within(m, BUDGET.acceptConsents);
  });

  it('RPC exchangeCode', async () => {
    const { code, verifier } = await issueCode();
    const m = await measure('RPC exchangeCode', async () => {
      expect((await books().exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT })).ok).toBe(true);
    });
    within(m, BUDGET.exchangeCode);
  });

  it('RPC checkSession', async () => {
    const m = await measure('RPC checkSession', async () => {
      expect(await books().checkSession({ userId })).toMatchObject({ ok: true, data: { status: 'ok', consentsOutdated: false } });
    });
    within(m, BUDGET.checkSession);
  });

  it('GET /me', async () => {
    const m = await measure('GET /me', async () => {
      expect((await call('GET', '/me', undefined, cookie)).status).toBe(200);
    });
    within(m, BUDGET.me);
  });

  it('RPC getStaffScopes', async () => {
    const m = await measure('RPC getStaffScopes', async () => {
      expect(await books().getStaffScopes({ userId })).toMatchObject({ ok: true, data: { roles: [], permissions: {} } });
    });
    within(m, BUDGET.getStaffScopes);
  });

  it('RPC getStanding: the whole standing in ONE round trip (docs/11 §5)', async () => {
    const m = await measure('RPC getStanding', async () => {
      expect(await books().getStanding({ userId })).toMatchObject({ ok: true, data: { userId, status: 'ok' } });
    });
    within(m, BUDGET.getStanding);
  });

  it('RPC getSchoolStatus', async () => {
    const m = await measure('RPC getSchoolStatus', async () => {
      expect(await books().getSchoolStatus({ userId })).toMatchObject({ ok: true, data: { userId, declared: [], verifications: [] } });
      expect(await books().getSchoolStatus({ userId: 'nobody' })).toMatchObject({ ok: false, code: 'common.errNotFound' });
    });
    within(m, {
      ...BUDGET.getSchoolStatus,
      sent: BUDGET.getSchoolStatus.sent * 2,
      db: BUDGET.getSchoolStatus.db * 2,
      batch: BUDGET.getSchoolStatus.batch * 2,
    });
  });

  it('GET /admin/me', async () => {
    const m = await measure('GET /admin/me', async () => {
      expect((await call('GET', '/admin/me', undefined, adminCookie)).status).toBe(200);
    });
    within(m, BUDGET.adminMe);
  });
});

/** Statements sent, then the round trips they take (awaited alone, batches), then KV. */
const c = (sent: number, db: number, batch: number, kvGet = 0, kvPut = 0, kvDel = 0): Counts => ({ sent, db, batch, kvGet, kvPut, kvDel });
const BUDGET = {
  login: c(2, 1, 1, 1, 0, 0),
  passwordRpc: c(4, 3, 1, 1),
  google: c(2, 1, 1),
  googleRpc: c(3, 1, 2),
  passkey: c(2, 1, 1),
  passkeyRpc: c(4, 3, 1),
  authorize: c(2, 2, 0),
  exchangeCode: c(2, 1, 1),
  checkSession: c(1, 0, 1),
  me: c(1, 1, 0),
  adminMe: c(3, 2, 1),
  getStaffScopes: c(1, 0, 1),
  getProfiles: c(1, 0, 1),
  listSsoSchools: c(1, 0, 1),
  getTerms: c(1, 0, 1),
  acceptConsents: c(3, 1, 2),
  fedcmAccounts: c(1, 1, 0),
  fedcmAssertion: c(2, 2, 0),
  getStanding: c(1, 0, 1),
  getSchoolStatus: c(2, 1, 1),
};
