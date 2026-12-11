import { defineConfig } from 'astro/config';
import { loadPublicConfig } from './scripts/public-config.mjs';

// Static pages for https://cycleuni.com/account/*, served by the uniauth Worker's Static Assets binding (api/wrangler.jsonc).
// - build.format 'file': /account/login is dist/account/login.html (Static Assets html_handling "drop-trailing-slash" serves it without .html).
// - build.assets: bundles go to /account/_astro/*, inside the /account/* route and outside run_worker_first (/account/api/*).
// - The CSP (public/_headers) has no 'unsafe-inline' for scripts or styles: never inline a script or stylesheet into the HTML.
export default defineConfig({
  output: 'static',
  trailingSlash: 'ignore',
  build: { format: 'file', assets: 'account/_astro', inlineStylesheets: 'never' },
  // __PUBLIC_CONFIG__: the Worker's public vars inlined at build time (scripts/public-config.mjs), so pages need no /config call on load.
  vite: { define: { __PUBLIC_CONFIG__: JSON.stringify(loadPublicConfig()) }, build: { assetsInlineLimit: 0, target: 'esnext' } },
  devToolbar: { enabled: false },
});
