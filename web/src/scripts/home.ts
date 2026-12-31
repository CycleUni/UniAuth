import { errorTextOf, fmtTime, followAccount, lang, onLangChange, setLang, t } from "../i18n/runtime";
import { formatAgo, formatDay, joinClauses } from "../i18n/format";
import { $, busy, leaving as stuck, releaseBusy, show } from "../lib/dom";
import { confirmDialog } from "../lib/confirm";
import { ApiError, api, setSessionEndHandler, upload } from "../lib/api";
import { mergeFailureKey, mergeRefusalKey, offerStands } from "../lib/merge-view";
import { showError } from "../lib/restriction";
import { goto, setSignedInHint } from "../lib/session";
import { createCredential, isCancelled, passkeysSupported } from "../lib/passkey";
import { productMark } from "../lib/products";
import { drawAvatar } from "../lib/avatar";
import { canRemoveMethod } from "../lib/methods";
import { cleanUsername, composeName } from "../lib/names";
import { endEdit, fadeIn, settle, startEdit, syncList, visible, type Item } from "../lib/lists";
import { readShape, writeShape } from "../lib/shape";
import { validateForm } from "../lib/validate";
import { maskEmail, schoolName, type SchoolNames } from "../lib/school-view";
import { JOB_KEY, type SchoolJob } from "../lib/school-invite";
import { findable, findSchool, schoolAnswer, type SsoSchool } from "../lib/school-detect";
import { listSchoolWays } from "../lib/school-mode";

const PROVIDERS: Record<string, string> = { google: "Google", apple: "Apple" };

/** The choice of who sees the picture that is being saved (null: none), so that the data loaded meanwhile does not put the old one back. */
let wantedVisibility: string | null = null;

interface Me {
  displayName: string;
  givenName?: string | null;
  familyName?: string | null;
  locale: string;
  username?: string | null;
  email: string;
  emailVerified: boolean;
  /** The person's own view of it, whoever else may see it. */
  picture: string | null;
  avatarVisibility: string;
  passkeyRequired: boolean;
  hasPassword: boolean;
  /** `schoolPassword`: a school account whose password this site can check. */
  identities: { provider: string; schoolId?: string; email?: string | null; schoolPassword?: boolean }[];
}

// Shape: api/src/services/passkeys.ts (listPasskeys).
interface Passkey {
  id: string;
  name: string;
  createdAt?: number;
  lastUsedAt?: number | null;
  provider: string | null;
  iconLight: string | null;
  iconDark: string | null;
}

// Shape: api/src/services/school-verification.ts (getSchoolView).
type RequestStatus = "pending" | "approved" | "rejected" | "cancelled";
interface SchoolView {
  declared: { regionCode: string; schoolId: string }[];
  verifications: { regionCode: string; schoolId: string; method: "email" | "google" | "staff" | "student_id"; eduEmail: string | null; verifiedAt: number; expiresAt: number | null; active: boolean; live: boolean }[];
  studentIdRequests: { regionCode: string; schoolId: string; status: RequestStatus; rejectReason: string; createdAt: number }[];
  schools: Record<string, SchoolNames>;
}
const METHOD_KEY = { email: "methodEmail", google: "methodGoogle", staff: "methodStaff", student_id: "methodStudentId" } as const;
const REQUEST_KEY = { pending: "statusPending", approved: "statusApproved", rejected: "statusRejected", cancelled: "statusCancelled" } as const;

const msg = $("#msg");
const shell = $("#shell");
/** What the server last said; undefined until the first answer. */
let data: Overview | undefined;
let me: Me;
/** Recent times read "3 hours ago", older ones are a date; a missing one goes through fmtTime. */
const ago = (ms?: number | null): string => (ms ? formatAgo(lang, ms) : fmtTime(ms));
const day = (ms?: number | null): string => (ms ? formatDay(lang, ms) : fmtTime(ms));

/**
 * A result, in the line beside what was pressed (or in the page's own `msg`). One that needs nothing more from the person leaves by
 * itself; an error stays until the next try, and so does one that says what to do next (`stay`).
 */
const leaving = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function put(line: HTMLElement, text: string, kind: "info" | "ok" | "loading" = "info", stay = kind === "loading"): void {
  clearTimeout(leaving.get(line));
  show(line, text, kind);
  if (text && !stay) leaving.set(line, setTimeout(() => settle(shell, () => put(line, "")), 6000));
}
function putError(line: HTMLElement, e: unknown): void {
  clearTimeout(leaving.get(line));
  showError(line, e);
}
/** The line of the group an element stands in; the page's own when a redraw has taken the element away meanwhile. */
const lineOf = (el: Element): HTMLElement => el.closest("[data-acts]")?.querySelector<HTMLElement>("[data-state]") ?? msg;

/** `detail`: the quiet lines under the title; an empty one is left out. */
function row(title: string, detail: string | string[], ...buttons: HTMLElement[]): HTMLElement {
  const r = document.createElement("div");
  r.className = "row";
  const text = document.createElement("div");
  text.textContent = title;
  for (const d of [detail].flat().filter(Boolean)) {
    const small = document.createElement("small");
    small.textContent = d;
    text.append(small);
  }
  r.append(text, ...buttons);
  return r;
}
function emptyNote(text: string): HTMLElement {
  const p = document.createElement("p");
  p.className = "muted empty";
  p.textContent = text;
  return p;
}
/** A row button. `aria` names the act and its object for screen readers ("Remove passkey iPhone"), where the visible label is short. */
function button(label: string, onClick: (b: HTMLButtonElement) => unknown, cls = "secondary small", aria?: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = cls;
  b.type = "button";
  b.textContent = label;
  if (aria) b.setAttribute("aria-label", aria);
  b.addEventListener("click", () => onClick(b));
  return b;
}
/** Show the items of a list, or one plain line when there are none. */
const drawList = (list: string, items: Item[], none: string): void => syncList($(list), items.length || !none ? items : [{ key: "none", state: none, draw: () => emptyNote(none) }]);
/** Ask first, in the page's own dialog, for an act that cannot be taken back with one press. */
const sure = (title: string, text: string, ok: string): Promise<boolean> => confirmDialog({ title, text, ok, cancel: t("cancel") });

/** This page with the section that is open. */
const here = (query = ""): string => `/account${query}${location.hash}`;
let reauthReturn = here; // where to go on after signing in again
/**
 * Ask for the password again and retry once when the server says the sign-in is not recent enough. False when nothing was done yet
 * because the page is leaving for the sign-in page (no password to ask for).
 */
