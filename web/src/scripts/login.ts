import { ssoError, t } from "../i18n/runtime";
import { applyProduct, clientOfReturn, productOfReturn } from "../lib/products";
import { $, show } from "../lib/dom";
import { api } from "../lib/api";
import { showError } from "../lib/restriction";
import { finishSignIn, goto, returnTarget, type SignInResult } from "../lib/session";
import { getAssertion, passkeysSupported } from "../lib/passkey";
import { appleButton, googleButton } from "../lib/social";
import { startTurnstile } from "../lib/turnstile";

const msg = $("#msg");
const qs = new URLSearchParams(location.search);
const ret = encodeURIComponent(returnTarget());
applyProduct(clientOfReturn(returnTarget()));
const product = productOfReturn(returnTarget());
if (product) {
  $("#context").textContent = t("signInToProduct", { product });
  $("#context").classList.remove("hidden");
}
$<HTMLAnchorElement>("#reg").href = `/account/register?return=${ret}`;
if (qs.get("sso_error")) show(msg, ssoError(qs.get("sso_error")!), "error");

// A failed third-party script (blocked, offline) must not stop the form, which is wired first below.
const soft = (fn: () => Promise<unknown>) => fn().catch(() => undefined);
const token = startTurnstile($("#ts"));
const done = () => goto(returnTarget());
const run = async (fn: () => Promise<unknown>) => {
  try {
    show(msg, "");
    await fn();
  } catch (e) {
    showError(msg, e, clientOfReturn(returnTarget()));
  }
};

$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  run(async () =>
    finishSignIn(
      await api<SignInResult>("POST", "/auth/login", {
        email: $<HTMLInputElement>("#email").value,
        password: $<HTMLInputElement>("#password").value,
        turnstile: token(),
      }),
      done,
    ),
  );
});

await soft(() =>
  appleButton($("#apple"), (credential, nonce, name) =>
    run(async () =>
      finishSignIn(
        await api<SignInResult>("POST", "/auth/apple", {
          credential,
          nonce,
          ...(name ? { name } : {}),
        }),
        done,
      ),
    ),
  ),
);

await soft(() =>
  googleButton($("#google"), (credential, nonce) =>
    run(async () => finishSignIn(await api<SignInResult>("POST", "/auth/google", { credential, nonce }), done)),
  ),
);

if (passkeysSupported()) {
  const b = $("#passkey");
  b.classList.remove("hidden");
  b.addEventListener("click", () =>
    run(async () => {
      const { challengeId, options } = await api("POST", "/auth/passkey/options", {});
      await api("POST", "/auth/passkey/verify", {
        challenge_id: challengeId,
        response: await getAssertion(options),
      });
      done();
    }),
  );
}

try {
  const { schools } = await api<{ schools: { id: string; name: string; buttonLabel?: string; translations?: Record<string, { name?: string }> }[] }>(
    "GET",
    "/sso/schools",
  );
  for (const s of schools) {
    const a = document.createElement("a");
    a.className = "button secondary full";
    a.href = `/account/api/sso/start?school=${encodeURIComponent(s.id)}&return_to=${ret}`;
    a.textContent = s.buttonLabel ?? s.translations?.[document.documentElement.lang]?.name ?? s.name;
    $("#schools").append(a);
  }
} catch {
  /* no school buttons */
}

