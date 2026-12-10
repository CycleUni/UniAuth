// Copies the CycleUni logo files the sites use out of the `vendor/cycleuni-logo` submodule
// (https://github.com/CycleUni/CycleUni-logo) into each project's public/ folder. Generated, git-ignored copies:
// the logo repo is the only place they are edited. Run by `npm run build` and `npm run check`.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'vendor', 'cycleuni-logo');

// Only what the pages use: header wordmark and favicon, light and dark.
const FILES = [
  'cycleuni-wordmark-transparent-light.svg',
  'cycleuni-wordmark-transparent-dark.svg',
  'cycleuni-icon-transparent-light.svg',
  'cycleuni-icon-transparent-dark.svg',
];
// Where each project serves them from (its base path decides the URL; the folder sits inside public/).
const TARGETS = [
  { project: 'web', dir: 'web/public/account/brand/cycleuni' }, // -> /account/brand/cycleuni/<file>
  { project: 'admin', dir: 'admin/public/brand/cycleuni' }, // -> /account/admin/brand/cycleuni/<file>
];

if (!existsSync(join(source, FILES[0]))) {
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
  for (const file of FILES) cpSync(join(source, file), join(to, file));
  console.log(`brand: ${FILES.length} files -> ${dir}`);
}
