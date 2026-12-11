import { fmtTime, lang, onLangChange, setLang, t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { ApiError, api, publicConfig } from "../lib/api";
import { showError } from "../lib/restriction";
import { goto } from "../lib/session";
import { createCredential, passkeysSupported } from "../lib/passkey";
import { googleButton } from "../lib/social";
import { productMark } from "../lib/products";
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
function button(label: string, onClick: () => unknown, cls = "secondary"): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = cls;
  b.type = "button";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

/** Ask for the password again and retry once when the server says the sign-in is not recent enough. */
async function withReauth<T>(fn: () => Promise<T>): Promise<T | void> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "auth.errRecentSignInRequired") throw e;
    if (!me.hasPassword) return goto(`/account/login?return=${encodeURIComponent("/account")}`);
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
const act = async (fn: () => Promise<unknown>, ok: () => string = () => t("done")) => {
  try {
    show(msg, "");
    await withReauth(fn);
    show(msg, ok(), "ok");
    await load();
  } catch (e) {
    showError(msg, e);
  }
};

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
      card.append(line(t("schoolVerification"), stateBadge(state, ver.live ? "ok" : "bad"), " ", detail.join(". ")));
    } else card.append(line(t("schoolVerification"), t("schoolNotVerified")));
    if (req) {
      const text = [t("schoolIdRequestAt", { status: t(REQUEST_KEY[req.status]), time: fmtTime(req.createdAt) })];
      if (req.status === "rejected" && req.rejectReason) text.push(t("schoolIdRejected", { reason: req.rejectReason }));
      card.append(line(t("schoolIdRequest"), stateBadge(t(REQUEST_KEY[req.status]), req.status === "approved" ? "ok" : req.status === "rejected" ? "bad" : undefined), " ", text.join(". ")));
    }
    list.append(card);
  }
}

async function load(): Promise<void> {
  try {
    me = await api<Me>("GET", "/me");
  } catch {
    return goto(`/account/login?return=${encodeURIComponent("/account")}`);
  }
  $<HTMLInputElement>("#display").value = me.displayName;
  $<HTMLInputElement>("#given").value = me.givenName ?? "";
  $<HTMLInputElement>("#family").value = me.familyName ?? "";
  $<HTMLSelectElement>("#locale").value = lang;
  $<HTMLInputElement>("#username").value = me.username ?? "";
  $("#email").textContent = me.email;
  const verified = $("#verified");
  verified.textContent = me.emailVerified ? t("emailVerified") : t("emailUnverified");
  verified.classList.toggle("ok", me.emailVerified);
  $("#who-name").textContent = me.displayName;
  $("#avatar").textContent = [...me.displayName.trim()][0]?.toUpperCase() ?? "";
  $<HTMLInputElement>("#required").checked = me.passkeyRequired;
  $("#current-wrap").classList.toggle("hidden", !me.hasPassword);
  $("#drop-password").classList.toggle("hidden", !me.hasPassword);

  const methods = $("#method-list");
  methods.replaceChildren();
  const names: string[] = [];
  if (me.hasPassword) {
    methods.append(row(t("password"), ""));
    names.push(t("password"));
  }
  for (const i of me.identities) {
    names.push(i.provider === "sso" ? t("school") : (PROVIDERS[i.provider] ?? i.provider));
    methods.append(
      row(
        i.provider === "sso" ? `${t("school")} (${i.schoolId})` : (PROVIDERS[i.provider] ?? i.provider),
        i.email ?? "",
        button(t("remove"), () => act(() => api("DELETE", `/me/identities/${i.provider}`))),
      ),
    );
  }
  $("#ov-methods").textContent = names.join(", ") || t("noneYet");
  const link = $("#google-link");
  link.replaceChildren();
  if (!me.identities.some((i) => i.provider === "google")) {
    await googleButton(link, (credential, nonce) => act(() => api("POST", "/me/identities/google", { credential, nonce })));
  }

  const keys = await api<{ passkeys: { id: string; name: string; createdAt?: number; lastUsedAt?: number }[] }>("GET", "/me/passkeys");
  const list = $("#passkey-list");
  list.replaceChildren();
  $("#ov-passkeys").textContent = keys.passkeys.length ? t("passkeyCount", { count: keys.passkeys.length }) : t("noneYet");
  if (!keys.passkeys.length) list.append(emptyNote(t("passkeyEmpty")));
  for (const k of keys.passkeys)
    list.append(
      row(
        k.name,
        t("passkeyMeta", { created: fmtTime(k.createdAt), used: fmtTime(k.lastUsedAt) }),
        button(t("remove"), () => act(() => api("DELETE", `/me/passkeys/${encodeURIComponent(k.id)}`))),
      ),
    );
  $("#add-passkey").classList.toggle("hidden", !passkeysSupported());

  const devices = $("#device-list");
  devices.replaceChildren();
  const sessions = (await api<{ sessions: { id: string; label?: string; lastSeenAt?: number; current?: boolean }[] }>("GET", "/me/sessions")).sessions;
  for (const s of sessions) {
    devices.append(
      row(
        s.label ?? t("devices"),
        s.current ? `${t("thisDevice")}, ${t("lastActive", { time: fmtTime(s.lastSeenAt) })}` : t("lastActive", { time: fmtTime(s.lastSeenAt) }),
        ...(s.current ? [] : [button(t("remove"), () => act(() => api("DELETE", `/me/sessions/${s.id}`)))]),
      ),
    );
  }

  renderSchools(await api<SchoolView>("GET", "/me/school").catch(() => undefined));

  const products = (await api<{ products: { name: string }[] }>("GET", "/me/products")).products;
  const used = $("#product-list");
  used.replaceChildren();
  if (!products.length) used.append(emptyNote(t("productsEmpty")));
  for (const p of products) {
    const r = row(p.name, "");
    const mark = productMark(p.name);
    if (mark) r.firstElementChild?.prepend(mark);
    used.append(r);
  }
  $("#ov-products").textContent = products.map((p) => p.name).join(", ") || t("noneYet");
}

