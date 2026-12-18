import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findProblems, migrationFiles } from './check-docs.mjs';

const files = ['0001_init.sql', '0002_seed_geo.sql'];

test('names of files that exist pass; files and numbers that do not exist fail', () => {
  assert.deepEqual(findProblems(files, 'see `0001_init.sql` and migration 0002', 'a.md'), []);
  assert.equal(findProblems(files, 'see 0011_standing_version.sql', 'a.md').length, 1);
  assert.equal(findProblems(files, 'migration 0014、0015 only', 'a.md').length, 2);
  assert.equal(findProblems(files, 'migrations 0001–0015', 'a.md').length, 1);
});

test('a line about a product, or marked, is skipped', () => {
  assert.deepEqual(findProblems(files, 'UniBooks 0015_ua_standing.sql', 'a.md'), []);
  assert.deepEqual(findProblems(files, '0009_old.sql <!-- docs-check: ignore -->', 'a.md'), []);
});

test('the real migrations directory is found', () => {
  assert.ok(migrationFiles().includes('0001_init.sql'));
});
