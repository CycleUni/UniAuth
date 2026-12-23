// Adds <link rel="modulepreload"> for everything each page's scripts import, so the browser fetches it all at once instead of finding the
// imports only after the first file has arrived (on a phone that is one more round trip before the page works). Runs after the Astro build:
//   node scripts/preload.mjs <dist>        (web/ and admin/)
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** File names a bundle imports statically ("./x.js"); a dynamic import() is wanted later or never, so it does not count. */
export const importsOf = (code) => [...code.matchAll(/(?:\bfrom|\bimport)\s*["']\.\/([^"']+\.js)["']/g)].map((m) => m[1]);

/** The page with a preload for each import that is not already one of its scripts. `read(name)` gives a bundle's code. */
export function addPreloads(html, read) {
  const own = [...html.matchAll(/<script type="module" src="([^"]+)"/g)].map((m) => m[1]);
  if (!own.length || html.includes('rel="modulepreload"')) return html;
  const seen = new Set(own.map((src) => basename(src)));
  const queue = [...seen];
  const found = [];
  for (let name; (name = queue.shift()); )
    for (const dep of importsOf(read(name)))
      if (!seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
        found.push(dep);
      }
  const dir = own[0].slice(0, own[0].lastIndexOf('/') + 1);
  return html.replace('</head>', found.map((f) => `<link rel="modulepreload" href="${dir}${f}">`).join('') + '</head>');
}

const files = (dir) => readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f)));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const all = files(resolve(process.argv[2] ?? 'dist'));
  const bundles = new Map(all.filter((f) => f.includes('/_astro/') && f.endsWith('.js')).map((f) => [basename(f), f]));
  const pages = all.filter((f) => f.endsWith('.html'));
  for (const page of pages) writeFileSync(page, addPreloads(readFileSync(page, 'utf8'), (name) => readFileSync(bundles.get(name), 'utf8')));
  console.log(`modulepreload: ${pages.length} pages`);
}
