// Browser side: picks the language (?lang=, the saved choice, the browser), translates the `data-t` / `data-tp` / `data-tl` / `data-tt`
// elements and the document title once, and wires the header language switcher.
// Importing this module is what applies the translation, so it must be the first import of a page script.
import { ACCOUNT_LANG_KEY, LANG_STORAGE_KEY, accountLang, asLang, errorTextFor, localeWriteBack, resolveLang, ssoErrorText, translate, type Lang } from "./index";
import { formatTime } from "./format";

const saved = (key = LANG_STORAGE_KEY): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage blocked: the choice just does not persist
  }
};
const save = (key: string, value: Lang): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not persisted */
  }
};
const queryLang = (): string | null => new URLSearchParams(location.search).get("lang");

/** The languages for web pages, then the one of the browser's own menus (what Intl formats in by default). */
const browserLangs = (): string[] => [...(navigator.languages ?? [navigator.language]), Intl.DateTimeFormat().resolvedOptions().locale];

export let lang: Lang = resolveLang({ query: queryLang(), stored: saved(), browser: browserLangs() });
export const t = (key: string, vars?: Record<string, string | number>): string => translate(lang, key, vars);
export const errorTextOf = (code: string | undefined): string => errorTextFor(lang, code);
export const ssoError = (param: string): string => ssoErrorText(lang, param);
/** Date and time to the minute in the active language ("2026年12月15日 下午3:04"); a missing time reads "never". */
export const fmtTime = (ms?: number | null): string => (ms ? formatTime(lang, ms) : t("never"));

function apply(): void {
  const root = document.documentElement;
  root.lang = lang;
  if (root.dataset.title) document.title = `${t(root.dataset.title)} | ${t("brand")}`;
  for (const el of document.querySelectorAll<HTMLElement>("[data-t]")) el.textContent = t(el.dataset.t!);
  for (const el of document.querySelectorAll<HTMLInputElement>("[data-tp]")) el.placeholder = t(el.dataset.tp!);
  for (const el of document.querySelectorAll<HTMLElement>("[data-tl]")) el.setAttribute("aria-label", t(el.dataset.tl!));
  for (const el of document.querySelectorAll<HTMLElement>("[data-tt]")) el.title = t(el.dataset.tt!);
  const switcher = document.querySelector<HTMLSelectElement>("#lang-switch");
  if (switcher) switcher.value = lang;
  root.classList.add("i18n-ready", "live"); // live: the page's own script runs (the loading line and boot.js go by it)
  for (const fn of applied) fn();
}

const applied: (() => unknown)[] = [];
/** Runs after every language application (shared page furniture such as the footer links). */
export const afterApply = (fn: () => unknown): void => void applied.push(fn);

const listeners: (() => unknown)[] = [];
/** A page that can redraw its own dynamic text registers here; without one, a language change reloads the page. */
export const onLangChange = (fn: () => unknown): void => void listeners.push(fn);

/**
 * A signed-in switch also writes the account locale (PATCH /me), so mail does not stay in the old language while the page
 * moved. The signed-in note is lib/session.ts's localStorage key, read directly here because that module imports this one.
 * keepalive lets the request finish across the reload a switch usually causes; a failure leaves localStorage as the record
 * and the next switch (or the profile form) writes it again. Signed out, nothing is sent.
 */
function writeBack(chosen: Lang): void {
  let signedIn = false;
  try {
    signedIn = localStorage.getItem("ua-signed-in") === "1";
  } catch {
    signedIn = false;
  }
  const req = localeWriteBack(chosen, signedIn);
  if (!req) return;
  void fetch(req.path, {
    method: req.method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req.body),
    keepalive: true,
  })
    .then((r) => r.ok && save(ACCOUNT_LANG_KEY, chosen))
    .catch(() => undefined);
}

/** Switch language and remember the choice. */
export function setLang(next: string, persist = true): void {
  const chosen = asLang(next);
  if (!chosen) return;
  if (persist) writeBack(chosen);
  if (persist) save(LANG_STORAGE_KEY, chosen);
  // An explicit ?lang= would win over the new choice on reload, so it goes.
  const url = new URL(location.href);
  if (persist && url.searchParams.has("lang")) {
    url.searchParams.delete("lang");
    history.replaceState(null, "", url);
  }
  change(chosen);
}

/** The account's language has arrived: keep it for the next visits, whose first paint then has it, and use it now. An explicit ?lang= keeps this view. */
export function followAccount(locale: string): void {
  const account = asLang(locale);
  if (!account) return;
  const next = accountLang({ account, seen: saved(ACCOUNT_LANG_KEY), stored: saved() });
  save(ACCOUNT_LANG_KEY, account);
  if (!next) return;
  save(LANG_STORAGE_KEY, next);
  if (!asLang(queryLang())) change(next);
}

function change(chosen: Lang): void {
  if (chosen === lang) return;
  lang = chosen;
  if (!listeners.length) return location.reload();
  apply();
  for (const fn of listeners) fn();
}

apply();
document.querySelector<HTMLSelectElement>("#lang-switch")?.addEventListener("change", (ev) => setLang((ev.target as HTMLSelectElement).value));
