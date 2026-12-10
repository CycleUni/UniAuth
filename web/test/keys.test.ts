import { describe, expect, it } from "vitest";
import { DICTS } from "../src/i18n";

// A `t("key")` with a key no dictionary has shows the raw key name on the page, and TypeScript cannot see it (t takes a string).
// This finds every literal key the sources ask for: t("x"), data-t="x" and friends, and the values of the *_KEY lookup tables.
const files = import.meta.glob(["../src/**/*.{ts,astro}", "!../src/i18n/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("translation keys used by the sources", () => {
  const used = new Map<string, string>();
  for (const [file, text] of Object.entries(files)) {
    for (const m of text.matchAll(/\bt\(\s*"(\w+)"/g)) used.set(m[1]!, file);
    for (const m of text.matchAll(/\sdata-(?:t|tp|tl|tt|title)="(\w+)"/g)) used.set(m[1]!, file);
    for (const m of text.matchAll(/titleKey="(\w+)"|tkey="(\w+)"/g)) used.set((m[1] ?? m[2])!, file);
    for (const m of text.matchAll(/const \w+_KEY\b[^=]*=\s*\{([^}]*)\}/g))
      for (const v of m[1]!.matchAll(/:\s*"(\w+)"/g)) used.set(v[1]!, file);
  }
  it("finds keys", () => expect(used.size).toBeGreaterThan(40));
  it("has each of them in every language", () => {
    const missing = [...used].filter(([k]) => !(k in DICTS["zh-TW"]) || !(k in DICTS.en) || !(k in DICTS["zh-HK"]));
    expect(missing).toEqual([]);
  });
});
