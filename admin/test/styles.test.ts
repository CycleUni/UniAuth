// The shared stylesheet (web/src/styles) and the admin one: rules the design review asked for (#3, #18, #22, #23, #32).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const components = read("../../web/src/styles/components.css");
const admin = read("../src/styles/admin.css");
/** The bodies of every `@media (pointer: coarse)` block of a stylesheet, joined. */
const coarse = (css: string) => [...css.matchAll(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");

describe("shared fields and buttons", () => {
  it("styles search fields like the other text fields", () => {
    const rule = components.slice(0, components.indexOf("{", components.indexOf('input[type="email"]')));
    expect(rule).toContain('input[type="search"]');
    expect(components).toContain("::-webkit-search-decoration");
  });
  it("draws the dropdown arrow only on a one-line select, never on a list box", () => {
    expect(components).toMatch(/select:not\(\[size\]\):not\(\[multiple\]\)\s*\{[^}]*background-image/);
  });
  it("keeps small buttons and the language menu at the 44px touch size on touch screens", () => {
    expect(coarse(components)).toMatch(/button\.small \{\s*min-height: var\(--tap-min\)/);
    expect(coarse(components)).toMatch(/\.lang select \{\s*min-height: var\(--tap-min\)/);
  });
  it("has the one-line field-and-button layout", () => {
    expect(components).toMatch(/\.inline-field \{[^}]*display: flex/);
  });
});

describe("admin", () => {
  it("cuts a long name in the header instead of pushing the language menu out", () => {
    expect(admin).toMatch(/\.who \.name \{[^}]*text-overflow: ellipsis[^}]*\}/);
  });
  it("gives the navigation the touch size on touch screens", () => {
    expect(coarse(admin)).toMatch(/\.nav-group a \{\s*min-height: var\(--tap-min\)/);
  });
  it("uses only sizes from the token scale", () => {
    expect(admin.match(/font-size: \d+px/g) ?? []).toEqual([]);
    expect(admin.match(/padding: 7px|margin-bottom: 3px/g) ?? []).toEqual([]);
  });
});