$("#profile-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const chosen = $<HTMLSelectElement>("#locale").value;
  act(async () => {
    await api("PATCH", "/me", {
      displayName: $<HTMLInputElement>("#display").value,
      givenName: $<HTMLInputElement>("#given").value || null,
      familyName: $<HTMLInputElement>("#family").value || null,
      locale: chosen,
    });
    setLang(chosen); // the pages follow the saved choice at once
  });
});
$("#username-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PUT", "/me/username", {
      username: $<HTMLInputElement>("#username").value.trim() || null,
    }),
  );
});
$("#email-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() => api("POST", "/me/email", { email: $<HTMLInputElement>("#new-email").value }), () => t("pending"));
});
$("#password-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PUT", "/me/password", {
      password: $<HTMLInputElement>("#newpw").value,
      ...(me.hasPassword ? { current_password: $<HTMLInputElement>("#current").value } : {}),
    }),
  );
});
$("#drop-password").addEventListener("click", () => act(() => api("DELETE", "/me/password", { current_password: $<HTMLInputElement>("#current").value })));
$("#add-passkey").addEventListener("click", () =>
  act(async () => {
    const { challengeId, options } = await api("POST", "/me/passkeys/register/options", {});
    const response = await createCredential(options);
    await api("POST", "/me/passkeys/register/verify", {
      challenge_id: challengeId,
      response,
      name: undefined,
    });
  }),
);
$("#required").addEventListener("change", (ev) => act(() => api("PUT", "/me/passkey-required", { required: (ev.target as HTMLInputElement).checked })));
$("#logout-all").addEventListener("click", async () => {
  await api("POST", "/auth/logout-all");
  goto("/account/login");
});
$("#delete").addEventListener("click", () => {
  if (!confirm(t("deleteConfirm"))) return;
  act(async () => {
    await api("DELETE", "/me");
    goto("/account/login");
  });
});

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

// The School note links to the products' own sites (from the server's configuration, never written into the page).
publicConfig()
  .then((c) => {
    for (const [id, name] of [["unibooks", "UniBooks"], ["unicou", "UniCou"]] as const) {
      const a = document.querySelector<HTMLAnchorElement>(`#school-link-${id}`);
      const href = c.about[id];
      if (a && href) {
        a.href = href;
        a.textContent = name;
        a.hidden = false;
      }
    }
  })
  .catch(() => undefined);
