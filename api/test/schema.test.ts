/**
 * The drizzle schema (src/db/schema.ts) must match what the SQL migrations build: same tables, same columns, same named indexes
 * (unique and partial flags included). The migrations stay the source of truth; this fails when one side changes without the other.
 */
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { allTables } from '../src/db/schema';
import { d1 } from './pg';

const db = () => d1;
const configs = Object.values(allTables).map((t) => getTableConfig(t));

/** Columns the code stopped using, dropped by a migration once that code is live (migrations run before the new Worker takes over). */
const RETIRED: Record<string, readonly string[]> = { clients: ['redirect_uris', 'google_audiences', 'apple_audiences', 'is_active'] };

describe('drizzle schema matches the migrations', () => {
  it('lists every table', async () => {
    const { results } = await db()
      .prepare("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'")
      .all<{ name: string }>();
    expect(new Set(configs.map((c) => c.name))).toEqual(new Set(results.map((r) => r.name)));
  });

  it.each(configs.map((c) => [c.name, c] as const))('%s columns', async (name, config) => {
    const { results } = await db()
      .prepare(
        "SELECT column_name AS name, is_nullable = 'NO' AS nn FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position",
      )
      .bind(name)
      .all<{ name: string; nn: boolean }>();
    const fromDb = Object.fromEntries(results.filter((r) => !RETIRED[name]?.includes(r.name)).map((r) => [r.name, r.nn]));
    const fromSchema = Object.fromEntries(config.columns.map((c) => [c.name, c.notNull || c.primary]));
    // A composite primary key's columns are NOT NULL in the database but not marked primary on the column itself.
    for (const pk of config.primaryKeys) for (const c of pk.columns) fromSchema[c.name] = true;
    expect(fromSchema).toEqual(fromDb);
  });

  it.each(configs.map((c) => [c.name, c] as const))('%s indexes', async (name, config) => {
    const { results } = await db()
      // Named indexes only: the ones behind a primary key or an inline UNIQUE belong to their constraint.
      .prepare(
        `SELECT c.relname AS name, i.indisunique::int AS u, (i.indpred IS NOT NULL)::int AS p
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace ns ON ns.oid = t.relnamespace
         WHERE ns.nspname = 'public' AND t.relname = ? AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid)`,
      )
      .bind(name)
      .all<{ name: string; u: number; p: number }>();
    const fromDb = results.map((r) => `${r.name} unique=${r.u} partial=${r.p}`).sort();
    const fromSchema = config.indexes
      .map((i) => `${i.config.name} unique=${i.config.unique ? 1 : 0} partial=${i.config.where ? 1 : 0}`)
      .sort();
    expect(fromSchema).toEqual(fromDb);
  });
});
