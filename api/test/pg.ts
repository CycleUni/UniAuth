/**
 * Raw SQL for tests, in the shape the D1 tests were written in: d1.prepare(sql).bind(...).run() / .first(column?) / .all(), plus
 * batch (one transaction) and exec. `?` and `?1` placeholders become $1..$n; booleans become 1/0 (the flags are INTEGER columns).
 * Goes through the same Hyperdrive binding as the code under test, on a connection of its own per call (a test, a hook and the
 * setup file are separate I/O contexts, which cannot share a socket).
 */
import { env } from 'cloudflare:workers';
import postgres from 'postgres';
import { asNumber } from '../src/db';

type Row = Record<string, unknown>;
export type Value = string | number | boolean | null | undefined | ArrayBuffer | Uint8Array;

async function withClient<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(env.UNIAUTH_DB.connectionString, {
    max: 1,
    fetch_types: false,
    onnotice: () => {},
    types: { bigint: asNumber },
  });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

/** `?` → $1, $2, … in order; SQLite's numbered `?1` → `$1`. */
function toPg(query: string): string {
  let n = 0;
  return query.replace(/\?(\d+)?/g, (_, index?: string) => `$${index ?? ++n}`);
}

const param = (v: Value) => (v === true ? 1 : v === false ? 0 : v === undefined ? null : v);

export interface RunResult {
  meta: { changes: number };
  results: Row[];
}

export class Statement {
  constructor(
    readonly sql: string,
    readonly params: Value[] = [],
  ) {}
  bind(...params: Value[]): Statement {
    return new Statement(this.sql, params);
  }
  async run(): Promise<RunResult> {
    return toResult(await withClient((sql) => sql.unsafe(toPg(this.sql), this.params.map(param) as never[])));
  }
  // The caller names the row type, as with D1's own all<T>() and first<T>().
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  async all<T = Row>(): Promise<{ results: T[] }> {
    return { results: (await this.run()).results as T[] };
  }
  /** The first row, or with `column` that column of the first row; null when there is none. */
  async first<T = Row>(column?: string): Promise<T | null> {
    const row = (await this.run()).results[0];
    if (!row) return null;
    return (column === undefined ? row : (row[column] ?? null)) as T | null;
  }
}

function toResult(rows: { count: number } & Row[]): RunResult {
  return { meta: { changes: rows.count }, results: [...rows] };
}

export const d1 = {
  prepare: (query: string) => new Statement(query),
  /** Every statement in one transaction, like D1's batch. */
  async batch(statements: Statement[]): Promise<RunResult[]> {
    const out = await withClient((c) => c.begin((sql) => statements.map((s) => sql.unsafe(toPg(s.sql), s.params.map(param) as never[]))));
    return (out as unknown as ({ count: number } & Row[])[]).map(toResult);
  },
  async exec(query: string): Promise<void> {
    await withClient((sql) => sql.unsafe(query));
  },
};

/** A connection string nothing listens on: every query through it fails (for "the database is down" tests). */
export const DOWN = 'postgres://down:down@127.0.0.1:1/down';
