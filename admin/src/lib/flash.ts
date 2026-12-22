// What an action came to, in one line at the bottom of the window. It lies over the page, so nothing moves, and it goes into the open
// drawer when there is one: everything behind a modal dialog is inert, so a message there would be dimmed and never read out.
// A success goes by itself; a failure stays until it is closed or the next message.
import { t } from "../i18n/runtime";

const STAY = 6000;
let line: HTMLElement | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

const host = (): HTMLElement => [...document.querySelectorAll<HTMLElement>("dialog[open]")].pop() ?? document.body;

export function hush(): void {
  clearTimeout(timer);
  line?.remove();
  line = undefined;
}

export function say(text: string, kind: "ok" | "error" = "ok"): void {
  hush();
  const box = document.createElement("div");
  box.className = `flash ${kind}`;
  box.setAttribute("role", kind === "error" ? "alert" : "status");
  const words = document.createElement("span");
  box.append(words);
  if (kind === "error") {
    const close = document.createElement("button");
    close.type = "button";
    close.className = "secondary small";
    close.textContent = t("close");
    close.addEventListener("click", hush);
    box.append(close);
  }
  host().append(box);
  line = box;
  // A live region is read when its text changes, so the text comes after the region.
  setTimeout(() => (words.textContent = text), 30);
  if (kind === "ok") {
    const leave = () => (timer = setTimeout(() => box === line && hush(), STAY));
    box.addEventListener("pointerenter", () => clearTimeout(timer));
    box.addEventListener("pointerleave", leave);
    leave();
  }
}

/** The drawer that held the line has closed: keep it in view. */
export function rehost(): void {
  if (line && line.parentElement !== host()) host().append(line);
}
