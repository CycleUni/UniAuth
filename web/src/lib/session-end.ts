/**
 * The API's "not signed in" answer on a page that was signed in: its session ended while the page stayed open (idle past
 * SESSION_IDLE, past SESSION_TTL, or signed out from another browser). Kept free of browser imports so it can be tested alone.
 */
export const sessionEnded = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { status?: unknown }).status === 401 && (e as { code?: unknown }).code === "common.errUnauthorized";
