// What every admin page does first: ask GET /admin/me who is here and what they may do, draw only the navigation they are
// allowed, and either open the page or say why not. The page's frame (title, filters, the shape of its list) is on screen from the start,
// inert until the answer, so nothing jumps when it comes. Returns the profile, or undefined when the page must not run (the state is
// already on screen, or the browser is on its way to the sign-in page).
import { onLangChange, t } from "../i18n/runtime";
import { busy, leaving } from "@web/lib/dom";
import { $, el } from "./dom";
import { ApiError, api, errorText, loginUrl } from "./api";
import { can, type Me } from "./perm";
import { NAV, SCHOOL_NAV } from "../nav";
import { menuSchool, pickHref, platformAllows, schoolHref, schoolItems, schoolsOf, viewOf } from "./menu";
import { loadNames, nameOfSchool } from "./schoolinfo";
import { publicConfig } from "@web/lib/api";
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
interface Drawn {
  /** Ids of the platform items. */
  platform: string[];
  school?: { id: string; name: string; items: string[] };
}
function forgetNav(): void {
  try {
    sessionStorage.removeItem(NAV_KEY);
    sessionStorage.removeItem("ua-admin-schools");
  } catch {
    /* storage blocked: the rail waits for the answer */
  }
}
{
  let known: Drawn | null = null;
  try {
    known = JSON.parse(sessionStorage.getItem(NAV_KEY) ?? "null") as Drawn | null;
  } catch {
    /* as above */
  }
  if (known && Array.isArray(known.platform)) showNav(known);
}

function showNav({ platform, school }: Drawn): void {
  for (const li of document.querySelectorAll<HTMLElement>("#sidebar li[data-item]")) li.hidden = !platform.includes(li.dataset.item!);
  for (const li of document.querySelectorAll<HTMLElement>("#sidebar li[data-school]")) {
    li.hidden = !school?.items.includes(li.dataset.school!);
    const item = SCHOOL_NAV.find((i) => i.id === li.dataset.school);
    if (school && item) li.querySelector("a")!.href = schoolHref(item, school.id);
  }
  const head = document.querySelector("#school-name");
  if (school && head) head.textContent = school.name;
  for (const group of document.querySelectorAll<HTMLElement>("#sidebar .nav-group[data-group]")) group.hidden = !group.querySelector("li:not([hidden])");
  $("#nav-loading").hidden = true;
}

/** The page being entered, the school it is about (undefined: a platform page), and the school the menu shows. */
let pageId = "";
let viewing: string | undefined;
export const viewSchool = (): string | undefined => viewing;

/** Returns the school the menu names. */
async function drawNav(me: Me): Promise<string | undefined> {
  const asked = new URLSearchParams(location.search).get("school");
  const chosen = menuSchool(me, asked);
  const mine = schoolsOf(me);
  const wanted = [...new Set([...mine, ...(viewing ? [viewing] : [])])];
  if (wanted.length) await loadNames(me.user.id, wanted);
  const drawn: Drawn = {
    platform: NAV.filter((i) => platformAllows(me, i)).map((i) => i.id),
    ...(chosen ? { school: { id: chosen, name: nameOfSchool(chosen), items: schoolItems(me, chosen).map((i) => i.id) } } : {}),
  };
  showNav(drawn);
  // Which item is this page: the school's when the page is about that school, else the platform's.
  for (const a of document.querySelectorAll<HTMLAnchorElement>("#sidebar li a[aria-current]")) a.removeAttribute("aria-current");
  const here = viewing === undefined ? `li[data-item="${pageId}"]` : viewing === chosen ? `li[data-school="${pageId}"]` : `li[data-item="schools"]`;
  document.querySelector(`#sidebar ${here} a`)?.setAttribute("aria-current", "page");
  for (const node of document.querySelectorAll("#sidebar li[hidden], #sidebar .nav-group[data-group][hidden], #nav-loading")) node.remove(); // not hidden: absent
  try {
    sessionStorage.setItem(NAV_KEY, JSON.stringify(drawn));
  } catch {
    /* as above */
  }
  if (chosen) {
    drawSchoolHead(me, chosen, mine);
    onLangChange(() => ($("#school-name").textContent = nameOfSchool(chosen)));
  }
  for (const name of document.querySelectorAll<HTMLElement>(".who-is")) {
    name.textContent = me.user.displayName || me.user.email;
    name.title = me.user.email; // the whole address, when the header cuts a long name
  }
  void drawProductLink(me);
  return chosen;
}

/** One school: its name. Several: a picker; the choice is in the address. */
function drawSchoolHead(me: Me, chosen: string, mine: string[]): void {
  if (mine.length < 2) return;
  const pick = $<HTMLSelectElement>("#school-pick");
  const draw = () => {
    pick.replaceChildren(...mine.map((id) => new Option(nameOfSchool(id), id)));
    pick.value = chosen;
  };
  draw();
  onLangChange(draw);
  pick.addEventListener("change", () => location.assign(pickHref(me, pageId, pick.value)));
  pick.hidden = false;
  $("#school-name").classList.add("sr-only");
}

/** The other console, at the address the configuration gives for that product. */
async function drawProductLink(me: Me): Promise<void> {
  if (!me.products?.includes("unicou")) return;
  try {
    const url = new URL("/admin/", (await publicConfig()).about.unicou);
    if (url.protocol !== "https:" && url.hostname !== "localhost") return;
    $<HTMLAnchorElement>("#nav-unicou").href = url.href;
    $("#nav-out").hidden = false;
  } catch {
    /* no configured address: no link */
  }
}

/** Which school the page is about, under its title; on a wide screen only when the menu beside it does not say so. */
function drawPageSchool(id: string, inMenu: boolean): void {
  const line = el("p", undefined, inMenu ? "page-school in-menu" : "page-school");
  $(".page-head h1").after(line);
  const draw = () => (line.textContent = nameOfSchool(id));
  draw();
  onLangChange(draw);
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
  for (const badge of document.querySelectorAll<HTMLElement>(".nav-pending")) {
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }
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

/** Run at the top of every page script. `page` is the page's id in the navigation (nav.ts). */
export async function enter(page: string): Promise<Me | undefined> {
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
  pageId = page;
  const url = new URL(location.href);
  const view = viewOf(profileOf, page, url.searchParams.get("school"));
  if (view.kind === "redirect") {
    location.replace(view.href);
    return undefined;
  }
  viewing = view.kind === "school" ? view.schoolId : undefined;
  // A school that was not theirs is out of the address, and so is one on a page about no school.
  if (viewing !== undefined && url.searchParams.get("school") !== viewing) {
    url.searchParams.set("school", viewing);
    history.replaceState(null, "", url);
  }
  const inMenu = (await drawNav(profileOf)) === viewing;
  void pendingBadge(profileOf);
  if (view.kind === "none") {
    state("stateNoPageTitle", "stateNoPageText", [{ key: "navDashboard", href: "/account/admin" }]);
    return undefined;
  }
  if (viewing !== undefined) drawPageSchool(viewing, inMenu);
  $("#boot-msg").remove();
  const root = $("#page");
  root.inert = false;
  root.removeAttribute("aria-busy");
  return profileOf;
}

/** `enter`, but a page that must not run simply never continues (its state is on screen): the script after it can rely on the profile. */
export async function begin(page: string): Promise<Me> {
  return (await enter(page)) ?? new Promise<Me>(() => undefined);
}
