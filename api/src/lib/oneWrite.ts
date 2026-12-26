import { sql, type SQL } from 'drizzle-orm';
import { rawStatement, type Database, type Statement } from '../db';

/**
 * Writes that do not depend on each other as ONE statement: `WITH w0 AS (…), w1 AS (…) SELECT …`. It is atomic by itself, so all of them
 * land or none, without BEGIN and COMMIT. Every part sees the database as it was before the statement and they run in no fixed order:
 * no two may write the same row, and none may read what another writes. `result` may select from `w0`, `w1`, … that have a `.returning()`.
 */
export function oneWrite(db: Database, writes: readonly Statement[], result: SQL = sql`SELECT 1`): Statement {
  // A drizzle builder inside `sql` renders as its own statement in parentheses, its parameters numbered with the rest.
  const parts = writes.map((w, i) => sql`${sql.identifier(`w${i}`)} AS ${w}`);
  return rawStatement(db, sql`WITH ${sql.join(parts, sql`, `)} ${result}`);
}
