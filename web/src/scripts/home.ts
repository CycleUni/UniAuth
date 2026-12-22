import { fmtTime, lang, onLangChange, setLang, t } from "../i18n/runtime";
import { formatAgo, joinClauses, joinList } from "../i18n/format";
import { $, busy, show } from "../lib/dom";
import { confirmDialog } from "../lib/confirm";
import { ApiError, api, errorText, publicConfig, setSessionEndHandler } from "../lib/api";
import { showError } from "../lib/restriction";
import { goto, setSignedInHint, signedInHint } from "../lib/session";
import { createCredential, isCancelled, passkeysSupported } from "../lib/passkey";
import { googleButton } from "../lib/social";
import { productMark } from "../lib/products";
import { drawAvatar } from "../lib/avatar";
import { canRemoveMethod } from "../lib/methods";
import { cleanUsername, composeName } from "../lib/names";
import { validateForm } from "../lib/validate";
import { maskEmail, schoolName, type SchoolNames } from "../lib/school-view";

const PROVIDERS: Record<string, string> = { google: "Google", apple: "Apple" };

interface Me {
  displayName: string;
  givenName?: string | null;
  familyName?: string | null;
  locale: string;
  username?: string | null;
  email: string;
  emailVerified: boolean;
  avatarUrl?: string | null;
  passkeyRequired: boolean;
  hasPassword: boolean;
  identities: { provider: string; schoolId?: string; email?: string | null }[];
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
let me: Me;
let schoolView: SchoolView | undefined;
/** Recent times read "3 hours ago"; older ones and missing ones go through fmtTime. */
const ago = (ms?: number | null): string => (ms ? formatAgo(lang, ms) : fmtTime(ms));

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
function button(label: string, onClick: (b: HTMLButtonElement) => unknown, cls = "secondary", aria?: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = cls;
  b.type = "button";
  b.textContent = label;
  if (aria) b.setAttribute("aria-label", aria);
  b.addEventListener("click", () => onClick(b));
  return b;
}
/** Ask first, in the page's own dialog, for an act that cannot be taken back with one press. */
const sure = (title: string, text: string, ok: string): Promise<boolean> => confirmDialog({ title, text, ok, cancel: t("cancel") });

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
    if (!me.hasPassword) {
      goto(`/account/login?reauth=1&return=${encodeURIComponent("/account")}`);
      return false;
    }
    const dlg = $<HTMLDialogElement>("#reauth");
    $<HTMLInputElement>("#reauth-password").value = "";
    dlg.returnValue = ""; // Esc keeps the last value, which may be an earlier "ok"
    dlg.showModal();
    const choice = await new Promise<string>((resolve) => dlg.addEventListener("close", () => resolve(dlg.returnValue), { once: true }));
    if (choice !== "ok") throw e;
    await api("POST", "/me/reauth", {
      type: "password",
      password: $<HTMLInputElement>("#reauth-password").value,
    });
    await fn();
    return true;
  }
}
function toSignIn(): void {
  setSignedInHint(false);
  goto(`/account/login?return=${encodeURIComponent("/account")}`);
}
// The page outlived its session: sign in again and come back here, instead of an error no retry can fix (api() does not settle then).
setSessionEndHandler(toSignIn);
/**
 * Run an account change: the pressed button is busy meanwhile (no second submit), then the result shows and the page reloads its data.
 * True when the change was made.
 */
const act = async (fn: () => Promise<unknown>, ok: () => string = () => t("done"), trigger?: HTMLButtonElement | null): Promise<boolean> => {
  const run = async () => {
    try {
      show(msg, "");
      if (!(await withReauth(fn))) return false;
      show(msg, ok(), "ok");
      await load();
      return true;
    } catch (e) {
      if (isCancelled(e)) show(msg, t("passkeyCancelled"));
      else showError(msg, e);
      return false;
    }
  };
  return (await (trigger ? busy(trigger, t("working"), run) : run())) ?? false;
};
const submitter = (ev: Event): HTMLButtonElement | null => ((ev as SubmitEvent).submitter as HTMLButtonElement | null) ?? null;

