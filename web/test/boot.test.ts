import { describe, expect, it } from "vitest";
import { resolveLang } from "../src/i18n/index";
import { addPreloads, importsOf } from "../scripts/preload.mjs";
import code from "../public/account/boot.js?raw";
import { googleIdToken } from "../src/lib/fedcm";

/** Runs boot.js as a page would; gives the classes it set and what its timer does. */
function boot(at: { search?: string; stored?: string | null; languages?: string[]; ui?: string }) {
  const classes = new Set<string>();
  const page = {
    window: {},
    location: { search: at.search ?? "", pathname: "/account" },
    localStorage: { getItem: () => at.stored ?? null },
    navigator: { language: at.languages?.[0], languages: at.languages },
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale: at.ui ?? "en-US" }) }) },
    document: { documentElement: { classList: { add: (c: string) => classes.add(c) } } },
    setInterval: () => 0,
  };
  new Function(...Object.keys(page), code)(...Object.values(page));
  return classes;
}

describe("boot.js", () => {
  it("shows the zh-TW text at once exactly when the page's script will settle on zh-TW", () => {
    for (const query of [null, "en", "zh-tw", "zh-HK", "fr"])
      for (const stored of [null, "en", "zh-TW", "zh-HK", "xx"])
        for (const languages of [["zh-TW"], ["zh"], ["zh-CN"], ["zh-HK"], ["zh-Hant-HK"], ["zh-MO"], ["en-US"], ["en-US", "en", "zh-TW"], ["en-US", "zh-HK", "zh-TW"], ["ja"], [], undefined])
          for (const ui of ["en-US", "zh-TW", "zh-HK"])
            expect(boot({ search: query ? `?lang=${query}` : "", stored, languages, ui }).has("i18n-ready"), `${query} ${stored} ${languages} ${ui}`).toBe(
              resolveLang({ query, stored, browser: [...(languages ?? []), ui] }) === "zh-TW",
            );
  });
});

describe("preloads", () => {
  it("lists what the scripts import, however deep, once, and never a dynamic import", () => {
    const code: Record<string, string> = { "a.js": 'import{x as e}from"./b.js";import"./c.js";import("./later.js")', "b.js": 'import{y}from"./c.js"', "c.js": "" };
    expect(importsOf(code["a.js"]!)).toEqual(["b.js", "c.js"]);
    const html = '<head><script type="module" src="/account/_astro/a.js"></script></head>';
    const out = addPreloads(html, (n: string) => code[n]!);
    expect(out.match(/modulepreload" href="[^"]+/g)).toEqual(['modulepreload" href="/account/_astro/b.js', 'modulepreload" href="/account/_astro/c.js']);
    expect(addPreloads(out, (n: string) => code[n]!)).toBe(out);
  });
});

describe("Google's FedCM answer", () => {
  it("is the ID token, wrapped or bare", () => {
    expect(googleIdToken('{"id_token":"a.b.c"}')).toBe("a.b.c");
    expect(googleIdToken("a.b.c")).toBe("a.b.c");
    expect(googleIdToken("null")).toBe("null");
  });
});
