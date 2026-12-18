import { errorTextOf, ssoError, t } from "../i18n/runtime";
import { applyProduct, clientOfReturn, productOfReturn, supportOf } from "../lib/products";
import { $, busy, show } from "../lib/dom";
import { api, publicConfig } from "../lib/api";
import { showError } from "../lib/restriction";
import { answerSecondFactor, finishSignIn, goto, returnTarget, type SecondFactor, type SignInResult } from "../lib/session";
import { getAssertion, isCancelled, passkeysSupported } from "../lib/passkey";
import { startTurnstile } from "../lib/turnstile";
import { leaveIfSignedIn } from "../lib/guest";
import { validateForm } from "../lib/validate";

leaveIfSignedIn();

const msg = $("#msg");
const qs = new URLSearchParams(location.search);
const ret = encodeURIComponent(returnTarget());
applyProduct(clientOfReturn(returnTarget()));
const product = productOfReturn(returnTarget());
if (product) {
  $("#context").textContent = t("signInToProduct", { product });
  $("#context").classList.remove("hidden");
}
/**
 * Apple / Google sign in by full-page redirect (api/src/routes/oauthRedirect.ts). Say so instead of flashing the form: only the notice
 * stays until the browser leaves for the provider.
 */
function startRedirect(provider: "apple" | "google"): void {
  for (const id of ["#form", "#second-step", "#links", "#or", "#social"]) $(id).hidden = true;
  show(msg, t("redirectingTo", { provider: provider === "apple" ? "Apple" : "Google" }), "loading");
  location.assign(`/account/api/auth/${provider}/start?return=${ret}`);
}
// Back from the provider restores this page from the cache with the notice still up: show the form again.
addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  for (const id of ["#form", "#links", "#or", "#social"]) $(id).hidden = false;
  show(msg, "");
});
// A product may ask for one way in first (`method=apple|google|passkey` in the return URL): that button moves above the form.
const wanted = new URLSearchParams(returnTarget().split("?")[1] ?? "").get("method");
// apple / google go straight to the provider by full-page redirect (api/src/routes/oauthRedirect.ts); a failed attempt comes back
// as ?auth_error=<code>, which is shown instead of starting again.
const authError = qs.get("auth_error");
if (authError) show(msg, errorTextOf(authError), "error");
else if (wanted === "apple" || wanted === "google") startRedirect(wanted);
if (wanted === "apple" || wanted === "google" || wanted === "passkey") {
  $("#social").prepend($(`#${wanted}`));
  $("#form").before($("#social"), $("#or"));
}
$<HTMLAnchorElement>("#reg").href = `/account/register?return=${ret}`;
$<HTMLAnchorElement>("#forgot").href = `/account/forgot-password?return=${ret}`;
if (qs.get("sso_error")) show(msg, ssoError(qs.get("sso_error")!), "error");

// A failed third-party script (blocked, offline) must not stop the form, which is wired first below.
const soft = <T>(fn: () => Promise<T>) => fn().catch(() => undefined);
const token = startTurnstile($("#ts"));
const done = () => goto(returnTarget());
/** Run a sign-in step; `trigger` (the pressed button) is busy meanwhile. A cancelled passkey prompt is not an error. */
const run = async (fn: () => Promise<unknown>, trigger?: HTMLButtonElement) => {
  const go = async () => {
    try {
      show(msg, "");
      await fn();
    } catch (e) {
      if (isCancelled(e)) show(msg, t("passkeyCancelled"));
      else showError(msg, e, clientOfReturn(returnTarget()));
    }
  };
  await (trigger ? busy(trigger, t("working"), go) : go());
};

/**
 * The account always asks for a passkey: the card turns into its second step (title, why, one button). The browser's prompt opens
 * only when the person presses the button, and "can't use it" leads to the product's support mailbox.
 */
function secondStep(sf: SecondFactor): void {
  const title = document.querySelector<HTMLElement>(".auth-card h1");
  if (title) {
    title.dataset.t = "secondStepTitle";
    title.textContent = t("secondStepTitle");
    title.tabIndex = -1;
  }
  for (const id of ["#form", "#links", "#or", "#social"]) $(id).classList.add("hidden");
  $<HTMLAnchorElement>("#passkey-help").href = `mailto:${supportOf(clientOfReturn(returnTarget()))}`;
  $<HTMLAnchorElement>("#step-back").href = location.pathname + location.search;
  $("#second-step").hidden = false;
  show(msg, "");
  const go = $<HTMLButtonElement>("#use-passkey");
  go.onclick = () =>
    run(async () => {
      await answerSecondFactor(sf);
      done();
    }, go);
  title?.focus();
}
const signedIn = (result: SignInResult | null) => finishSignIn(result, done, secondStep);

$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (!validateForm($("#form"))) return;
  void run(
    async () =>
      signedIn(
        await api<SignInResult>("POST", "/auth/login", {
          email: $<HTMLInputElement>("#email").value,
          password: $<HTMLInputElement>("#password").value,
          turnstile: token(),
        }),
      ),
    $<HTMLButtonElement>("#submit"),
  );
});

// The two requests the buttons wait for go out together, and the area keeps its room meanwhile so the form does not jump when they land.
const social = $("#social");
social.style.minHeight = "7.5rem";
type SsoSchool = { id: string; name: string; buttonLabel?: string; translations?: Record<string, { name?: string }> };
const schoolsReq = soft(() => api<{ schools: SsoSchool[] }>("GET", "/sso/schools"));
const configReq = soft(() => publicConfig());

// Passkeys need nothing from the server: their button shows at once.
if (passkeysSupported()) {
  const b = $<HTMLButtonElement>("#passkey");
  b.classList.remove("hidden");
  b.addEventListener("click", () =>
    run(async () => {
      const { challengeId, options } = await api("POST", "/auth/passkey/options", {});
      await api("POST", "/auth/passkey/verify", {
        challenge_id: challengeId,
        response: await getAssertion(options),
      });
      done();
    }, b),
  );
}

// Both buttons leave for the provider; they show when the provider is configured.
const [cfg, sso] = await Promise.all([configReq, schoolsReq]);
for (const [id, on] of [
  ["google", !!cfg?.google_client_ids.length],
  ["apple", !!cfg?.apple_services_id],
] as const)
  if (on) {
    const b = $<HTMLButtonElement>(`#${id}`);
    b.classList.remove("hidden");
    b.addEventListener("click", () => startRedirect(id));
  }
for (const s of sso?.schools ?? []) {
  const a = document.createElement("a");
  a.className = "button secondary full";
  a.href = `/account/api/sso/start?school=${encodeURIComponent(s.id)}&return_to=${ret}`;
  a.textContent = s.buttonLabel ?? s.translations?.[document.documentElement.lang]?.name ?? s.name;
  $("#schools").append(a);
}
social.style.minHeight = "";
