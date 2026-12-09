import { $, api, errorText, show, turnstile } from "/account/app.js";
import { t } from "/account/app.js";

const msg = $("#msg");
const ret = new URLSearchParams(location.search).get("return");
if (ret) $("#login").href = `/account/login?return=${encodeURIComponent(ret)}`;
const token = await turnstile($("#ts"));
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("POST", "/auth/register", {
      email: $("#email").value,
      password: $("#password").value,
      display_name: $("#name").value,
      turnstile: token(),
    });
    show(msg, t("pending"));
  } catch (e) {
    show(msg, errorText(e), "error");
  }
});
