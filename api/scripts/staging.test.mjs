// node --test scripts/staging.test.mjs (part of `npm run check`)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseJsonc } from '../../web/scripts/public-config.mjs';
import { assertStagingDatabase, missingStagingIds, stagingConfig } from './staging-config.mjs';

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const production = parseJsonc(read('wrangler.jsonc'));
const staging = {
  ...JSON.parse(read('staging.json')),
  ...{ account_id: 'acc', hyperdrive_id: 'hd-staging', kv_id: 'kv-staging', database_host: 'ep-staging.example.neon.tech' },
};
const cfg = stagingConfig(production, staging);

function resources(node, found = []) {
  const names = ['id', 'bucket_name', 'queue', 'dead_letter_queue', 'service', 'namespace_id', 'dataset', 'pattern'];
  if (Array.isArray(node)) node.forEach((x) => resources(x, found));
  else if (typeof node === 'object' && node !== null)
    for (const [k, v] of Object.entries(node)) {
      if (names.includes(k) && typeof v === 'string') found.push(v);
      else resources(v, found);
    }
  return found;
}

test('staging names no resource of production', () => {
  const live = resources(production);
  assert.ok(live.length > 15);
  assert.deepEqual(
    resources(cfg).filter((r) => live.includes(r)),
    [],
  );
  assert.equal(cfg.name, 'uniauth-staging');
  assert.deepEqual(cfg.routes, [{ pattern: 'staging.cycleuni.com', custom_domain: true }]);
  assert.equal('triggers' in cfg || 'previews' in cfg, false);
});

test('the events for UniCou go to the queue its staging Worker consumes', () => {
  assert.equal(cfg.queues.producers.find((p) => p.binding === 'UNIAUTH_EVENTS_UNICOU').queue, 'uniauth-events-unicou-staging');
});

test('no sign-in setting still names a production site', () => {
  for (const k of ['SITE_ORIGIN', 'RP_ID', 'CLIENT_ORIGINS', 'CLIENT_REDIRECT_URIS'])
    assert.doesNotMatch(cfg.vars[k], /(^|\/\/)(unicou\.app|cycleuni\.com)/, k);
});

test('stops at a kind of resource it does not know', () => {
  assert.throws(() => stagingConfig({ ...production, d1_databases: [] }, staging), /d1_databases/);
  assert.deepEqual(missingStagingIds({ ...staging, kv_id: '' }), ['kv_id']);
});

test('the database guard accepts the staging host only', () => {
  assertStagingDatabase('postgres://u:p@ep-staging.example.neon.tech/uniauth', staging);
  for (const host of ['ep-production.example.neon.tech', 'ep-staging-pooler.example.neon.tech'])
    assert.throws(() => assertStagingDatabase(`postgres://u:p@${host}/uniauth`, staging), /nothing was done/);
  assert.throws(() => assertStagingDatabase(undefined, staging), /DATABASE_URL/);
  assert.throws(() => assertStagingDatabase('postgres://u:p@x/uniauth', { ...staging, database_host: '' }), /database_host/);
});
