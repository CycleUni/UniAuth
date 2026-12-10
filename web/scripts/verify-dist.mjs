// Checks the build output against the CSP in dist/_headers: no inline script or style, no event-handler or style attributes,
// every script/stylesheet is a same-origin file under /account/_astro that exists, and every page is where Static Assets expects it.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dist = new URL('../dist/', import.meta.url).pathname;
const problems = [];
const pages = ['admin-terms', 'authorize', 'confirm-email', 'forgot-password', 'login', 'register', 'reset-password', 'verify-email'];

for (const p of pages) if (!existsSync(join(dist, 'account', `${p}.html`))) problems.push(`missing account/${p}.html`);
if (!existsSync(join(dist, 'account.html'))) problems.push('missing account.html (the /account page)');

const headers = existsSync(join(dist, '_headers')) ? readFileSync(join(dist, '_headers'), 'utf8') : '';
if (!headers) problems.push('missing _headers');
// /account (the home page) and /account/* are separate rules; both must carry the same CSP.
const csps = [...headers.matchAll(/^\/account(?:\/\*)?\n(?:[ \t]+.*\n?)*/gm)].map((m) => m[0].match(/Content-Security-Policy:\s*(.*)/)?.[1] ?? '');
if (csps.length !== 2 || csps.some((c) => !c) || csps[0] !== csps[1]) problems.push('_headers needs the same Content-Security-Policy under /account and /account/*');
const csp = csps[0] ?? '';
for (const directive of ['script-src', 'style-src']) {
  const value = csp.split(';').find((d) => d.trim().startsWith(directive)) ?? '';
  if (!value) problems.push(`CSP has no ${directive}`);
  if (value.includes("'unsafe-inline'")) problems.push(`CSP ${directive} allows 'unsafe-inline'`);
}

const htmlFiles = [join(dist, 'account.html'), ...readdirSync(join(dist, 'account')).filter((f) => f.endsWith('.html')).map((f) => join(dist, 'account', f))];
for (const file of htmlFiles) {
  const html = readFileSync(file, 'utf8');
  const name = file.slice(dist.length);
  for (const m of html.matchAll(/<script\b([^>]*)>/g)) {
    const src = m[1].match(/\ssrc="([^"]+)"/)?.[1];
    if (!src) problems.push(`${name}: inline <script>`);
    else if (!src.startsWith('/account/_astro/') || !existsSync(join(dist, src))) problems.push(`${name}: script ${src} is not a built file under /account/_astro`);
  }
  if (/<style\b/i.test(html)) problems.push(`${name}: inline <style>`);
  if (/\sstyle\s*=/i.test(html)) problems.push(`${name}: style attribute`);
  if (/\son[a-z]+\s*=/i.test(html)) problems.push(`${name}: event-handler attribute`);
  for (const m of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)) {
    const href = m[0].match(/href="([^"]+)"/)?.[1] ?? '';
    if (!href.startsWith('/account/_astro/') || !existsSync(join(dist, href))) problems.push(`${name}: stylesheet ${href} is not a built file under /account/_astro`);
  }
}

if (problems.length) {
  console.error(problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}
console.log(`dist ok: ${htmlFiles.length} pages, no inline script or style, CSP without 'unsafe-inline'`);
