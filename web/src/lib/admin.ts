// Shared by the administration pages: who may see them, and small builders for their lists.
import { t } from "../i18n/runtime";
import { show } from "./dom";
import { ApiError, errorText } from "./api";
import { goto } from "./session";

/**
 * A page-load failure: signed out goes to the sign-in page and back; not an administrator says so and hides the page's content.
 * Anything else is the error text. Returns nothing; the caller stops either way.
 */
export function loadFailed(e: unknown, msg: HTMLElement, content: HTMLElement, path: string): void {
  if (e instanceof ApiError && e.status === 401) return goto(`/account/login?return=${encodeURIComponent(path)}`);
  const forbidden = e instanceof ApiError && e.status === 403;
  content.hidden = forbidden;
  show(msg, forbidden ? t("adminNeeded") : errorText(e), "error");
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

export function button(label: string, onClick: () => unknown, cls = "secondary small"): HTMLButtonElement {
  const b = el("button", label, cls);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

export function badge(text: string, kind?: "ok" | "bad"): HTMLSpanElement {
  return el("span", text, kind ? `badge ${kind}` : "badge");
}

/** The person as the list shows them: name and email, whichever exist. */
export const who = (u: { displayName?: string | null; email?: string | null }): string => [u.displayName, u.email].filter(Boolean).join(", ");

/** A "who | what" fact row of a definition list. */
export function fact(dl: HTMLElement, label: string, ...values: (string | Node)[]): void {
  const dd = el("dd");
  dd.append(...values);
  const row = el("div");
  row.append(el("dt", label), dd);
  dl.append(row);
}
