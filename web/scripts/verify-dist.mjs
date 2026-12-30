// Checks the build output against the CSP in dist/_headers: no inline script or style, no event-handler or style attributes,
// every script/stylesheet is a same-origin file under /account/_astro that exists, and every page is where Static Assets expects it.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { zhTW } from '../src/i18n/zh-TW.ts';
import { en } from '../src/i18n/en.ts';

const dist = new URL('../dist/', import.meta.url).pathname;
const problems = [];
const pages = ['authorize', 'confirm-email', 'fedcm', 'forgot-password', 'login', 'register', 'reset-password', 'verify-email', 'verify-school-email', 'school-invite'];

for (const p of pages) if (!existsSync(join(dist, 'account', `${p}.html`))) problems.push(`missing account/${p}.html`);
if (!existsSync(join(dist, 'account.html'))) problems.push('missing account.html (the /account page)');
// The Worker answers any unknown /account/* URL with this page and status 404, at every depth (api/src/middleware/error.ts).
if (!existsSync(join(dist, '404.html'))) problems.push('missing 404.html (the Worker\'s "not found" page)');
else if (!/<meta name="robots" content="noindex"/.test(readFileSync(join(dist, '404.html'), 'utf8'))) problems.push('404.html must be noindex');

const headers = existsSync(join(dist, '_headers')) ? readFileSync(join(dist, '_headers'), 'utf8') : '';
if (!headers) problems.push('missing _headers');
// /account (the home page), /account/* and /404 are separate rules; all must carry the same CSP.
const csps = [...headers.matchAll(/^\/(?:account(?:\/\*)?|404)\n(?:[ \t]+.*\n?)*/gm)].map((m) => m[0].match(/Content-Security-Policy:\s*(.*)/)?.[1] ?? '');
if (csps.length !== 3 || csps.some((c) => !c || c !== csps[0])) problems.push('_headers needs the same Content-Security-Policy under /account, /account/* and /404');
const csp = csps[0] ?? '';
for (const directive of ['script-src', 'style-src']) {
  const value = csp.split(';').find((d) => d.trim().startsWith(directive)) ?? '';
  if (!value) problems.push(`CSP has no ${directive}`);
  if (value.includes("'unsafe-inline'")) problems.push(`CSP ${directive} allows 'unsafe-inline'`);
}

// Cloudflare Web Analytics (Cloudflare adds the script itself): the one script by its path, never the whole host.
const analytics = (csp.match(/\S*cloudflareinsights\.com[^\s;]*/g) ?? []).join(' ');
if (analytics !== 'https://static.cloudflareinsights.com/beacon.min.js/') problems.push(`CSP must allow only Web Analytics' own script (…/beacon.min.js/), has "${analytics}"`);

// Caching: hashed bundles immutable (detached from the /account/* no-cache, rule AFTER it), pages and boot.js revalidate.
const ruleOf = (pattern) => headers.split(/\n(?=\S)/).findIndex((b) => b.startsWith(`${pattern}\n`));
const wildcard = ruleOf('/account/*');
for (const [pattern, value] of [['/account/_astro/*', 'public, max-age=31536000, immutable'], ['/account/passkey-icons/*', 'public, max-age=31536000, immutable'], ['/account/brand/*', 'public, max-age=86400, stale-while-revalidate=604800']]) {
  const i = ruleOf(pattern);
  const block = i < 0 ? '' : headers.split(/\n(?=\S)/)[i];
  if (i < 0 || !block.includes('! Cache-Control') || !block.includes(`Cache-Control: ${value}`) || i < wildcard) problems.push(`_headers: ${pattern} must detach Cache-Control and set "${value}", after /account/*`);
}
if (!/\/account\/\*\n(?:[ \t]+.*\n)*?[ \t]+Cache-Control: no-cache/.test(headers)) problems.push('_headers: /account/* (pages) must stay Cache-Control: no-cache');

// Every icon the Worker's provider list names (api/src/lib/passkey-providers.json) is served, and nothing else is (scripts/sync-passkey-icons.mjs).
const providers = JSON.parse(readFileSync(new URL('../../api/src/lib/passkey-providers.json', import.meta.url), 'utf8'));
const listed = new Set(Object.values(providers).flatMap(([, ...files]) => files));
const icons = existsSync(join(dist, 'account', 'passkey-icons')) ? readdirSync(join(dist, 'account', 'passkey-icons')) : [];
for (const f of listed) if (!icons.includes(f)) problems.push(`passkey icon ${f} is in the provider list but not in dist/account/passkey-icons`);
for (const f of icons) if (!listed.has(f)) problems.push(`dist/account/passkey-icons/${f} is not in the provider list`);

