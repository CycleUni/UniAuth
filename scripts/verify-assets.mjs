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
if (first !== JSON.stringify(['/account/api/*', '/.well-known/webauthn', '/.well-known/web-identity'])) problems.push(`assets.run_worker_first must be exactly ["/account/api/*","/.well-known/webauthn","/.well-known/web-identity"], is ${first}`);
// cycleuni.com is shared with the future official website: UniAuth owns exactly five /.well-known paths, never a wildcard (docs/04 section 10).
// apple-app-site-association, assetlinks.json and change-password are static (not in run_worker_first); webauthn is the dynamic one.
const wellKnownRoutes = (wrangler.routes ?? []).map((r) => r.pattern).filter((p) => p.includes('/.well-known'));
const wantRoutes = ['cycleuni.com/.well-known/apple-app-site-association', 'cycleuni.com/.well-known/assetlinks.json', 'cycleuni.com/.well-known/change-password', 'cycleuni.com/.well-known/web-identity', 'cycleuni.com/.well-known/webauthn'];
if (JSON.stringify([...wellKnownRoutes].sort()) !== JSON.stringify(wantRoutes)) problems.push(`wrangler routes under /.well-known must be exactly ${wantRoutes.join(', ')} (no wildcard), are ${wellKnownRoutes.join(', ')}`);
// Without a slash before the "*": "/account" and "/account/*" both miss /account?link=ready (a route is matched with the query).
const wildcards = (wrangler.routes ?? []).map((r) => r.pattern).filter((p) => p.includes('*'));
if (JSON.stringify(wildcards) !== JSON.stringify(['cycleuni.com/account*'])) problems.push(`the one wildcard route must be cycleuni.com/account*, is ${wildcards.join(', ') || 'missing'}`);
const assetlinksFile = new URL('web/dist/.well-known/assetlinks.json', root);
if (!existsSync(assetlinksFile)) problems.push('web/dist/.well-known/assetlinks.json is missing (web build writes it)');
else {
  try {
    const list = JSON.parse(readFileSync(assetlinksFile, 'utf8'));
    const apps = list.filter((s) => s?.target?.namespace === 'android_app').map((s) => s.target);
    for (const a of apps)
      if (typeof a.package_name !== 'string' || !a.sha256_cert_fingerprints?.length || a.sha256_cert_fingerprints.some((f) => !/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(f)))
        problems.push(`assetlinks.json: ${a.package_name ?? 'an Android app'} must carry SHA-256 certificate fingerprints (AB:CD:...)`);
    const sites = list.filter((s) => s?.target?.namespace !== 'android_app').map((s) => s?.target?.site);
    if (sites.some((x) => typeof x !== 'string' || !x.startsWith('https://'))) problems.push('assetlinks.json: every target.site must be an https origin');
    for (const must of ['https://cycleuni.com', 'https://unibooks.app']) if (!sites.includes(must)) problems.push(`assetlinks.json lacks ${must}`);
    if (new Set(sites).size !== sites.length) problems.push('assetlinks.json has duplicate sites');
  } catch (e) {
    problems.push(`assetlinks.json is not valid JSON: ${e.message}`);
  }
}
const redirects = existsSync(new URL('web/dist/_redirects', root)) ? readFileSync(new URL('web/dist/_redirects', root), 'utf8') : '';
if (!/^\/\.well-known\/change-password\s+\/account\s+302\s*$/m.test(redirects)) problems.push('web/dist/_redirects: /.well-known/change-password must redirect to /account with 302');
if (wrangler.minify !== true) problems.push('wrangler.jsonc: minify must be true');
// A missing file must be answered by the Worker, uncached: Static Assets would give a missing bundle the year-long Cache-Control of its path.
if (wrangler.assets?.not_found_handling !== 'none' || wrangler.assets?.binding !== 'ASSETS') problems.push('assets.not_found_handling must stay "none" with binding "ASSETS" (the Worker answers 404 without caching: api/src/middleware/error.ts)');

