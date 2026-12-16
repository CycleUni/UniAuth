import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setQueryProbe } from '../src/db';
import { call, login, seedUser, stubTurnstile } from './helpers';

describe('/me middleware runs once per request', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('reads the session once and spends one limiter token, for /me and for /me/*', async () => {
    await seedUser({ email: 'mw@example.com', password: 'right-password' });
    const cookie = await login('mw@example.com', 'right-password');

    const reads = vi.spyOn(env.UNIAUTH_LIMIT_60_PER_MIN, 'limit');
    const writes = vi.spyOn(env.UNIAUTH_LIMIT_30_PER_MIN, 'limit');
    let sessionReads = 0;
    setQueryProbe({
      query: (sql) => {
        if (sql.includes('from "auth_sessions" inner join "users"')) sessionReads++;
      },
      batch: () => undefined,
    });
    try {
      for (const path of ['/me', '/me/passkeys']) {
        sessionReads = 0;
        reads.mockClear();
        expect((await call('GET', path, undefined, cookie)).status).toBe(200);
        expect({ path, sessionReads, limiter: reads.mock.calls.length }).toEqual({ path, sessionReads: 1, limiter: 1 });
      }
      writes.mockClear();
      reads.mockClear();
      expect((await call('PATCH', '/me', { displayName: 'Mw' }, cookie)).status).toBe(200);
      expect(writes.mock.calls.length).toBe(1);
      expect(reads.mock.calls.length).toBe(0);
    } finally {
      setQueryProbe(undefined);
    }
  });

  it('still needs a session on /me and /me/*', async () => {
    expect((await call('GET', '/me')).status).toBe(401);
    expect((await call('GET', '/me/sessions')).status).toBe(401);
    expect((await call('PATCH', '/me', { displayName: 'x' })).status).toBe(401);
  });
});
