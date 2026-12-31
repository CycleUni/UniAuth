import { lang, onLangChange, t } from "../i18n/runtime";
import { validateForm } from "../lib/validate";
import { $, busy, show, stale } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { composeName } from "../lib/names";
import { applyProduct, clientOfReturn, productOfReturn } from "../lib/products";
import { showSent } from "../lib/sent";
import { startTurnstile } from "../lib/turnstile";
import { leaveIfSignedIn } from "../lib/guest";
import { listSchools, schoolMode } from "../lib/school-mode";
import { safeReturn } from "../lib/return-target";

leaveIfSignedIn();

const msg = $("#msg");
const ret = new URLSearchParams(location.search).get("return");
if (ret) {
  $<HTMLAnchorElement>("#login").href = `/account/login?return=${encodeURIComponent(ret)}`;
  $<HTMLAnchorElement>("#back").href = `/account/login?return=${encodeURIComponent(ret)}`;
}
applyProduct(ret ? clientOfReturn(ret) : undefined);
const product = ret ? productOfReturn(ret) : undefined;
if (product) $("#context").classList.remove("hidden");
document.documentElement.classList.remove("for-product"); // boot.js kept the line's room until here
const drawContext = () => void (product && ($("#context").textContent = t("signInToProduct", { product })));
drawContext();
onLangChange(drawContext);
// Wired before the Turnstile script loads, so an early or failed load never falls back to a plain form submit.
const token = startTurnstile($("#ts"));
// A school address goes to the school's sign-in, which makes the account itself (lib/school-mode.ts).
const email = $<HTMLInputElement>("#email");
const password = $<HTMLInputElement>("#password");
const submit = $<HTMLButtonElement>("#submit");
const mode = schoolMode({
  schools: listSchools(),
  email,
  password,
  away: [password.closest<HTMLElement>(".field")!, $("#password-again").closest<HTMLElement>(".field")!, $("#ts")],
  submit,
  submitKey: "register",
  switcher: $<HTMLButtonElement>("#method-switch"),
  backKey: "usePasswordRegister",
  say: $("#method-say"),
  returnTo: safeReturn(ret, location.origin),
});
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!password.value && !mode.listed()) await busy(submit, t("working"), mode.ready);
  const school = mode.school();
  if (school) {
    if (!validateForm(email.closest<HTMLElement>(".field")!)) return;
    void busy(submit, t("working"), async () => {
      try {
        stale(msg);
        await mode.start(school);
      } catch (e) {
        show(msg, errorText(e), "error");
      }
    });
    return;
  }
  if (!validateForm($("#form"))) return;
  // The same request again is the resend: the server answers alike for every address and sends a fresh link (docs/00 §9).
  // The password typed twice is only compared on the page (validateForm); one goes out.
  const body = {
    email: $<HTMLInputElement>("#email").value.trim(),
    password: $<HTMLInputElement>("#password").value,
    display_name: composeName($<HTMLInputElement>("#given").value, $<HTMLInputElement>("#family").value),
    given_name: $<HTMLInputElement>("#given").value.trim(),
    family_name: $<HTMLInputElement>("#family").value.trim(),
    // The page language: a new account stores it and the confirmation mail is sent in it.
    locale: lang,
  };
  const send = () => api("POST", "/auth/register", { ...body, turnstile: token() });
  void busy($<HTMLButtonElement>("#submit"), t("working"), async () => {
    try {
      stale(msg);
      await send();
      showSent({ textKey: "registerSent", email: body.email, resend: send, renew: token.renew });
    } catch (e) {
      show(msg, errorText(e), "error");
    }
  });
});