async function withReauth(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "auth.errRecentSignInRequired") throw e;
    // Without a password here, a school account checked by password confirms with that one, in the same field.
    if (!me.hasPassword && !me.identities.some((i) => i.schoolPassword)) {
      goto(`/account/login?reauth=1&return=${encodeURIComponent(reauthReturn())}`);
      return false;
    }
    const dlg = $<HTMLDialogElement>("#reauth");
    $<HTMLInputElement>("#reauth-password").value = "";
    dlg.returnValue = ""; // Esc keeps the last value, which may be an earlier "ok"
    dlg.showModal();
    const choice = await new Promise<string>((resolve) => dlg.addEventListener("close", () => resolve(dlg.returnValue), { once: true }));
    if (choice !== "ok") throw e;
    try {
      await api("POST", "/me/reauth", {
        type: "password",
        password: $<HTMLInputElement>("#reauth-password").value,
      });
    } catch (e) {
      // A staff member's password is not enough here: the sign-in page asks for what is.
      if (!(e instanceof ApiError) || e.code !== "auth.errSecondFactorRequired") throw e;
      goto(`/account/login?reauth=1&return=${encodeURIComponent(reauthReturn())}`);
      return false;
    }
    await fn();
    return true;
  }
}
/** Leave for the sign-in page; what this browser remembered about the signed-in person goes. */
function leave(path = "/account/login"): void {
  setSignedInHint(false);
  writeShape(null);
  goto(path);
}
/** After `leave` the page only waits to be replaced: nothing that would follow the action may run. */
const gone = (): Promise<never> => new Promise(() => undefined);
const toSignIn = () => leave(`/account/login?return=${encodeURIComponent(here())}`);
// The page outlived its session: sign in again and come back here, instead of an error no retry can fix (api() does not settle then).
setSessionEndHandler(toSignIn);
/**
 * A busy button is disabled and so loses the focus, and the row it stood in may be gone. Give the focus back: to the button, else to its
 * row as it is now, the row that took its place, or the heading of the section. Only when the focus is nowhere, never away from a field.
 */
function keepFocus(trigger: HTMLElement): () => void {
  const row = trigger.closest<HTMLElement>("[data-key]");
  const list = row?.parentElement;
  const index = row && list ? [...list.children].indexOf(row) : -1;
  const fold = trigger.closest("details");
  const heading = trigger.closest(".block")?.querySelector("h2");
  return () => {
    if (document.activeElement && document.activeElement !== document.body) return;
    const rows = [...(list?.children ?? [])] as HTMLElement[];
    const near = rows.find((r) => r.dataset.key === row?.dataset.key) ?? rows[index] ?? rows[index - 1];
    const target = [trigger, fold?.querySelector("summary"), near?.querySelector("button"), heading].find((el) => el?.isConnected && visible(el));
    if (target === heading) heading?.setAttribute("tabindex", "-1");
    target?.focus({ preventScroll: true });
  };
}
/**
 * Run an account change started from `from`: a button is busy meanwhile (no second submit), anything else has "Working…" in its line.
 * Then the data is loaded again and the result shows in the line of the group. True when the change was made.
 */
async function act(from: HTMLElement, fn: () => Promise<unknown>, ok: () => string = () => t("done"), stay = false): Promise<boolean> {
  const line = lineOf(from);
  const say = (text: string, kind?: "loading") => settle(shell, () => put(line, text, kind));
  const run = async () => {
    try {
      if (!(await withReauth(fn))) return say(""), false;
    } catch (e) {
      if (isCancelled(e)) say(t("passkeyCancelled"));
      else {
        settle(shell, () => putError(line, e));
        line.scrollIntoView({ block: "nearest" }); // under a long list it may be out of sight, and nothing else tells of the failure
      }
      return false;
    }
    await load(() => put(line, ok(), "ok", stay));
    return true;
  };
  if (!(from instanceof HTMLButtonElement)) {
    say(t("working"), "loading");
    return run();
  }
  if (from.disabled) return false;
  say("");
  const refocus = keepFocus(from);
  const made = (await busy(from, t("working"), run)) ?? false;
  refocus();
  return made;
}
/** The pressed button of a form, or its first one (Enter in a field). */
const submitter = (ev: Event): HTMLButtonElement => ((ev as SubmitEvent).submitter as HTMLButtonElement | null) ?? $("button", ev.target as HTMLElement);

async function signOutHere(from: HTMLElement): Promise<void> {
  try {
    await api("POST", "/auth/logout");
  } catch (e) {
    // Stay and say so: leaving for the sign-in page with the session still valid only bounces straight back here
    // (the sign-in page sends a signed-in visitor on to the account page), which reads as sign-out doing nothing.
    settle(shell, () => putError(lineOf(from), e));
    lineOf(from).scrollIntoView({ block: "nearest" });
    return;
  }
  leave();
  await gone();
}

function line(label: string, ...parts: (string | Node)[]): HTMLElement {
  const d = document.createElement("div");
  d.className = "school-line";
  const k = document.createElement("span");
  k.className = "k";
  k.textContent = label;
  const v = document.createElement("span");
  v.append(...parts);
  d.append(k, v);
  return d;
}
function stateBadge(text: string, kind?: "ok" | "bad"): HTMLElement {
  const b = document.createElement("span");
  b.className = kind ? `badge ${kind}` : "badge";
  b.textContent = text;
  return b;
}

/**
 * The school section: per region the declared school, the verification (method, dates, state) and the newest student-ID request, then
 * the ways to verify one. A school account needs none: the school already says who the person is.
 */
