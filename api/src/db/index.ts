/**
 * Drizzle over Postgres (Neon), reached through the Hyperdrive binding `UNIAUTH_DB` with postgres.js. Call `createDb(env.UNIAUTH_DB)`
 * wherever a query is needed: inside one request (fetch, RPC call, cron run, queue batch) every call returns the same client, opened
 * on first use and closed when the request ends (`withDb`). Hyperdrive keeps the pool to the database, so a client per request costs
 * no new connection there.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getTableName, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { PgDialect, PgPreparedQuery } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as drizzleUtils from 'drizzle-orm/utils';
import postgres from 'postgres';
import * as schema from './schema';

/**
 * Drizzle writes a failed query's bound values into the error's message (`Failed query: … params: …`): e-mail addresses, password
 * hashes, token hashes. Every log line and the runtime's own report of an uncaught error print that message, so the values are taken
 * out here, where drizzle raises it (the same way as UniCou's). The SQL text and `cause` stay; lib/describeError.ts logs the cause.
 */
interface Raiser {
  queryWithCache: (sql: string, params: unknown[], run: () => Promise<unknown>) => Promise<unknown>;
}
const raiser = PgPreparedQuery.prototype as unknown as Raiser;
const plainQuery = raiser.queryWithCache;
raiser.queryWithCache = async function (this: Raiser, query, params, run) {
  try {
    return await plainQuery.call(this, query, params, run);
  } catch (e) {
    throw e instanceof DrizzleQueryError ? new DrizzleQueryError(e.query, ['(removed)'], e.cause) : e;
  }
};

/** BIGINT (OID 20) and NUMERIC (1700) come back as JS numbers, like D1's integers did: every value here is far below 2^53. */
export const asNumber = { to: 20, from: [20, 1700], serialize: (x: number) => String(x), parse: (x: string) => Number(x) };

/** Postgres' own name for "not typed yet" (OID 705). */
const UNKNOWN = 705;
/**
 * Values with their type written down as "unknown". Postgres then works out each parameter from its context, exactly as when no type
 * is given (and answers the same errors), but postgres.js no longer asks for the types first: without this every statement with a
 * parameter took TWO round trips (Parse and Describe, wait, then Bind and Execute), and a transaction one more per statement
 * (test/db-flights.test.ts). Asking first is also what Hyperdrive's transaction pooling handles badly: it pins the connection while it
 * waits. Every plain value travels as text, as it did before; anything else (an array, bytes) is left for postgres.js to describe.
 */
function typed(client: { typed: postgres.Sql['typed'] }, params: readonly unknown[]): never[] {
  return params.map((v) => {
    if (v === null) return client.typed(null, UNKNOWN);
    const plain = typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean';
    return plain ? client.typed(String(v), UNKNOWN) : v;
  }) as never[];
}

/**
 * Tests only: told about every statement sent (BEGIN and COMMIT too) and every `runBatch` with how many statements it sends, to count
 * statements and round trips (test/perf-budget.test.ts).
 */
export interface QueryProbe {
  query(sql: string): void;
  batch(sent: number): void;
}
let probe: QueryProbe | undefined;
/** Tests only. Applies to clients opened after the call (each request opens its own). */
export function setQueryProbe(next: QueryProbe | undefined): void {
  probe = next;
}

