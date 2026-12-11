// Build-time copy of what GET /account/api/config says that never changes between deploys: the Worker's public `vars`
// (api/wrangler.jsonc, the single source; `wrangler deploy` writes exactly these to the Worker) -> inlined into the bundles by
// astro.config.mjs, so pages do not call the Worker on load. Only `terms` (D1, moves when the staff publish a version) stays
// dynamic and is read from /config by the consent step alone. An environment variable of the same name wins over the file
// (for a build whose deploy sets the vars another way). Returns null when the vars cannot be read; the pages then fall back to /config.
import { readFileSync } from 'node:fs';

/** JSON with comments and trailing commas (wrangler.jsonc), without touching "//" inside strings. */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function loadPublicConfig(env = process.env, file = new URL('../../api/wrangler.jsonc', import.meta.url)) {
  let vars;
  try {
    vars = parseJsonc(readFileSync(file, 'utf8')).vars ?? {};
  } catch {
    return null;
  }
  const v = (k) => env[k] ?? vars[k];
  const required = ['TURNSTILE_SITE_KEY', 'GOOGLE_CLIENT_IDS', 'APPLE_CLIENT_IDS', 'APPLE_SERVICES_ID', 'ABOUT_CYCLEUNI', 'ABOUT_UNIBOOKS', 'ABOUT_UNICOU'];
  if (required.some((k) => typeof v(k) !== 'string')) return null;
  return {
    about: { cycleuni: v('ABOUT_CYCLEUNI'), unibooks: v('ABOUT_UNIBOOKS'), unicou: v('ABOUT_UNICOU') },
    turnstile_site_key: v('TURNSTILE_SITE_KEY'),
    google_client_ids: v('GOOGLE_CLIENT_IDS').split(',').filter(Boolean),
    apple_services_id: v('APPLE_SERVICES_ID'),
    apple_enabled: v('APPLE_CLIENT_IDS') !== '' || v('APPLE_SERVICES_ID') !== '',
  };
}
