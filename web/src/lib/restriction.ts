// DOM half of the restriction text (restriction-view.ts): the message area for any thrown value.
import { errorTextOf, fmtTime, t } from "../i18n/runtime";
import { ApiError } from "./api";
import { supportOf } from "./products";
import { restrictionView } from "./restriction-view";

/** Fill a `.msg` element: the kind-appropriate text for a restriction (with an appeal link, or the product's support mailbox when there is none), the code's own text otherwise. */
export function showError(box: HTMLElement, e: unknown, clientId?: string): void {
  const view = e instanceof ApiError && e.code === "auth.errAccountRestricted" ? restrictionView(e.body, t, fmtTime, supportOf(clientId)) : null;
  box.removeAttribute("data-t"); // the text is now the script's; a language change must not put the initial text back
  box.className = "msg error";
  box.replaceChildren();
  if (!view) {
    box.textContent = errorTextOf(e instanceof ApiError ? e.code : undefined);
    return;
  }
  const wrap = document.createElement("div");
  wrap.className = "msg-body";
  for (const line of view.lines) {
    const p = document.createElement("p");
    p.textContent = line;
    wrap.append(p);
  }
  if (view.appeal) {
    const p = document.createElement("p");
    const a = document.createElement("a");
    a.href = view.appeal.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = view.appeal.label;
    p.append(a);
    wrap.append(p);
  }
  if (view.contact) {
    const p = document.createElement("p");
    const a = document.createElement("a");
    a.href = `mailto:${view.contact.address}`; // the address is the path, never a query
    a.textContent = view.contact.address;
    p.append(`${view.contact.label} `, a);
    wrap.append(p);
  }
  box.append(wrap);
}
