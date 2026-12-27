/** A failed query must not carry its bound values, or the row Postgres quotes, into the logs. */
import { env } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, runBatch, users } from '../src/db';
import { describeError } from '../src/lib/describeError';
import { post, stubTurnstile } from './helpers';

const EMAIL = 'sentinel.person@example.com';
const HASH = 'pbkdf2_sha256$sentinel';

async function failure(run: () => PromiseLike<unknown>): Promise<Error> {
  try {
    await run();
  } catch (e) {
    return e as Error;
  }
  throw new Error('the query was expected to fail');
}

describe('a failed query', () => {
  beforeEach(stubTurnstile);
  afterEach(() => vi.restoreAllMocks());

  it('loses its bound values where drizzle raises it, and keeps its SQL and cause', async () => {
    const e = await failure(() => createDb(env.UNIAUTH_DB).execute(sql`SELECT no_such_column WHERE ${EMAIL} = ''`));
    expect(e.message).toContain('Failed query');
    expect(`${e.message}${e.stack ?? ''}${JSON.stringify(e)}`).not.toContain(EMAIL);
    expect(describeError(e)).toContain('code=42703');
  });

  it('is logged without the row or the value Postgres quotes', async () => {
    const db = createDb(env.UNIAUTH_DB);
    const row = { id: 'q-err', email: EMAIL, passwordHash: HASH, displayName: 'x', createdAt: 1, updatedAt: 1 };
    // "Failing row contains (…)" for a missing value; "invalid input syntax for type bigint: …" for a wrong one. Alone and in a batch.
    const missing = db.insert(users).values({ ...row, displayName: null as unknown as string });
    const wrong = db.insert(users).values({ ...row, createdAt: EMAIL as unknown as number });
    for (const run of [() => missing, () => wrong, () => runBatch(db, [missing, missing]), () => runBatch(db, [wrong])]) {
      const line = describeError(await failure(run));
      expect(line).toMatch(/PostgresError code=2/);
      expect(line).not.toContain(EMAIL);
      expect(line).not.toContain(HASH);
    }
  });

  it('writes nothing personal to the log of a request that fails on it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const body = { email: EMAIL, password: 'long-enough-pw', display_name: 'Alice\u0000Nul', turnstile: 'ok' };
    expect((await post('/auth/register', body)).status).toBe(500);
    expect(log).toHaveBeenCalled();
    const lines = JSON.stringify(log.mock.calls);
    for (const secret of [EMAIL, 'pbkdf2_sha256', 'Alice']) expect(lines).not.toContain(secret);
  });
});
