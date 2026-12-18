// Docs drift check: the docs must not name UniAuth migration files that do not exist (the schema was squashed into 0001_init.sql
// when UniAuth moved from D1 to Postgres; text about 0011, 0016 and so on is stale).
//   node scripts/check-docs.mjs     exit 1 on a reference to a missing migration
// Looked at: README.md and docs/*.md. A reference is a file name `NNNN_name.sql`, or `migration NNNN` / `migration NNNN, NNNN`.
// A line that is about a product's own migrations (it names UniBooks, UniCou or 產品) is skipped: those live in other repos.
// A line with `<!-- docs-check: ignore -->` is skipped too (history that names a retired file on purpose).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function migrationFiles(dir = join(root, 'api/src/db/migrations')) {
  return readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f));
}

/** @returns {string[]} one message per reference to a migration that does not exist */
export function findProblems(files, text, label) {
  const names = new Set(files);
  const numbers = new Set(files.map((f) => f.slice(0, 4)));
  const problems = [];
  text.split('\n').forEach((line, i) => {
    if (/UniBooks|UniCou|產品|docs-check: ignore/.test(line)) return;
    for (const m of line.matchAll(/\b(\d{4}_[a-z0-9_]+\.sql)\b/g)) {
      if (!names.has(m[1])) problems.push(`${label}:${i + 1}: ${m[1]} does not exist in api/src/db/migrations`);
    }
    for (const m of line.matchAll(/migrations?\s+((?:\d{4}(?:\s*[,、/–-]\s*)?)+)/gi)) {
      for (const n of m[1].match(/\d{4}/g) ?? []) {
        if (!numbers.has(n)) problems.push(`${label}:${i + 1}: migration ${n} does not exist in api/src/db/migrations`);
      }
    }
  });
  return problems;
}

export function main() {
  const files = migrationFiles();
  const docs = readdirSync(join(root, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`);
  const problems = ['README.md', ...docs]
    .filter((f) => existsSync(join(root, f)))
    .flatMap((f) => findProblems(files, readFileSync(join(root, f), 'utf8'), f));
  if (problems.length) {
    console.error(`check-docs: ${problems.length} reference(s) to migrations that do not exist (have ${files.join(', ')}):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`check-docs: README and ${docs.length} docs name only existing migrations (${files.length} files)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
