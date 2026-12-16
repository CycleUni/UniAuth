#!/usr/bin/env node
// npm run migrate: apply the migrations to the database in DATABASE_URL. Use Neon's DIRECT connection string (not the pooled one and
// not Hyperdrive): a migration runs many statements in one transaction.
import postgres from 'postgres';
import { applyMigrations } from './migrations.mjs';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set (Neon → Connection details → direct connection string)');
  process.exit(2);
}
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  await applyMigrations(sql, undefined, console.log);
} finally {
  await sql.end();
}
