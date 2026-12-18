import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeAdmin } from './merge-admin.mjs';

function project({ web = true, admin = true, adminHeaders = '/account/admin/*\n  X-Test: 1\n' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'merge-admin-'));
  if (web) {
    mkdirSync(join(root, 'web/dist'), { recursive: true });
    writeFileSync(join(root, 'web/dist/_headers'), '/*\n  X-Web: 1\n');
  }
  if (admin) {
    mkdirSync(join(root, 'admin/dist/assets'), { recursive: true });
    writeFileSync(join(root, 'admin/dist/index.html'), '<html>admin</html>');
    writeFileSync(join(root, 'admin/dist/assets/app.js'), 'x');
    if (adminHeaders) writeFileSync(join(root, 'admin/dist/_headers'), adminHeaders);
  }
  return root;
}

test('copies admin/dist into web/dist/account/admin and appends its headers once', () => {
  const root = project();
  assert.match(mergeAdmin(root), /merged into web\/dist\/account\/admin/);
  assert.equal(readFileSync(join(root, 'web/dist/account/admin/index.html'), 'utf8'), '<html>admin</html>');
  assert.ok(!existsSync(join(root, 'web/dist/account/admin/_headers')), 'the copy keeps no _headers of its own');
  const once = readFileSync(join(root, 'web/dist/_headers'), 'utf8');
  assert.match(once, /X-Web: 1/);
  assert.match(once, /X-Test: 1/);
  // A second merge from a fresh admin build does not repeat the rules.
  mkdirSync(join(root, 'admin/dist'), { recursive: true });
  writeFileSync(join(root, 'admin/dist/_headers'), '/account/admin/*\n  X-Test: 1\n');
  mergeAdmin(root);
  assert.equal(readFileSync(join(root, 'web/dist/_headers'), 'utf8'), once);
});

test('replaces what an earlier merge left, so a deleted admin file does not linger', () => {
  const root = project({ adminHeaders: '' });
  mergeAdmin(root);
  writeFileSync(join(root, 'web/dist/account/admin/stale.js'), 'old');
  mergeAdmin(root);
  assert.ok(!existsSync(join(root, 'web/dist/account/admin/stale.js')));
});

test('no admin build: nothing to merge; no web build: refuses', () => {
  assert.match(mergeAdmin(project({ admin: false })), /nothing to merge/);
  assert.throws(() => mergeAdmin(project({ web: false })), /build web\/ first/);
});
