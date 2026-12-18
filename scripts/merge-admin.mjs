// Merges the staff app (admin/dist) into the web build (web/dist/account/admin): a Worker has one assets directory, so the staff app
// is served from inside web's. Its `_headers` rules are appended to web/dist/_headers (once) and the file removed from the copy.
//   node scripts/merge-admin.mjs        (run by `npm run build` after web/ and admin/ are built)
import { appendFileSync, cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @returns {string} what happened, for the log */
export function mergeAdmin(root, { log = () => {} } = {}) {
  const from = join(root, 'admin/dist');
  if (!existsSync(from)) return 'admin/dist: nothing to merge';
  if (!existsSync(join(root, 'web/dist'))) throw new Error('build web/ first');
  const to = join(root, 'web/dist/account/admin');
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  const headers = join(to, '_headers');
  if (existsSync(headers)) {
    const text = readFileSync(headers, 'utf8');
    const target = join(root, 'web/dist/_headers');
    // Appended once: a second merge (a rebuild without a clean web/dist) must not repeat the rules.
    if (!existsSync(target) || !readFileSync(target, 'utf8').includes(text)) appendFileSync(target, `\n${text}`);
    rmSync(headers);
    log('admin _headers appended');
  }
  return `admin/dist merged into ${to.slice(root.length + 1)}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(mergeAdmin(resolve(dirname(fileURLToPath(import.meta.url)), '..')));
}
