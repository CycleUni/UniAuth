// Rebuilds the passkey provider catalogue: which AAGUID is which password manager or security key, with its icons. Source: the
// community list https://github.com/passkeydeveloper/passkey-authenticator-aaguids at the commit below (UniBooks uses the same one).
//   node scripts/sync-passkey-icons.mjs                       download that commit's combined_aaguid.json
//   node scripts/sync-passkey-icons.mjs <combined_aaguid.json>  use a local copy of it
// Writes, both committed (not part of the build: a deploy never depends on GitHub answering):
//   api/src/lib/passkey-providers.json     aaguid -> [name, icon, dark icon if it differs]; bundled in the Worker
//   web/public/account/passkey-icons/*     the icons, named by content hash (800 files in the list are 178 different pictures)
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMIT = '12285f5642ba7f470d4964dfdbe007994db059dc';
const SOURCE = `https://raw.githubusercontent.com/passkeydeveloper/passkey-authenticator-aaguids/${COMMIT}/combined_aaguid.json`;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The extension by content, not by the list's label (some "png" entries are JPEG files). Null = not an image we serve. */
export function extensionOf(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  const text = bytes.toString('utf8');
  if (!/<svg[\s>]/i.test(text)) return null;
  // The files are served from our own origin: a drawing that carries script or loads something else is left out.
  if (/<script|<foreignObject|\son[a-z]+\s*=|javascript:|href\s*=\s*["'](?!#)/i.test(text)) return null;
  return 'svg';
}

/** @returns {{ providers: Record<string, string[]>, icons: Map<string, Buffer> }} */
export function buildCatalogue(list) {
  const icons = new Map();
  const add = (uri) => {
    const base64 = /^data:image\/[a-z0-9+.-]+;base64,(.+)$/i.exec(uri ?? '')?.[1];
    if (!base64) return null;
    const bytes = Buffer.from(base64, 'base64');
    const ext = extensionOf(bytes);
    if (!ext) return null;
    const file = `${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.${ext}`;
    icons.set(file, bytes);
    return file;
  };
  const providers = {};
  for (const [aaguid, item] of Object.entries(list).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const name = item?.name?.trim();
    if (!name) continue;
    const light = add(item.icon_light);
    const dark = add(item.icon_dark);
    const icon = light ?? dark;
    providers[aaguid.toLowerCase()] = [name, ...(icon ? [icon] : []), ...(dark && dark !== icon ? [dark] : [])];
  }
  return { providers, icons };
}

async function main() {
  const local = process.argv[2];
  let text;
  if (local) text = readFileSync(resolve(local), 'utf8');
  else {
    const res = await fetch(SOURCE);
    if (!res.ok) throw new Error(`${SOURCE}: HTTP ${res.status}`);
    text = await res.text();
  }
  const { providers, icons } = buildCatalogue(JSON.parse(text));
  const dir = join(root, 'web/public/account/passkey-icons');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [file, bytes] of icons) writeFileSync(join(dir, file), bytes);
  // One provider per line: a small file and a readable diff.
  const lines = Object.entries(providers).map(([k, v]) => `  ${JSON.stringify(k)}: [${v.map((s) => JSON.stringify(s)).join(', ')}]`);
  writeFileSync(join(root, 'api/src/lib/passkey-providers.json'), `{\n${lines.join(',\n')}\n}\n`);
  console.log(`passkey providers: ${lines.length}, icons: ${icons.size}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