function drawSchools(view: SchoolView | null): void {
  $("#school-verify").hidden = !view || me.identities.some((i) => i.provider === "sso");
  // One waiting already: the server takes no second.
  $("#student-id-fold").hidden = !!view?.studentIdRequests.some((r) => r.status === "pending");
  if (!view) return drawList("#school-list", [], t("schoolLoadFailed"));
  const regions = [...new Set([...view.declared, ...view.verifications, ...view.studentIdRequests].map((x) => x.regionCode))].sort();
  drawList(
    "#school-list",
    regions.map((region) => {
      const declared = view.declared.find((d) => d.regionCode === region);
      const ver = view.verifications.find((v) => v.regionCode === region);
      const req = view.studentIdRequests.find((r) => r.regionCode === region);
      return { key: region, state: [declared, ver, req, view.schools, lang], draw: () => schoolCard(view, region, declared, ver, req) };
    }),
    t("schoolEmpty"),
  );
}
function schoolCard(
  view: SchoolView,
  region: string,
  declared: SchoolView["declared"][number] | undefined,
  ver: SchoolView["verifications"][number] | undefined,
  req: SchoolView["studentIdRequests"][number] | undefined,
): HTMLElement {
  const nameOf = (id: string) => schoolName(view.schools[id], lang, t("schoolUnknown"));
  const main = (declared ?? ver ?? req!).schoolId;
  /** The title names the school; a line names it again only when it is about another one. */
  const other = (id: string) => (id === main ? "" : nameOf(id));
  const card = document.createElement("div");
  card.className = "school-card";
  const head = document.createElement("div");
  head.className = "school-head";
  const title = document.createElement("strong");
  title.textContent = nameOf(main);
  const where = document.createElement("span");
  where.className = "muted";
  where.textContent = region;
  head.append(title, where);
  card.append(head);
  if (declared && [ver, req].some((x) => x && x.schoolId !== main)) card.append(line(t("schoolDeclared"), nameOf(main)));
  if (ver) {
    const expired = ver.active && !ver.live;
    const state = !ver.active ? t("stateRevoked") : expired ? t("stateExpired") : t("stateActive");
    const detail = [other(ver.schoolId), t("schoolVerifiedVia", { method: t(METHOD_KEY[ver.method]), time: day(ver.verifiedAt) }), ver.expiresAt ? t("schoolExpiresAt", { time: day(ver.expiresAt) }) : t("schoolNoExpiry")];
    const campus = maskEmail(ver.eduEmail);
    if (campus) detail.push(t("schoolCampusEmail", { email: campus }));
    card.append(line(t("schoolVerification"), stateBadge(state, ver.live ? "ok" : "bad"), joinClauses(lang, detail)));
  } else card.append(line(t("schoolVerification"), t("schoolNotVerified")));
  if (req) {
    const text = [other(req.schoolId), t("schoolIdRequestAt", { status: t(REQUEST_KEY[req.status]), time: day(req.createdAt) })];
    if (req.status === "rejected" && req.rejectReason) text.push(t("schoolIdRejected", { reason: req.rejectReason }));
    const badge = stateBadge(t(REQUEST_KEY[req.status]), req.status === "approved" ? "ok" : req.status === "rejected" ? "bad" : undefined);
    const withdraw = req.status === "pending" ? [withdrawButton(region, nameOf(req.schoolId))] : [];
    card.append(line(t("schoolIdRequest"), badge, joinClauses(lang, text), ...withdraw));
  }
  return card;
}

type Overview = {
  me: Me;
  school: SchoolView | null;
  passkeys: Passkey[];
  sessions: { id: string; label?: string; lastSeenAt?: number; current?: boolean }[];
  products: { name: string }[];
};

const SVG = "http://www.w3.org/2000/svg";
/** The icon of what holds the passkey (served by us, one per color scheme), or a plain key when there is none or it does not load. */
function passkeyIcon(k: Passkey): Element {
  const key = document.createElementNS(SVG, "svg");
  key.setAttribute("class", "passkey-icon");
  key.setAttribute("viewBox", "0 0 24 24");
  key.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(SVG, "path");
  shape.setAttribute("d", "M13 15.5a5.5 5.5 0 1 1-11 0a5.5 5.5 0 0 1 11 0ZM21 2l-9.6 9.6M15.5 7.5l3 3");
  key.append(shape);
  const src = k.iconLight ?? k.iconDark;
  if (!src) return key;
  const picture = document.createElement("picture");
  if (k.iconDark) {
    const dark = document.createElement("source");
    dark.media = "(prefers-color-scheme: dark)";
    dark.srcset = k.iconDark;
    picture.append(dark);
  }
  const img = document.createElement("img");
  img.className = "passkey-icon";
  img.alt = "";
  img.addEventListener("error", () => picture.replaceWith(key));
  picture.append(img); // inside the picture before it has a src, so only the icon of the active scheme is fetched
  img.src = src;
  return picture;
}

const passkeyLines = (k: Passkey, removable: boolean): string[] => [
  k.provider && k.provider !== k.name ? k.provider : "",
  k.lastUsedAt ? t("passkeyMeta", { created: day(k.createdAt), used: ago(k.lastUsedAt) }) : t("passkeyMetaUnused", { created: day(k.createdAt) }),
  removable ? "" : t("onlyMethod"),
];
let editors = 0;
function passkeyRow(k: Passkey, removable: boolean): HTMLElement {
  const rename = button(t("rename"), () => startEdit(r, renameForm(k)), "secondary small", t("renamePasskey", { name: k.name }));
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(rename);
  if (removable)
    actions.append(
      button(
        t("remove"),
        async (b) => {
          if (await sure(t("removePasskeyTitle", { name: k.name }), t("removePasskeyText"), t("remove")))
            await act(b, () => api("DELETE", `/me/passkeys/${encodeURIComponent(k.id)}`));
        },
        "secondary small",
        t("removePasskey", { name: k.name }),
      ),
    );
  const r = row(k.name, passkeyLines(k, removable), actions);
  r.classList.add("passkey");
  r.prepend(passkeyIcon(k));
  return r;
}
/** The row's place while its name is edited. Enter saves, Escape cancels; a name that could not be saved stays in the field. */
function renameForm(k: Passkey): HTMLFormElement {
  const id = `passkey-name-${++editors}`;
  const form = document.createElement("form");
  form.className = "row rename";
  form.noValidate = true;
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = t((label.dataset.t = "passkeyName")); // data-t: a language change reaches an open form too
  const input = document.createElement("input");
  input.id = id;
  input.type = "text";
  input.required = true;
  input.maxLength = 60;
  input.autocomplete = "off";
  input.value = k.name;
  input.setAttribute("aria-describedby", `${id}-err`);
  const error = document.createElement("p");
  error.className = "field-error";
  error.id = `${id}-err`;
  error.setAttribute("role", "alert");
  error.hidden = true;
  field.append(label, input, error);
  const save = document.createElement("button");
  save.className = "small";
  save.textContent = t((save.dataset.t = "save"));
  const cancel = () => {
    if (save.disabled) return; // already on its way
    endEdit(form).querySelector("button")?.focus(); // Rename, the first button of the row
  };
  const actions = document.createElement("div");
  actions.className = "actions";
  const back = button(t("cancel"), cancel);
  back.dataset.t = "cancel";
  actions.append(save, back);
  form.append(field, actions);
  form.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.isComposing) return; // Escape also closes an input method's list
    ev.preventDefault();
    cancel();
  });
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!validateForm(form)) return;
    const name = input.value.trim();
    if (name === k.name) return cancel();
    const saved = await act(
      save,
      async () => {
        await api("PATCH", `/me/passkeys/${encodeURIComponent(k.id)}`, { name });
        k.name = name;
        endEdit(form);
      },
      () => t("passkeyRenamed"),
    );
    if (!saved) input.focus();
  });
  queueMicrotask(() => input.select());
  return form;
}

/** The two-step switch shows what the server last said. Without a passkey there is nothing to confirm with. */
function drawTwoStep(hasPasskey: boolean): void {
  const input = $<HTMLInputElement>("#required");
  input.checked = me.passkeyRequired;
  input.disabled = !hasPasskey;
  $("#required-hint").hidden = hasPasskey;
  input.setAttribute("aria-describedby", hasPasskey ? "required-text" : "required-text required-hint"); // a hidden hint would still be read out
}

