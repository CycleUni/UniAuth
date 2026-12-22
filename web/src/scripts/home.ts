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
import { composeName } from "../lib/names";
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
  passkeyRequired: boolean;
  hasPassword: boolean;
  identities: { provider: string; schoolId?: string; email?: string | null }[];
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

function row(title: string, detail: string, ...buttons: HTMLElement[]): HTMLElement {
  const r = document.createElement("div");
  r.className = "row";
  const text = document.createElement("div");
  text.textContent = title;
  if (detail) {
    const small = document.createElement("small");
    small.textContent = detail;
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

/** Ask for the password again and retry once when the server says the sign-in is not recent enough. */
async function withReauth<T>(fn: () => Promise<T>): Promise<T | void> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "auth.errRecentSignInRequired") throw e;
    if (!me.hasPassword) return goto(`/account/login?reauth=1&return=${encodeURIComponent("/account")}`);
    const dlg = $<HTMLDialogElement>("#reauth");
    $<HTMLInputElement>("#reauth-password").value = "";
    dlg.showModal();
    const choice = await new Promise<string>((resolve) => dlg.addEventListener("close", () => resolve(dlg.returnValue), { once: true }));
    if (choice !== "ok") throw e;
    await api("POST", "/me/reauth", {
      type: "password",
      password: $<HTMLInputElement>("#reauth-password").value,
    });
    return fn();
  }
}
function toSignIn(): void {
  setSignedInHint(false);
  goto(`/account/login?return=${encodeURIComponent("/account")}`);
}
// The page outlived its session: sign in again and come back here, instead of an error no retry can fix (api() does not settle then).
setSessionEndHandler(toSignIn);
/** Run an account change: the pressed button is busy meanwhile (no second submit), then the result shows and the page reloads its data. */
const act = async (fn: () => Promise<unknown>, ok: () => string = () => t("done"), trigger?: HTMLButtonElement | null) => {
  const run = async () => {
    try {
      show(msg, "");
      await withReauth(fn);
      show(msg, ok(), "ok");
      await load();
    } catch (e) {
      if (isCancelled(e)) show(msg, t("passkeyCancelled"));
      else showError(msg, e);
    }
  };
  await (trigger ? busy(trigger, t("working"), run) : run());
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
  passkeys: { id: string; name: string; createdAt?: number; lastUsedAt?: number }[];
  sessions: { id: string; label?: string; lastSeenAt?: number; current?: boolean }[];
  products: { name: string }[];
};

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
  $("#avatar").textContent = [...me.displayName.trim()][0]?.toUpperCase() ?? "";
  $<HTMLInputElement>("#required").checked = me.passkeyRequired;
  $("#current-wrap").classList.toggle("hidden", !me.hasPassword);
  $("#drop-password-wrap").classList.toggle("hidden", !me.hasPassword);
  schoolView = data.school ?? undefined;

  const methods = $("#method-list");
  methods.replaceChildren();
  const names: string[] = [];
  if (me.hasPassword) {
    methods.append(row(t("password"), ""));
    names.push(t("password"));
  }
  for (const i of me.identities) {
    // A school sign-in shows the school's name (never its internal id); the generic word when the name is not known here.
    const known = i.provider === "sso" && i.schoolId ? schoolView?.schools[i.schoolId] : undefined;
    const name = i.provider === "sso" ? (known ? schoolName(known, lang, t("ssoAccount")) : t("ssoAccount")) : (PROVIDERS[i.provider] ?? i.provider);
    names.push(name);
    methods.append(
      row(
        name,
        i.email ?? "",
        button(
          t("remove"),
          async (b) => {
            if (await sure(t("removeMethodTitle", { name }), t("removeMethodText", { name }), t("remove")))
              await act(() => api("DELETE", `/me/identities/${i.provider}`), undefined, b);
          },
          "secondary",
          t("removeMethod", { name }),
        ),
      ),
    );
  }
  methodNames = names;
  renderMethodsOverview();
  const link = $("#google-link");
  link.replaceChildren();
  const linkWrap = $("#google-link-wrap");
  linkWrap.classList.add("hidden");
  if (!me.identities.some((i) => i.provider === "google")) {
    const shown = await googleButton(link, (credential, nonce) => act(() => api("POST", "/me/identities/google", { credential, nonce })), "continue_with").catch(() => false);
    linkWrap.classList.toggle("hidden", !shown);
  }

  const keys = data;
  const list = $("#passkey-list");
  list.replaceChildren();
  passkeyTotal = keys.passkeys.length;
  renderMethodsOverview();
  if (!keys.passkeys.length) list.append(emptyNote(t("passkeyEmpty")));
  for (const k of keys.passkeys)
    list.append(
      row(
        k.name,
        k.lastUsedAt ? t("passkeyMeta", { created: ago(k.createdAt), used: ago(k.lastUsedAt) }) : t("passkeyMetaUnused", { created: ago(k.createdAt) }),
        button(
          t("remove"),
          async (b) => {
            if (await sure(t("removePasskeyTitle", { name: k.name }), t("removePasskeyText"), t("remove")))
              await act(() => api("DELETE", `/me/passkeys/${encodeURIComponent(k.id)}`), undefined, b);
          },
          "secondary",
          t("removePasskey", { name: k.name }),
        ),
      ),
    );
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
      username: $<HTMLInputElement>("#username").value.trim() || null,
    }),
    undefined,
    submitter(ev),
  );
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
$("#required").addEventListener("change", (ev) => act(() => api("PUT", "/me/passkey-required", { required: (ev.target as HTMLInputElement).checked })));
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
