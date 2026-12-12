// /.well-known/assetlinks.json: Chrome "seamless credential sharing" (delegate_permission/common.get_login_creds), one statement per site.
// Source: web/site-affiliations.json (committed). Written into dist after the Astro build (a static asset: no Worker call).
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';

export function loadSites(file = new URL('../site-affiliations.json', import.meta.url)) {
  return JSON.parse(readFileSync(file, 'utf8')).sites;
}

export function buildAssetlinks(sites) {
  return sites.map((site) => ({ relation: ['delegate_permission/common.get_login_creds'], target: { namespace: 'web', site } }));
}

export function writeWellKnown(distDir) {
  const dir = new URL('.well-known/', distDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('assetlinks.json', dir), JSON.stringify(buildAssetlinks(loadSites()), null, 2) + '\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  writeWellKnown(new URL('../dist/', import.meta.url));
  console.log('dist/.well-known/assetlinks.json written');
}
