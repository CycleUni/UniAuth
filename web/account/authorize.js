// The browser entry products send people to: GET /account/authorize?client_id&redirect_uri&state&code_challenge&code_challenge_method=S256[&nonce][&prompt=login][&max_age]
import { $, ApiError, api, errorText, goto, show, t } from "/account/app.js";

const msg = $("#msg");
const q = new URLSearchParams(location.search);
const body = {
  client_id: q.get("client_id") ?? "",
  redirect_uri: q.get("redirect_uri") ?? "",
  state: q.get("state") ?? "",
  code_challenge: q.get("code_challenge") ?? "",
  code_challenge_method: q.get("code_challenge_method") ?? "S256",
  ...(q.get("nonce") ? { nonce: q.get("nonce") } : {}),
  ...(q.get("prompt") === "login" ? { prompt: "login" } : {}),
  ...(q.get("max_age") ? { max_age: Number(q.get("max_age")) } : {}),
};
const here = () =>
  `/account/login?return=${encodeURIComponent(location.pathname + location.search)}`;

// Terms live on each product's site; the versions come from UniAuth.
const TERMS = {
  cycleuni: "https://cycleuni.com/terms",
  unibooks: "https://unibooks.app/terms",
  unicou: "https://unicou.app/terms",
};
const NAMES = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };

async function attempt() {
  try {
    const { redirect } = await api("POST", "/authorize", body);
    location.replace(redirect);
  } catch (e) {
    if (!(e instanceof ApiError)) return show(msg, t("errInternal"), "error");
    if (
      e.code === "common.errUnauthorized" ||
      e.code === "auth.errSessionExpired"
    )
      return goto(here());
    if (e.code === "auth.errRecentSignInRequired") {
      await api("POST", "/auth/logout").catch(() => undefined); // the product asked for a fresh sign-in
      return goto(here());
    }
    if (e.code === "auth.errConsentRequired")
      return askConsent(e.body.documents ?? []);
    show(msg, errorText(e), "error");
  }
}

async function askConsent(documents) {
  show(msg, "");
  const { terms } = await api("GET", "/config");
  const box = $("#docs");
  box.replaceChildren();
  for (const d of documents) {
    const label = document.createElement("label");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.dataset.doc = d;
    const a = document.createElement("a");
    a.href = TERMS[d];
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = NAMES[d];
    label.style.color = "inherit";
    label.append(check, ` ${t("terms")} `, a);
    box.append(label);
  }
  $("#consents").classList.remove("hidden");
  $("#agree").onclick = async () => {
    const boxes = [...box.querySelectorAll("input")];
    if (!boxes.every((b) => b.checked))
      return show(msg, t("errConsentRequired"), "error");
    try {
      for (const b of boxes)
        await api("POST", "/consents", {
          document: b.dataset.doc,
          version: terms[b.dataset.doc],
        });
      $("#consents").classList.add("hidden");
      await attempt();
    } catch (e) {
      show(msg, errorText(e), "error");
    }
  };
}

show(msg, t("working"));
await attempt();
