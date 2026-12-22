// Step-up: a sensitive staff route answers `auth.errRecentSignInRequired` when the sign-in is older than the server's window
// (STAFF_STEPUP_MINUTES). The page does not navigate away: a dialog asks for a passkey (or the password, outside production),
// POST /admin/reauth refreshes the session's sign-in time, and the call that was refused runs again. Whatever the person had typed
// in the drawer or form stays where it was. Google, Apple and school sign-in run on the sign-in page, in a window of its own (no
// third-party script is allowed here, admin/public/_headers); pages/confirmed.astro then says so on CONFIRMED and closes it.
import { ApiError, api, errorText } from "@web/lib/api";
import { getAssertion, isCancelled, passkeysSupported } from "@web/lib/passkey";
import { t } from "../i18n/runtime";

export const STEP_UP_CODE = "auth.errRecentSignInRequired";

/** The channel on which the sign-in window reports back (same origin only). */
export const CONFIRMED = "ua-staff-confirmed";
const SIGN_IN = `/account/login?reauth=1&return=${encodeURIComponent("/account/admin/confirmed")}`;

let passwordAllowed = false;
let userId = "";
/** From GET /admin/me: whether the password confirms (never in production), and who this page belongs to. */
export function allowPasswordStepUp(allowed: boolean, id: string): void {
  passwordAllowed = allowed;
  userId = id;
}

let pending: Promise<boolean> | undefined;

/** Ask once, however many calls were refused meanwhile. Resolves true when the sign-in is fresh again, false when the person cancelled. */
export function stepUp(): Promise<boolean> {
  return (pending ??= ask().finally(() => (pending = undefined)));
}

/** Run `fn`; when the server wants a fresher sign-in, confirm first and run it once more. A cancelled dialog gives back the original error. */
export async function withStepUp<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== STEP_UP_CODE) throw e;
    if (!(await stepUp())) throw e;
    return fn();
  }
}

function ask(): Promise<boolean> {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "narrow";
    dlg.setAttribute("aria-labelledby", "stepup-title");
    const form = document.createElement("form");
    form.className = "stack";
    form.noValidate = true;
    const h = document.createElement("h2");
    h.id = "stepup-title";
    h.textContent = t("stepUpTitle");
    const p = document.createElement("p");
    p.textContent = t("stepUpText");
    const msg = document.createElement("p");
    msg.className = "msg";
    msg.setAttribute("role", "alert");
    form.append(h, p, msg);

    const actions = document.createElement("div");
    actions.className = "actions";
    const button = (label: string, cls: string, type: "button" | "submit" = "button") => {
      const b = document.createElement("button");
      b.type = type;
      b.className = cls;
      b.textContent = label;
      return b;
    };
    const fail = (e: unknown) => {
      msg.textContent = isCancelled(e) ? "" : errorText(e);
    };
    let busy = false;
    const run = async (fn: () => Promise<void>) => {
      if (busy) return;
      busy = true;
      msg.textContent = "";
      for (const b of dlg.querySelectorAll("button, input")) (b as HTMLButtonElement).disabled = true;
      try {
        await fn();
        done(true);
      } catch (e) {
        fail(e);
        for (const b of dlg.querySelectorAll("button, input")) (b as HTMLButtonElement).disabled = false;
      } finally {
        busy = false;
      }
    };

    if (passkeysSupported()) {
      const pk = button(t("stepUpPasskey"), "", "button");
      pk.addEventListener("click", () =>
        run(async () => {
          const { challengeId, options } = await api<{ challengeId: string; options: unknown }>("POST", "/auth/passkey/options", {});
          const response = await getAssertion(options);
          await api("POST", "/admin/reauth", { type: "passkey", challengeId, response });
        }),
      );
      actions.append(pk);
    }
    const other = button(t("stepUpSignIn"), "secondary");
    other.addEventListener("click", () => {
      msg.textContent = window.open(SIGN_IN, "ua-staff-signin", "popup,width=480,height=720") ? "" : t("stepUpBlocked");
    });
    actions.append(other);
    const channel = new BroadcastChannel(CONFIRMED);
    channel.onmessage = () =>
      void run(async () => {
        // Signed in there as someone else: this page is no longer theirs to act on.
        const me = await api<{ user: { id: string } }>("GET", "/admin/me");
        if (me.user.id !== userId) location.reload();
      });
    // The password is offered only where the server takes it (development, tests).
    const field = document.createElement("div");
    field.className = "field";
    const label = document.createElement("label");
    label.htmlFor = "stepup-password";
    label.textContent = t("stepUpPassword");
    const input = document.createElement("input");
    input.id = "stepup-password";
    input.type = "password";
    input.autocomplete = "current-password";
    field.append(label, input);
    const ok = button(t("confirm"), "secondary", "submit");
    const cancel = button(t("cancel"), "secondary");
    cancel.addEventListener("click", () => done(false));
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!input.value) return void (msg.textContent = t("errValidation"));
      void run(async () => {
        await api("POST", "/admin/reauth", { type: "password", password: input.value });
      });
    });
    if (passwordAllowed) {
      form.append(field);
      actions.append(ok);
    }
    actions.append(cancel);
    form.append(actions);
    dlg.append(form);
    dlg.addEventListener("cancel", (ev) => {
      ev.preventDefault();
      done(false);
    });

    function done(result: boolean): void {
      channel.close();
      dlg.close();
      dlg.remove();
      resolve(result);
    }
    document.body.append(dlg);
    dlg.showModal();
    if (passwordAllowed) input.focus();
  });
}
