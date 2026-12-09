import { $, api, errorText, show, t, turnstile } from "/account/app.js";

const msg = $("#msg");
const token = await turnstile($("#ts"));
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
