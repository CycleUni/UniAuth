import { describe, expect, it } from "vitest";
/// <reference types="vite/client" />
import {
  DICTS,
  LANGS,
  asLang,
  errorTextFor,
  format,
  localeWriteBack,
  pickLang,
  resolveLang,
  ssoErrorText,
  translate,
} from "../src/i18n";

describe("dictionaries", () => {
  it("has zh-TW, zh-HK and en", () => {
    expect([...LANGS].sort()).toEqual(["en", "zh-HK", "zh-TW"]);
  });

  // Every language must have exactly the keys of every other language: a missing key silently shows English (or the raw key),
  // an extra key is text no page can ask for.
  const all = new Set(LANGS.flatMap((l) => Object.keys(DICTS[l])));
  for (const lang of LANGS) {
    it(`${lang} has every key and no extra key`, () => {
      const keys = new Set(Object.keys(DICTS[lang]));
      expect([...all].filter((k) => !keys.has(k))).toEqual([]);
      expect([...keys].filter((k) => !all.has(k))).toEqual([]);
    });
    it(`${lang} has no empty text`, () => {
      expect(Object.entries(DICTS[lang]).filter(([, v]) => typeof v !== "string" || v.trim() === "")).toEqual([]);
    });
  }

  // {name} placeholders must be the same in every language, or a page fills one language's text wrongly.
  it("uses the same placeholders in every language", () => {
    const holders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(DICTS["zh-TW"]) as (keyof (typeof DICTS)["zh-TW"])[])
      for (const lang of LANGS) expect([key, holders(DICTS[lang][key])]).toEqual([key, holders(DICTS["zh-TW"][key])]);
  });

  it("has no bilingual 'A · B' text and no Chinese in the English texts", () => {
    for (const lang of LANGS)
      for (const [key, value] of Object.entries(DICTS[lang]))
        expect([lang, key, /[\u4e00-\u9fff]\s*[·・|/]\s*[A-Za-z]|[A-Za-z]\s*[·・|/]\s*[\u4e00-\u9fff]/.test(value)]).toEqual([lang, key, false]);
    // the language names are the one place all languages share the same native text
    const native = new Set(["langZhTW", "langZhHK", "langEn"]);
    for (const [key, value] of Object.entries(DICTS.en)) if (!native.has(key)) expect([key, /[\u4e00-\u9fff]/.test(value)]).toEqual([key, false]);
  });

  it("has a generic error text, which the fallbacks depend on", () => {
    for (const lang of LANGS) expect(DICTS[lang].errInternal).toBeTruthy();
  });
});

describe("pickLang", () => {
  it("uses zh-HK for Hong Kong and Macau, zh-TW for any other Chinese and English otherwise", () => {
    expect(pickLang("zh-HK")).toBe("zh-HK");
    expect(pickLang("zh-hk")).toBe("zh-HK");
    expect(pickLang("zh-MO")).toBe("zh-HK");
    expect(pickLang("zh-Hant-HK")).toBe("zh-HK");
    expect(pickLang("zh-TW")).toBe("zh-TW");
    expect(pickLang("zh-Hant-TW")).toBe("zh-TW");
    expect(pickLang("zh-CN")).toBe("zh-TW");
    expect(pickLang("zh-Hans-CN")).toBe("zh-TW");
    expect(pickLang("ZH")).toBe("zh-TW");
    expect(pickLang("en-US")).toBe("en");
    expect(pickLang("ja")).toBe("en");
    expect(pickLang(undefined)).toBe("en");
    expect(pickLang("")).toBe("en");
  });
});

describe("resolveLang", () => {
  it("prefers ?lang=, then the saved choice, then the browser", () => {
    expect(resolveLang({ query: "en", stored: "zh-HK", browser: ["zh-TW"] })).toBe("en");
    expect(resolveLang({ query: null, stored: "zh-HK", browser: ["en-US"] })).toBe("zh-HK");
    expect(resolveLang({ query: null, stored: null, browser: ["zh-MO"] })).toBe("zh-HK");
    expect(resolveLang({ browser: ["fr"] })).toBe("en");
    expect(resolveLang({})).toBe("en");
  });
  it("is Chinese when the browser names Chinese anywhere: its list may start with English on a Chinese computer or phone", () => {
    expect(resolveLang({ browser: ["en-US", "en", "zh-TW", "zh"] })).toBe("zh-TW");
    expect(resolveLang({ browser: ["en-US", "zh-HK", "zh-TW"] })).toBe("zh-HK");
    expect(resolveLang({ browser: ["en-US", "en", "zh-TW"], stored: "en" })).toBe("en");
    expect(resolveLang({ browser: ["en-US", undefined, "en"] })).toBe("en");
  });
  it("ignores a query or saved value that is not one of our languages", () => {
    expect(resolveLang({ query: "fr", stored: "zh-TW", browser: ["en"] })).toBe("zh-TW");
    expect(resolveLang({ query: "<x>", stored: "junk", browser: ["zh-HK"] })).toBe("zh-HK");
    expect(asLang("ZH-hk")).toBe("zh-HK");
    expect(asLang("zh")).toBeUndefined();
  });
});

