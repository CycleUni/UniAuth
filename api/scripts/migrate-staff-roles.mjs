#!/usr/bin/env node
// UniBooks / UniCou admin accounts → UniAuth staff roles (docs/07-admin-roles.md §9). Reads JSON exports from a directory, writes SQL and
// a report. Writes nothing to any database. Exit code 1 when there are conflicts (fix the source data or decide, then run again).
//   node scripts/migrate-staff-roles.mjs <exports-dir> <out-dir>
// <exports-dir> holds (each a JSON array, or the `wrangler d1 execute --json` wrapper; the product files are optional):
//   uniauth-users.json (SELECT id, email, is_active, deleted_at FROM users)   uniauth-regions.json (SELECT code FROM regions)
//   uniauth-schools.json (SELECT id FROM schools)
//   unibooks-users.json (SELECT id, email, role, is_active, deleted_at FROM users WHERE role != 'user'; no is_banned: UniBooks drops it, a banned one is a UniAuth sanction = is_active 0 in uniauth-users.json)   unibooks-staff-regions.json (SELECT * FROM staff_managed_regions)
//   unicou-users.json (SELECT id, email, role, admin_scope, school_id, is_active, is_banned FROM users WHERE role = 'admin')
// <out-dir> gets: staff-import.sql  staff-report.json
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildStaffImport } from '../src/migrate/staff-roles.ts';

const [dir, out] = process.argv.slice(2);
if (!dir || !out) {
  console.error('usage: node scripts/migrate-staff-roles.mjs <exports-dir> <out-dir>');
  process.exit(2);
}
const load = (name, optional = false) => {
  if (optional && !existsSync(join(dir, name))) return undefined;
  let data = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  if (Array.isArray(data) && data[0]?.results) data = data[0].results;
  return data;
};
const ubUsers = load('unibooks-users.json', true);
const couUsers = load('unicou-users.json', true);
const plan = buildStaffImport({
  uniauthUsers: load('uniauth-users.json'),
  uniauthRegions: load('uniauth-regions.json').map((r) => (typeof r === 'string' ? r : r.code)),
  uniauthSchoolIds: load('uniauth-schools.json').map((r) => (typeof r === 'string' ? r : r.id)),
  ...(ubUsers ? { unibooks: { users: ubUsers, managedRegions: load('unibooks-staff-regions.json', true) ?? [] } } : {}),
  ...(couUsers ? { unicou: { users: couUsers } } : {}),
});
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'staff-import.sql'), plan.statements.join('\n') + '\n');
const report = { counts: plan.counts, conflicts: plan.conflicts, platformAdminCandidates: plan.platformAdminCandidates, notes: plan.notes };
writeFileSync(join(out, 'staff-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(plan.conflicts.length ? 1 : 0);
