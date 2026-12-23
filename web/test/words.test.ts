import { describe, expect, it } from "vitest";
import { accountLang } from "../src/i18n/index";
import { addWords, keysOf, wordsFile } from "../scripts/words.mjs";
import code from "../public/account/boot.js?raw";

const EN = { accountTitle: "Account", email: "Email", brand: "CycleUni", unused: "x" };
const HK = { accountTitle: "帳戶", email: "電郵", brand: "CycleUni", unused: "x" };
const PAGE = '<html data-title="accountTitle"><b data-t="accountTitle"></b><input data-tp="email" data-tl="email" data-tt="email">';

/** Loads the head of a page (boot.js, then the built texts), then finishes parsing; no script of the page itself ever runs. */
function open(stored: string) {
  const classes = new Set<string>();
  const el = (attrs: Record<string, string>) => ({ attrs, textContent: "中文", placeholder: "中文", title: "中文", getAttribute: (n: string) => attrs[n], setAttribute: (n: string, v: string) => void (attrs[n] = v) });
  const text = el({ "data-t": "accountTitle" });
  const input = el({ "data-tp": "email", "data-tl": "email", "data-tt": "email" });
  const switcher = { value: "zh-TW" };
  let ready: (() => void) | undefined;
  const document = {
    readyState: "loading",
    title: "",
    documentElement: { lang: "zh-TW", dataset: { title: "accountTitle" }, classList: { add: (c: string) => classes.add(c) } },
    addEventListener: (_: string, fn: () => void) => void (ready = fn),
    removeEventListener: () => void (ready = undefined),
    querySelector: () => switcher,
    querySelectorAll: (s: string) => [text, input].filter((e) => s.slice(1, -1) in e.attrs),
  };
  const window: { uaWords?: (texts: unknown) => void } = {};
  const page = { window, document, location: { search: "", pathname: "/account" }, localStorage: { getItem: () => stored }, navigator: { language: "zh-TW" }, setInterval: () => 0 };
  new Function(...Object.keys(page), code)(...Object.values(page));
  new Function("uaWords", wordsFile(keysOf(PAGE), { en: EN, "zh-HK": HK }))(window.uaWords);
  const head = { title: document.title, lang: document.documentElement.lang, shown: classes.has("i18n-ready") };
  document.readyState = "interactive";
  ready?.();
  return { head, text, input, switcher, shown: classes.has("i18n-ready"), waiting: !!ready };
}

describe("the first paint", () => {
  it("is in the visitor's language before the page's own script runs", () => {
    for (const [lang, dictionary] of [["en", EN], ["zh-HK", HK]] as const) {
      const page = open(lang);
      expect(page.head).toEqual({ title: `${dictionary.accountTitle} | CycleUni`, lang, shown: false });
      expect(page.text.textContent).toBe(dictionary.accountTitle);
      expect([page.input.placeholder, page.input.attrs["aria-label"], page.input.title]).toEqual([dictionary.email, dictionary.email, dictionary.email]);
      expect(page.switcher.value).toBe(lang);
      expect([page.shown, page.waiting]).toEqual([true, false]);
    }
  });
  it("leaves a zh-TW page as it is written, visible at once", () => {
    const page = open("zh-TW");
    expect(page.head).toEqual({ title: "", lang: "zh-TW", shown: true });
    expect(page.text.textContent).toBe("中文");
  });
});

describe("the built texts", () => {
  it("are only those of the static pages, and a missing one stops the build", () => {
    expect(wordsFile(keysOf(PAGE), { en: EN })).toBe('uaWords({"en":{"accountTitle":"Account","brand":"CycleUni","email":"Email"}});\n');
    expect(() => wordsFile(["nope"], { en: EN })).toThrow("no en text for nope");
  });
  it("load after boot.js and before the title", () => {
    const boot = '<script src="/account/boot.js"></script>';
    expect(addWords(`${boot}<title>x</title>`, "/w.js")).toBe(`${boot}<script src="/w.js"></script><title>x</title>`);
    expect(() => addWords(`<title>x</title>${boot}`, "/w.js")).toThrow();
  });
});

describe("the account's language", () => {
  it("is followed on a browser without a choice, except zh-TW, which may be nobody's choice", () => {
    expect(accountLang({ account: "en" })).toBe("en");
    expect(accountLang({ account: "zh-HK" })).toBe("zh-HK");
    expect(accountLang({ account: "zh-TW" })).toBeUndefined();
    expect(accountLang({ account: "xx" })).toBeUndefined();
  });
  it("does not replace a choice made here, until it changes elsewhere", () => {
    expect(accountLang({ account: "en", stored: "zh-HK" })).toBeUndefined();
    expect(accountLang({ account: "en", stored: "zh-HK", seen: "en" })).toBeUndefined();
    expect(accountLang({ account: "zh-TW", stored: "en", seen: "en" })).toBe("zh-TW");
  });
});
