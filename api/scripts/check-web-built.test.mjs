import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { staleReason } from './check-web-built.mjs';

function touch(path, secondsAgo) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'x');
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, t, t);
}

test('missing dist, stale dist and a current build', () => {
  const root = mkdtempSync(join(tmpdir(), 'built-'));
  touch(join(root, 'web/src/pages/index.astro'), 100);
  assert.match(staleReason(root) ?? '', /does not exist/);
  touch(join(root, 'web/dist/index.html'), 200);
  assert.match(staleReason(root) ?? '', /web\/src has changes newer/);
  touch(join(root, 'web/dist/index.html'), 10);
  assert.equal(staleReason(root), null);
  touch(join(root, 'web/dist/staging-build.txt'), 10);
  assert.match(staleReason(root) ?? '', /built for staging/);
  rmSync(join(root, 'web/dist/staging-build.txt'));
  touch(join(root, 'admin/src/App.svelte'), 5);
  assert.match(staleReason(root) ?? '', /admin\/src has changes newer/);
});
