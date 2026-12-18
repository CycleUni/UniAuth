import { ApiError, publicConfig } from "./api";
import { loadScript } from "./dom";

/**
 * Render the Cloudflare Turnstile widget into `container`. Resolves to a function that returns the current token (and
 * resets the widget); with no site key configured (local development) the token is the fixed string "dev".
 * Rejects when the script cannot load: callers wire their form first and ignore that failure.
 */
export async function turnstile(container: HTMLElement): Promise<() => string> {
  const { turnstile_site_key: key } = await publicConfig();
  if (!key || key.startsWith("TODO")) return () => "dev";
  if (!window.turnstile) await loadScript("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
  let token = "";
  const id = window.turnstile!.render(container, {
    sitekey: key,
    callback: (v: string) => (token = v),
    "expired-callback": () => (token = ""),
  });
  return () => {
    const v = token;
    token = "";
    window.turnstile!.reset(id);
    return v;
  };
}

/**
 * Start Turnstile for a form page and return the token getter. The getter is wired before the script loads, so an early or failed
 * load never falls back to a plain form submit; and it never hands out an empty token: while the widget is still loading, failed to
 * load, or not solved yet, it throws an ApiError whose code says so (auth.errTurnstileNotReady), which the page shows like any
 * other failure instead of sending a request that is certain to be refused.
 */
export function startTurnstile(container: HTMLElement): () => string {
  let token: (() => string) | undefined;
  turnstile(container).then(
    (get) => (token = get),
    () => undefined,
  );
  return () => {
    const v = token?.() ?? "";
    if (!v) throw new ApiError(0, { error: { code: "auth.errTurnstileNotReady" } });
    return v;
  };
}
