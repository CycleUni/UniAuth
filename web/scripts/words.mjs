// Gives every built page the texts it stands with in the other languages, as one small file per site that loads in <head> together with
// the stylesheet: boot.js puts them in as soon as the page is parsed, so nobody waits for the page's own script to read their language.
//   node scripts/words.mjs <dist> [<folder with the admin texts>]        (web/ and admin/, after the Astro build)
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BOOT = '<script src="/account/boot.js"></script>';

/** The dictionary keys the static page uses. */
export const keysOf = (html) => [...html.matchAll(/\sdata-(?:t|tp|tl|tt|title)="([^"]+)"/g)].map((m) => m[1]);

/** The code of the file: boot.js's uaWords() with the texts of these keys. A missing text is a build error, not a Chinese word on an English page. */
export function wordsFile(keys, dictionaries) {
  const texts = {};
  for (const [lang, dictionary] of Object.entries(dictionaries)) {
    texts[lang] = {};
    for (const key of [...new Set([...keys, 'brand'])].sort()) {
      if (!(key in dictionary)) throw new Error(`no ${lang} text for ${key}`);
      texts[lang][key] = dictionary[key];
    }
  }
  return `uaWords(${JSON.stringify(texts)});\n`;
}

/** The page with the file right after boot.js, which must come before <title>. */
export function addWords(html, src) {
  if (html.split(BOOT).length !== 2 || html.indexOf(BOOT) > html.indexOf('<title>')) throw new Error('boot.js must be in the page once, before <title>');
  return html.replace(BOOT, `${BOOT}<script src="${src}"></script>`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = resolve(process.argv[2] ?? 'dist');
  const all = readdirSync(dist, { recursive: true }).map(String);
  const pages = all.filter((f) => f.endsWith('.html')).map((f) => join(dist, f));
  const html = pages.map((f) => readFileSync(f, 'utf8'));
  const load = async (dir, file) => Object.assign({}, ...Object.values(await import(pathToFileURL(join(dir, file)).href)));
  const dirs = [fileURLToPath(new URL('../src/i18n', import.meta.url)), ...process.argv.slice(3).map((d) => resolve(d))];
  const dictionaries = {};
  for (const lang of ['zh-HK', 'en']) dictionaries[lang] = Object.assign({}, ...(await Promise.all(dirs.map((d) => load(d, `${lang}.ts`)))));
  const code = wordsFile(html.flatMap(keysOf), dictionaries);
  const name = `words.${createHash('sha256').update(code).digest('hex').slice(0, 8)}.js`;
  writeFileSync(join(dist, all.find((f) => /(^|\/)_astro$/.test(f)), name), code);
  // Beside the page's own bundles, whatever the base path is.
  const folder = html[0].match(/<script type="module" src="([^"]+\/)[^"/]+"/)[1];
  pages.forEach((f, i) => writeFileSync(f, addWords(html[i], folder + name)));
  console.log(`words: ${pages.length} pages, ${name} (${code.length} characters)`);
}
