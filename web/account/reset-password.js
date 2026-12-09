import { $, api, errorText, goto, show, t } from "/account/app.js";

const msg = $("#msg");
const q = new URLSearchParams(location.search);
$("#form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("POST", "/auth/password/reset", {
      id: q.get("id") ?? "",
      token: q.get("token") ?? "",
      password: $("#password").value,
    });
    show(msg, t("done"));
    setTimeout(() => goto("/account/login"), 1200);
  } catch (e) {
    show(msg, errorText(e), "error");
  }
});
