import { t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { startTurnstile } from "../lib/turnstile";

const msg = $("#msg");
// Wired before the Turnstile script loads, so an early or failed load never falls back to a plain form submit.
const token = startTurnstile($("#ts"));
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("POST", "/auth/password/forgot", {
      email: $<HTMLInputElement>("#email").value,
      turnstile: token(),
    });
    show(msg, t("pending"), "ok");
  } catch (e) {
    show(msg, errorText(e), "error");
  }
});
