// What every admin page does first: ask GET /admin/me who is here and what they may do, draw only the navigation they are
// allowed, and either show the page or say why not. Returns the profile, or undefined when the page must not run (the state is
// already on screen, or the browser is on its way to the sign-in page).
import { onLangChange, t } from "../i18n/runtime";
import { busy } from "@web/lib/dom";
import { $, el, show } from "./dom";
import { ApiError, api, errorText } from "./api";
import { can, type Me } from "./perm";

const loginUrl = (): string => `/account/login?return=${encodeURIComponent(location.pathname)}`;

function state(titleKey: string, textKey: string | undefined, actions: { key: string; href?: string; onClick?: () => void }[]): void {
  $("#boot-msg").hidden = true;
  $("#page").hidden = true;
  const box = $("#state");
  const draw = () => {
    box.replaceChildren(el("h2", t(titleKey)));
    if (textKey) box.append(el("p", t(textKey)));
    const row = el("div", undefined, "actions");
    for (const a of actions) {
      const b = a.href ? el("a", t(a.key), "button secondary") : el("button", t(a.key), "secondary");
      if (a.href) (b as HTMLAnchorElement).href = a.href;
      else b.addEventListener("click", a.onClick!);
      row.append(b);
    }
    if (actions.length) box.append(row);
  };
  draw();
  box.hidden = false;
  onLangChange(draw);
}

// Sign out of this browser only (the UniAuth session); every other device stays signed in.
for (const b of document.querySelectorAll<HTMLButtonElement>("button.sign-out"))
  b.addEventListener("click", () =>
    busy(b, t("working"), async () => {
      await api("POST", "/auth/logout").catch(() => undefined);
      location.assign("/account/login");
    }),
  );

let me: Promise<Me> | undefined;
/** The signed-in staff member (cached for the page; the server re-checks every route anyway). */
export const profile = (): Promise<Me> => (me ??= api<Me>("GET", "/admin/me"));

function drawNav(profileOf: Me): void {
  for (const li of document.querySelectorAll<HTMLElement>("#sidebar li[data-perm]")) {
    const perm = li.dataset.perm!;
    if (perm !== "*" && !can(profileOf, perm)) li.remove(); // not hidden by a class: absent
  }
  for (const group of document.querySelectorAll<HTMLElement>("#sidebar .nav-group")) {
    if (group.querySelector("li")) group.hidden = false;
    else group.remove();
  }
  $("#sidebar").hidden = false;
  $("#who-name").textContent = profileOf.user.displayName || profileOf.user.email;
  $("#who-name").title = profileOf.user.email; // the whole address, when the header cuts a long name
  const menu = $<HTMLButtonElement>("#menu");
  menu.addEventListener("click", () => {
    const open = $("#sidebar").classList.toggle("open");
    menu.setAttribute("aria-expanded", String(open));
  });
}

async function pendingBadge(profileOf: Me): Promise<void> {
  if (!can(profileOf, "student_id.review")) return;
  try {
    const { pendingCount } = await api<{ pendingCount: number }>("GET", "/admin/student-id-requests?limit=1");
    const badge = document.querySelector<HTMLElement>("#nav-pending");
    if (!badge) return;
    badge.textContent = String(pendingCount);
    badge.hidden = pendingCount === 0;
  } catch {
    /* the badge is a hint; the page itself reports a failure */
  }
}

/** Run at the top of every page script. `perm` is the permission the page needs (null: any staff member). */
export async function enter(perm: string | null): Promise<Me | undefined> {
  let profileOf: Me;
  try {
    profileOf = await profile();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return void location.assign(loginUrl());
    if (e instanceof ApiError && e.code === "auth.errSecondFactorRequired") {
      state("stateSecondFactorTitle", "stateSecondFactorText", [{ key: "stateSignInPasskey", href: loginUrl() }]);
    } else if (e instanceof ApiError && e.status === 403) {
      state("stateNoAccessTitle", "stateNoAccessText", [{ key: "navAccount", href: "/account" }]);
    } else {
      me = undefined;
      state("stateLoadFailedTitle", undefined, [{ key: "retry", onClick: () => location.reload() }]);
      $("#state").prepend(el("p", errorText(e), "msg error"));
    }
    return undefined;
  }
  drawNav(profileOf);
  void pendingBadge(profileOf);
  if (perm && !can(profileOf, perm)) {
    state("stateNoPageTitle", "stateNoPageText", [{ key: "navDashboard", href: "/account/admin" }]);
    return undefined;
  }
  $("#boot-msg").hidden = true;
  $("#page").hidden = false;
  return profileOf;
}

/** Banner for the result of an action, in the page's own message line (#msg). */
export function say(text: string, kind: "ok" | "error" | "info" = "ok"): void {
  show($("#msg"), text, kind);
}


/** `enter`, but a page that must not run simply never continues (its state is on screen): the script after it can rely on the profile. */
export async function begin(perm: string | null): Promise<Me> {
  return (await enter(perm)) ?? new Promise<Me>(() => undefined);
}