/** A form field takes the server's value unless the person has changed it and not saved yet: saving one form keeps what is typed in another. */
const kept = new Map<string, string>();
function fill(id: string, value: string): void {
  const input = $<HTMLInputElement | HTMLSelectElement>(id);
  if (!kept.has(id) || input.value === kept.get(id)) input.value = value;
  kept.set(id, value);
}
/** What is in these fields is saved now: the next `fill` may replace it (the server trims). */
function saved(...ids: string[]): void {
  for (const id of ids) kept.set(id, $<HTMLInputElement>(id).value);
}

const googleLink = $<HTMLButtonElement>("#google-link");
const googleOn = typeof __PUBLIC_CONFIG__ === "undefined" || !__PUBLIC_CONFIG__ || __PUBLIC_CONFIG__.google_client_ids.length > 0;
/** The way to link Google, while none is linked. */
const drawGoogle = (): void => void $("#google-link-wrap").classList.toggle("hidden", !googleOn || me.identities.some((i) => i.provider === "google"));
/** Off to Google and back to this page (api/src/routes/oauthRedirect.ts), which then links what came back: `linkReturned`. */
googleLink.addEventListener("click", () =>
  busy(googleLink, t("working"), () => {
    goto(`/account/api/auth/google/start?link&lang=${encodeURIComponent(lang)}`);
    return stuck();
  }),
);
// Back with the browser's button, from its cache: the button works again.
addEventListener("pageshow", (ev) => {
  if (!ev.persisted) return;
  releaseBusy();
  reauthReturn = here;
});

/** Schools whose sign-in is on; undefined until asked. A list that does not come offers no link and breaks nothing. */
let ssoSchools: SsoSchool[] | undefined;
/** Some school checks passwords: an address no school's page is found for may link by its password, right here. */
let passwordSchools = false;
const schoolLink = $<HTMLButtonElement>("#school-link");
const schoolPassword = $<HTMLInputElement>("#school-password");
const schoolAddress = $<HTMLInputElement>("#school-address");
/** The school the account's own address is at: no address to type then. */
const ownSchool = (): SsoSchool | undefined => findSchool(me.email, ssoSchools ?? []);
/** The way to link a school account, while none is linked and some address can find a school. */
function drawSchoolLink(): void {
  const all = ssoSchools;
  if (!all || !data) return;
  const redirects = all.some((s) => findable(s, all));
  const offer = (redirects || passwordSchools) && !me.identities.some((i) => i.provider === "sso");
  $("#school-link-wrap").classList.toggle("hidden", !offer);
  const own = ownSchool();
  schoolAddress.closest(".field")!.classList.toggle("hidden", !!own);
  drawSchoolPassword();
  if (own) {
    delete schoolLink.dataset.t;
    schoolLink.textContent = t("linkSchoolNamed", { school: schoolName(own, lang, own.name) });
  } else schoolLink.textContent = t((schoolLink.dataset.t = "linkSchoolGo"));
}
/**
 * The password field: for a whole address no school's page is found for (and from the start where no school has a page). Away, it
 * asks for nothing (lib/validate.ts).
 */
function drawSchoolPassword(): void {
  const typed = schoolAddress.value.trim();
  const wanted = passwordSchools && !ownSchool() && !findSchool(typed, ssoSchools ?? []) && (!(ssoSchools ?? []).some((s) => findable(s, ssoSchools!)) || /@[^@]+\.[^@]+$/.test(typed));
  const field = schoolPassword.closest<HTMLElement>(".field")!;
  if (!wanted && field.contains(document.activeElement)) return;
  field.toggleAttribute("data-away", !wanted);
}
schoolAddress.addEventListener("input", drawSchoolPassword);
/** Link by the school's password, without leaving the page. */
async function linkByPassword(address: string): Promise<void> {
  const password = schoolPassword.value;
  if (await act(schoolLink, () => linking(() => api("POST", "/me/identities/sso", { address, password })), () => t("schoolLinked"))) schoolPassword.value = "";
}
/** The school to go on with after "confirm it's you" took the person away to the sign-in page. */
const PENDING_SCHOOL = "ua-link-school";
/** Off to the school's page; its answer comes back to this page: `linkReturned`. */
async function linkSchool(school: string, hint?: string): Promise<void> {
  reauthReturn = () => {
    sessionStorage.setItem(PENDING_SCHOOL, school); // not in the address: nobody else's link can start this
    return here("?link=sso%3Aagain");
  };
  await act(schoolLink, async () => {
    const { location: there } = await api<{ location: string }>("POST", "/me/identities/sso", { school, hint });
    location.assign(there);
    await stuck();
  });
  reauthReturn = here;
}
$("#school-link-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  let school = ownSchool();
  let hint = me.email;
  if (!school) {
    if (!validateForm($("#school-link-form"))) return;
    hint = schoolAddress.value.trim();
    school = findSchool(hint, ssoSchools ?? []);
  }
  if (school) void linkSchool(school.id, hint);
  else if (passwordSchools && schoolPassword.value) void linkByPassword(hint);
  else settle(shell, () => putError(lineOf(schoolLink), new ApiError(400, { error: { code: "auth.errSchoolSsoUnavailable" } })));
});
const linkAnswer = new URLSearchParams(location.search).get("link");
if (linkAnswer) {
  history.replaceState(null, "", location.pathname + location.hash); // reloading must not do it again
  location.replace("#methods"); // the answer shows where the linking began
}
/** What Google or the school answered, once the page stands. */
async function linkReturned(): Promise<void> {
  if (!linkAnswer || !data) return;
  const school = schoolAnswer(linkAnswer);
  if (school !== undefined) return schoolReturned(school);
  if (linkAnswer === "ready") {
    reauthReturn = () => here("?link=ready"); // Google's answer is kept for some minutes, so signing in again first does not lose it
    await act(googleLink, () => linking(() => api("POST", "/me/identities/google/redirected")));
    reauthReturn = here;
  } else {
    const line = lineOf(googleLink);
    if (linkAnswer === "cancelled") put(line, t("passkeyCancelled"));
    else show(line, errorTextOf(linkAnswer), "error");
  }
  lineOf(googleLink).scrollIntoView({ block: "center" });
}

async function schoolReturned(answer: string): Promise<void> {
  const line = lineOf(schoolLink);
  if (answer === "again") {
    const school = sessionStorage.getItem(PENDING_SCHOOL);
    sessionStorage.removeItem(PENDING_SCHOOL);
    if (school) await linkSchool(school);
  } else if (answer === "linked") put(line, t("schoolLinked"), "ok");
  else if (answer === "merge") {
    offerMerge();
    show(line, t("errIdentityTaken"), "error");
  } else if (answer === "auth.errPasskeyNeeded") show(line, t("errMergePasskey"), "error");
  else if (answer === "cancelled") put(line, t("passkeyCancelled"));
  else show(line, errorTextOf(answer), "error");
  line.scrollIntoView({ block: "center" });
}

