import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCatalogue } from './sync-passkey-icons.mjs';

const uri = (bytes, type = 'png') => `data:image/${type};base64,${Buffer.from(bytes).toString('base64')}`;
const png = (n) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n];

test('one file per picture; the dark icon is listed only when it differs', () => {
  const { providers, icons } = buildCatalogue({
    'B-1': { name: ' Two ', icon_light: uri(png(1)), icon_dark: uri(png(2)) },
    'a-1': { name: 'Same', icon_light: uri(png(1)), icon_dark: uri(png(1)) },
    'c-1': { name: 'None' },
    'd-1': { name: '' },
  });
  assert.equal(icons.size, 2);
  assert.deepEqual(Object.keys(providers), ['b-1', 'a-1', 'c-1']);
  assert.equal(providers['a-1'].length, 2);
  assert.equal(providers['b-1'].length, 3);
  assert.equal(providers['b-1'][0], 'Two');
  assert.equal(providers['b-1'][1], providers['a-1'][1]);
  assert.deepEqual(providers['c-1'], ['None']);
});

test('the extension follows the content, and a drawing with script or an outside reference is left out', () => {
  const icon = (bytes, type) => buildCatalogue({ x: { name: 'X', icon_light: uri(bytes, type) } }).providers.x[1];
  assert.match(icon([0xff, 0xd8, 0xff, 0xe0], 'png'), /^[0-9a-f]{12}\.jpg$/);
  const svg = (inner) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`);
  assert.match(icon(svg('<use href="#a"/>'), 'svg+xml'), /\.svg$/);
  for (const bad of ['<script>1</script>', '<g onload="x()"/>', '<image href="https://x.test/a.png"/>', '<foreignObject/>'])
    assert.equal(icon(svg(bad), 'svg+xml'), undefined);
  assert.equal(icon(Buffer.from('<html>'), 'png'), undefined);
});
