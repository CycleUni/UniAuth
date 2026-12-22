// The size the account page had last time in this browser, so its placeholders take the room the data will need and nothing jumps when
// it lands. Only heights and the page width are kept, no account data; signing out forgets them.

export interface Shape {
  /** The heights hold for this window width; at another one only the number of rows does. */
  width: number;
  /** Heights of the rows of each list, by the list's id; of a value, by its id, the one height. */
  rows: Record<string, number[]>;
  /** Ids of the parts not everyone has that were on the page ("link a Google account"). */
  parts: string[];
}

const KEY = "ua-home-shape";
const MAX_ROWS = 30;

const heights = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => typeof n === "number" && n > 0 && n < 1000).slice(0, MAX_ROWS) : []);

/** The stored text as a shape; null when there is none or it is not one (storage can hold anything). */
export function parseShape(text: string | null): Shape | null {
  try {
    const v = JSON.parse(text ?? "null") as Partial<Shape> | null;
    if (typeof v?.width !== "number" || typeof v.rows !== "object" || !v.rows) return null;
    return { width: v.width, rows: Object.fromEntries(Object.entries(v.rows).map(([id, h]) => [id, heights(h)])), parts: Array.isArray(v.parts) ? v.parts.filter((p) => typeof p === "string") : [] };
  } catch {
    return null;
  }
}
export function readShape(): Shape | null {
  try {
    return parseShape(localStorage.getItem(KEY));
  } catch {
    return null; // storage blocked: the placeholders take their usual size
  }
}
export function writeShape(shape: Shape | null): void {
  try {
    if (shape) localStorage.setItem(KEY, JSON.stringify(shape));
    else localStorage.removeItem(KEY);
  } catch {
    /* not kept */
  }
}
