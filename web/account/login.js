import {
  $,
  api,
  errorText,
  finishSignIn,
  getAssertion,
  goto,
  googleButton,
  appleButton,
  passkeysSupported,
  returnTarget,
  show,
  t,
  turnstile,
} from "/account/app.js";

const msg = $("#msg");
const qs = new URLSearchParams(location.search);
const ret = encodeURIComponent(returnTarget());
$("#reg").href = `/account/register?return=${ret}`;
const ssoError = (qs.get("sso_error") ?? "").split(".")[1] ?? "";
if (qs.get("sso_error"))
  show(
    msg,
    t(/^err[A-Za-z]{1,40}$/.test(ssoError) ? ssoError : "errInternal"),
    "error",
  );

// A failed third-party script (blocked, offline) must not stop the form, which is wired first below.
const soft = (fn) => fn().catch(() => undefined);
let token = () => "";
turnstile($("#ts")).then(
  (get) => (token = get),
  () => undefined,
);
const done = () => goto(returnTarget());
const run = async (fn) => {
  try {
    show(msg, "");
    await fn();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
};

$("#form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  run(async () =>
    finishSignIn(
      await api("POST", "/auth/login", {
        email: $("#email").value,
        password: $("#password").value,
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
        await api("POST", "/auth/apple", {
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
    run(async () =>
      finishSignIn(
        await api("POST", "/auth/google", { credential, nonce }),
        done,
      ),
    ),
  ),
);

if (passkeysSupported()) {
  const b = $("#passkey");
  b.classList.remove("hidden");
  b.addEventListener("click", () =>
    run(async () => {
      const { challengeId, options } = await api(
        "POST",
        "/auth/passkey/options",
        {},
      );
      await api("POST", "/auth/passkey/verify", {
        challenge_id: challengeId,
        response: await getAssertion(options),
      });
      done();
    }),
  );
}

try {
  const { schools } = await api("GET", "/sso/schools");
  for (const s of schools) {
    const a = document.createElement("a");
    a.className = "button secondary";
    a.style.display = "block";
    a.style.textAlign = "center";
    a.href = `/account/api/sso/start?school=${encodeURIComponent(s.id)}&return_to=${ret}`;
    a.textContent =
      s.buttonLabel ??
      s.translations?.[document.documentElement.lang]?.name ??
      s.name;
    $("#schools").append(a);
  }
} catch {
  /* no school buttons */
}
