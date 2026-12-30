// Checks the admin build the way web/scripts/verify-dist.mjs checks web's: no inline script or style, every script/stylesheet a built
// file under the base path, static text equal to the zh-TW dictionary (so the page script can replace it), every data-t key in all
// dictionaries, the CSP file without 'unsafe-inline'. Needs `astro build` first (npm run check builds before it tests); it is a vitest
// file only because the dictionaries are TypeScript behind the @web alias.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DICTS as WEB_DICTS } from "../src/i18n";

const DICTS = WEB_DICTS as Record<string, Record<string, string>>;

describe("admin dist", () => {
  it("has no problems", () => {
    const dist = new URL("../dist/", import.meta.url).pathname;
    const BASE = '/account/admin';
    const problems: string[] = [];
    const pages = ['index', 'users', 'clients', 'terms', 'settings', 'schools', 'student-ids', 'verifications', 'staff', 'audit', 'confirmed', 'school-sign-in', 'school-staff'];
    for (const p of pages) if (!existsSync(join(dist, `${p}.html`))) problems.push(`missing ${p}.html`);

    const headers = existsSync(join(dist, '_headers')) ? readFileSync(join(dist, '_headers'), 'utf8') : '';
    if (!headers) problems.push('missing _headers');
    const csps = [...headers.matchAll(/^\/account\/admin(?:\/\*)?\n(?:[ \t]+.*\n?)*/gm)].map((m) => m[0].match(/Content-Security-Policy:\s*(.*)/)?.[1] ?? '');
    if (csps.length !== 2 || csps.some((c) => !c) || csps[0] !== csps[1]) problems.push('_headers needs the same Content-Security-Policy under /account/admin and /account/admin/*');
    for (const c of csps) {
      if (c.includes("'unsafe-inline'")) problems.push("CSP allows 'unsafe-inline'");
      for (const d of ['script-src', 'style-src']) if (!c.split(';').some((x) => x.trim().startsWith(d))) problems.push(`CSP has no ${d}`);
    }

    const zhTW = DICTS['zh-TW'];
    const dictionary = new Set(Object.values(zhTW));
    const cjk = /[　-〿一-鿿＀-￯]/;
    const files = readdirSync(dist).filter((f) => f.endsWith('.html'));
    for (const f of files) {
      const html = readFileSync(join(dist, f), 'utf8');
      for (const m of html.matchAll(/<script\b([^>]*)>/g)) {
        const src = m[1].match(/\ssrc="([^"]+)"/)?.[1];
        if (!src) problems.push(`${f}: inline <script>`);
        else if (src === '/account/boot.js') continue; // web's, served by the same assets directory
        else if (!src.startsWith(`${BASE}/_astro/`) || !existsSync(join(dist, src.slice(BASE.length)))) problems.push(`${f}: script ${src} is not a built file under ${BASE}/_astro`);
      }
      if (!html.includes('src="/account/boot.js"')) problems.push(`${f}: no early boot script`);
      if (!/<script src="\/account\/boot\.js"><\/script><script src="\/account\/admin\/_astro\/words\.\w+\.js"><\/script>.*<title>/s.test(html)) problems.push(`${f}: boot.js and the texts (web/scripts/words.mjs) must come before <title>`);
      const body = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
      for (const m of body.matchAll(/>([^<>]+)</g)) {
        const text = m[1].trim().replace(/ \| .*$/, '');
        if (cjk.test(text) && !dictionary.has(text)) problems.push(`${f}: text not from the dictionary: ${text}`);
      }
      for (const m of body.matchAll(/\s(?:aria-label|title|placeholder|alt)="([^"]*)"/g)) if (cjk.test(m[1]) && !dictionary.has(m[1])) problems.push(`${f}: attribute text not from the dictionary: ${m[1]}`);
      for (const m of body.matchAll(/\sdata-(?:t|tp|tl|tt|title)="([^"]+)"/g)) for (const lang of Object.keys(DICTS)) if (!(m[1] in DICTS[lang])) problems.push(`${f}: i18n key ${m[1]} missing in ${lang}`);
      if (/<style\b/i.test(html)) problems.push(`${f}: inline <style>`);
      if (/\sstyle\s*=/i.test(html)) problems.push(`${f}: style attribute`);
      if (/\son[a-z]+\s*=/i.test(html)) problems.push(`${f}: event-handler attribute`);
      for (const m of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)) {
        const href = m[0].match(/href="([^"]+)"/)?.[1] ?? '';
        if (!href.startsWith(`${BASE}/_astro/`) || !existsSync(join(dist, href.slice(BASE.length)))) problems.push(`${f}: stylesheet ${href} is not a built file under ${BASE}/_astro`);
      }
    }

    expect(problems).toEqual([]);
  });
});
