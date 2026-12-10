// Copies the CycleUni logo files the sites use out of the `vendor/cycleuni-logo` submodule
// (https://github.com/CycleUni/CycleUni-logo) into each project's public/ folder. Generated, git-ignored copies:
// the logo repo is the only place they are edited. Run by `npm run build` and `npm run check`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'vendor', 'cycleuni-logo');

// Only what the pages use: header wordmark and favicon, light and dark.
// The logo files are drawn on a roomy artboard (the wordmark's ink fills about 55% of its height), so an <img> of height H shows
// the mark at about half H. The copies the sites serve are cropped to the ink (viewBox only, the drawing is untouched), so the
// CSS height IS the visible height. Measured with getBoundingClientRect over every path and circle, stroke included, plus 2 units.
const FILES = [
  ['cycleuni-wordmark-transparent-light.svg', '0 0 304 120', '29 25 262 70'],
  ['cycleuni-wordmark-transparent-dark.svg', '0 0 304 120', '29 25 262 70'],
  ['cycleuni-icon-transparent-light.svg', '0 0 120 120', '25 25 70 70'],
  ['cycleuni-icon-transparent-dark.svg', '0 0 120 120', '25 25 70 70'],
];
// Where each project serves them from (its base path decides the URL; the folder sits inside public/).
const TARGETS = [
  { project: 'web', dir: 'web/public/account/brand/cycleuni' }, // -> /account/brand/cycleuni/<file>
  { project: 'admin', dir: 'admin/public/brand/cycleuni' }, // -> /account/admin/brand/cycleuni/<file>
];

if (!existsSync(join(source, FILES[0][0]))) {
  console.error(
    'The logo submodule is missing. Run:  git submodule update --init vendor/cycleuni-logo\n' +
      '(a fresh clone needs `git clone --recurse-submodules`; CI and deploy jobs need the same.)',
  );
  process.exit(1);
}

for (const { project, dir } of TARGETS) {
  if (!existsSync(join(root, project, 'package.json'))) continue;
  const to = join(root, dir);
  mkdirSync(to, { recursive: true });
  for (const [file, from, crop] of FILES) {
    const svg = readFileSync(join(source, file), 'utf8');
    if (!svg.includes(`viewBox="${from}"`)) throw new Error(`${file}: expected viewBox "${from}"; the logo repo changed, re-measure the crop in scripts/sync-brand.mjs`);
    writeFileSync(join(to, file), svg.replace(`viewBox="${from}"`, `viewBox="${crop}"`));
  }
  console.log(`brand: ${FILES.length} files -> ${dir}`);
}
