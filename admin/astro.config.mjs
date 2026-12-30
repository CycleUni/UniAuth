import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { loadPublicConfig } from '../web/scripts/public-config.mjs';

// The staff app, static pages for https://cycleuni.com/account/admin/*. Built separately and merged into web/dist/account/admin
// by the root `npm run merge:admin`, so one Static Assets directory serves both (docs/04-deployment.md, docs/05-web-design.md).
// - base '/account/admin': every URL (pages, bundles) is under it; build.format 'file' gives users.html for /account/admin/users.
// - Shared with web/ by import, not by copy: design tokens/base/components CSS, the i18n core and runtime, the API client, DOM
//   helpers (alias @web = ../web/src). Nothing of web's pages or scripts is pulled in.
// - No inline script or style (CSP in public/_headers), same as web/.
export default defineConfig({
  output: 'static',
  base: '/account/admin',
  trailingSlash: 'ignore',
  build: { format: 'file', assets: '_astro', inlineStylesheets: 'never' },
  vite: {
    // The same public settings web/ inlines: the other console's address comes from them without a request.
    define: { __PUBLIC_CONFIG__: JSON.stringify(loadPublicConfig()) },
    resolve: { alias: { '@web': fileURLToPath(new URL('../web/src', import.meta.url)) } },
    build: { assetsInlineLimit: 0, target: 'esnext' },
    server: { fs: { allow: ['..'] }, proxy: { '/account/api': 'http://localhost:8787' } },
  },
  devToolbar: { enabled: false },
});