/** Everything the server's answer decides, in the language of the page. Safe to call again: what did not change stays as it is. */
function draw({ passkeys, sessions, school, products }: Overview): void {
  fill("#given", me.givenName ?? "");
  fill("#family", me.familyName ?? "");
  fill("#locale", lang);
  fill("#username", me.username ?? "");
  $("#email").textContent = $("#email-now").textContent = me.email;
  const verified = $("#verified");
  verified.textContent = me.emailVerified ? t("emailVerified") : t("emailUnverified");
  verified.classList.toggle("ok", me.emailVerified);
  $("#who-name").textContent = me.displayName;
  $("#header-name").textContent = me.displayName;
  $("#header-name").title = me.email;
  $("#account-menu").hidden = false;
  drawAvatar($("#avatar"), me.displayName, me.picture);
  $("#picture-setting").hidden = !me.picture;
  $<HTMLSelectElement>("#avatar-visibility").value = wantedVisibility ?? me.avatarVisibility;

  // A way in can be removed while another remains; the only one says why it cannot.
  const removable = canRemoveMethod({ identities: me.identities, hasPassword: me.hasPassword, passkeys });
  const onlyNote = removable ? "" : t("onlyMethod");
  $("#password-now").textContent = me.hasPassword ? onlyNote || t("isSet") : t("notSet");
  const change = $("#password-act");
  change.textContent = t((change.dataset.t = me.hasPassword ? "change" : "setPassword"));
  $("#current-wrap").classList.toggle("hidden", !me.hasPassword);
  $<HTMLInputElement>("#current").required = me.hasPassword;
  $("#drop-password-wrap").classList.toggle("hidden", !me.hasPassword || !removable);

  drawList(
    "#method-list",
    me.identities.map((i) => {
      // A school sign-in shows the school's name (never its internal id); the generic word when the name is not known here.
      const known = i.provider === "sso" && i.schoolId ? (school?.schools[i.schoolId] ?? ssoSchools?.find((s) => s.id === i.schoolId)) : undefined;
      const name = i.provider === "sso" ? (known ? schoolName(known, lang, t("ssoAccount")) : t("ssoAccount")) : (PROVIDERS[i.provider] ?? i.provider);
      const remove = () =>
        button(
          t("remove"),
          async (b) => {
            if (await sure(t("removeMethodTitle", { name }), t("removeMethodText", { name }), t("remove"))) await act(b, () => api("DELETE", `/me/identities/${i.provider}`));
          },
          "secondary small",
          t("removeMethod", { name }),
        );
      return { key: `${i.provider}:${i.schoolId ?? ""}:${i.email ?? ""}`, state: [name, removable, lang], draw: () => row(name, [i.email ?? "", onlyNote], ...(removable ? [remove()] : [])) };
    }),
    "", // the password row above stands for "none"
  );
  drawList(
    "#passkey-list",
    passkeys.map((k) => ({ key: k.id, state: [k.name, passkeyLines(k, removable), k.iconLight, k.iconDark, lang], draw: () => passkeyRow(k, removable) })),
    t("passkeyEmpty"),
  );
  drawTwoStep(passkeys.length > 0);

  drawList(
    "#device-list",
    sessions.map((s) => {
      const name = s.label || t("unknownDevice");
      const detail = joinClauses(lang, [s.current ? t("thisDevice") : "", s.lastSeenAt ? t("lastActive", { time: ago(s.lastSeenAt) }) : ""]);
      // Signing a session out is what removing it means, so the button says so. This device: a plain sign-out, no question.
      const out = async (b: HTMLButtonElement) => {
        if (s.current) await busy(b, t("working"), () => signOutHere(b));
        else if (await sure(t("signOutDeviceTitle", { name }), t("signOutDeviceText"), t("signOut"))) await act(b, () => api("DELETE", `/me/sessions/${s.id}`));
      };
      return { key: s.id, state: [name, detail, lang], draw: () => row(name, detail, button(t("signOut"), out, "secondary small", t("signOutDevice", { name: s.current ? t("thisDevice") : name }))) };
    }),
    "",
  );
  drawSchools(school);
  drawList(
    "#product-list",
    products.map((p) => ({
      key: p.name,
      state: p.name,
      draw: () => {
        const r = row(p.name, "");
        const mark = productMark(p.name);
        if (mark) r.firstElementChild?.prepend(mark);
        return r;
      },
    })),
    t("productsEmpty"),
  );
  drawGoogle();
  drawSchoolLink();
}

// ---------- Loading: placeholders in the shape of the page, then the data in their place ----------

/** The lists, with the rows to expect in each when this browser has not shown the page before. */
const LISTS: Record<string, number> = { "method-list": 1, "passkey-list": 1, "device-list": 2, "school-list": 1, "product-list": 1 };
/** Values whose height depends on how they wrap. */
const VALUES = ["who-name", "address", "email-now", "password-now"];
/** Parts that not every account has. */
const PARTS = ["account-menu", "picture-setting", "google-link-wrap", "school-link-wrap", "required-hint"];
const byId = (id: string) => $(`#${id}`);
const isShown = (el: HTMLElement) => !el.hidden && !el.classList.contains("hidden");

function placeholder(list: string, height?: number): HTMLElement {
  const r = row("", "");
  r.classList.add("placeholder");
  r.setAttribute("aria-hidden", "true");
  if (list === "passkey-list") {
    const icon = document.createElement("span");
    icon.className = "passkey-icon bar";
    r.classList.add("passkey");
    r.prepend(icon);
  }
  const text = r.querySelector("div")!;
  const title = document.createElement("span");
  title.className = "bar";
  const small = document.createElement("small");
  const detail = document.createElement("span");
  detail.className = "bar";
  small.append(detail);
  text.append(title);
  if (list !== "product-list") text.append(small);
  if (height) r.style.height = `${height}px`;
  return r;
}
function drawPlaceholders(): void {
  const shape = readShape();
  const sized = shape?.width === innerWidth; // another width wraps differently: only the number of rows holds then
  for (const [id, usual] of Object.entries(LISTS)) {
    const rows = shape?.rows[id] ?? Array<number>(usual).fill(0);
    byId(id).replaceChildren(...rows.map((h) => placeholder(id, sized ? h : 0)));
  }
  for (const id of VALUES) byId(id).style.minHeight = sized ? `${shape.rows[id]?.[0] ?? 0}px` : "";
  for (const id of PARTS)
    if (shape?.parts.includes(id)) {
      byId(id).hidden = false;
      byId(id).classList.remove("hidden");
    }
}
/** Keep the shape for the next visit. A section that is out of sight has no sizes: what was known of it stays. */
function remember(): void {
  const before = readShape();
  const height = (el: Element) => Math.round(el.getBoundingClientRect().height * 100) / 100;
  const rows: Record<string, number[]> = before?.width === innerWidth ? before.rows : {};
  const inSight = (id: string) => visible(byId(id).closest(".block")!);
  for (const id of Object.keys(LISTS)) if (inSight(id)) rows[id] = [...byId(id).children].map(height);
  for (const id of VALUES) if (inSight(id)) rows[id] = [height(byId(id))];
  writeShape({ width: innerWidth, rows, parts: PARTS.filter((id) => isShown(byId(id))) });
}