async function signOutHere(): Promise<void> {
  try {
    await api("POST", "/auth/logout");
  } catch (e) {
    // Stay and say so: leaving for the sign-in page with the session still valid only bounces straight back here
    // (the sign-in page sends a signed-in visitor on to the account page), which reads as sign-out doing nothing.
    showError(msg, e);
    return;
  }
  setSignedInHint(false);
  goto("/account/login");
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

/** Read-only school section: per region the declared school, the verification (method, dates, state) and the newest student-ID request. */
function renderSchools(view: SchoolView | undefined): void {
  const list = $("#school-list");
  list.replaceChildren();
  if (!view) return void list.append(emptyNote(t("schoolLoadFailed")));
  const regions = [...new Set([...view.declared, ...view.verifications, ...view.studentIdRequests].map((x) => x.regionCode))].sort();
  if (!regions.length) return void list.append(emptyNote(t("schoolEmpty")));
  const nameOf = (id: string) => schoolName(view.schools[id], lang, t("schoolUnknown"));
  for (const region of regions) {
    const declared = view.declared.find((d) => d.regionCode === region);
    const ver = view.verifications.find((v) => v.regionCode === region);
    const req = view.studentIdRequests.find((r) => r.regionCode === region);
    const card = document.createElement("div");
    card.className = "school-card";
    const head = document.createElement("div");
    head.className = "school-head";
    const title = document.createElement("strong");
    title.textContent = nameOf((declared ?? ver ?? req!).schoolId);
    head.append(title, stateBadge(region));
    card.append(head);
    if (declared) card.append(line(t("schoolDeclared"), nameOf(declared.schoolId)));
    if (ver) {
      const expired = ver.active && !ver.live;
      const state = !ver.active ? t("stateRevoked") : expired ? t("stateExpired") : t("stateActive");
      const detail = [t("schoolVerifiedVia", { method: t(METHOD_KEY[ver.method]), time: fmtTime(ver.verifiedAt) }), ver.expiresAt ? t("schoolExpiresAt", { time: fmtTime(ver.expiresAt) }) : t("schoolNoExpiry")];
      const campus = maskEmail(ver.eduEmail);
      if (campus) detail.push(t("schoolCampusEmail", { email: campus }));
      card.append(line(t("schoolVerification"), stateBadge(state, ver.live ? "ok" : "bad"), " ", joinClauses(lang, detail)));
    } else card.append(line(t("schoolVerification"), t("schoolNotVerified")));
    if (req) {
      const text = [t("schoolIdRequestAt", { status: t(REQUEST_KEY[req.status]), time: fmtTime(req.createdAt) })];
      if (req.status === "rejected" && req.rejectReason) text.push(t("schoolIdRejected", { reason: req.rejectReason }));
      card.append(line(t("schoolIdRequest"), stateBadge(t(REQUEST_KEY[req.status]), req.status === "approved" ? "ok" : req.status === "rejected" ? "bad" : undefined), " ", joinClauses(lang, text)));
    }
    list.append(card);
  }
}

// The overview lists every way into the account in one line: linked providers, password, passkeys.
let methodNames: string[] = [];
let passkeyTotal = 0;
function renderMethodsOverview(): void {
  const parts = [...methodNames];
  if (passkeyTotal > 0) parts.push(t("passkeyCount", { count: passkeyTotal }));
  $("#ov-methods").textContent = joinList(lang, parts) || t("noneYet");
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

/** The passkey whose Rename button takes the focus when the list is drawn again: the one just renamed. */
let renamed: string | undefined;
let editors = 0;
function passkeyRow(k: Passkey, removable: boolean): HTMLElement {
  const rename = button(t("rename"), () => r.replaceWith(renameForm(k, r, rename)), "secondary", t("renamePasskey", { name: k.name }));
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(rename);
  if (removable)
    actions.append(
      button(
        t("remove"),
        async (b) => {
          if (await sure(t("removePasskeyTitle", { name: k.name }), t("removePasskeyText"), t("remove")))
            await act(() => api("DELETE", `/me/passkeys/${encodeURIComponent(k.id)}`), undefined, b);
        },
        "secondary",
        t("removePasskey", { name: k.name }),
      ),
    );
  const r = row(
    k.name,
    [
      k.provider && k.provider !== k.name ? k.provider : "",
      k.lastUsedAt ? t("passkeyMeta", { created: ago(k.createdAt), used: ago(k.lastUsedAt) }) : t("passkeyMetaUnused", { created: ago(k.createdAt) }),
      removable ? "" : t("onlyMethod"),
    ],
    actions,
  );
  r.classList.add("passkey");
  r.prepend(passkeyIcon(k));
  if (renamed === k.id) {
    renamed = undefined;
    queueMicrotask(() => rename.focus()); // once the row is in the page
  }
  return r;
}
/** The row's place while its name is edited. Enter saves, Escape cancels; a name that could not be saved stays in the field. */
function renameForm(k: Passkey, shownRow: HTMLElement, opener: HTMLButtonElement): HTMLFormElement {
  const id = `passkey-name-${++editors}`;
  const form = document.createElement("form");
  form.className = "row rename";
  form.noValidate = true;
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = t("passkeyName");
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
  save.textContent = t("save");
  const cancel = () => {
    if (save.disabled) return; // already on its way
    form.replaceWith(shownRow);
    opener.focus();
  };
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(save, button(t("cancel"), cancel));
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
      async () => {
        await api("PATCH", `/me/passkeys/${encodeURIComponent(k.id)}`, { name });
        renamed = k.id;
      },
      () => t("passkeyRenamed"),
      save,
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

/** The sign-in check is done: the page replaces the "working" line. */
function reveal(): void {
  $("#shell").classList.remove("shell-wait");
  document.querySelector("#shell-loading")?.remove();
}

let checked = false;
async function load(): Promise<void> {
  // One request for everything the page shows, and also the sign-in check. The first time, the local note decides what shows
  // meanwhile: a browser known to be signed in shows the page with its quiet placeholder bars at once; otherwise the spinner
  // waits for the answer.
  let data: Overview;
  try {
    if (!checked) {
      checked = true;
      if (signedInHint()) reveal();
    }
    data = await api<Overview>("GET", "/me/overview");
    me = data.me;
    setSignedInHint(true);
    reveal();
  } catch (e) {
    // Only "not signed in" leads to the sign-in page; any other failure is shown here (a redirect would loop for someone who is signed in).
    if (!(e instanceof ApiError) || e.status !== 401) reveal();
    if (e instanceof ApiError && e.status !== 401) return show(msg, `${errorText(e)} (${e.status})`, "error");
    if (!(e instanceof ApiError)) return show(msg, String(e), "error");
    return toSignIn();
  }
  $<HTMLInputElement>("#given").value = me.givenName ?? "";
  $<HTMLInputElement>("#family").value = me.familyName ?? "";
  $<HTMLSelectElement>("#locale").value = lang;
  $<HTMLInputElement>("#username").value = me.username ?? "";
  $("#email").textContent = me.email;
  const verified = $("#verified");
  verified.textContent = me.emailVerified ? t("emailVerified") : t("emailUnverified");
  verified.classList.toggle("ok", me.emailVerified);
  $("#who-name").textContent = me.displayName;
  $("#header-name").textContent = me.displayName;
  $("#header-name").title = me.email;
  $("#account-menu").hidden = false;
  drawAvatar($("#avatar"), me.displayName, me.avatarUrl);
  $("#current-wrap").classList.toggle("hidden", !me.hasPassword);
  // A way in can be removed while another remains; the only one says why it cannot.
  const removable = canRemoveMethod({ identities: me.identities, hasPassword: me.hasPassword, passkeys: data.passkeys });
  const onlyNote = removable ? "" : t("onlyMethod");
  $("#drop-password-wrap").classList.toggle("hidden", !me.hasPassword || !removable);
  schoolView = data.school ?? undefined;

  const methods = $("#method-list");
  methods.replaceChildren();
  const names: string[] = [];
  if (me.hasPassword) {
    methods.append(row(t("password"), onlyNote));
    names.push(t("password"));
  }
  for (const i of me.identities) {
    // A school sign-in shows the school's name (never its internal id); the generic word when the name is not known here.
    const known = i.provider === "sso" && i.schoolId ? schoolView?.schools[i.schoolId] : undefined;
    const name = i.provider === "sso" ? (known ? schoolName(known, lang, t("ssoAccount")) : t("ssoAccount")) : (PROVIDERS[i.provider] ?? i.provider);
    names.push(name);
    const remove = button(
      t("remove"),
      async (b) => {
        if (await sure(t("removeMethodTitle", { name }), t("removeMethodText", { name }), t("remove")))
          await act(() => api("DELETE", `/me/identities/${i.provider}`), undefined, b);
      },
      "secondary",
      t("removeMethod", { name }),
    );
    methods.append(row(name, [i.email ?? "", onlyNote], ...(removable ? [remove] : [])));
  }
  methodNames = names;
  const list = $("#passkey-list");
  list.replaceChildren();
  passkeyTotal = data.passkeys.length;
  renderMethodsOverview();
  if (!data.passkeys.length) list.append(emptyNote(t("passkeyEmpty")));
  for (const k of data.passkeys) list.append(passkeyRow(k, removable));
  drawTwoStep(data.passkeys.length > 0);
  $("#add-passkey").classList.toggle("hidden", !passkeysSupported());

  const devices = $("#device-list");
  devices.replaceChildren();
  const sessions = data.sessions;
  for (const s of sessions) {
    const name = s.label || t("unknownDevice");
    const active = s.lastSeenAt ? t("lastActive", { time: ago(s.lastSeenAt) }) : "";
    devices.append(
      row(
        name,
        joinClauses(lang, [s.current ? t("thisDevice") : "", active]),
        // Signing a session out is what removing it means, so the button says so. This device: a plain sign-out, no question.
        s.current
          ? button(t("signOut"), (b) => busy(b, t("working"), signOutHere), "secondary", t("signOutDevice", { name: t("thisDevice") }))
          : button(
              t("signOut"),
              async (b) => {
                if (await sure(t("signOutDeviceTitle", { name }), t("signOutDeviceText"), t("signOut")))
                  await act(() => api("DELETE", `/me/sessions/${s.id}`), undefined, b);
              },
              "secondary",
              t("signOutDevice", { name }),
            ),
      ),
    );
  }

  renderSchools(schoolView);

  const products = data.products;
  const used = $("#product-list");
  used.replaceChildren();
  if (!products.length) used.append(emptyNote(t("productsEmpty")));
  for (const p of products) {
    const r = row(p.name, "");
    const mark = productMark(p.name);
    if (mark) r.firstElementChild?.prepend(mark);
    used.append(r);
  }
  $("#ov-products").textContent = joinList(lang, products.map((p) => p.name)) || t("noneYet");

  // Last: it waits for Google's script, and nothing else on the page should.
  const link = $("#google-link");
  link.replaceChildren();
  const linkWrap = $("#google-link-wrap");
  linkWrap.classList.add("hidden");
  if (!me.identities.some((i) => i.provider === "google")) {
    const shown = await googleButton(link, (credential, nonce) => act(() => api("POST", "/me/identities/google", { credential, nonce })), "continue_with").catch(() => false);
    linkWrap.classList.toggle("hidden", !shown);
  }
}

$("#profile-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const chosen = $<HTMLSelectElement>("#locale").value;
  act(async () => {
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
  }, undefined, submitter(ev));
});
$("#username-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PUT", "/me/username", {
      username: cleanUsername($<HTMLInputElement>("#username").value) || null,
    }),
    undefined,
    submitter(ev),
  );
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
$("#email-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const email = $<HTMLInputElement>("#new-email").value.trim();
  act(() => api("POST", "/me/email", { email }), () => t("emailChangeSent", { email }), submitter(ev));
});
$("#password-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PUT", "/me/password", {
      password: $<HTMLInputElement>("#newpw").value,
      ...(me.hasPassword ? { current_password: $<HTMLInputElement>("#current").value } : {}),
    }),
    undefined,
    submitter(ev),
  );
});
$("#drop-password").addEventListener("click", async (ev) => {
  if (!(await sure(t("removePasswordTitle"), t("removePasswordText"), t("removePassword")))) return;
  await act(() => api("DELETE", "/me/password", { current_password: $<HTMLInputElement>("#current").value }), undefined, ev.currentTarget as HTMLButtonElement);
});
$("#add-passkey").addEventListener("click", (ev) =>
  act(async () => {
    const { challengeId, options } = await api("POST", "/me/passkeys/register/options", {});
    const response = await createCredential(options);
    await api("POST", "/me/passkeys/register/verify", {
      challenge_id: challengeId,
      response,
      name: undefined,
    });
  }, undefined, ev.currentTarget as HTMLButtonElement),
);
// The switch goes back at once and moves only when the server has agreed, so a cancelled question, a cancelled re-authentication, a
// failure or leaving for the sign-in page all end with the true state showing.
let switching = false;
$("#required").addEventListener("change", async (ev) => {
  const input = ev.target as HTMLInputElement;
  const required = input.checked;
  input.checked = me.passkeyRequired;
  if (switching) return;
  switching = true;
  input.setAttribute("aria-busy", "true"); // not disabled: that would drop the keyboard focus
  try {
    if (!required && !(await sure(t("twoStepOffTitle"), t("twoStepOffText"), t("twoStepOffOk")))) return;
    await act(
      async () => {
        await api("PUT", "/me/passkey-required", { required });
        me.passkeyRequired = input.checked = required;
      },
      () => (required ? t("twoStepOn") : t("twoStepOff")),
    );
  } finally {
    switching = false;
    input.removeAttribute("aria-busy");
  }
});
$("#logout-all").addEventListener("click", async (ev) => {
  if (!(await sure(t("signOutAllTitle"), t("signOutAllText"), t("signOutAll")))) return;
  await act(
    async () => {
      await api("POST", "/auth/logout-all");
      setSignedInHint(false);
      goto("/account/login");
    },
    undefined,
    ev.currentTarget as HTMLButtonElement,
  );
});
$("#sign-out").addEventListener("click", (ev) => busy(ev.currentTarget as HTMLButtonElement, t("working"), signOutHere));
$("#delete").addEventListener("click", async (ev) => {
  const ok = await confirmDialog({
    title: t("deleteTitle"),
    text: `${t("deleteNote")} ${t("deleteConfirm")}`,
    ok: t("deleteAccount"),
    cancel: t("cancel"),
    phrase: { label: t("deleteTypeLabel"), accepted: [me.email, t("deleteWord")] },
  });
  if (!ok) return;
  await act(
    async () => {
      await api("DELETE", "/me");
      setSignedInHint(false);
      goto("/account/login");
    },
    undefined,
    ev.currentTarget as HTMLButtonElement,
  );
});

