// Applies src/db/migrations/*.sql in order to a Postgres database, each file once and in its own transaction (recorded in
// schema_migrations with a checksum of the file). Used by `npm run migrate` (Neon, direct connection) and by the tests' global setup
// (local Postgres).
//
// - One run at a time: the whole apply holds a session-level advisory lock, so two deploys (or a deploy and a hand-run migrate) wait
//   for each other instead of racing on the same file. The lock lives on the connection, so `sql` must be a single connection
//   (`postgres(url, { max: 1 })`), which this checks.
// - A file that was applied and has been edited since is refused (its checksum no longer matches): a migration is never changed after
//   it ran, a new file says what changed. Rows from before checksums existed get theirs on the first run (trusted as they are then).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MIGRATIONS_DIR = new URL('../src/db/migrations/', import.meta.url).pathname;

/** Arbitrary constant: "uniauth migrate" as an int. Only this script takes it. */
const LOCK_KEY = 0x75616d67;

const checksumOf = (body) => createHash('sha256').update(body).digest('hex');

/** @param {import('postgres').Sql} sql */
export async function applyMigrations(sql, dir = MIGRATIONS_DIR, log = () => {}) {
  if (sql.options.max !== 1)
    throw new Error('applyMigrations needs a single connection (postgres(url, { max: 1 })): the advisory lock is per session');
  await sql`SELECT pg_advisory_lock(${LOCK_KEY})`;
  try {
    await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    await sql`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`;
    const done = new Map((await sql`SELECT name, checksum FROM schema_migrations`).map((r) => [r.name, r.checksum]));
    const files = readdirSync(dir)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    for (const [name] of done) {
      if (!files.includes(name)) throw new Error(`migration ${name} was applied but its file is gone`);
    }
    for (const file of files) {
      const body = readFileSync(join(dir, file), 'utf8');
      const sum = checksumOf(body);
      if (done.has(file)) {
        const stored = done.get(file);
        if (stored === null) await sql`UPDATE schema_migrations SET checksum = ${sum} WHERE name = ${file} AND checksum IS NULL`;
        else if (stored !== sum)
          throw new Error(
            `migration ${file} was applied with a different content (checksum ${stored.slice(0, 12)}…, file now ${sum.slice(0, 12)}…): never edit an applied migration, add a new one`,
          );
        continue;
      }
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`INSERT INTO schema_migrations (name, checksum) VALUES (${file}, ${sum})`;
      });
      // Read back what was stored: the check that the record is what ran.
      const [row] = await sql`SELECT checksum FROM schema_migrations WHERE name = ${file}`;
      if (row?.checksum !== sum) throw new Error(`migration ${file}: the stored checksum does not match the file`);
      log(`applied ${file}`);
    }
  } finally {
    await sql`SELECT pg_advisory_unlock(${LOCK_KEY})`;
  }
}