const loadBox = $("#shell-loading");
const loadMsg = $("#load-msg");
const retry = $<HTMLButtonElement>("#load-retry");
const blocks = [...document.querySelectorAll<HTMLElement>(".block")];

/** The page (its placeholders, or the data); the "Loading…" line is then for screen readers only. */
function reveal(): void {
  shell.hidden = false;
  loadBox.classList.add("sr-only");
}
/** The first answer: the placeholders give their place to the data. */
function arrive(answer: Overview): void {
  for (const id of VALUES) byId(id).style.minHeight = "";
  shell.classList.remove("filling");
  shell.removeAttribute("aria-busy");
  for (const b of blocks) b.inert = false;
  reveal();
  draw(answer);
  fadeIn(shell.querySelectorAll("#who-name, #avatar, #address, .list, .schools, summary small, .field input, .field select"));
  retry.hidden = true;
  show(loadMsg, t("loaded"));
  setTimeout(() => loadBox.remove(), 3000); // heard by then
}
/** Nothing to show yet: the reason and a way to try again, instead of a page of empty forms. */
function failed(e: unknown): void {
  shell.hidden = true;
  loadBox.classList.remove("sr-only");
  showError(loadMsg, e);
  retry.hidden = false;
}
/** The change was made but the newest data did not come: what stands on the page may be old. */
function stale(): void {
  clearTimeout(leaving.get(msg));
  show(msg, t("refreshFailed"), "error");
  const again = button(t("tryAgain"), async (b) => {
    await busy(b, t("loading"), () => load());
    focusPage();
  });
  msg.append(again);
}
/** For a button that is gone once it has worked. */
const focusPage = (): void => {
  if (!document.activeElement || document.activeElement === document.body) $("#main").focus({ preventScroll: true });
};

let asked = 0;
/** One request for everything the page shows, which is also the sign-in check. `result` shows together with the new data. */
async function load(result?: () => void): Promise<void> {
  const mine = ++asked;
  const before = lang;
  let answer: Overview;
  try {
    answer = await api<Overview>("GET", "/me/overview");
  } catch (e) {
    // Only "not signed in" leads to the sign-in page; any other failure is shown here (a redirect would loop for someone who is signed in).
    if (e instanceof ApiError && e.status === 401) {
      toSignIn();
      return gone();
    }
    if (!data) return failed(e);
    return settle(shell, () => {
      result?.();
      stale();
    });
  }
  if (mine !== asked) return result?.(); // a later request has the newer answer
  const first = !data;
  if (first && lang === before) followAccount(answer.me.locale); // not over a switch made while this was on its way
  data = answer;
  me = answer.me;
  setSignedInHint(true);
  if (first) arrive(answer);
  else
    settle(shell, () => {
      result?.();
      if (msg.classList.contains("error")) put(msg, "");
      draw(answer);
    });
  remember();
}
retry.addEventListener("click", async () => {
  show(loadMsg, t("loading"), "loading");
  retry.hidden = true;
  reveal();
  await load();
  if (data) focusPage();
  else retry.focus();
});

const profileForm = $<HTMLFormElement>("#profile-form");
profileForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm(profileForm)) return;
  const chosen = $<HTMLSelectElement>("#locale").value;
  void act(submitter(ev), async () => {
    const given = $<HTMLInputElement>("#given").value;
    const family = $<HTMLInputElement>("#family").value;
    await api("PATCH", "/me", {
      // The shown name is made from the two; with both empty the current one stays.
      ...(given.trim() || family.trim() ? { displayName: composeName(given, family) } : {}),
      givenName: given.trim() || null,
      familyName: family.trim() || null,
      locale: chosen,
    });
    setLang(chosen); // the pages follow the saved choice at once
    saved("#given", "#family", "#locale");
  });
});
$("#username-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void act(submitter(ev), async () => {
    await api("PUT", "/me/username", { username: cleanUsername($<HTMLInputElement>("#username").value) || null });
    saved("#username");
  });
});
// The "@" in front of the field is not part of the name: one that is typed, dropped or pasted goes away. A paste is cleaned before the
// length limit applies, or "@" and 20 characters would lose the last one.
$<HTMLInputElement>("#username").addEventListener("input", (ev) => {
  const input = ev.target as HTMLInputElement;
  if (!(ev as InputEvent).isComposing && /^\s*[@\uff20]/.test(input.value)) input.value = cleanUsername(input.value);
});
$<HTMLInputElement>("#username").addEventListener("paste", (ev) => {
  const text = ev.clipboardData?.getData("text/plain") ?? "";
  if (!/^\s*[@\uff20]/.test(text)) return;
  ev.preventDefault();
  const input = ev.target as HTMLInputElement;
  const from = input.selectionStart ?? input.value.length;
  const to = input.selectionEnd ?? from;
  const room = input.maxLength - (input.value.length - (to - from));
  input.setRangeText(cleanUsername(text).slice(0, room), from, to, "end");
});
/** A form behind a row has done its work: empty it and close the row. */
function fold(form: HTMLFormElement): void {
  form.reset();
  form.closest("details")!.open = false;
}
const emailForm = $<HTMLFormElement>("#email-form");
emailForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm(emailForm)) return;
  const email = $<HTMLInputElement>("#new-email").value.trim();
  void act(
    submitter(ev),
    async () => {
      await api("POST", "/me/email", { email });
      fold(emailForm);
    },
    () => t("emailChangeSent", { email }),
    true,
  );
});
const passwordForm = $<HTMLFormElement>("#password-form");
passwordForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm(passwordForm)) return;
  void act(submitter(ev), async () => {
    await api("PUT", "/me/password", {
      password: $<HTMLInputElement>("#newpw").value,
      ...(me.hasPassword ? { current_password: $<HTMLInputElement>("#current").value } : {}),
    });
    fold(passwordForm);
  });
});
$("#drop-password").addEventListener("click", async (ev) => {
  const pressed = ev.currentTarget as HTMLButtonElement; // null once the handler has waited
  if (!validateForm($("#current-wrap"))) return;
  if (!(await sure(t("removePasswordTitle"), t("removePasswordText"), t("removePassword")))) return;
  await act(pressed, async () => {
    await api("DELETE", "/me/password", { current_password: $<HTMLInputElement>("#current").value });
    fold(passwordForm);
  });
});
$("#add-passkey").classList.toggle("hidden", !passkeysSupported());
$("#add-passkey").addEventListener("click", (ev) =>
  act(ev.currentTarget as HTMLButtonElement, async () => {
    const { challengeId, options } = await api("POST", "/me/passkeys/register/options", {});
    const response = await createCredential(options);
    await api("POST", "/me/passkeys/register/verify", {
      challenge_id: challengeId,
      response,
      name: undefined,
    });
  }),
);
/**
 * A switch that applies at once. It goes back at once and moves only when the server has agreed, so a cancelled question, a cancelled
 * re-authentication, a failure or leaving for the sign-in page all end with the true state showing.
 */
