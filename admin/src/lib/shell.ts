// What every admin page does first: ask GET /admin/me who is here and what they may do, draw only the navigation they are
// allowed, and either open the page or say why not. The page's frame (title, filters, the shape of its list) is on screen from the start,
// inert until the answer, so nothing jumps when it comes. Returns the profile, or undefined when the page must not run (the state is
// already on screen, or the browser is on its way to the sign-in page).
import { onLangChange, t } from "../i18n/runtime";
import { busy, leaving } from "@web/lib/dom";
import { $, el } from "./dom";
import { ApiError, api, errorText, loginUrl } from "./api";
import { can, type Me } from "./perm";
import { allowPasswordStepUp } from "./stepup";

function state(titleKey: string, textKey: string | undefined, actions: { key: string; href?: string; onClick?: () => void }[]): void {
  $("#boot-msg").remove();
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

/** No navigation to show: on a phone the menu still has the account link, the language and sign-out. */
function noNav(): void {
  forgetNav();
  for (const group of document.querySelectorAll("#sidebar .nav-group, #nav-loading")) group.remove();
  $("#sidebar").classList.add("bare");
}

// Sign out of this browser only (the UniAuth session); every other device stays signed in.
for (const b of document.querySelectorAll<HTMLButtonElement>("button.sign-out"))
  b.addEventListener("click", () =>
    busy(b, t("working"), async () => {
      forgetNav();
      await api("POST", "/auth/logout").catch(() => undefined);
      location.assign("/account/login");
      return leaving();
    }),
  );
// Back from the back/forward cache: the session may be over by now, so the page asks again.
addEventListener("pageshow", (ev) => {
  if (ev.persisted) location.reload();
});

let me: Promise<Me> | undefined;
/** The signed-in staff member (cached for the page; the server re-checks every route anyway). */
export const profile = (): Promise<Me> => (me ??= api<Me>("GET", "/admin/me"));

// The navigation of the page before, for this tab only: drawn at once so the rail does not blink on every page. It is what GET /admin/me
// allowed a moment ago and decides nothing: the answer for this page replaces it, and the server checks every route.
const NAV_KEY = "ua-admin-nav";
function forgetNav(): void {
  try {
    sessionStorage.removeItem(NAV_KEY);
  } catch {
    /* storage blocked: the rail waits for the answer */
  }
}
{
  let known: string[] = [];
  try {
    known = JSON.parse(sessionStorage.getItem(NAV_KEY) ?? "[]") as string[];
  } catch {
    /* as above */
  }
  if (Array.isArray(known) && known.length) showNav((perm) => known.includes(perm));
}

function showNav(allowed: (perm: string) => boolean): void {
  for (const li of document.querySelectorAll<HTMLElement>("#sidebar li[data-perm]")) li.hidden = !(li.dataset.perm === "*" || allowed(li.dataset.perm!));
  for (const group of document.querySelectorAll<HTMLElement>("#sidebar .nav-group")) group.hidden = !group.querySelector("li:not([hidden])");
  $("#nav-loading").hidden = true;
}

function drawNav(profileOf: Me): void {
  showNav((perm) => can(profileOf, perm));
  for (const node of document.querySelectorAll("#sidebar li[hidden], #sidebar .nav-group[hidden], #nav-loading")) node.remove(); // not hidden: absent
  try {
    sessionStorage.setItem(NAV_KEY, JSON.stringify(Object.keys(profileOf.permissions)));
  } catch {
    /* as above */
  }
  for (const name of document.querySelectorAll<HTMLElement>(".who-is")) {
    name.textContent = profileOf.user.displayName || profileOf.user.email;
    name.title = profileOf.user.email; // the whole address, when the header cuts a long name
  }
}

// On a phone the navigation is a panel under the header, and what the header has no room for (language, account, sign-out) is at its end.
{
  const menu = $<HTMLButtonElement>("#menu");
  const sidebar = $("#sidebar");
  const lang = $(".lang");
  const narrow = matchMedia("(max-width: 800px)");
  const toggle = (open: boolean) => {
    sidebar.classList.toggle("open", open);
    if (open) sidebar.scrollTop = 0;
    menu.setAttribute("aria-expanded", String(open));
    $("#main").inert = open; // the panel covers it
  };
  const place = () => {
    toggle(false);
    if (narrow.matches) $("#nav-foot").prepend(lang);
    else $(".who").append(lang);
  };
  menu.addEventListener("click", () => toggle(!sidebar.classList.contains("open")));
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || !sidebar.classList.contains("open")) return;
    toggle(false);
    menu.focus();
  });
  narrow.addEventListener("change", place);
  place();
}

/** The number beside "student IDs" in the navigation (none at 0). */
export function pendingInNav(count: number): void {
  const badge = document.querySelector<HTMLElement>("#nav-pending");
  if (!badge) return;
  badge.textContent = String(count);
  badge.hidden = count === 0;
}

async function pendingBadge(profileOf: Me): Promise<void> {
  if (!can(profileOf, "student_id.review")) return;
  try {
    const { pendingCount } = await api<{ pendingCount: number }>("GET", "/admin/student-id-requests?limit=1");
    pendingInNav(pendingCount);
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
    noNav();
    if (e instanceof ApiError && e.code === "auth.errSecondFactorRequired") {
      state("stateSecondFactorTitle", "stateSecondFactorText", [{ key: "stateSignInAgain", href: loginUrl() }]);
    } else if (e instanceof ApiError && e.status === 403) {
      state("stateNoAccessTitle", "stateNoAccessText", [{ key: "navAccount", href: "/account" }]);
    } else {
      me = undefined;
      state("stateLoadFailedTitle", undefined, [{ key: "retry", onClick: () => location.reload() }]);
      $("#state").prepend(el("p", errorText(e), "msg error"));
    }
    return undefined;
  }
  allowPasswordStepUp(profileOf.passwordStepUp === true, profileOf.user.id);
  drawNav(profileOf);
  void pendingBadge(profileOf);
  if (perm && !can(profileOf, perm)) {
    state("stateNoPageTitle", "stateNoPageText", [{ key: "navDashboard", href: "/account/admin" }]);
    return undefined;
  }
  $("#boot-msg").remove();
  const page = $("#page");
  page.inert = false;
  page.removeAttribute("aria-busy");
  return profileOf;
}

/** `enter`, but a page that must not run simply never continues (its state is on screen): the script after it can rely on the profile. */
export async function begin(perm: string | null): Promise<Me> {
  return (await enter(perm)) ?? new Promise<Me>(() => undefined);
}
