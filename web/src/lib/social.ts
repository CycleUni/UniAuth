import { publicConfig } from "./api";
import { loadScript } from "./dom";
import { googleIdToken } from "./fedcm";

async function nonceHash(): Promise<{ raw: string; hashed: string }> {
  const raw = crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return {
    raw,
    hashed: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
  };
}

/**
 * Ask the browser to show Google's account chooser over the page (Google Identity Services' prompt, through FedCM).
 * `onCredential(credential, nonce)` when an account is chosen; nothing is heard when there is none to show or the person closes it.
 * `wanted` is asked again once Google's script is here: the person may have started another way to sign in meanwhile.
 */
export async function googlePrompt(wanted: () => boolean, onCredential: (credential: string, nonce: string) => unknown): Promise<void> {
  const { google_client_ids: ids } = await publicConfig();
  if (!ids.length) return;
  if (!window.google?.accounts) await loadScript("https://accounts.google.com/gsi/client");
  const n = await nonceHash();
  if (!wanted()) return;
  window.google!.accounts.id.initialize({
    client_id: ids[0],
    nonce: n.hashed,
    use_fedcm_for_prompt: true,
    auto_select: false, // always a choice: signing out must not lead straight back in
    context: "signin",
    callback: (r: { credential: string }) => onCredential(r.credential, n.raw),
  });
  window.google!.accounts.id.prompt();
}
/** Google's settings for a chooser opened by a button; the one Google's own button uses (its script does not open it for other buttons). */
const GOOGLE_ACTIVE = "https://accounts.google.com/gsi/fedcm/config/active.json";
/** A refusal this quick is the browser's or Google's, not a person closing a window. */
const TOO_QUICK_FOR_A_PERSON = 1000;
/**
 * The page's Google button, where the browser has FedCM: its account window in the middle of the page (or Google's sign-in in a small window
 * when no Google account is signed in). Call it straight from the click, which the browser requires.
 * "closed": the person closed it. "unavailable": it could not be shown, so sign in by redirect instead.
 */
export async function googleChooser(): Promise<{ credential: string; nonce: string } | "closed" | "unavailable"> {
  const started = performance.now();
  try {
    const { google_client_ids: ids } = await publicConfig();
    const n = await nonceHash();
    const provider = {
      configURL: GOOGLE_ACTIVE,
      clientId: ids[0],
      nonce: n.hashed, // browsers before Chrome 143 read it here, later ones in `params`
      fields: ["name", "email", "picture"],
      params: { nonce: n.hashed, response_type: "id_token", scope: "email profile openid", ss_domain: location.origin },
    };
    const options = { identity: { context: "signin", mode: "active", providers: [provider] }, mediation: "required" };
    const answer = (await navigator.credentials.get(options as CredentialRequestOptions)) as { token?: string } | null;
    return answer?.token ? { credential: googleIdToken(answer.token), nonce: n.raw } : "unavailable";
  } catch {
    return performance.now() - started < TOO_QUICK_FOR_A_PERSON ? "unavailable" : "closed"; // the browser gives both the same error
  }
}
/** Take the chooser away, if it is there. */
export const closeGooglePrompt = (): void => window.google?.accounts?.id.cancel();

/**
 * Wire the "Sign in with Apple" button (Apple JS, popup). `onCredential(identityToken, rawNonce, name)`. Returns false when off.
 * Cancelling or closing the popup calls `onCancel` (so the caller can clear any busy state and say so) instead of throwing.
 */
export async function appleButton(
  button: HTMLElement,
  onCredential: (identityToken: string, nonce: string, name: string | undefined) => unknown,
  onCancel?: () => unknown,
): Promise<boolean> {
  const { apple_services_id: servicesId } = await publicConfig();
  if (!servicesId) return false;
  if (!window.AppleID) await loadScript("https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js");
  button.classList.remove("hidden");
  button.addEventListener("click", async () => {
    const n = await nonceHash();
    window.AppleID!.auth.init({
      clientId: servicesId,
      scope: "name email",
      redirectURI: location.origin + "/account/login",
      usePopup: true,
      nonce: n.hashed,
    });
    try {
      const r = await window.AppleID!.auth.signIn();
      const name = r.user?.name ? [r.user.name.firstName, r.user.name.lastName].filter(Boolean).join(" ") : undefined;
      await onCredential(r.authorization.id_token, n.raw, name);
    } catch (e) {
      // Closing or cancelling the popup is not an error worth a red message, but the caller still has to hear about it:
      // swallowing it silently leaves any busy/redirecting state the caller set up spinning forever. Apple JS rejects with
      // { error: "popup_closed_by_user" } (the system sheet's cancel surfaces the same way); accept the other spellings too.
      const err = e as { error?: string; code?: string; message?: string } | undefined;
      const code = err?.error ?? err?.code ?? err?.message ?? "";
      if (!/popup_closed_by_user|user_cancelled/.test(code)) throw e;
      await onCancel?.();
    }
  });
  return true;
}
