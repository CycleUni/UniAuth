// Contract drift check: the products cannot import UniAuth's types, so UniBooks and UniCou keep hand-written copies
// (UniAuth/api/src/rpc/types.ts, and the event union in services/events.ts). This script compares, per mirrored type, the
// property names and the string literals (so a renamed field, a new status or a new event type shows up), and the event type
// names. It reads files only, never edits the other repos.
//   node scripts/check-contract.mjs            exit 1 on drift
//   node scripts/check-contract.mjs --warn     print drift, exit 0
// Sibling checkouts are looked up next to this repo (../UniBooks, ../UniCou) or under UNIAUTH_SIBLINGS; a missing one is skipped
// with a notice, so `npm run check` works in a clone that has only UniAuth.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const siblingsDir = process.env.UNIAUTH_SIBLINGS ? resolve(process.env.UNIAUTH_SIBLINGS) : resolve(root, '..');
const warnOnly = process.argv.includes('--warn');

// UniAuth type -> names the products give it (besides `UniAuth<Name>` and the same name).
const ALIASES = { Scope: ['UniAuthPermissionScope', 'UniAuthScope'], AuthUser: ['UniAuthUser'] };
// Types UniAuth exports that no product mirrors on purpose (not part of what products read).
const NOT_MIRRORED = new Set(['Amr', 'AuthContext', 'SessionStatus', 'ClientId', 'VerificationSnapshot']);

// What a product leaves out on purpose (reported as a notice, not as drift). UniCou carries `school` as `unknown`: it does not mirror school data yet.
const SCHOOL_KEYS = ['school', 'promptedAt', 'declared', 'verifications', 'id', 'regionCode', 'schoolId', 'updatedAt', 'verifiedAt', 'lastReverifiedAt', 'method', 'active', 'live'];
const SCHOOL_LITERALS = ['email', 'google', 'staff', 'student_id'];

// Events UniAuth sends that a product need not list yet, per product, each with the reason. Reported as a notice, not as drift; a stale
// entry (the product lists it now, or UniAuth stopped sending it) is reported, so an entry cannot hide a real difference later.
//   school.pii_cleared: sent only to UniBooks (it keeps campus address / student number copies, and lists the type); UniCou has no
//   school mirror and is never sent it.
const PENDING_EVENTS = {
  UniBooks: {
    'account.signed_out': 'added in 2026-12-19; UniBooks consumer sync pending',
    'profile.changed': 'UniBooks shows only `avatarUrl`; consumer sync pending',
  },
  UniCou: { 'school.pii_cleared': 'never sent to UniCou: it holds no school data copy' },
};

// Types UniAuth exports that a product has not copied yet, per product, with the reason. Same rules as PENDING_EVENTS: a notice, and a
// stale entry (the product has the copy now, or UniAuth dropped the type) is reported as drift.
const PENDING_TYPES = {
  UniBooks: { InviteResult: 'UniBooks invites nobody: people sign up themselves' },
  UniCou: {
    ConsentDocument: 'UniCou uses checkSession and reads only standing.version on events',
    Scope: 'UniCou uses checkSession and reads only standing.version on events',
    Restriction: 'UniCou uses checkSession and reads only standing.version on events',
    Standing: 'UniCou uses checkSession and reads only standing.version on events',
    StandingResult: 'UniCou uses checkSession and reads only standing.version on events',
  },
};

const PRODUCTS = [
  {
    name: 'UniBooks',
    omitted: {
      why: 'it has no friends and shows only `avatarUrl`, which is null unless the picture is for everyone',
      keys: ['picture', 'avatarVisibility'],
      literals: ['self', 'friends', 'everyone'],
    },
    types: 'server/src/lib/uniauth.ts',
    events: { file: 'server/src/lib/uniauth.ts', from: /export type UniAuthEvent\s*=/, to: /export type UniAuthEventMessage/ },
  },
  {
    name: 'UniCou',
    omitted: { why: 'school data is carried as unknown (UniCou does not mirror it yet)', keys: SCHOOL_KEYS, literals: SCHOOL_LITERALS },
    types: 'api/src/lib/uniauth.ts',
    events: { file: 'api/src/queues/uniauthEvents.ts', from: /const handledEvent\s*=/, to: /const HANDLED_TYPES/ },
  },
];

const read = (p) => readFileSync(p, 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s;{(,])\/\/.*$/gm, '$1');

/** name -> declaration text, for every `export interface|type Name` (brace/paren/bracket matched; a type alias ends at a top-level `;`). */
function declarations(source) {
  const text = stripComments(source);
  const out = new Map();
  const head = /^export\s+(interface|type)\s+([A-Za-z_]\w*)/gm;
  for (let m; (m = head.exec(text)); ) {
    let depth = 0;
    let i = m.index + m[0].length;
    let started = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === "'" || c === '"' || c === '`') {
        i = text.indexOf(c, i + 1);
        continue;
      }
      if ('{([<'.includes(c)) depth++;
      else if ('})]'.includes(c)) depth--;
      else if (c === '>' && text[i - 1] !== '=') depth--;
      if (c === '{' && m[1] === 'interface') started = true;
      if (m[1] === 'interface' ? started && depth === 0 : depth === 0 && c === ';') break;
    }
    out.set(m[2], text.slice(m.index, i + 1));
  }
  return out;
}

