/**
 * The drizzle schema (src/db/schema.ts) must match what the SQL migrations build: same tables, same columns, same named indexes
 * (unique and partial flags included). The migrations stay the source of truth; this fails when one side changes without the other.
 */
import { env } from 'cloudflare:workers';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { allTables } from '../src/db/schema';

const db = () => env.UNIAUTH_DB;
const configs = Object.values(allTables).map((t) => getTableConfig(t));

describe('drizzle schema matches the migrations', () => {
  it('lists every table', async () => {
    const { results } = await db()
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'",
      )
      .all<{ name: string }>();
    expect(new Set(configs.map((c) => c.name))).toEqual(new Set(results.map((r) => r.name)));
  });

  it.each(configs.map((c) => [c.name, c] as const))('%s columns', async (name, config) => {
    const { results } = await db()
      .prepare('SELECT name, "notnull" AS nn, pk FROM pragma_table_info(?) ORDER BY cid')
      .bind(name)
      .all<{ name: string; nn: number; pk: number }>();
    const fromDb = Object.fromEntries(results.map((r) => [r.name, r.nn === 1 || r.pk > 0]));
    const fromSchema = Object.fromEntries(config.columns.map((c) => [c.name, c.notNull || c.primary]));
    // A composite primary key's columns are NOT NULL in the migrations but not marked primary on the column itself.
    for (const pk of config.primaryKeys) for (const c of pk.columns) fromSchema[c.name] = true;
    expect(fromSchema).toEqual(fromDb);
  });

  it.each(configs.map((c) => [c.name, c] as const))('%s indexes', async (name, config) => {
    const { results } = await db()
      .prepare('SELECT name, "unique" AS u, partial AS p FROM pragma_index_list(?)')
      .bind(name)
      .all<{ name: string; u: number; p: number }>();
    const fromDb = results
      .filter((r) => !r.name.startsWith('sqlite_autoindex'))
      .map((r) => `${r.name} unique=${r.u} partial=${r.p}`)
      .sort();
    const fromSchema = config.indexes
      .map((i) => `${i.config.name} unique=${i.config.unique ? 1 : 0} partial=${i.config.where ? 1 : 0}`)
      .sort();
    expect(fromSchema).toEqual(fromDb);
  });
});
