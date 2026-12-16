/**
 * Drizzle client over D1 (same shape as UniCou's and UniBooks' src/db/index.ts). Build one per use with `createDb(env.UNIAUTH_DB)`;
 * it is a thin wrapper over the binding, so there is nothing to cache or pass through the request context.
 */
import { getTableName, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from './schema';

export function createDb(d1: D1Database) {
  return drizzle(d1, { schema });
}

export type Database = ReturnType<typeof createDb>;

export * from './schema';
export { schema };

/** One statement of a `db.batch` (D1 sends the whole batch in one round trip, as one transaction). */
export type Statement = BatchItem<'sqlite'>;

/** `db.batch` for a list built at run time; an empty list sends nothing. Results come back in the same order, untyped. */
export async function runBatch(db: Database, statements: readonly Statement[]): Promise<unknown[]> {
  if (statements.length === 0) return [];
  return db.batch(statements as unknown as [Statement, ...Statement[]]);
}

/**
 * `"table"."column"`, for an outer column inside a correlated subquery used as a select field (as UniCou's lib/sql.ts `outer`).
 * Drizzle leaves select fields of a single-table query unqualified, so `${users.id}` inside `(SELECT … FROM passkeys WHERE … = ${users.id})`
 * renders `"id"` and SQLite binds it to the subquery's own table.
 */
export function outer(column: AnyColumn): SQL {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

/** `.get()` (and `.returning().get()`) is typed as always returning a row, but returns undefined when nothing matched. */
export function maybeRow<T>(row: T): T | undefined {
  return row;
}