// The School note names the products inside its sentence; each name links to the product's own site once the server's
// configuration gives the address (never written into the page), and stays plain text until then.
let about: Record<string, string> = {};
function schoolNote(): void {
  const note = $("#school-manage");
  note.replaceChildren();
  for (const part of t("schoolManage").split(/(\{\w+\})/)) {
    const id = /^\{(unibooks|unicou)\}$/.exec(part)?.[1];
    if (!id) {
      if (part) note.append(part);
      continue;
    }
    const name = id === "unibooks" ? "UniBooks" : "UniCou";
    if (!about[id]) {
      note.append(name);
      continue;
    }
    const a = document.createElement("a");
    a.href = about[id]!;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = name;
    note.append(a);
  }
}
schoolNote();
onLangChange(schoolNote);
publicConfig()
  .then((c) => {
    about = c.about;
    schoolNote();
  })
  .catch(() => undefined);

onLangChange(() => load());
await load();

// The page navigation marks the section being read (aria-current), as a table of contents does.
const links = [...document.querySelectorAll<HTMLAnchorElement>(".side a")];
const sections = links.map((a) => document.querySelector(a.hash)).filter((el): el is Element => !!el);
const spy = new IntersectionObserver(
  (entries) => {
    const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (!top) return;
    for (const a of links) a.toggleAttribute("aria-current", false);
    links.find((a) => a.hash === `#${top.target.id}`)?.setAttribute("aria-current", "true");
  },
  { rootMargin: "-10% 0px -70% 0px" },
);
for (const s of sections) spy.observe(s);
