import { t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { applyProduct, clientOfReturn, productOfReturn } from "../lib/products";
import { startTurnstile } from "../lib/turnstile";

const msg = $("#msg");
const ret = new URLSearchParams(location.search).get("return");
if (ret) $<HTMLAnchorElement>("#login").href = `/account/login?return=${encodeURIComponent(ret)}`;
applyProduct(ret ? clientOfReturn(ret) : undefined);
const product = ret ? productOfReturn(ret) : undefined;
if (product) {
  $("#context").textContent = t("signInToProduct", { product });
  $("#context").classList.remove("hidden");
}
// Wired before the Turnstile script loads, so an early or failed load never falls back to a plain form submit.
const token = startTurnstile($("#ts"));
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("POST", "/auth/register", {
      email: $<HTMLInputElement>("#email").value,
      password: $<HTMLInputElement>("#password").value,
      display_name: $<HTMLInputElement>("#name").value,
      turnstile: token(),
    });
    show(msg, t("pending"), "ok");
  } catch (e) {
    show(msg, errorText(e), "error");
  }
});
