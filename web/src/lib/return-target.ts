/**
 * Where a sign-in goes next: only a path inside /account. Kept free of browser globals so a table of hostile inputs can test it.
 * The value is resolved the way the browser will resolve it (dot segments, encoded dots, tab and newline stripping) and must stay
 * on this origin under /account; what is returned is the resolved path, so what was checked is what is used.
 */
export const DEFAULT_RETURN = "/account";

export function safeReturn(raw: string | null | undefined, origin: string): string {
  if (!raw || !raw.startsWith("/") || raw.includes("\\") || /[\u0000-\u001f\u007f]/.test(raw)) return DEFAULT_RETURN;
  try {
    const url = new URL(raw, origin);
    if (url.origin !== new URL(origin).origin) return DEFAULT_RETURN;
    if (url.pathname !== "/account" && !url.pathname.startsWith("/account/")) return DEFAULT_RETURN;
    return url.pathname + url.search + url.hash;
  } catch {
    return DEFAULT_RETURN;
  }
}
