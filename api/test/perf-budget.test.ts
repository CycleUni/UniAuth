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
import { acceptAll, books, call, login, pkce, post, registerRedirect, REDIRECT, seedUser, stubTurnstile } from './helpers';
import { setQueryProbe } from '../src/db';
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

  it('POST /authorize', async () => {
    const m = await measure('POST /authorize', async () => {
      await issueCode();
    });
    within(m, BUDGET.authorize);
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
  login: c(6, 1, 1, 1, 0, 0),
  authorize: c(4, 4, 0),
  exchangeCode: c(13, 2, 1),
  checkSession: c(2, 1, 1),
  me: c(2, 1, 1),
  adminMe: c(3, 2, 1),
  getStaffScopes: c(2, 1, 1),
  getStanding: c(1, 0, 1),
  getSchoolStatus: c(2, 1, 1),
};