/** Property names and string literals of a declaration, following references to other declarations of the same file. */
function shape(name, decls) {
  const keys = new Set();
  const literals = new Set();
  const seen = new Set();
  const walk = (n) => {
    if (seen.has(n) || !decls.has(n)) return;
    seen.add(n);
    const body = decls.get(n).replace(/^export\s+(interface|type)\s+\w+/, '');
    for (const m of body.matchAll(/'([^']*)'/g)) literals.add(m[1]);
    const bare = body.replace(/'[^']*'/g, "''").replace(/\[[^\]]*\]\s*:/g, '');
    for (const m of bare.matchAll(/\b([A-Za-z_]\w*)\??\s*:/g)) keys.add(m[1]);
    for (const m of bare.matchAll(/\b[A-Za-z_]\w*\b/g)) if (m[0] !== n) walk(m[0]);
  };
  walk(name);
  return { keys, literals };
}

const diff = (a, b) => [...a].filter((x) => !b.has(x)).sort();

function eventTypes(file, from, to) {
  const text = stripComments(read(file));
  const start = text.search(from);
  const end = text.search(to);
  if (start < 0 || end < start) return null;
  return new Set([...text.slice(start, end).matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1]));
}

const authTypes = declarations(read(join(root, 'api/src/rpc/types.ts')));
const authEvents = eventTypes(join(root, 'api/src/services/events.ts'), /type AuthEventDraft\s*=/, /type WithStanding\s*=/);
if (!authEvents || authEvents.size === 0) {
  console.error('check-contract: cannot find the event union in api/src/services/events.ts (the script needs updating)');
  process.exit(1);
}

const problems = [];
// The envelope version `v` (docs/02-rpc-api.md §9): the number in events.ts and the one the doc states must agree.
{
  const code = /export const EVENT_SCHEMA_VERSION = (\d+);/.exec(read(join(root, 'api/src/services/events.ts')));
  const doc = /目前\s*`(\d+)`/.exec(read(join(root, 'docs/02-rpc-api.md')).split('事件訊息的 `v`')[1] ?? '');
  if (!code) problems.push('events.ts has no `export const EVENT_SCHEMA_VERSION = <n>;`');
  else if (!doc) problems.push('docs/02-rpc-api.md §9 does not state the event schema version (目前 `n`)');
  else if (code[1] !== doc[1]) problems.push(`event schema version: events.ts says ${code[1]}, docs/02-rpc-api.md says ${doc[1]}`);
}
let checked = 0;
for (const product of PRODUCTS) {
  const dir = join(siblingsDir, product.name);
  const typesFile = join(dir, product.types);
  const eventsFile = join(dir, product.events.file);
  if (!existsSync(typesFile) || !existsSync(eventsFile)) {
    console.log(`check-contract: ${product.name} not found next to this repo (${dir}), skipped`);
    continue;
  }
  checked++;
  if (product.omitted) console.log(`check-contract: ${product.name} leaves out on purpose: ${product.omitted.why}`);
  const theirs = declarations(read(typesFile));
  const p = (msg) => problems.push(`${product.name}: ${msg}`);

  for (const [name] of authTypes) {
    if (NOT_MIRRORED.has(name)) continue;
    const mirror = [`UniAuth${name}`, name, ...(ALIASES[name] ?? [])].find((n) => theirs.has(n));
    const pending = PENDING_TYPES[product.name]?.[name];
    if (pending && mirror) p(`${name} is listed in PENDING_TYPES but the product has it now (${mirror}): remove the entry`);
    if (pending && !mirror) {
      console.log(`check-contract: ${product.name} does not copy type '${name}' yet: ${pending}`);
      continue;
    }
    if (!mirror) {
      p(`no copy of ${name} (looked for UniAuth${name}${(ALIASES[name] ?? []).map((a) => `, ${a}`).join('')}); UniAuth exports it`);
      continue;
    }
    const a = shape(name, authTypes);
    const b = shape(mirror, theirs);
    const label = `${mirror} vs UniAuth ${name}`;
    const skipK = new Set(product.omitted?.keys ?? []);
    const skipL = new Set(product.omitted?.literals ?? []);
    for (const k of diff(a.keys, b.keys).filter((x) => !skipK.has(x))) p(`${label}: field "${k}" is in UniAuth but not in the copy`);
    for (const k of diff(b.keys, a.keys)) p(`${label}: field "${k}" is in the copy but UniAuth does not have it`);
    for (const k of diff(a.literals, b.literals).filter((x) => !skipL.has(x))) p(`${label}: literal '${k}' is in UniAuth but not in the copy`);
    for (const k of diff(b.literals, a.literals)) p(`${label}: literal '${k}' is in the copy but not in UniAuth`);
  }

  const events = eventTypes(eventsFile, product.events.from, product.events.to);
  if (!events || events.size === 0) {
    p(`cannot find the event type list in ${product.events.file} (the script needs updating)`);
    continue;
  }
  const pending = PENDING_EVENTS[product.name] ?? {};
  for (const [t, why] of Object.entries(pending)) {
    if (!authEvents.has(t)) p(`PENDING_EVENTS lists '${t}' but UniAuth does not send it any more; remove the entry`);
    else if (events.has(t) && product.name !== 'UniCou') p(`${product.name} now lists event '${t}': remove it from PENDING_EVENTS`);
    else if (!events.has(t)) console.log(`check-contract: ${product.name} does not list event '${t}' yet: ${why}`);
  }
  for (const t of diff(authEvents, events).filter((x) => !(x in pending))) p(`event '${t}' is sent by UniAuth but the product does not list it`);
  for (const t of diff(events, authEvents)) p(`event '${t}' is listed by the product but UniAuth never sends it`);
}

if (problems.length) {
  console.error(`check-contract: ${problems.length} difference(s) between UniAuth's contract and the product copies:\n${problems.map((x) => `  - ${x}`).join('\n')}`);
  process.exit(warnOnly ? 0 : 1);
}
console.log(checked ? `check-contract: ${checked} product cop${checked === 1 ? 'y' : 'ies'} match UniAuth's types and ${authEvents.size} event types` : 'check-contract: no sibling repo found, nothing compared');
