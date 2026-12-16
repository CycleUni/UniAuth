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

/** What `busy` and `cooldown` touch on a button (a real HTMLButtonElement in the pages). */
interface ButtonLike {
  disabled: boolean;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/**
 * Run `work` with the button disabled, marked aria-busy and labelled `label` ("Working…"), then give the button back, whether the work
 * succeeded or not. A press while it runs does nothing, so a slow network never sends a form twice.
 */
export async function busy<T>(button: ButtonLike, label: string, work: () => Promise<T>): Promise<T | undefined> {
  if (button.disabled) return undefined;
  const text = button.textContent;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.textContent = label;
  try {
    return await work();
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.textContent = text;
  }
}

/** Keep the button disabled for `seconds`, labelled `waiting(left)`, then enable it labelled `ready`. Returns a function that ends it now. */
export function cooldown(button: ButtonLike, seconds: number, waiting: (left: number) => string, ready: string): () => void {
  let left = seconds;
  button.disabled = true;
  button.textContent = waiting(left);
  const stop = () => {
    clearInterval(timer);
    button.disabled = false;
    button.textContent = ready;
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
