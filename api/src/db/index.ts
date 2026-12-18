/**
 * Drizzle over Postgres (Neon), reached through the Hyperdrive binding `UNIAUTH_DB` with postgres.js. Call `createDb(env.UNIAUTH_DB)`
 * wherever a query is needed: inside one request (fetch, RPC call, cron run, queue batch) every call returns the same client, opened
 * on first use and closed when the request ends (`withDb`). Hyperdrive keeps the pool to the database, so a client per request costs
 * no new connection there.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getTableName, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as drizzleUtils from 'drizzle-orm/utils';
import postgres from 'postgres';
import * as schema from './schema';

/** BIGINT (OID 20) and NUMERIC (1700) come back as JS numbers, like D1's integers did: every value here is far below 2^53. */
export const asNumber = { to: 20, from: [20, 1700], serialize: (x: number) => String(x), parse: (x: string) => Number(x) };

/** Tests only: told about every query sent and every `runBatch`, to count round trips (test/perf-budget.test.ts). */
export interface QueryProbe {
  query(sql: string): void;
  batch(statements: number): void;
}
let probe: QueryProbe | undefined;
/** Tests only. Applies to clients opened after the call (each request opens its own). */
export function setQueryProbe(next: QueryProbe | undefined): void {
  probe = next;
}

function connect(hd: Hyperdrive) {
  // fetch_types: no catalog round trip on connect (no custom types are used). ONE connection per request. Await queries ONE AFTER
  // ANOTHER: reads awaited together (Promise.all) outside a transaction stayed pending forever through Hyperdrive (GET /me/overview,
  // 2026-12). `runBatch` pipelines too, but inside BEGIN..COMMIT, which pins one connection, and relies on that (below).
  const watch = probe;
  const client = postgres(hd.connectionString, {
    max: 1,
    fetch_types: false,
    idle_timeout: 20,
    types: { bigint: asNumber },
    ...(watch
      ? {
          debug: (_connection: number, query: string) => {
            watch.query(query);
          },
        }
      : {}),
  });
  return drizzle({ client, schema });
}

export type Database = ReturnType<typeof connect>;

const scope = new AsyncLocalStorage<Map<Hyperdrive, Database>>();
/** Outside `withDb`: one client per binding for the whole isolate. Only the tests run there (a Worker request may not reuse another's sockets). */
const unscoped = new Map<Hyperdrive, Database>();

export function createDb(hd: Hyperdrive): Database {
  const open = scope.getStore() ?? unscoped;
  let db = open.get(hd);
  if (!db) {
    db = connect(hd);
    open.set(hd, db);
  }
  return db;
}

/** Tests only: close the clients opened outside `withDb`. Each test is its own I/O context, so the next one could not use them. */
export async function closeUnscoped(): Promise<void> {
  const open = [...unscoped.values()];
  unscoped.clear();
  await Promise.allSettled(open.map((db) => db.$client.end({ timeout: 0 })));
}

/**
 * Run one request's work with its own database clients, closed when it ends: after the response through `waitUntil` when there is an
 * execution context, otherwise before returning.
 */
export function withDb<T>(ctx: { waitUntil(p: Promise<unknown>): void } | undefined, fn: () => Promise<T>): Promise<T> {
  const open = new Map<Hyperdrive, Database>();
  return scope.run(open, async () => {
    try {
      return await fn();
    } finally {
      const closing = Promise.all([...open.values()].map((db) => db.$client.end({ timeout: 5 })));
      if (ctx) ctx.waitUntil(closing);
      else await closing;
    }
  });
}

export * from './schema';
export { schema };

/** Anything `runBatch` takes: a query built with drizzle (select, insert, update, delete, relational query), not yet awaited. */
export type Statement = PromiseLike<unknown> & { toSQL(): { sql: string; params: unknown[] } };

/** What drizzle's (internal) `_prepare()` gives back for every one of those builders: the SQL and how to map its rows. */
interface Prepared {
  queryString: string;
  params: unknown[];
  fields?: unknown;
  joinsNotNullableMap?: Record<string, boolean>;
  customResultMapper?: (rows: unknown[][]) => unknown;
}
/** drizzle-orm/utils exports it (it is what every driver maps rows with) but does not type it. */
type MapResultRow = (fields: unknown, row: unknown[], joins?: Record<string, boolean>) => unknown;
const mapResultRow = (drizzleUtils as unknown as Record<'mapResultRow', MapResultRow>).mapResultRow;

