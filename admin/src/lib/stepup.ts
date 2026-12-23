// Step-up: a sensitive staff route answers `auth.errRecentSignInRequired` when the sign-in is older than the server's window
// (STAFF_STEPUP_MINUTES). The page does not navigate away: a dialog asks for a passkey (or the password, outside production),
// POST /admin/reauth refreshes the session's sign-in time, and the call that was refused runs again. Whatever the person had typed
// in the drawer or form stays where it was. Google, Apple and school sign-in run on the sign-in page, in a window of its own (no
// third-party script is allowed here, admin/public/_headers); pages/confirmed.astro then says so on CONFIRMED and closes it.
import { ApiError, api, errorText } from "@web/lib/api";
import { getAssertion, isCancelled, passkeysSupported } from "@web/lib/passkey";
import { t } from "../i18n/runtime";
import { busy, leaving, show } from "@web/lib/dom";
import { el } from "./dom";
import { working } from "./flash";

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

/**
 * The dialog: the passkey first, then the sign-in window, then (development only) the password with its own button, then Cancel. One
 * column, so the order reads the same on every width. Only the pressed button shows that it works; the others wait.
 */
function ask(): Promise<boolean> {
  return new Promise((resolve) => {
    const dlg = el("dialog", undefined, "narrow step-up");
    dlg.setAttribute("aria-labelledby", "stepup-title");
    dlg.setAttribute("aria-describedby", "stepup-text");
    const h = el("h2", t("stepUpTitle"));
    h.id = "stepup-title";
    const p = el("p", t("stepUpText"));
    p.id = "stepup-text";
    const msg = el("p", undefined, "msg");
    msg.setAttribute("role", "alert");

    const plain = (label: string, cls: string) => {
      const b = el("button", label, cls);
      b.type = "button";
      return b;
    };
    /** Confirm with `fn`. Cancel stays usable: a passkey window can be left open for minutes. */
    const run = async (pressed: HTMLButtonElement, fn: () => Promise<unknown>) => {
      if (pressed.disabled || dlg.querySelector("[aria-busy]")) return;
      const others = [...dlg.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")].filter((x) => x !== pressed && x !== cancel);
      show(msg, "");
      for (const x of others) x.disabled = true;
      const said = working(t("working"));
      await busy(pressed, t("working"), async () => {
        try {
          await fn();
          done(true);
        } catch (e) {
          if (!isCancelled(e)) show(msg, errorText(e), "error");
        } finally {
          said();
        }
      });
      for (const x of others) x.disabled = false;
    };

    const ways = el("div", undefined, "ways");
    const pk = plain(t("stepUpPasskey"), "full");
    pk.addEventListener("click", () =>
      run(pk, async () => {
        const { challengeId, options } = await api<{ challengeId: string; options: unknown }>("POST", "/auth/passkey/options", {});
        const response = await getAssertion(options);
        await api("POST", "/admin/reauth", { type: "passkey", challengeId, response });
      }),
    );
    const passkeys = passkeysSupported();
    if (passkeys) ways.append(pk);
    const other = plain(t("stepUpSignIn"), passkeys ? "secondary full" : "full");
    other.addEventListener("click", () => {
      if (window.open(SIGN_IN, "ua-staff-signin", "popup,width=480,height=720")) show(msg, t("stepUpWaiting"));
      else show(msg, t("stepUpBlocked"), "error");
    });
    ways.append(other);
    const channel = new BroadcastChannel(CONFIRMED);
    channel.onmessage = () =>
      void run(other, async () => {
        // Signed in there as someone else: this page is no longer theirs to act on.
        const me = await api<{ user: { id: string } }>("GET", "/admin/me");
        if (me.user.id !== userId) {
          location.reload();
          await leaving(); // or the refused call would go out again, under the other person's name, before the page is gone
        }
      });

    const cancel = plain(t("cancel"), "secondary full cancel");
    cancel.addEventListener("click", () => done(false));

    dlg.append(h, p, msg, ways);
    // The password is offered only where the server takes it (development, tests).
    if (passwordAllowed) {
      const form = el("form", undefined, "password");
      form.noValidate = true;
      const label = el("label", t("stepUpPassword"));
      label.htmlFor = "stepup-password";
      const input = el("input");
      input.id = "stepup-password";
      input.type = "password";
      input.autocomplete = "current-password";
      const ok = el("button", t("confirm"), "secondary");
      const line = el("div", undefined, "inline-field");
      line.append(input, ok);
      form.append(label, line);
      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        if (!input.value) return show(msg, t("errValidation"), "error");
        void run(ok, () => api("POST", "/admin/reauth", { type: "password", password: input.value }));
      });
      dlg.append(form);
    }
    dlg.append(cancel);
    dlg.addEventListener("cancel", (ev) => {
      ev.preventDefault();
      done(false);
    });

    let over = false;
    function done(result: boolean): void {
      if (over) return; // cancelled while a confirmation was on its way
      over = true;
      channel.close();
      dlg.close();
      dlg.remove();
      resolve(result);
    }
    document.body.append(dlg);
    dlg.showModal();
    (passkeys ? pk : other).focus();
  });
}
