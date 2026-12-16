#!/usr/bin/env node
// UniBooks users (JSON array, e.g. from `wrangler d1 execute <db> --remote --json --command "SELECT * FROM users"`)
// → import.sql for UniAuth's Postgres (apply with `psql "$DATABASE_URL" -1 -f import.sql`) plus a report. Writes nothing to any database.
//   node scripts/migrate-unibooks.mjs users.json import.sql
import { readFileSync, writeFileSync } from 'node:fs';
import { buildImport } from '../src/migrate/unibooks.ts';

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error('usage: node scripts/migrate-unibooks.mjs <users.json> <import.sql>');
  process.exit(2);
}
let data = JSON.parse(readFileSync(input, 'utf8'));
// `wrangler d1 execute --json` wraps the rows: [{ results: [...] }]
if (Array.isArray(data) && data[0]?.results) data = data[0].results;
const plan = buildImport(data);
writeFileSync(output, plan.statements.join('\n') + '\n');
console.log(
  JSON.stringify(
    {
      users: plan.users,
      deleted: plan.deleted,
      googleIdentities: plan.googleIdentities,
      pending: plan.pending,
      productDisabled: plan.productDisabled,
      bannedConverted: plan.bannedConverted,
      skipped: plan.skipped,
      passkeyOwners: plan.passkeyOwners.length,
      errors: plan.errors,
    },
    null,
    2,
  ),
);
if (plan.passkeyOwners.length) writeFileSync(output.replace(/\.sql$/, '') + '.passkey-owners.json', JSON.stringify(plan.passkeyOwners));
process.exit(plan.errors.length ? 1 : 0);
