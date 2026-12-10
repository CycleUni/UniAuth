// Renders one sample of every mail type in every language to HTML/TXT files for a human to open.
// Usage: node scripts/preview-mails.mjs [outDir]   (default: ./mail-preview)
import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const out = resolve(process.argv[2] ?? 'mail-preview');
mkdirSync(out, { recursive: true });
const bundle = join(out, '.render.mjs');
await build({ entryPoints: ['src/mail/render.ts'], bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'error' });
const { buildMail } = await import(pathToFileURL(bundle).href);

const env = {
  SITE_ORIGIN: 'https://cycleuni.com',
  ABOUT_CYCLEUNI: 'https://cycleuni.com/about/',
  MAIL_SUPPORT: process.env.MAIL_SUPPORT ?? '',
};
const base = { to: 'ann@example.com', name: 'Ann' };
const samples = {
  verifyEmail: (lang) => ({
    type: 'account_link',
    kind: 'verifyEmail',
    lang,
    path: '/account/verify-email?id=abc&token=0123456789abcdef0123456789abcdef',
    ...base,
  }),
  passwordReset: (lang) => ({
    type: 'account_link',
    kind: 'passwordReset',
    lang,
    path: '/account/reset-password?id=abc&token=0123456789abcdef',
    ...base,
  }),
  emailChange: (lang) => ({
    type: 'account_link',
    kind: 'emailChange',
    lang,
    path: '/account/confirm-email?id=abc&token=0123456789abcdef',
    ...base,
  }),
  accountExists: (lang) => ({ type: 'account_exists', lang, ...base }),
  passkeyAdded: (lang) => ({ type: 'passkey_added', lang, passkeyName: 'MacBook Touch ID', ...base }),
  emailChangeRequested: (lang) => ({ type: 'security_notice', kind: 'emailChangeRequested', detail: 'n***@example.com', lang, ...base }),
  emailChanged: (lang) => ({ type: 'security_notice', kind: 'emailChanged', detail: 'n***@example.com', lang, ...base }),
  passwordChanged: (lang) => ({ type: 'security_notice', kind: 'passwordChanged', lang, ...base }),
};
const files = [];
for (const [name, make] of Object.entries(samples)) {
  for (const lang of ['en', 'zh-TW', 'zh-HK']) {
    const mail = buildMail(make(lang), env);
    const file = `${name}.${lang}`;
    writeFileSync(join(out, `${file}.html`), mail.html);
    writeFileSync(join(out, `${file}.txt`), `Subject: ${mail.subject}\n\n${mail.text}\n`);
    files.push(file);
  }
}
writeFileSync(
  join(out, 'index.html'),
  `<!doctype html><meta charset="utf-8"><ul>${files.map((f) => `<li><a href="${f}.html">${f}</a></li>`).join('')}</ul>`,
);
console.log(`${files.length} mails written to ${out}`);
