// Which sites and apps may use cycleuni.com's saved passkeys and passwords. Source: web/site-affiliations.json (committed). Written into
// dist after the Astro build (static assets: no Worker call).
//   /.well-known/assetlinks.json              Chrome's "seamless credential sharing" between sites, and Android apps
//   /.well-known/apple-app-site-association   iOS apps (their associated domain webcredentials:cycleuni.com)
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';

export function loadAffiliations(file = new URL('../site-affiliations.json', import.meta.url)) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const LOGIN_CREDS = 'delegate_permission/common.get_login_creds';

/**
 * @param {{ sites: string[], androidApps?: { package: string, sha256: string[] }[] }} source
 * @returns {{ relation: string[], target: { namespace: string, site?: string, package_name?: string, sha256_cert_fingerprints?: string[] } }[]}
 */
export function buildAssetlinks({ sites, androidApps = [] }) {
  return [
    ...sites.map((site) => ({ relation: [LOGIN_CREDS], target: { namespace: 'web', site } })),
    // Android's Credential Manager checks the certificate the installed app is signed with.
    ...androidApps
      .filter((a) => a.sha256.length > 0)
      .map((a) => ({
        relation: ['delegate_permission/common.handle_all_urls', LOGIN_CREDS],
        target: { namespace: 'android_app', package_name: a.package, sha256_cert_fingerprints: a.sha256 },
      })),
  ];
}

export const buildAppleAssociation = ({ iosApps }) => ({ webcredentials: { apps: iosApps } });

export function writeWellKnown(distDir) {
  const dir = new URL('.well-known/', distDir);
  mkdirSync(dir, { recursive: true });
  const source = loadAffiliations();
  const write = (name, value) => writeFileSync(new URL(name, dir), JSON.stringify(value, null, 2) + '\n');
  write('assetlinks.json', buildAssetlinks(source));
  write('apple-app-site-association', buildAppleAssociation(source));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  writeWellKnown(new URL('../dist/', import.meta.url));
  console.log('dist/.well-known/assetlinks.json and apple-app-site-association written');
}