// No page may need the Worker to load: the settings come inlined at build time (scripts/public-config.mjs). Only the consent step reads /config.
const expectedAbout = readFileSync(new URL('../../api/wrangler.jsonc', import.meta.url), 'utf8').match(/"ABOUT_CYCLEUNI":\s*"([^"]+)"/)?.[1];
const bundle = readdirSync(join(dist, 'account', '_astro')).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(dist, 'account', '_astro', f), 'utf8')).join('\n');
if (!expectedAbout || !bundle.includes(expectedAbout)) problems.push('the public settings (ABOUT_CYCLEUNI) are not inlined into the bundles; pages would call /config on every load');
if (bundle.includes('__PUBLIC_CONFIG__')) problems.push('__PUBLIC_CONFIG__ was not replaced at build time');

// Two @keyframes of one name on a page: the later silently replaces the earlier (this once hid every loading message).
for (const f of readdirSync(join(dist, 'account', '_astro')).filter((f) => f.endsWith('.css'))) {
  const names = [...readFileSync(join(dist, 'account', '_astro', f), 'utf8').matchAll(/@keyframes ([\w-]+)/g)].map((m) => m[1]);
  for (const n of new Set(names.filter((n, i) => names.indexOf(n) !== i))) problems.push(`${f}: @keyframes ${n} is defined twice`);
}

const htmlFiles = [join(dist, 'account.html'), ...(existsSync(join(dist, '404.html')) ? [join(dist, '404.html')] : []), ...readdirSync(join(dist, 'account')).filter((f) => f.endsWith('.html')).map((f) => join(dist, 'account', f))];
for (const file of htmlFiles) {
  const html = readFileSync(file, 'utf8');
  const name = file.slice(dist.length);
  for (const m of html.matchAll(/<script\b([^>]*)>/g)) {
    const src = m[1].match(/\ssrc="([^"]+)"/)?.[1];
    if (!src) problems.push(`${name}: inline <script>`);
    else if (src === '/account/boot.js') {
      if (!existsSync(join(dist, src))) problems.push(`${name}: ${src} is missing`);
    } else if (!src.startsWith('/account/_astro/') || !existsSync(join(dist, src))) problems.push(`${name}: script ${src} is not a built file under /account/_astro`);
  }
  // Language: the static text is zh-TW and must be the dictionary's own text (so the script can replace it), never a hardcoded
  // or bilingual string; the page must load the early boot script that hides it until the language is applied.
  if (!html.includes('src="/account/boot.js"')) problems.push(`${name}: no early boot script (/account/boot.js)`);
  const dictionary = new Set(Object.values(zhTW));
  const cjk = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
  const body = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  for (const m of body.matchAll(/>([^<>]+)</g)) {
    const text = m[1].trim().replace(/ \| CycleUni$/, '');
    if (cjk.test(text) && !dictionary.has(text)) problems.push(`${name}: text not from the dictionary: ${text}`);
    if (/·/.test(text) && cjk.test(text)) problems.push(`${name}: bilingual-looking text: ${text}`);
  }
  for (const m of body.matchAll(/\s(?:aria-label|title|placeholder|alt)="([^"]*)"/g))
    if (cjk.test(m[1]) && !dictionary.has(m[1])) problems.push(`${name}: attribute text not from the dictionary: ${m[1]}`);
  // boot.js can only replace what is marked, and only once the texts are there.
  for (const m of body.replace(/<title>.*?<\/title>/, '').matchAll(/<([^<>]*)>([^<>]+)</g))
    if (cjk.test(m[2]) && !/\sdata-t="/.test(m[1])) problems.push(`${name}: text without data-t: ${m[2].trim()}`);
  if (!/<script src="\/account\/boot\.js"><\/script><script src="\/account\/_astro\/words\.\w+\.js"><\/script>.*<title>/s.test(html)) problems.push(`${name}: boot.js and the texts (scripts/words.mjs) must come before <title>`);
  // Every data-t key must exist in both dictionaries.
  for (const m of body.matchAll(/\sdata-(?:t|tp|tl|tt|title)="([^"]+)"/g))
    if (!(m[1] in zhTW) || !(m[1] in en)) problems.push(`${name}: unknown i18n key ${m[1]}`);
  // The scripts replace the whole content of a data-t element (language, busy label), so an icon or other element inside it would vanish.
  for (const m of body.matchAll(/<[a-z][^>]*\sdata-t="([^"]+)"[^>]*>[^<]*<(?!\/)/g)) problems.push(`${name}: data-t="${m[1]}" holds more than text`);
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
