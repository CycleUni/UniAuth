// node --test scripts/migrations.test.mjs: the migration runner against a scratch database on the test Postgres.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import postgres from 'postgres';
import { applyMigrations } from './migrations.mjs';

const base = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://dev:dev@127.0.0.1:5432/uniauth_test');
const name = `uniauth_mig_${process.pid}_${Date.now()}`;
const urlFor = (db) => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
};
const connect = () => postgres(urlFor(name), { max: 1, onnotice: () => {} });
let admin;

before(async () => {
  admin = postgres(urlFor('postgres'), { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
});
after(async () => {
  await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
});

function dirWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'mig-'));
  mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  return dir;
}

test('applies each file once, stores and verifies a checksum, refuses an edited file', async () => {
  const dir = dirWith({ '0001_a.sql': 'CREATE TABLE t_a (id INT);', '0002_b.sql': 'CREATE TABLE t_b (id INT);' });
  const sql = connect();
  try {
    const log = [];
    await applyMigrations(sql, dir, (l) => log.push(l));
    assert.deepEqual(log, ['applied 0001_a.sql', 'applied 0002_b.sql']);
    const rows = await sql`SELECT name, checksum FROM schema_migrations ORDER BY name`;
    assert.equal(rows.length, 2);
    assert.match(rows[0].checksum, /^[0-9a-f]{64}$/);
    await applyMigrations(sql, dir, (l) => log.push(l)); // nothing to do
    assert.equal(log.length, 2);
    writeFileSync(join(dir, '0001_a.sql'), 'CREATE TABLE t_a (id INT, extra INT);');
    await assert.rejects(applyMigrations(sql, dir), /different content/);
    // The lock is released even after a refusal.
    const [{ locked }] = await sql`SELECT count(*)::int AS locked FROM pg_locks WHERE locktype = 'advisory'`;
    assert.equal(locked, 0);
  } finally {
    await sql.end();
  }
});

test('a row from before checksums gets one on the next run', async () => {
  const dir = dirWith({ '0001_a.sql': 'SELECT 1;' });
  const sql = connect();
  try {
    await sql`INSERT INTO schema_migrations (name, checksum) VALUES ('0001_a.sql', NULL) ON CONFLICT (name) DO UPDATE SET checksum = NULL`;
    await sql`DELETE FROM schema_migrations WHERE name <> '0001_a.sql'`;
    await applyMigrations(sql, dir);
    const [row] = await sql`SELECT checksum FROM schema_migrations WHERE name = '0001_a.sql'`;
    assert.match(row.checksum, /^[0-9a-f]{64}$/);
  } finally {
    await sql.end();
  }
});

test('two runs at the same time apply a file once (the second waits for the lock)', async () => {
  const dir = dirWith({ '0001_slow.sql': 'SELECT pg_sleep(1); CREATE TABLE t_slow (id INT);' });
  const a = connect();
  const b = connect();
  try {
    await a`DELETE FROM schema_migrations`;
    const logs = [];
    await Promise.all([applyMigrations(a, dir, (l) => logs.push(l)), applyMigrations(b, dir, (l) => logs.push(l))]);
    assert.deepEqual(logs, ['applied 0001_slow.sql']);
  } finally {
    await a.end();
    await b.end();
  }
});

test('refuses a pool (the lock belongs to one session)', async () => {
  const pool = postgres(urlFor(name), { max: 3, onnotice: () => {} });
  try {
    await assert.rejects(applyMigrations(pool, dirWith({})), /single connection/);
  } finally {
    await pool.end();
  }
});