if (!existsSync(new URL('web/dist/404.html', root))) problems.push('web/dist/404.html is missing: unknown /account/* URLs would get a bare "Not found"');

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
expect('/account/passkey-icons/62ef07f809c7.svg', 'public, max-age=31536000, immutable');
expect('/account/login', 'no-cache');
expect('/account', 'no-cache');
expect('/account/boot.js', 'no-cache');
expect('/.well-known/assetlinks.json', 'public, max-age=3600');
expect('/.well-known/apple-app-site-association', 'public, max-age=3600');
if (responseHeaders('/.well-known/apple-app-site-association')['content-type'] !== 'application/json') problems.push('_headers: /.well-known/apple-app-site-association must be Content-Type: application/json');
if (!existsSync(new URL('web/dist/.well-known/apple-app-site-association', root))) problems.push('web/dist/.well-known/apple-app-site-association is missing (web build writes it)');
if (responseHeaders('/.well-known/assetlinks.json')['content-type'] !== 'application/json') problems.push('_headers: /.well-known/assetlinks.json must be Content-Type: application/json');
if (adminHeaders) {
  expect('/account/admin/_astro/shell.D9fjlRQX.js', 'public, max-age=31536000, immutable');
  expect('/account/admin/brand/cycleuni/x.svg', 'public, max-age=86400, stale-while-revalidate=604800');
  expect('/account/admin/users', 'no-cache');
}
for (const p of ['/account/login', '/account/_astro/a.js', '/account/admin/users', '/account/admin/_astro/a.js', '/account/nope', '/account/admin/nope/deeper']) {
  const h = responseHeaders(p);
  if (!h['content-security-policy'] || !h['x-content-type-options']) problems.push(`${p}: lost its Content-Security-Policy or nosniff`);
}


// Content-Security-Policy: /account/admin/* matches web's /account/* rule AND admin's own, so the response carries TWO policies (joined
// with ", "). That is intended: a browser enforces every policy it receives, so the page is held to the stricter admin one (own origin
// only) and web's third-party allowances (Google, Apple, Turnstile) buy nothing there. Everything else carries exactly one.
const policies = (path) => (responseHeaders(path)['content-security-policy'] ?? '').split(', ').filter(Boolean);
for (const p of ['/account', '/account/login', '/account/_astro/a.js', '/account/nope']) {
  if (policies(p).length !== 1) problems.push(`${p}: want exactly one Content-Security-Policy, got ${policies(p).length}`);
}
if (adminHeaders) {
  const directive = (policy, name) => policy.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' '));
  for (const p of ['/account/admin', '/account/admin/users', '/account/admin/_astro/a.js', '/account/admin/nope/deeper']) {
    const all = policies(p);
    if (all.length !== 2) {
      problems.push(`${p}: want two Content-Security-Policy values (web's /account/* plus admin's own), got ${all.length}`);
      continue;
    }
    const strict = all.find((x) => directive(x, 'script-src') === "script-src 'self'");
    if (!strict) problems.push(`${p}: neither policy limits script-src to 'self' (admin's own policy is missing or was loosened)`);
    else {
      for (const [name, want] of [['script-src', "'self'"], ['style-src', "'self'"], ['connect-src', "'self'"], ['frame-src', "'none'"], ['frame-ancestors', "'none'"]]) {
        if (directive(strict, name) !== `${name} ${want}`) problems.push(`${p}: admin CSP must have "${name} ${want}", has "${directive(strict, name)}"`);
      }
      if (strict.includes('unsafe-inline') || strict.includes('https:')) problems.push(`${p}: admin CSP must not allow unsafe-inline or any https: source`);
    }
    // The other one is web's: it must not be the admin one twice, so a lost web rule (or a lost admin rule) is noticed.
    if (all[0] === all[1]) problems.push(`${p}: both Content-Security-Policy values are identical; one rule is missing`);
  }
}

if (problems.length) {
  console.error(problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}
console.log('assets ok: run_worker_first limited to the API and webauthn, minify on, Cache-Control merges cleanly, /account/admin carries web\'s and its own (stricter) CSP');