/**
 * Several statements as one transaction in ONE round trip, as D1's `db.batch` was: BEGIN, the statements and COMMIT are pipelined on
 * the request's one connection without waiting for each other. They are queued in the same synchronous step, so no other query of the
 * request can land between them; they run in order and all or nothing (after a failure Postgres refuses the rest and COMMIT rolls
 * back). Each result is what awaiting that statement alone returns: rows for a select or a `.returning()`, otherwise postgres.js'
 * result list, whose `count` is the number of rows written (`writtenRows`).
 * (Not `reserve()`: postgres.js 3.4 never hands a new connection to it when fetch_types is off, and `begin()` waits for BEGIN and for
 * every statement before COMMIT, three round trips.)
 */
export async function runBatch<const T extends readonly Statement[]>(
  db: Database,
  statements: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }>;
export async function runBatch(db: Database, statements: readonly Statement[]): Promise<unknown[]> {
  if (statements.length === 0) return [];
  const prepared = statements.map((s) => (s as unknown as { _prepare(): Prepared })._prepare());
  // Reads alone run on one snapshot (REPEATABLE READ), as a D1 batch did: a version and the rows it describes are read at the same moment.
  // A batch that writes stays READ COMMITTED, where a concurrent write cannot make it fail with a serialization error.
  const readOnly = prepared.every((p) => /^\s*select\b/i.test(p.queryString));
  const client = db.$client;
  probe?.batch(statements.length);
  const begin = client.unsafe(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN').execute();
  const queries = prepared.map((p) => {
    const q = client.unsafe(p.queryString, p.params as never[]);
    return (p.fields || p.customResultMapper ? q.values() : q).execute();
  });
  const commit = client.unsafe('COMMIT').execute();
  const settled = await Promise.allSettled([begin, ...queries, commit]);
  // The first refusal is the real error; the ones after it only say the transaction was already aborted.
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) {
    // A refused COMMIT (or a lost connection) can leave the transaction open: end it so the connection is usable again.
    if (settled.at(-1)?.status === 'rejected') await client.unsafe('ROLLBACK').catch(() => undefined);
    throw failed.reason;
  }
  return prepared.map((p, i) => {
    const rows = (settled[i + 1] as PromiseFulfilledResult<unknown[][]>).value;
    if (p.customResultMapper) return p.customResultMapper(rows);
    if (p.fields) return rows.map((row) => mapResultRow(p.fields, row, p.joinsNotNullableMap));
    return rows;
  });
}

/** Rows an insert, update or delete wrote: the `count` of the result an await (or `runBatch`) gave back. */
export function writtenRows(result: unknown): number {
  return (result as { count?: number } | undefined)?.count ?? 0;
}

/**
 * `"table"."column"`, for an outer column inside a correlated subquery used as a select field (as UniCou's lib/sql.ts `outer`).
 * Drizzle leaves select fields of a single-table query unqualified, so `${users.id}` inside `(SELECT … FROM passkeys WHERE … = ${users.id})`
 * renders `"id"` and Postgres binds it to the subquery's own table.
 */
export function outer(column: AnyColumn): SQL {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

/** `.then(firstRow)` on a select or a `.returning()`: the first row, or undefined (what D1's `.get()` returned). */
export function firstRow<T>(rows: T[]): T | undefined {
  return rows[0];
}

/** A unique index refused the write (Postgres error 23505). */
export function isUnique(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === '23505';
}

const dialect = new PgDialect();
/**
 * A hand-written statement (an INSERT ... SELECT, a CTE) that `runBatch` can take beside the drizzle builders. Awaited alone it runs
 * on the request's client like any other query.
 */
export function rawStatement(db: Database, query: SQL): Statement {
  const { sql: text, params } = dialect.sqlToQuery(query);
  return {
    _prepare: () => ({ queryString: text, params }),
    toSQL: () => ({ sql: text, params }),
    then: (onfulfilled: (v: unknown) => unknown, onrejected: (e: unknown) => unknown) =>
      db.$client.unsafe(text, params as never[]).then(onfulfilled, onrejected),
  } as unknown as Statement;
}
