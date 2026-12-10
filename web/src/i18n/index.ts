// Pure dictionary logic: no `navigator`/`document`, so Astro pages can use it at build time and tests can run it in Node.
import { en } from "./en";
import { zhTW, type Key } from "./zh-TW";

export type Lang = "zh-TW" | "en";
export type { Key };

export const DICTS: Record<Lang, Record<Key, string>> = { "zh-TW": zhTW, en };
export const LANGS = Object.keys(DICTS) as Lang[];

/** zh-TW for any Chinese browser language, English otherwise. */
export const pickLang = (browserLanguage: string | undefined): Lang =>
  (browserLanguage || "en").toLowerCase().startsWith("zh") ? "zh-TW" : "en";

/** Text for a key; falls back to English, then to the key itself (the page never shows `undefined`). */
export const translate = (lang: Lang, key: string): string =>
  (DICTS[lang] as Record<string, string>)[key] ??
  (DICTS.en as Record<string, string>)[key] ??
  key;

/**
 * Text for an API error code ("domain.errName"). A code the page has no text for (or a key that is not an error code)
 * gives the generic message, never the raw key.
 */
export const errorTextFor = (lang: Lang, code: string | undefined): string => {
  const key = code?.split(".")[1] ?? "";
  const known =
    (DICTS[lang] as Record<string, string>)[key] ??
    (DICTS.en as Record<string, string>)[key];
  return /^err/.test(key) && known
    ? translate(lang, key)
    : translate(lang, "errInternal");
};

/** The `sso_error` query value comes from a redirect, so only a plain `err…` key of a code is looked up. */
export const ssoErrorText = (lang: Lang, param: string): string => {
  const key = param.split(".")[1] ?? "";
  return translate(lang, /^err[A-Za-z]{1,40}$/.test(key) ? key : "errInternal");
};
