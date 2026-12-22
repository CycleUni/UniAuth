import { describe, expect, it } from "vitest";

// Needs the build (`npm run build`); `npm run check` runs the tests before building, so a missing dist is skipped here and
// scripts/verify-dist.mjs enforces the same facts after the build.
const found = import.meta.glob("../dist/404.html", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const html = Object.values(found)[0] ?? "";
describe.skipIf(!html)("dist/404.html (served with status 404 for unknown /account/* URLs)", () => {
  it("is noindex", () => expect(html).toMatch(/<meta name="robots" content="noindex"/));
  it("has no inline script or style", () => {
    for (const m of html.matchAll(/<script\b([^>]*)>/g)) expect(m[1]).toMatch(/\ssrc="\//);
    expect(html).not.toMatch(/<style\b|\sstyle\s*=|\son[a-z]+\s*=/i);
  });
  it("uses only absolute URLs (it is served at any depth)", () => {
    for (const m of html.matchAll(/\s(?:href|src|srcset)="([^"]+)"/g)) expect(m[1]).toMatch(/^(https:\/\/|\/|#)/);
    expect(html).toContain('href="/account"');
  });
});
