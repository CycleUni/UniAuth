/**
 * Network round trips to Postgres, counted on the wire (test/global-setup.ts): one per statement, and one for a whole `runBatch`
 * transaction. The statement budgets cannot see a driver that asks for parameter types before each statement; this can.
 */
import { eq, sql } from 'drizzle-orm';
import { describe, expect, inject, it } from 'vitest';
import { createDb, rawStatement, runBatch, users, withDb } from '../src/db';

const { url, taken } = inject('flights');
const counted = async () => Number(await (await fetch(taken)).text());

/** Flights `fn` takes on a connection that is already open. */
const flightsOf = (fn: (db: ReturnType<typeof createDb>) => Promise<unknown>): Promise<number> =>
  withDb(undefined, async () => {
    const db = createDb({ connectionString: url } as Hyperdrive);
    await db.execute(sql`SELECT 1`);
    await counted();
    await fn(db);
    return counted();
  });

describe('round trips on the wire', () => {
  it('a statement with parameters takes one, whatever the values are', async () => {
    const id = crypto.randomUUID();
    expect(await flightsOf((db) => db.select({ id: users.id }).from(users).where(eq(users.id, id)))).toBe(1);
    expect(
      await flightsOf((db) => db.execute(sql`SELECT ${'a'}::text, ${1}::bigint, ${1.5}::numeric, ${null}::bigint, ${true}::boolean`)),
    ).toBe(1);
  });

  it('a transaction takes one, however many statements it has', async () => {
    const id = crypto.randomUUID();
    const change = (db: ReturnType<typeof createDb>, at: number) => db.update(users).set({ createdAt: at }).where(eq(users.id, id));
    expect(await flightsOf((db) => runBatch(db, [change(db, 1), change(db, 2), change(db, 3), change(db, 4)]))).toBe(1);
  });

  it('values arrive as they did: text, numbers, booleans, NULL, and a parameter whose type only its context tells', async () => {
    const T = 1_790_000_000_123;
    const [row] = await withDb(undefined, async () => {
      const db = createDb({ connectionString: url } as Hyperdrive);
      return (await rawStatement(
        db,
        sql`SELECT ${"It's 🎓 名 \\ $1"}::text AS t, ${T} + 1::bigint AS n, ${-2.5}::numeric AS f, (${null}::bigint IS NULL)::int AS z,
          (${false}::boolean)::int AS b, ('{"a":"x"}'::jsonb ->> ${'a'}) AS j, (SELECT count(*) FROM generate_series(1, 9) LIMIT ${1}) AS c`,
      )) as Record<string, unknown>[];
    });
    expect(row).toEqual({ t: "It's 🎓 名 \\ $1", n: T + 1, f: -2.5, z: 1, b: 0, j: 'x', c: 9 });
  });

  it('a value that does not fit its column is refused with the same code as before', async () => {
    const error = await withDb(undefined, async () => {
      const db = createDb({ connectionString: url } as Hyperdrive);
      return rawStatement(db, sql`SELECT id FROM users WHERE created_at = ${'soon'}`).then(
        () => undefined,
        (e: unknown) => e as { code?: string; cause?: { code?: string } },
      );
    });
    expect(error?.code ?? error?.cause?.code).toBe('22P02');
  });
});
