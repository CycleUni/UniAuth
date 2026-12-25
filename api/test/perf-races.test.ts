/** What another request changes while one of the merged reads is on its way: the answer must be the one the separate reads gave. */
import { env } from 'cloudflare:workers';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { hashPassword } from '../src/lib/crypto';
import { declareSchool, startSchoolEmailVerification, unbindSchoolVerification } from '../src/services/school-verification';
import { claimUnverifiedAccount } from '../src/services/users';
import {
  acceptAll,
  API,
  books,
  captureMail,
  cou,
  data,
  login,
  pkce,
  post,
  REDIRECT,
  registerRedirect,
  seedUser,
  stubTurnstile,
} from './helpers';
import { d1 } from './pg';

const PW = 'right-password';
beforeEach(stubTurnstile);
afterEach(() => vi.restoreAllMocks());

/** Runs `during` in an open transaction of another connection, which commits when it is done. */
async function inTransaction(during: (tx: postgres.TransactionSql) => Promise<void>): Promise<void> {
  const other = postgres(env.UNIAUTH_DB.connectionString, { max: 1, fetch_types: false });
  try {
    await other.begin(during);
  } finally {
    await other.end();
  }
}

it('an address its owner confirms while a stranger registers it gets a notice, never a link with the stranger’s password', async () => {
  const mail = captureMail();
  const id = await seedUser({ email: 'race-own@example.com', verified: false });
  const limiter = env.UNIAUTH_LOGIN_IP_LIMIT;
  const real = limiter.limit.bind(limiter);
  let confirmed = false;
  vi.spyOn(limiter, 'limit').mockImplementation(async (o) => {
    if (!confirmed) {
      confirmed = true;
      await claimUnverifiedAccount(env, id, { hash: await hashPassword(PW) });
    }
    return real(o);
  });
  const body = { email: 'race-own@example.com', password: 'stranger-password', display_name: 'S', turnstile: 'ok' };
  await post('/auth/register', body, undefined, { 'CF-Connecting-IP': '203.0.113.9' });
  expect(confirmed).toBe(true);
  expect(mail.map((m) => m.type)).toEqual(['account_exists']);
});

it('a ban that lands while a first visit is written is in the answer', async () => {
  registerRedirect();
  const id = await seedUser({ email: 'race-ban@example.com', password: PW });
  const cookie = await login('race-ban@example.com', PW);
  await acceptAll(cookie, ['cycleuni', 'unibooks']);
  const { verifier, challenge } = await pkce();
  const ask = { client_id: 'unibooks', redirect_uri: REDIRECT, state: 's', code_challenge: challenge, code_challenge_method: 'S256' };
  const { redirect } = await (await post('/authorize', ask, cookie)).json<{ redirect: string }>();
  const code = new URL(redirect).searchParams.get('code') ?? '';
  let going: ReturnType<ReturnType<typeof books>['exchangeCode']> | undefined;
  await inTransaction(async (tx) => {
    // The visit's foreign key waits for this lock, after the account was read.
    await tx`SELECT 1 FROM users WHERE id = ${id} FOR UPDATE`;
    going = books().exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT });
    await expect
      .poll(async () => (await d1.prepare('SELECT count(*) AS n FROM pg_locks WHERE NOT granted').first<{ n: number }>())?.n)
      .toBeGreaterThan(0);
    await tx`UPDATE users SET is_active = 0, token_version = token_version + 1 WHERE id = ${id}`;
    await tx`INSERT INTO account_sanctions (id, user_id, kind, reason_code, starts_at, created_at) VALUES ('race-ban', ${id}, 'ban', 'spam', 1, 1)`;
  });
  if (!going) throw new Error('the exchange never started');
  expect(data(await going)).toMatchObject({ isNewToProduct: true, standing: { status: 'locked' } });
});

describe('a roster import', () => {
  it('does not lock the account of somebody who already has one', async () => {
    const id = await seedUser({ email: 'race-real@example.com', id: '0-race-real' });
    const invites = [{ email: 'race-real@example.com' }, { email: 'race-pending@example.com' }];
    data(await cou().createInvites({ invites: invites.slice(1) }));
    await inTransaction(async (tx) => {
      // As strong as a sign-in's lock on the account. An import that wanted one too would wait here, and in real life could be waited for.
      await tx`SELECT 1 FROM users WHERE id = ${id} FOR NO KEY UPDATE`;
      const [answer] = data(await cou().createInvites({ invites }));
      expect(answer).toMatchObject({ userId: id, created: false, activated: true });
    });
  }, 10_000);
});

/** Another connection takes `first`, `run` starts and waits for it, then the other takes `second`: a deadlock if `run` holds that. */
async function crossing<T>(first: string, second: string, run: () => Promise<T>): Promise<T> {
  let going: Promise<T> | undefined;
  await inTransaction(async (tx) => {
    await tx.unsafe(first);
    going = run();
    going.catch(() => undefined);
    await expect
      .poll(async () => (await d1.prepare('SELECT count(*) AS n FROM pg_locks WHERE NOT granted').first<{ n: number }>())?.n)
      .toBeGreaterThan(0);
    await tx.unsafe(second);
  });
  if (!going) throw new Error('it never started');
  return going;
}

it('writes of one person’s school data lock in one order: they wait for each other instead of deadlocking', async () => {
  await d1.batch([
    d1.prepare(
      `INSERT INTO schools (id, region_code, code, name, email_domain, created_at, updated_at)
       VALUES ('TW-RACE', 'TW', 'RACE', 'Race U', 'race.edu.tw', 1, 1)`,
    ),
    d1.prepare("INSERT INTO school_domains (domain, school_id) VALUES ('race.edu.tw', 'TW-RACE')"),
  ]);
  const eduEmail = 'both@race.edu.tw';
  const userId = await seedUser({ email: eduEmail });
  const prove = () => startSchoolEmailVerification(env, 'unicou', { userId, eduEmail });
  await prove();
  const verification = `UPDATE school_verifications SET updated_at = 2 WHERE user_id = '${userId}'`;
  const account = `UPDATE users SET standing_version = standing_version + 1 WHERE id = '${userId}'`;
  const declared = `UPDATE user_schools SET school_id = school_id WHERE user_id = '${userId}'`;
  // Unbinding: the verification, then (its trigger) the account.
  expect(await crossing(verification, account, prove)).toMatchObject({ status: 'verified' });
  // Proving an address: the account, then the declared school.
  const declare = (schoolId: string | null) => () => declareSchool(env, 'unicou', { userId, regionCode: 'TW', schoolId });
  expect(await crossing(account, declared, declare('TW-RACE'))).toMatchObject({ declared: { schoolId: 'TW-RACE' } });
  await unbindSchoolVerification(env, 'unicou', { userId, regionCode: 'TW' });
  expect(await crossing(account, declared, declare(null))).toMatchObject({ declared: null });
}, 30_000);

it('POST /authorize refuses a large body without reading it, before it looks at the session', async () => {
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (++chunks > 30) c.close();
      else c.enqueue(new Uint8Array(100_000).fill(32));
    },
  });
  const headers = { 'Content-Type': 'application/json', Cookie: '__Secure-ua_sid=fake', Origin: env.SITE_ORIGIN };
  const res = await app.request(`${API}/authorize`, { method: 'POST', body, headers, duplex: 'half' } as RequestInit, env);
  expect(res.status).toBe(413);
  expect(chunks).toBeLessThan(5);
});
