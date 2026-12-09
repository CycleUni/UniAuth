import {
  $,
  ApiError,
  api,
  createCredential,
  errorText,
  goto,
  googleButton,
  passkeysSupported,
  show,
  t,
} from "/account/app.js";

const msg = $("#msg");
let me;

const fmt = (ms) => (ms ? new Date(ms).toLocaleString() : "—");
function row(title, detail, ...buttons) {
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
function button(label, onClick, cls = "secondary") {
  const b = document.createElement("button");
  b.className = cls;
  b.type = "button";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

/** Ask for the password again and retry once when the server says the sign-in is not recent enough. */
async function withReauth(fn) {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "auth.errRecentSignInRequired")
      throw e;
    if (!me.hasPassword)
      return goto(`/account/login?return=${encodeURIComponent("/account")}`);
    const dlg = $("#reauth");
    $("#reauth-title").textContent = t("reauthTitle");
    $("#reauth-ok").textContent = t("confirm");
    $("#reauth-cancel").textContent = t("cancel");
    $("#reauth-password").value = "";
    dlg.showModal();
    const choice = await new Promise((resolve) =>
      dlg.addEventListener("close", () => resolve(dlg.returnValue), {
        once: true,
      }),
    );
    if (choice !== "ok") throw e;
    await api("POST", "/me/reauth", {
      type: "password",
      password: $("#reauth-password").value,
    });
    return fn();
  }
}
const act = async (fn, ok = t("done")) => {
  try {
    show(msg, "");
    await withReauth(fn);
    show(msg, ok);
    await load();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
};

async function load() {
  try {
    me = await api("GET", "/me");
  } catch {
    return goto(`/account/login?return=${encodeURIComponent("/account")}`);
  }
  $("#display").value = me.displayName;
  $("#given").value = me.givenName ?? "";
  $("#family").value = me.familyName ?? "";
  $("#locale").value = me.locale;
  $("#username").value = me.username ?? "";
  $("#email").textContent = me.email;
  $("#verified").textContent = me.emailVerified ? "✓" : "";
  $("#required").checked = me.passkeyRequired;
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
        button(t("remove"), () =>
          act(() => api("DELETE", `/me/identities/${i.provider}`)),
        ),
      ),
    );
  }
  const link = $("#google-link");
  link.replaceChildren();
  if (!me.identities.some((i) => i.provider === "google")) {
    await googleButton(link, (credential, nonce) =>
      act(() => api("POST", "/me/identities/google", { credential, nonce })),
    );
  }

  const keys = await api("GET", "/me/passkeys");
  const list = $("#passkey-list");
  list.replaceChildren();
  for (const k of keys.passkeys)
    list.append(
      row(
        k.name,
        `${fmt(k.createdAt)} · ${fmt(k.lastUsedAt)}`,
        button(t("remove"), () =>
          act(() => api("DELETE", `/me/passkeys/${encodeURIComponent(k.id)}`)),
        ),
      ),
    );
  $("#add-passkey").classList.toggle("hidden", !passkeysSupported());

  const devices = $("#device-list");
  devices.replaceChildren();
  for (const s of (await api("GET", "/me/sessions")).sessions) {
    devices.append(
      row(
        s.label ?? "—",
        `${fmt(s.lastSeenAt)}${s.current ? " · ✓" : ""}`,
        ...(s.current
          ? []
          : [
              button(t("remove"), () =>
                act(() => api("DELETE", `/me/sessions/${s.id}`)),
              ),
            ]),
      ),
    );
  }

  const products = (await api("GET", "/me/products")).products;
  $("#product-list").textContent =
    products.map((p) => p.name).join(" · ") || "—";
}

$("#profile-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PATCH", "/me", {
      displayName: $("#display").value,
      givenName: $("#given").value || null,
      familyName: $("#family").value || null,
      locale: $("#locale").value,
    }),
  );
});
$("#username-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PUT", "/me/username", {
      username: $("#username").value.trim() || null,
    }),
  );
});
$("#email-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(
    () => api("POST", "/me/email", { email: $("#new-email").value }),
    t("pending"),
  );
});
$("#password-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  act(() =>
    api("PUT", "/me/password", {
      password: $("#newpw").value,
      ...(me.hasPassword ? { current_password: $("#current").value } : {}),
    }),
  );
});
$("#drop-password").addEventListener("click", () =>
  act(() =>
    api("DELETE", "/me/password", { current_password: $("#current").value }),
  ),
);
$("#add-passkey").addEventListener("click", () =>
  act(async () => {
    const { challengeId, options } = await api(
      "POST",
      "/me/passkeys/register/options",
      {},
    );
    const response = await createCredential(options);
    await api("POST", "/me/passkeys/register/verify", {
      challenge_id: challengeId,
      response,
      name: undefined,
    });
  }),
);
$("#required").addEventListener("change", (ev) =>
  act(() =>
    api("PUT", "/me/passkey-required", { required: ev.target.checked }),
  ),
);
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