function onSwitch(id: string, stands: () => boolean, change: (input: HTMLInputElement, on: boolean) => Promise<unknown>): void {
  let switching = false;
  $(id).addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement;
    const on = input.checked;
    input.checked = stands();
    if (switching) return;
    switching = true;
    input.setAttribute("aria-busy", "true"); // not disabled: that would drop the keyboard focus
    try {
      await change(input, on);
    } finally {
      switching = false;
      input.removeAttribute("aria-busy");
    }
  });
}
onSwitch(
  "#required",
  () => me.passkeyRequired,
  async (input, required) => {
    if (!required && !(await sure(t("twoStepOffTitle"), t("twoStepOffText"), t("twoStepOffOk")))) return;
    await act(
      input,
      async () => {
        await api("PUT", "/me/passkey-required", { required });
        me.passkeyRequired = input.checked = required;
      },
      () => (required ? t("twoStepOn") : t("twoStepOff")),
    );
  },
);
// Applies at once like the switch, but keeps the choice on screen meanwhile: arrow keys step through a closed list, and one that jumped back
// under them could not be stepped through. What was chosen while a change was being saved is saved next; a failure shows the true state.
$("#avatar-visibility").addEventListener("change", async (ev) => {
  const input = ev.currentTarget as HTMLSelectElement;
  const saving = wantedVisibility !== null;
  wantedVisibility = input.value;
  if (saving) return;
  input.setAttribute("aria-busy", "true");
  try {
    let made = true;
    while (made && wantedVisibility !== me.avatarVisibility) {
      const avatarVisibility = wantedVisibility;
      made = await act(
        input,
        async () => {
          await api("PATCH", "/me", { avatarVisibility });
          me.avatarVisibility = avatarVisibility;
        },
        () => t("avatarVisibilitySaved"),
      );
    }
  } finally {
    wantedVisibility = null;
    input.value = me.avatarVisibility;
    input.removeAttribute("aria-busy");
  }
});
$("#logout-all").addEventListener("click", async (ev) => {
  const pressed = ev.currentTarget as HTMLButtonElement;
  if (!(await sure(t("signOutAllTitle"), t("signOutAllText"), t("signOutAll")))) return;
  await act(pressed, async () => {
    await api("POST", "/auth/logout-all");
    leave();
    await gone();
  });
});
$("#sign-out").addEventListener("click", (ev) => {
  const pressed = ev.currentTarget as HTMLButtonElement;
  void busy(pressed, t("working"), () => signOutHere(pressed));
});
$("#delete").addEventListener("click", async (ev) => {
  const pressed = ev.currentTarget as HTMLButtonElement;
  const ok = await confirmDialog({
    title: t("deleteTitle"),
    text: `${t("deleteNote")} ${t("deleteConfirm")}`,
    ok: t("deleteAccount"),
    cancel: t("cancel"),
    phrase: { label: t("deleteTypeLabel"), accepted: [me.email, t("deleteWord")] },
  });
  if (!ok) return;
  await act(pressed, async () => {
    await api("DELETE", "/me");
    leave();
    await gone();
  });
});

// ── verifying a school here (docs/06-school-verification.md) ──

const mailForm = $<HTMLFormElement>("#school-mail-form");
mailForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm(mailForm)) return;
  const address = $<HTMLInputElement>("#campus").value.trim();
  let sent = false;
  void act(
    submitter(ev),
    async () => {
      sent = (await api<{ status: string }>("POST", "/me/school/email", { address, locale: lang })).status === "sent";
      fold(mailForm);
    },
    () => (sent ? t("schoolMailSent", { email: address }) : t("schoolVerified")),
    true,
  );
});

interface ListedSchool extends SchoolNames {
  id: string;
  regionCode: string;
}
/** Every active school, asked for when the student-ID form is first opened. */
let listed: ListedSchool[] | undefined;
const schoolSelect = $<HTMLSelectElement>("#student-school");
function drawSchoolOptions(): void {
  const chosen = schoolSelect.value;
  schoolSelect.replaceChildren(schoolSelect.options[0]!);
  for (const region of [...new Set((listed ?? []).map((s) => s.regionCode))].sort()) {
    const group = document.createElement("optgroup");
    group.label = region;
    for (const s of listed!.filter((x) => x.regionCode === region)) group.append(new Option(schoolName(s, lang, s.name), s.id));
    schoolSelect.append(group);
  }
  schoolSelect.value = chosen;
}
$<HTMLDetailsElement>("#student-id-fold").addEventListener("toggle", async (ev) => {
  if (!(ev.target as HTMLDetailsElement).open || listed) return;
  try {
    listed = (await api<{ schools: ListedSchool[] }>("GET", "/schools")).schools;
    drawSchoolOptions();
  } catch (e) {
    putError(lineOf(schoolSelect), e); // opening the row again asks again
  }
});
onLangChange(drawSchoolOptions);

const studentForm = $<HTMLFormElement>("#student-id-form");
studentForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm(studentForm)) return;
  const file = $<HTMLInputElement>("#student-photo").files![0]!;
  const number = $<HTMLInputElement>("#student-number").value.trim();
  void act(
    submitter(ev),
    async () => {
      // What the server would refuse, said before the picture travels (and a number that fits no header never leaves).
      const refuse = (code: string) => new ApiError(400, { error: { code } });
      if (!/^[A-Za-z0-9-]{4,20}$/.test(number)) throw refuse("school.errInvalidStudentNumber");
      if (!$<HTMLInputElement>("#student-photo").accept.split(",").includes(file.type)) throw refuse("school.errImageType");
      if (file.size > 5 * 1024 * 1024) throw refuse("school.errImageTooLarge");
      await upload("/me/school/student-id", file, { "X-School-Id": schoolSelect.value, "X-Student-Number": number });
      fold(studentForm);
    },
    () => t("studentIdSent"),
    true,
  );
});

/** Takes a waiting request back; the server deletes the photo. */
function withdrawButton(region: string, school: string): HTMLButtonElement {
  return button(
    t("withdraw"),
    async (b) => {
      if (await sure(t("withdrawTitle"), t("withdrawText"), t("withdraw")))
        await act(b, () => api("DELETE", `/me/school/student-id/${encodeURIComponent(region)}`), () => t("withdrawn"));
    },
    "secondary small",
    `${t("withdraw")} ${school}`,
  );
}

// ── merging two accounts (docs/02-rpc-api.md §5): offered when a link finds the sign-in on another account ──