function openClient(hd: Hyperdrive, watch: QueryProbe | undefined) {
  // fetch_types: no catalog round trip on connect (no custom types are used). ONE connection per request.
  return postgres(hd.connectionString, {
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
}
type Client = ReturnType<typeof openClient>;

/** A request's connection as `runBatch` uses it: the client itself, and the queue every query of the request waits in. */
interface Line {
  raw: Client;
  /** Runs `start` once everything queued before it has settled; nothing queued after it starts until it settles (`withDb` clients). */
  turn: <T>(start: () => PromiseLike<T>) => Promise<T>;
}
const lines = new WeakMap<object, Line>();

/**
 * The client drizzle is given: postgres.js' own, except that `unsafe` (every query drizzle sends goes through it) waits its turn.
 * Queries awaited together (Promise.all) outside a transaction were pipelined on the one connection and stayed pending forever through
 * Hyperdrive (GET /me/overview, 2026-12), so a query starts only once the one before it has settled, whoever awaits them.
 * Only a request's own client (`withDb`) queues; the unscoped client (tests only) stays unqueued.
 */
function oneAtATime(raw: Client, queued: boolean): { client: Client; line: Line } {
  let tail: Promise<unknown> = Promise.resolve();
  const settled = () => undefined;
  const turn = <T>(start: () => PromiseLike<T>): Promise<T> => {
    if (!queued) return Promise.resolve().then(start);
    const run = tail.then(start);
    tail = run.then(settled, settled);
    return run;
  };
  const unsafe = (query: string, params: unknown[] = [], options?: postgres.UnsafeQueryOptions) => {
    let values = false;
    let run: Promise<unknown> | undefined;
    const start = () => {
      run ??= turn(() => {
        const q = raw.unsafe(query, typed(raw, params), options);
        return values ? q.values() : q;
      });
      return run;
    };
    const pending = {
      values: () => {
        values = true;
        return pending;
      },
      then: (ok?: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => start().then(ok, fail),
    };
    return pending;
  };
  function get(target: Client, key: string | symbol, receiver: unknown): unknown {
    return key === 'unsafe' ? unsafe : Reflect.get(target, key, receiver);
  }
  const client = new Proxy(raw, { get });
  return { client, line: { raw, turn } };
}

function connect(hd: Hyperdrive, queued: boolean) {
  // One query at a time on the request's connection (oneAtATime); `runBatch` pipelines, but only inside BEGIN..COMMIT, which pins one
  // connection, and relies on that (below).
  const watch = probe;
  const { client, line } = oneAtATime(openClient(hd, watch), queued);
  const db = drizzle({ client, schema });
  lines.set(db, line);
  return db;
}

export type Database = ReturnType<typeof connect>;

function lineOf(db: Database): Line {
  const line = lines.get(db);
  if (!line) throw new Error('not a client from createDb');
  return line;
}

const scope = new AsyncLocalStorage<Map<Hyperdrive, Database>>();
/** Outside `withDb`: one client per binding for the whole isolate. Only the tests run there (a Worker request may not reuse another's sockets). */
const unscoped = new Map<Hyperdrive, Database>();

export function createDb(hd: Hyperdrive): Database {
  const open = scope.getStore() ?? unscoped;
  let db = open.get(hd);
  if (!db) {
    db = connect(hd, open !== unscoped);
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
      const closing = Promise.allSettled([...open.values()].map((db) => db.$client.end({ timeout: 5 })));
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
 * Several statements as one unit in ONE round trip, as D1's `db.batch` was. Each result is what awaiting that statement alone returns:
 * rows for a select or a `.returning()`, otherwise postgres.js' result list, whose `count` is the number of rows written (`writtenRows`).
 * Every statement sent through Hyperdrive counts toward its query allowance (BEGIN and COMMIT too), so a batch sends as few as
 * it can:
 *   - one statement: sent alone (a single statement is atomic by itself);
 *   - builder selects only: ONE statement that reads them all (`mergedSelect`), so they share one snapshot;
 *   - otherwise: BEGIN, the statements and COMMIT, pipelined on the request's one connection without waiting for each other. They are
 *     queued in the same synchronous step, so no other query of the request can land between them; they run in order and all or
 *     nothing (after a failure Postgres refuses the rest and COMMIT rolls back). Reads that cannot be merged keep one snapshot
 *     (REPEATABLE READ); a batch that writes stays READ COMMITTED, where a concurrent write cannot make it fail with a
 *     serialization error.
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
  const { raw, turn } = lineOf(db);
  const unsafe = (query: string, params: unknown[] = []) => raw.unsafe(query, typed(raw, params));
  const send = (p: Prepared) => {
    const q = unsafe(p.queryString, p.params);
    return (p.fields || p.customResultMapper ? q.values() : q).execute();
  };
  const shape = (p: Prepared, rows: unknown) => {
    if (p.customResultMapper) return p.customResultMapper(rows as unknown[][]);
    if (p.fields) return (rows as unknown[][]).map((row) => mapResultRow(p.fields, row, p.joinsNotNullableMap));
    return rows;
  };
  return turn(async () => {
    if (prepared.length === 1) {
      const only = prepared[0] as Prepared;
      probe?.batch(1);
      return [shape(only, await send(only))];
    }
    const merged = mergedSelect(prepared);
    if (merged) {
      probe?.batch(1);
      const [row] = (await unsafe(merged.sql, merged.params).values()) as unknown as string[][];
      return prepared.map((p, i) => shape(p, JSON.parse(row?.[i] ?? '[]')));
    }
    const readOnly = prepared.every((p) => /^\s*select\b/i.test(p.queryString));
    probe?.batch(prepared.length + 2);
    const begin = unsafe(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN').execute();
    const queries = prepared.map(send);
    const commit = unsafe('COMMIT').execute();
    const settled = await Promise.allSettled([begin, ...queries, commit]);
    // The first refusal is the real error; the ones after it only say the transaction was already aborted.
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) {
      // A refused COMMIT (or a lost connection) can leave the transaction open: end it so the connection is usable again.
      if (settled.at(-1)?.status === 'rejected') await unsafe('ROLLBACK').catch(() => undefined);
      throw failed.reason;
    }
    return prepared.map((p, i) => shape(p, (settled[i + 1] as PromiseFulfilledResult<unknown>).value));
  });
}

/** Postgres allows 65,535 bound parameters in one statement; a merged read stays well below. */
const MERGE_MAX_PARAMS = 30_000;
/** json_build_array takes at most 100 arguments (FUNC_MAX_ARGS). */
const MERGE_MAX_COLUMNS = 100;

/**
 * Builder selects (`db.select()…`, whose columns drizzle lists in `fields`) as ONE statement (the same way as UniCou's):
 *   SELECT (SELECT COALESCE(json_agg(json_build_array(s0.c0, …) ORDER BY s0.n), '[]')::text FROM (SELECT …, row_number…) …), …
 * Each select becomes a JSON array of its rows, each row an array of its cells in column order, so the rows map exactly as they would
 * have alone: every column here is TEXT or BIGINT, and numbers, booleans, text and NULL are the same in JSON as postgres.js gives
 * them (`types` above). Its placeholders are renumbered after the ones before it. Undefined when any statement is not such a select
 * (a write, a raw statement, a CTE), locks rows, or has too many columns or parameters.
 */
function mergedSelect(prepared: readonly Prepared[]): { sql: string; params: unknown[] } | undefined {
  const mergeable = (p: Prepared) =>
    Array.isArray(p.fields) &&
    !p.customResultMapper &&
    /^\s*select\b/i.test(p.queryString) &&
    !/\bfor (?:no key )?(?:update|share|key share)\b/i.test(p.queryString);
  if (!prepared.every(mergeable)) return undefined;
  const params: unknown[] = [];
  const parts: string[] = [];
  for (const [i, p] of prepared.entries()) {
    const width = (p.fields as unknown[]).length;
    if (width > MERGE_MAX_COLUMNS || params.length + p.params.length > MERGE_MAX_PARAMS) return undefined;
    const cols = Array.from({ length: width }, (_, k) => `c${k}`);
    const cells = cols.map((c) => `s${i}.${c}`).join(', ');
    const text = renumber(p.queryString, params.length);
    params.push(...p.params);
    // row_number() over the select's own output keeps its ORDER BY in the aggregate.
    const numbered = `SELECT q.*, row_number() OVER () AS n FROM (${text}) AS q(${cols.join(', ')})`;
    parts.push(`(SELECT COALESCE(json_agg(json_build_array(${cells}) ORDER BY s${i}.n), '[]')::text FROM (${numbered}) AS s${i}) AS r${i}`);
  }
  return { sql: `SELECT ${parts.join(', ')}`, params };
}

/** `$1`, `$2`… in a statement shifted by `by`, outside quoted literals and identifiers. */
function renumber(query: string, by: number): string {
  if (by === 0) return query;
  const shift = (m: string, n: string | undefined) => (n === undefined ? m : `$${Number(n) + by}`);
  return query.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(\d+)/g, shift);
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
