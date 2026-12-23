// FedCM: the browser's own account chooser. Two unrelated uses here: Google signs people in to CycleUni with it (lib/social.ts), and
// CycleUni is itself a provider the products use (api/src/routes/fedcm.ts); the windows a browser opens for that end in this file.

interface IdentityProviderApi {
  close(): void;
  resolve?(token: string): Promise<void>;
}
const provider = (): IdentityProviderApi | undefined => (window as { IdentityProvider?: IdentityProviderApi }).IdentityProvider;

/** The browser can show Google's chooser itself (Chrome and Edge 125 and later). Others have the button, which signs in by redirect. */
export function fedcmSupported(): boolean {
  if (!("IdentityCredential" in window)) return false;
  const brands = (navigator as { userAgentData?: { brands: { brand: string; version: string }[] } }).userAgentData?.brands ?? [];
  return brands.some((b) => b.brand === "Chromium" && Number(b.version) >= (/Android/.test(navigator.userAgent) ? 128 : 125));
}

/** The ID token in Google's FedCM answer: `{"id_token": "..."}`, or the token itself. */
export function googleIdToken(token: string): string {
  try {
    const id = (JSON.parse(token) as { id_token?: unknown } | null)?.id_token;
    return typeof id === "string" ? id : token;
  } catch {
    return token;
  }
}

/** Tell the browser somebody is signed in, and close the window it opened for that. Does nothing in an ordinary tab. */
export function closeFedcmWindow(): void {
  void (navigator as { login?: { setStatus(s: "logged-in"): Promise<void> } }).login?.setStatus("logged-in").catch(() => undefined);
  try {
    provider()?.close();
  } catch {
    // not a window the browser opened
  }
}

/** Hand the code of a consent window (`continue_on`) back to the page that asked. False when the browser cannot. */
export async function resolveFedcm(code: string): Promise<boolean> {
  const p = provider();
  if (!p?.resolve) return false;
  try {
    await p.resolve(code);
    return true;
  } catch {
    return false;
  }
}
