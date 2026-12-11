// Deploy-shape checks that no single project can make: which requests wake the Worker, that the bundle is minified, and that the
// merged web/dist/_headers (web's rules, then admin's appended by merge:admin) gives hashed bundles an immutable Cache-Control
// without the "no-cache, max-age=..." comma join (Cloudflare joins equal headers of every matching rule; "!" detaches).
// Run after web/ and admin/ are built: `npm run verify:assets` (part of `build` and `check`).
import { existsSync, readFileSync } from 'node:fs';
import { parseJsonc } from '../web/scripts/public-config.mjs';

const root = new URL('../', import.meta.url);
const problems = [];
const wrangler = parseJsonc(readFileSync(new URL('api/wrangler.jsonc', root), 'utf8'));

// Only the API and the WebAuthn related-origins document reach the Worker code; pages, bundles, /account/admin/* are served by Static Assets.
const first = JSON.stringify(wrangler.assets?.run_worker_first);
if (first !== JSON.stringify(['/account/api/*', '/.well-known/webauthn'])) problems.push(`assets.run_worker_first must be exactly ["/account/api/*","/.well-known/webauthn"], is ${first}`);
if (wrangler.minify !== true) problems.push('wrangler.jsonc: minify must be true');
if (wrangler.assets?.not_found_handling !== '404-page') problems.push('assets.not_found_handling must stay "404-page" (served without the Worker; "single-page-application" would too, but changes the 404 contract)');

let headers = existsSync(new URL('web/dist/_headers', root)) ? readFileSync(new URL('web/dist/_headers', root), 'utf8') : '';
if (!headers) problems.push('web/dist/_headers is missing (build web/ first)');
const adminHeaders = existsSync(new URL('admin/dist/_headers', root)) ? readFileSync(new URL('admin/dist/_headers', root), 'utf8') : '';
if (adminHeaders && !headers.includes(adminHeaders.trim())) headers += '\n' + adminHeaders; // what merge:admin does

// Emulate the rules: every matching block in file order; "! Name" removes what earlier blocks set, "Name: v" adds (joined with ", ").
function responseHeaders(path) {
  const out = {};
  for (const block of headers.split(/\n(?=\S)/)) {
    const [pattern, ...lines] = block.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
    if (!pattern || pattern.startsWith('#') || /^\s/.test(pattern)) continue;
    const re = new RegExp('^' + pattern.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    if (!re.test(path)) continue;
    for (const l of lines) {
      const d = l.trim();
      if (d.startsWith('!')) delete out[d.slice(1).trim().toLowerCase()];
      else {
        const i = d.indexOf(':');
        const k = d.slice(0, i).toLowerCase();
        out[k] = out[k] ? `${out[k]}, ${d.slice(i + 1).trim()}` : d.slice(i + 1).trim();
      }
    }
  }
  return out;
}
const expect = (path, want) => {
  const got = responseHeaders(path)['cache-control'];
  if (got !== want) problems.push(`Cache-Control for ${path}: want "${want}", merged _headers gives "${got}"`);
};
expect('/account/_astro/api.B6kCGemS.js', 'public, max-age=31536000, immutable');
expect('/account/_astro/plus-jakarta-sans-latin-wght-normal.eXO_dkmS.woff2', 'public, max-age=31536000, immutable');
expect('/account/brand/cycleuni/cycleuni-icon-transparent-light.svg', 'public, max-age=86400, stale-while-revalidate=604800');
expect('/account/login', 'no-cache');
expect('/account', 'no-cache');
expect('/account/boot.js', 'no-cache');
if (adminHeaders) {
  expect('/account/admin/_astro/shell.D9fjlRQX.js', 'public, max-age=31536000, immutable');
  expect('/account/admin/brand/cycleuni/x.svg', 'public, max-age=86400, stale-while-revalidate=604800');
  expect('/account/admin/users', 'no-cache');
}
for (const p of ['/account/login', '/account/_astro/a.js', '/account/admin/users', '/account/admin/_astro/a.js']) {
  const h = responseHeaders(p);
  if (!h['content-security-policy'] || !h['x-content-type-options']) problems.push(`${p}: lost its Content-Security-Policy or nosniff`);
}

if (problems.length) {
  console.error(problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}
console.log('assets ok: run_worker_first limited to the API and webauthn, minify on, Cache-Control merges cleanly');
