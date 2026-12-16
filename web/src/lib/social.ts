import { publicConfig } from "./api";
import { googleWidth, loadScript } from "./dom";

async function nonceHash(): Promise<{ raw: string; hashed: string }> {
  const raw = crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return {
    raw,
    hashed: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
  };
}

/**
 * Render the Google button (GIS). `onCredential(credential, nonce)`. Returns false when Google sign-in is off. `text` is the GIS
 * label: "signin_with" on the sign-in page, "continue_with" where an account links Google. The button follows the page's language
 * and color scheme (GIS does not follow either by itself).
 */
export async function googleButton(
  container: HTMLElement,
  onCredential: (credential: string, nonce: string) => unknown,
  text: "signin_with" | "continue_with" = "signin_with",
): Promise<boolean> {
  const { google_client_ids: ids } = await publicConfig();
  if (!ids.length) return false;
  if (!window.google?.accounts) await loadScript("https://accounts.google.com/gsi/client");
  const n = await nonceHash();
  window.google!.accounts.id.initialize({
    client_id: ids[0],
    nonce: n.hashed,
    callback: (r: { credential: string }) => onCredential(r.credential, n.raw),
  });
  window.google!.accounts.id.renderButton(container, {
    theme: matchMedia("(prefers-color-scheme: dark)").matches ? "filled_black" : "outline",
    size: "large",
    text,
    width: googleWidth(container.clientWidth || container.parentElement?.clientWidth || 320),
    locale: document.documentElement.lang, // the page language the runtime applied
  });
  return true;
}

/** Wire the "Sign in with Apple" button (Apple JS, popup). `onCredential(identityToken, rawNonce, name)`. Returns false when off. */
export async function appleButton(
  button: HTMLElement,
  onCredential: (identityToken: string, nonce: string, name: string | undefined) => unknown,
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
      // Closing the popup is not an error worth showing.
      if ((e as { error?: string })?.error !== "popup_closed_by_user") throw e;
    }
  });
  return true;
}
