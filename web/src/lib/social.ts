import { publicConfig } from "./api";
import { loadScript } from "./dom";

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
