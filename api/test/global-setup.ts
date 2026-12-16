/**
 * Runs once in Node before the Workers pool starts: a fresh test database on the local Postgres (TEST_DATABASE_URL, default
 * postgres://dev:dev@127.0.0.1:5432/uniauth_test), with every migration applied. The Workers reach it through the Hyperdrive binding.
 */
import postgres from 'postgres';
import { applyMigrations } from '../scripts/migrations.mjs';
import { TEST_DATABASE_URL } from './pg-url';

export default async function setup(): Promise<void> {
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.slice(1);
  const admin = postgres({ ...pgOptions(url), database: 'postgres', max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const sql = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await applyMigrations(sql);
    await sql.unsafe(RESET_FUNCTIONS);
    await sql`SELECT test_support.snapshot('test_seed')`;
  } finally {
    await sql.end();
  }
}

function pgOptions(url: URL) {
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

/**
 * Per-test isolation (what the D1 pool gave for free): snapshot(name) copies every table into schema <name>; restore(name) empties
 * every table and copies the snapshot back, with triggers and foreign keys off (session_replication_role) so nothing bumps or cascades.
 */
const RESET_FUNCTIONS = `
CREATE SCHEMA test_support;
CREATE FUNCTION test_support.tables() RETURNS SETOF text LANGUAGE sql STABLE AS $$
  SELECT tablename::text FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY 1
$$;
CREATE FUNCTION test_support.snapshot(target text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
  SET LOCAL client_min_messages = warning;
  EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', target);
  EXECUTE format('CREATE SCHEMA %I', target);
  FOR t IN SELECT * FROM test_support.tables() LOOP
    EXECUTE format('CREATE UNLOGGED TABLE %I.%I AS SELECT * FROM public.%I', target, t, t);
  END LOOP;
END $$;
CREATE FUNCTION test_support.restore(source text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
  SET LOCAL session_replication_role = replica;
  EXECUTE (SELECT 'TRUNCATE ' || string_agg(format('public.%I', x), ', ') FROM test_support.tables() x);
  FOR t IN SELECT * FROM test_support.tables() LOOP
    EXECUTE format('INSERT INTO public.%I SELECT * FROM %I.%I', t, source, t);
  END LOOP;
END $$;
`;
