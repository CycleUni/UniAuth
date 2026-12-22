/** `document.querySelector` that throws when the page lacks the element (a page/script mismatch is a bug, not a state). */
export function $<T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`missing element ${sel}`);
  return el;
}

/** Message area: text plus kind (error is red, ok is green, loading has a spinner, info is neutral). */
export function show(el: HTMLElement, text: string, kind: "info" | "error" | "ok" | "loading" = "info"): void {
  el.removeAttribute("data-t"); // the text is now the script's; a language change must not put the initial text back
  el.textContent = text;
  el.className = kind === "info" ? "msg" : `msg ${kind}`;
}

/** Add a third-party script once; resolves on load, rejects when it is blocked or offline. */
export function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = reject;
    document.head.append(s);
  });
}

/** Mark a message as the previous attempt's while the next one runs: it stays (nothing under it jumps), dimmed, until `show` replaces it. */
export const stale = (el: HTMLElement): void => el.classList.add("stale");

/** What `busy` and `cooldown` touch on a button (a real HTMLButtonElement in the pages). */
interface ButtonLike {
  disabled: boolean;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/** Work shorter than this shows and says nothing: a flash reads worse than a short wait. The same delay as --busy-delay in tokens.css. */
export const BUSY_DELAY = 250;

/** One polite live region for the page: a disabled button's own state is not read out. */
let live: HTMLElement | undefined;
function announce(text: string): void {
  if (typeof document === "undefined") return;
  if (!live) {
    live = document.createElement("div");
    live.className = "sr-only";
    live.setAttribute("role", "status");
    document.body.append(live);
  }
  live.textContent = text;
}

/**
 * Run `work` with the button disabled and marked aria-busy, then give the button back, whether the work succeeded or not. A press while
 * it runs does nothing, so a slow network never sends a form twice. The button keeps its label and so its size: the stylesheet lays a
 * spinner over it after a short delay, and `label` ("Working…") is what a screen reader hears then. Work that ends by leaving the page
 * returns `leaving()`, so the button does not come back to life while the browser is still on its way.
 */
export async function busy<T>(button: ButtonLike, label: string, work: () => Promise<T>): Promise<T | undefined> {
  if (button.disabled) return undefined;
  const focused = typeof document !== "undefined" && document.activeElement === (button as unknown);
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  announce(""); // the region must exist before its text for the text to be read
  const timer = setTimeout(() => announce(label), BUSY_DELAY);
  try {
    return await work();
  } finally {
    clearTimeout(timer);
    announce("");
    button.disabled = false;
    button.removeAttribute("aria-busy");
    // Disabling a button drops its keyboard focus; give it back unless the work moved it elsewhere.
    if (focused && document.activeElement === document.body) (button as unknown as HTMLElement).focus();
  }
}

/** For work that ends in a navigation: never settles, so whatever is busy stays busy until the page is gone (see `releaseBusy`). */
export const leaving = (): Promise<never> => new Promise<never>(() => undefined);

/** The page is back from the back/forward cache with buttons frozen mid-work: make them operable again. */
export function releaseBusy(): void {
  announce("");
  for (const b of document.querySelectorAll<HTMLButtonElement>("button[aria-busy='true']")) {
    b.disabled = false;
    b.removeAttribute("aria-busy");
  }
}

/** Keep the button disabled for `seconds`, labelled `waiting(left)`, then enable it labelled `ready`. Returns a function that ends it now. */
export function cooldown(button: ButtonLike, seconds: number, waiting: (left: number) => string, ready: string | (() => string)): () => void {
  let left = seconds;
  button.disabled = true;
  button.textContent = waiting(left);
  const stop = () => {
    clearInterval(timer);
    button.disabled = false;
    button.textContent = typeof ready === "string" ? ready : ready();
  };
  const timer = setInterval(() => {
    left -= 1;
    if (left <= 0) stop();
    else button.textContent = waiting(left);
  }, 1000);
  return stop;
}

/** GIS draws its button 200 to 400px wide; ours fills the column it sits in, like the buttons under it. */
export const googleWidth = (containerWidth: number): number => Math.round(Math.min(400, Math.max(200, containerWidth)));
