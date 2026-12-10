import { t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { ApiError, api, errorText } from "../lib/api";
import { goto } from "../lib/session";
import { createCredential, passkeysSupported } from "../lib/passkey";
import { googleButton } from "../lib/social";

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

const msg = $("#msg");
let me: Me;

const fmt = (ms?: number | null) => (ms ? new Date(ms).toLocaleString() : "—");
function row(title: string, detail: string, ...buttons: HTMLElement[]): HTMLElement {
  const r = document.createElement("div");
  r.className = "row";
  const text = document.createElement("div");
  text.textContent = title;
  if (detail) {
    const small = document.createElement("small");
    small.style.display = "block";
    small.textContent = detail;
    text.append(small);
  }
  r.append(text, ...buttons);
  return r;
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
    $("#reauth-title").textContent = t("reauthTitle");
    $("#reauth-ok").textContent = t("confirm");
    $("#reauth-cancel").textContent = t("cancel");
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
const act = async (fn: () => Promise<unknown>, ok = t("done")) => {
  try {
    show(msg, "");
    await withReauth(fn);
    show(msg, ok);
    await load();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
};

async function load(): Promise<void> {
  try {
    me = await api<Me>("GET", "/me");
  } catch {
    return goto(`/account/login?return=${encodeURIComponent("/account")}`);
  }
  $<HTMLInputElement>("#display").value = me.displayName;
  $<HTMLInputElement>("#given").value = me.givenName ?? "";
  $<HTMLInputElement>("#family").value = me.familyName ?? "";
  $<HTMLSelectElement>("#locale").value = me.locale;
  $<HTMLInputElement>("#username").value = me.username ?? "";
  $("#email").textContent = me.email;
  $("#verified").textContent = me.emailVerified ? "✓" : "";
  $<HTMLInputElement>("#required").checked = me.passkeyRequired;
  $("#current-wrap").classList.toggle("hidden", !me.hasPassword);
  $("#drop-password").classList.toggle("hidden", !me.hasPassword);

  const methods = $("#method-list");
  methods.replaceChildren();
  if (me.hasPassword) methods.append(row(t("password"), ""));
  for (const i of me.identities) {
    methods.append(
      row(
        i.provider === "sso" ? `${t("school")} (${i.schoolId})` : i.provider,
        i.email ?? "",
        button(t("remove"), () => act(() => api("DELETE", `/me/identities/${i.provider}`))),
      ),
    );
  }
  const link = $("#google-link");
  link.replaceChildren();
  if (!me.identities.some((i) => i.provider === "google")) {
    await googleButton(link, (credential, nonce) => act(() => api("POST", "/me/identities/google", { credential, nonce })));
  }

  const keys = await api<{ passkeys: { id: string; name: string; createdAt?: number; lastUsedAt?: number }[] }>("GET", "/me/passkeys");
  const list = $("#passkey-list");
  list.replaceChildren();
  for (const k of keys.passkeys)
    list.append(
      row(
        k.name,
        `${fmt(k.createdAt)} · ${fmt(k.lastUsedAt)}`,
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
        s.label ?? "—",
        `${fmt(s.lastSeenAt)}${s.current ? " · ✓" : ""}`,
        ...(s.current ? [] : [button(t("remove"), () => act(() => api("DELETE", `/me/sessions/${s.id}`)))]),
      ),
    );
  }

  const products = (await api<{ products: { name: string }[] }>("GET", "/me/products")).products;
  $("#product-list").textContent = products.map((p) => p.name).join(" · ") || "—";
}

$("#profile-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PATCH", "/me", {
      displayName: $<HTMLInputElement>("#display").value,
      givenName: $<HTMLInputElement>("#given").value || null,
      familyName: $<HTMLInputElement>("#family").value || null,
      locale: $<HTMLSelectElement>("#locale").value,
    }),
  );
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
  act(() => api("POST", "/me/email", { email: $<HTMLInputElement>("#new-email").value }), t("pending"));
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
  if (!confirm("Delete this account? 刪除帳號後無法復原。")) return;
  act(async () => {
    await api("DELETE", "/me");
    goto("/account/login");
  });
});

await load();