describe("localeWriteBack", () => {
  it("writes a header switch to the account only when signed in", () => {
    expect(localeWriteBack("en", true)).toEqual({ method: "PATCH", path: "/account/api/me", body: { locale: "en" } });
    expect(localeWriteBack("zh-HK", true)?.body).toEqual({ locale: "zh-HK" });
    expect(localeWriteBack("en", false)).toBeNull();
  });

  it("register and forgot-password send the page locale with the request", () => {
    const scripts = import.meta.glob("../src/scripts/{register,forgot-password}.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    expect(Object.keys(scripts)).toHaveLength(2);
    for (const [file, source] of Object.entries(scripts)) expect([file, source]).toEqual([file, expect.stringContaining("locale: lang")]);
  });
});

describe("format", () => {
  it("fills {name} placeholders and leaves unknown ones", () => {
    expect(format("{a} of {b} {c}", { a: 1, b: "x" })).toBe("1 of x {c}");
    expect(format("plain")).toBe("plain");
  });
});

// Every user-visible string lives in src/i18n. A page, component, layout or script with Chinese text of its own would show
// that text in every language.
describe("source text", () => {
  const files = import.meta.glob(["../src/**/*.{ts,astro,css}", "!../src/i18n/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  it("has no Chinese outside src/i18n", () => {
    expect(Object.keys(files).length).toBeGreaterThan(20);
    expect(Object.entries(files).filter(([, text]) => /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(text)).map(([f]) => f)).toEqual([]);
  });
});

describe("translate", () => {
  it("returns the text, or the key itself when no language has it", () => {
    expect(translate("en", "signIn")).toBe("Sign in");
    expect(translate("zh-TW", "signIn")).toBe("登入");
    expect(translate("en", "noSuchKey")).toBe("noSuchKey");
  });
});

describe("errorTextFor", () => {
  it("maps 'domain.errName' to the text of errName", () => {
    expect(errorTextFor("en", "auth.errInvalidCredentials")).toBe("Wrong email or password.");
    expect(errorTextFor("zh-TW", "auth.errThrottled")).toBe(DICTS["zh-TW"].errThrottled);
  });
  it("shows the generic message for a code with no text, a non-error key, or no code", () => {
    const generic = DICTS.en.errInternal;
    expect(errorTextFor("en", "auth.errNoTextForThis")).toBe(generic);
    expect(errorTextFor("en", "auth.signIn")).toBe(generic); // a real key, but not an error key
    expect(errorTextFor("en", "noDot")).toBe(generic);
    expect(errorTextFor("en", "")).toBe(generic);
    expect(errorTextFor("en", undefined)).toBe(generic);
    expect(errorTextFor("en", "x.errtoString")).toBe(generic);
  });
});

describe("school error codes", () => {
  // Every school.err* code of the API (and the confirmation link's invalid-token code) must have its own text in every language.
  const source = Object.values(import.meta.glob("../../api/src/lib/errors.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
  const codes = [...source.matchAll(/'(school\.err\w+)'/g)].map((m) => m[1]!);
  it("finds the codes", () => expect(codes.length).toBeGreaterThanOrEqual(15));
  for (const lang of LANGS)
    it(`${lang} has a specific text for each`, () => {
      for (const code of [...codes, "auth.errTokenInvalid"]) expect([code, errorTextFor(lang, code)]).not.toEqual([code, DICTS[lang].errInternal]);
    });
});

describe("ssoErrorText", () => {
  it("looks up only a plain err… key and falls back to the generic message otherwise", () => {
    expect(ssoErrorText("en", "auth.errSchoolSsoFailed")).toBe(DICTS.en.errSchoolSsoFailed);
    expect(ssoErrorText("en", "auth.<script>")).toBe(DICTS.en.errInternal);
    expect(ssoErrorText("en", "auth.signIn")).toBe(DICTS.en.errInternal);
    expect(ssoErrorText("en", "plain")).toBe(DICTS.en.errInternal);
    expect(ssoErrorText("en", "auth." + "errA".padEnd(50, "a"))).toBe(DICTS.en.errInternal);
  });
});
