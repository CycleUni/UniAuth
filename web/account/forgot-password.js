import { $, api, errorText, show, t, turnstile } from "/account/app.js";

const msg = $("#msg");
// Wired before the Turnstile script loads, so an early or failed load never falls back to a plain form submit.
let token = () => "";
turnstile($("#ts")).then(
  (get) => (token = get),
  () => undefined,
);
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("POST", "/auth/password/forgot", {
      email: $("#email").value,
      turnstile: token(),
    });
    show(msg, t("pending"));
  } catch (e) {
    show(msg, errorText(e), "error");
  }
});
