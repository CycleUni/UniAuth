// Browser side: picks the language from the browser and translates the `data-t` / `data-tp` elements of the page once.
// Importing this module is what applies the translation, so it must be the first import of a page script.
import { errorTextFor, pickLang, ssoErrorText, translate, type Lang } from "./index";

export const lang: Lang = pickLang(navigator.language);
export const t = (key: string): string => translate(lang, key);
export const errorTextOf = (code: string | undefined): string => errorTextFor(lang, code);
export const ssoError = (param: string): string => ssoErrorText(lang, param);

document.documentElement.lang = lang;
for (const el of document.querySelectorAll<HTMLElement>("[data-t]")) el.textContent = t(el.dataset.t!);
for (const el of document.querySelectorAll<HTMLInputElement>("[data-tp]")) el.placeholder = t(el.dataset.tp!);
