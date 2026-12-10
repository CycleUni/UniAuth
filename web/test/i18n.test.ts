import { describe, expect, it } from "vitest";
import { DICTS, LANGS, errorTextFor, pickLang, ssoErrorText, translate } from "../src/i18n";

describe("dictionaries", () => {
  it("has zh-TW and en", () => {
    expect([...LANGS].sort()).toEqual(["en", "zh-TW"]);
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

  it("has a generic error text, which the fallbacks depend on", () => {
    for (const lang of LANGS) expect(DICTS[lang].errInternal).toBeTruthy();
  });
});

describe("pickLang", () => {
  it("uses zh-TW for any Chinese browser language and English otherwise", () => {
    expect(pickLang("zh-TW")).toBe("zh-TW");
    expect(pickLang("zh-Hans-CN")).toBe("zh-TW");
    expect(pickLang("ZH")).toBe("zh-TW");
    expect(pickLang("en-US")).toBe("en");
    expect(pickLang("ja")).toBe("en");
    expect(pickLang(undefined)).toBe("en");
    expect(pickLang("")).toBe("en");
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

describe("ssoErrorText", () => {
  it("looks up only a plain err… key and falls back to the generic message otherwise", () => {
    expect(ssoErrorText("en", "auth.errSchoolSsoFailed")).toBe(DICTS.en.errSchoolSsoFailed);
    expect(ssoErrorText("en", "auth.<script>")).toBe(DICTS.en.errInternal);
    expect(ssoErrorText("en", "auth.signIn")).toBe(DICTS.en.errInternal);
    expect(ssoErrorText("en", "plain")).toBe(DICTS.en.errInternal);
    expect(ssoErrorText("en", "auth." + "errA".padEnd(50, "a"))).toBe(DICTS.en.errInternal);
  });
});
