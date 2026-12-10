#!/usr/bin/env node
// UniBooks school data → UniAuth. Reads JSON exports from a directory, writes import SQL, a report and a photo-copy manifest.
// Writes nothing to any database or bucket. Exit code 1 when there are conflicts (fix the source data or decide, then run again).
//   node scripts/migrate-unibooks-school.mjs <exports-dir> <out-dir>
// <exports-dir> holds (each as a JSON array, or the `wrangler d1 execute --json` wrapper):
//   schools.json  users.json  region_verifications.json  student_id_verifications.json  user_schools.json   (from UniBooks)
//   uniauth-schools.json                                                                                    (SELECT id FROM schools, from UniAuth)
// <out-dir> gets: school-import.sql  school-report.json  school-photos.json
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSchoolImport } from '../src/migrate/unibooks-school.ts';

const [dir, out] = process.argv.slice(2);
if (!dir || !out) {
  console.error('usage: node scripts/migrate-unibooks-school.mjs <exports-dir> <out-dir>');
  process.exit(2);
}
const load = (name) => {
  let data = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  if (Array.isArray(data) && data[0]?.results) data = data[0].results;
  return data;
};
const plan = buildSchoolImport({
  schools: load('schools.json'),
  authSchoolIds: load('uniauth-schools.json').map((r) => (typeof r === 'string' ? r : r.id)),
  users: load('users.json'),
  regionVerifications: load('region_verifications.json'),
  studentIdVerifications: load('student_id_verifications.json'),
  userSchools: load('user_schools.json'),
});
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'school-import.sql'), plan.statements.join('\n') + '\n');
writeFileSync(join(out, 'school-photos.json'), JSON.stringify(plan.photos, null, 2));
const report = { counts: plan.counts, conflicts: plan.conflicts, skipped: plan.skipped.length, notes: plan.notes };
writeFileSync(join(out, 'school-report.json'), JSON.stringify({ ...report, skippedRows: plan.skipped }, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(plan.conflicts.length ? 1 : 0);
