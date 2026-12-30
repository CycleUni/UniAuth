// Pure dictionary logic: no `navigator`/`document`, so Astro pages can use it at build time and tests can run it in Node.
import { en } from "./en";
import { zhHK } from "./zh-HK";
import { zhTW, type Key } from "./zh-TW";

export type Lang = "zh-TW" | "zh-HK" | "en";
export type { Key };

export const DICTS: Record<Lang, Record<Key, string>> = { "zh-TW": zhTW, "zh-HK": zhHK, en };
/**
 * The separate admin project adds its own texts to these dictionaries (admin/src/i18n); a key that already exists here is a
 * mistake (two texts for one key), so it throws instead of overriding.
 */
export function extendDictionaries(extra: Record<Lang, Record<string, string>>): void {
  for (const lang of Object.keys(extra) as Lang[])
    for (const [key, text] of Object.entries(extra[lang])) {
      if (key in DICTS[lang]) throw new Error(`i18n key ${key} exists in both the web and the admin dictionaries`);
      (DICTS[lang] as Record<string, string>)[key] = text;
    }
}
export const LANGS = Object.keys(DICTS) as Lang[];
/** localStorage key of the language the person chose. */
export const LANG_STORAGE_KEY = "uc_lang";
/** localStorage key of the account's language as this browser last saw it. */
export const ACCOUNT_LANG_KEY = "ua-account-lang";

/** zh-HK for Hong Kong and Macau Chinese, zh-TW for any other Chinese, English otherwise. */
export const pickLang = (browserLanguage: string | undefined): Lang => {
  const tag = (browserLanguage || "en").toLowerCase();
  if (/^zh(-hant)?-(hk|mo)(-|$)/.test(tag)) return "zh-HK";
  return tag.startsWith("zh") ? "zh-TW" : "en";
};

/** A language tag of ours, whatever its case ("zh-hk"); anything else is not a choice. */
export const asLang = (value: string | null | undefined): Lang | undefined =>
  LANGS.find((l) => l.toLowerCase() === value?.toLowerCase());

/**
 * Writing a header language switch back to the account, so mail follows the page instead of a stale stored locale. Only a
 * signed-in browser writes (the local signed-in note in lib/session.ts says so); signed out, the choice stays in
 * localStorage and is sent with sign-up instead.
 */
export const localeWriteBack = (lang: Lang, signedIn: boolean): { method: "PATCH"; path: string; body: { locale: Lang } } | null =>
  signedIn ? { method: "PATCH", path: "/account/api/me", body: { locale: lang } } : null;

/**
 * The account's language, when this browser should follow it: it changed since this browser last saw it (set in a product or on another
 * device), or nothing was chosen here yet. zh-TW is also what an account nobody chose a language for holds, so on first sight it does not
 * replace the browser's own language.
 */
export const accountLang = (input: { account?: string | null; seen?: string | null; stored?: string | null }): Lang | undefined => {
  const account = asLang(input.account);
  const seen = asLang(input.seen);
  if (seen) return account === seen ? undefined : account;
  return asLang(input.stored) || account === "zh-TW" ? undefined : account;
};

/**
 * The language of a page view: ?lang= first, then the saved choice, then the browser's languages (`navigator.languages` and the
 * language of its own menus). The first Chinese one among them wins, wherever it stands: Chrome on a Chinese computer or phone
 * often puts English first, or lists only English.
 */
export const resolveLang = (input: { query?: string | null; stored?: string | null; browser?: readonly (string | undefined)[] }): Lang =>
  asLang(input.query) ?? asLang(input.stored) ?? pickLang(input.browser?.find((tag) => pickLang(tag) !== "en"));

/** Replace `{name}` placeholders. */
export const format = (text: string, vars?: Record<string, string | number>): string =>
  vars ? text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : text;

/** Text for a key; falls back to English, then to the key itself (the page never shows `undefined`). */
export const translate = (lang: Lang, key: string, vars?: Record<string, string | number>): string =>
  format(
    (DICTS[lang] as Record<string, string>)[key] ?? (DICTS.en as Record<string, string>)[key] ?? key,
    vars,
  );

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
