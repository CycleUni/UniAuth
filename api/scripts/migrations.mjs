// Applies src/db/migrations/*.sql in order to a Postgres database, each file once and in its own transaction (recorded in
// schema_migrations). Used by `npm run migrate` (Neon, direct connection) and by the tests' global setup (local Postgres).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MIGRATIONS_DIR = new URL('../src/db/migrations/', import.meta.url).pathname;

/** @param {import('postgres').Sql} sql */
export async function applyMigrations(sql, dir = MIGRATIONS_DIR, log = () => {}) {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  const done = new Set((await sql`SELECT name FROM schema_migrations`).map((r) => r.name));
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  for (const file of files) {
    if (done.has(file)) continue;
    const body = readFileSync(join(dir, file), 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(body);
      await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
    });
    log(`applied ${file}`);
  }
}
