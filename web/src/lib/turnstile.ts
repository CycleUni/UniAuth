import { ApiError, publicConfig, setRequestFailedHandler } from "./api";
import { loadScript } from "./dom";

/**
 * The widget's token. It is single use on the server, and reading it leaves the widget as it is: the person must not see the check run
 * again because they pressed the button. The widget is reset only when another attempt needs a token.
 */
export interface HumanCheck {
  /** The current token, now used; "" while there is none. A used token is never returned again: asking for it starts a new check. */
  take(): string;
  /** Start a new check when the current token is used; an unused token or a running check is kept. */
  renew(): void;
  /** A request with this token failed: renew, unless the widget has brought a newer one meanwhile. */
  failed(token: unknown): void;
}

/**
 * Render the Cloudflare Turnstile widget into `container`. With no site key configured (local development) the token is the fixed
 * string "dev". Rejects when the script cannot load: callers wire their form first and ignore that failure.
 */
export async function turnstile(container: HTMLElement): Promise<HumanCheck> {
  const { turnstile_site_key: key } = await publicConfig();
  if (!key || key.startsWith("TODO")) return { take: () => "dev", renew: () => undefined, failed: () => undefined };
  if (!window.turnstile) await loadScript("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
  let token = "";
  let used = false;
  const settled = () => container.classList?.remove("reserved"); // from here the widget's own height counts: none for an invisible one
  const id = window.turnstile!.render(container, {
    sitekey: key,
    size: container.clientWidth && container.clientWidth < 300 ? "compact" : "flexible", // as wide as the fields above it, 300px at least
    callback: (v: string) => {
      token = v;
      used = false;
      settled();
    },
    // The widget starts the next check by itself (its refresh-expired default is "auto"): a reset here would run it twice.
    "expired-callback": () => (token = ""),
  });
  const renew = () => {
    if (!token || !used) return;
    token = "";
    window.turnstile!.reset(id);
  };
  return {
    take: () => {
      if (used) renew();
      else used = !!token;
      return token;
    },
    renew,
    failed: (v) => {
      if (v === token) renew();
    },
  };
}

/** The token getter of a form page; `renew` gets the next token ready ahead of a resend. */
export type TokenGetter = (() => string) & { renew(): void };

/**
 * Start Turnstile for a form page and return the token getter. The getter is wired before the script loads, so an early or failed
 * load never falls back to a plain form submit; and it never hands out an empty or used token: while the widget is still loading,
 * failed to load, or not solved yet, it throws an ApiError whose code says so (auth.errTurnstileNotReady), which the page shows like
 * any other failure instead of sending a request that is certain to be refused.
 * Call it while building the `turnstile` field of the request body: when that request fails, the widget is renewed for the retry.
 */
export function startTurnstile(container: HTMLElement): TokenGetter {
  let check: HumanCheck | undefined;
  setRequestFailedHandler((body) => check?.failed((body as { turnstile?: unknown } | undefined)?.turnstile));
  turnstile(container).then(
    (c) => (check = c),
    () => container.classList?.remove("reserved"), // blocked or offline: no widget will come
  );
  const token = () => {
    const v = check?.take() ?? "";
    if (!v) throw new ApiError(0, { error: { code: "auth.errTurnstileNotReady" } });
    return v;
  };
  return Object.assign(token, { renew: () => check?.renew() });
}
