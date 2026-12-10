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