/** A request that waits for a product, kept for this tab so a reload goes on watching it. */
const MERGE_PENDING = "ua-merge";
const mergeBox = $("#merge");
/** From the server's refusal; undefined: the school's redirect answer left it in a cookie. */
let mergeToken: string | undefined;
function offerMerge(token?: string): void {
  mergeToken = token;
  mergeBox.classList.remove("hidden");
}
function closeMerge(): void {
  mergeBox.classList.add("hidden");
  mergeToken = undefined;
}
const refusal = (status: number, key: string): ApiError => new ApiError(status, { error: { code: `merge.${key}` } });
/** A refusal of the merge in its own words; anything else as it is. */
function mergeError(e: unknown): unknown {
  const key = e instanceof ApiError ? mergeRefusalKey(e.code, e.body.fields) : undefined;
  return key ? refusal((e as ApiError).status, key) : e;
}
/** Run a link: a sign-in that is another account's brings the offer, and says why when there is none. */
async function linking<T>(link: () => Promise<T>): Promise<T> {
  closeMerge();
  try {
    return await link();
  } catch (e) {
    if (e instanceof ApiError && e.code === "auth.errIdentityTaken" && typeof e.body.mergeToken === "string") offerMerge(e.body.mergeToken);
    if (e instanceof ApiError && e.code === "auth.errPasskeyNeeded") throw mergeError(e);
    throw e;
  }
}
async function watchMerge(id: string): Promise<void> {
  sessionStorage.setItem(MERGE_PENDING, id);
  const line = lineOf(mergeBox);
  for (;;) {
    settle(shell, () => put(line, t("mergeWorking"), "loading"));
    await new Promise((resolve) => setTimeout(resolve, 4000));
    let answer: { status: string; reason: string };
    try {
      answer = await api("GET", `/me/merge/${encodeURIComponent(id)}`);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 404) continue; // the network, or too many reads: ask again
      answer = { status: "gone", reason: "" };
    }
    if (answer.status === "pending") continue;
    sessionStorage.removeItem(MERGE_PENDING);
    if (answer.status === "done") await load(() => put(line, t("mergeDone"), "ok"));
    else if (answer.status === "failed") settle(shell, () => putError(line, refusal(409, mergeFailureKey(answer.reason))));
    else put(line, "");
    return;
  }
}
$("#merge-skip").addEventListener("click", () => {
  closeMerge();
  put(lineOf(mergeBox), "");
});
$("#merge-go").addEventListener("click", async (ev) => {
  const pressed = ev.currentTarget as HTMLButtonElement;
  if (!(await sure(t("mergeTitle"), t("mergeText", { email: me.email }), t("mergeGo")))) return;
  let answer: { requestId: string; status: "pending" | "done" } | undefined;
  // Signing in again keeps the school's token (a cookie), so the offer comes back with the page.
  if (!mergeToken) reauthReturn = () => here("?link=sso%3Amerge");
  await act(
    pressed,
    async () => {
      try {
        answer = await api("POST", "/me/merge", mergeToken ? { merge_token: mergeToken } : {});
      } catch (e) {
        if (e instanceof ApiError && !offerStands(e.code)) closeMerge();
        throw mergeError(e);
      }
      closeMerge();
    },
    () => (answer?.status === "done" ? t("mergeDone") : ""),
  );
  reauthReturn = here;
  if (answer?.status === "pending") void watchMerge(answer.requestId);
});

// ── school roles: a section only people who have one see ──

// Shape: api/src/services/school-staff.ts (listOwnSchoolRoles).
interface SchoolRole {
  id: string;
  role: SchoolJob;
  school: SchoolNames;
}
let schoolRoles: SchoolRole[] = [];
function drawRoles(): void {
  const has = schoolRoles.length > 0;
  $("#roles-link").hidden = !has;
  $("#roles").hidden = !has;
  if (!has && location.hash === "#roles") location.replace("#profile");
  $("#role-list").replaceChildren(
    ...schoolRoles.map((r) => {
      const vars = { school: schoolName(r.school, lang, r.school.name), job: t(JOB_KEY[r.role]) };
      const give = button(t("giveUp"), async (b) => {
        if (!(await sure(t("giveUp"), t("giveUpConfirm", vars), t("giveUp")))) return;
        if (await act(b, () => api("DELETE", `/me/school-roles/${encodeURIComponent(r.id)}`), () => t("gaveUp"))) {
          await loadRoles();
          if (!schoolRoles.length) put(msg, t("gaveUp"), "ok"); // the section, and the line in it, are gone
        }
      }, "danger small", t("giveUpOf", vars));
      const line = row(vars.school, vars.job, give);
      line.dataset.key = r.id;
      return line;
    }),
  );
}
/** A request of its own, not waited for: the rest of the page does not need it. A failure leaves the section as it was. */
async function loadRoles(): Promise<void> {
  try {
    schoolRoles = (await api<{ roles: SchoolRole[] }>("GET", "/me/school-roles")).roles;
  } catch {
    return;
  }
  drawRoles();
  markSection();
}

// One section shows at a time, chosen by the address (account.css), so Back, a reload and a link all lead to it.
const links = [...document.querySelectorAll<HTMLAnchorElement>(".side a")];
function markSection(): void {
  const current = links.find((a) => a.hash === location.hash) ?? links[0]!;
  for (const a of links) a === current ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  const nav = current.parentElement!; // on a phone the links are a row that can be wider than the screen
  nav.scrollLeft = current.offsetLeft - (nav.clientWidth - current.offsetWidth) / 2;
}
markSection();
addEventListener("hashchange", () => {
  markSection();
  if (data) remember(); // the sizes of the section that was out of sight until now
});
// The header repeats the name only while the one at the top of the page is out of sight (behind the header counts as that).
const headerName = $("#header-name");
headerName.classList.add("repeats");
new IntersectionObserver(([e]) => headerName.classList.toggle("repeats", e!.isIntersecting), {
  rootMargin: `-${Math.round($("header.site").offsetHeight)}px 0px 0px 0px`,
}).observe($("#who-name"));
onLangChange(() => {
  if (!data) return;
  for (const line of document.querySelectorAll<HTMLElement>("[data-state], #msg")) put(line, ""); // written in the other language
  draw(data);
  drawRoles();
  remember();
});

// The page stands with its placeholders since the first paint; this gives them the sizes this browser saw last time.
drawPlaceholders();
// The schools are asked for beside the page's data, which they never hold up.
void listSchoolWays()
  .catch(() => ({ schools: [] as SsoSchool[], password: false }))
  .then(({ schools, password }) => {
    ssoSchools = schools;
    passwordSchools = password === true;
    if (!data) return;
    settle(shell, () => draw(data!));
    remember();
  });
await load();
void loadRoles();
await linkReturned();
const waiting = sessionStorage.getItem(MERGE_PENDING);
if (waiting && data) void watchMerge(waiting);
