import { onLangChange, t } from "../i18n/runtime";

// Local checks before a form is sent, from the attributes the fields already carry (required, type=email, minlength, maxlength;
// data-match names the field this one repeats, such as the new password typed twice).
// The forms are `novalidate` (the browser's own bubbles are not translated and are not announced the same way everywhere): the message
// goes in the field's own error line (components/Field.astro), the input gets aria-invalid, and the first bad field takes the focus.
// The server still decides; this only saves a round trip and says which field.

type Problem = { key: "fieldRequired" | "fieldEmail" | "fieldMinLength" | "fieldMaxLength" | "fieldPasswordMismatch"; n?: number };
const shown = new Map<HTMLInputElement, Problem>();

function problemOf(input: HTMLInputElement): Problem | null {
  const v = input.type === "password" ? input.value : input.value.trim();
  if (v === "") return input.required ? { key: "fieldRequired" } : null;
  if (input.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { key: "fieldEmail" };
  const len = [...v].length;
  if (input.minLength > 0 && len < input.minLength) return { key: "fieldMinLength", n: input.minLength };
  if (input.maxLength > 0 && len > input.maxLength) return { key: "fieldMaxLength", n: input.maxLength };
  if (input.dataset.match && v !== (document.getElementById(input.dataset.match) as HTMLInputElement).value) return { key: "fieldPasswordMismatch" };
  return null;
}

function paint(input: HTMLInputElement, p: Problem | null): void {
  const line = document.getElementById(`${input.id}-err`);
  if (p) shown.set(input, p);
  else shown.delete(input);
  if (line) {
    line.textContent = p ? t(p.key, p.n === undefined ? undefined : { n: String(p.n) }) : "";
    line.hidden = !p;
  }
  if (p) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

/** Check every field of the form; shows each problem, focuses the first bad field, and says whether the form may be sent. */
export function validateForm(form: HTMLElement): boolean {
  let first: HTMLInputElement | undefined;
  for (const input of form.querySelectorAll<HTMLInputElement>("input, select")) {
    if (input.type === "hidden" || input.type === "checkbox" || !input.id) continue;
    // One that made way for a school sign-in (lib/school-mode.ts) asks for nothing.
    const p = input.closest?.("[data-away]") ? null : problemOf(input);
    paint(input, p);
    if (p && !first) first = input;
    if (!input.dataset.validating) {
      input.dataset.validating = "1";
      input.addEventListener("input", () => {
        // The field that repeats this one is judged again too: either of the two may be the one corrected.
        for (const el of [...shown.keys()]) if (el === input || el.dataset.match === input.id) paint(el, problemOf(el));
      });
    }
  }
  first?.focus();
  return !first;
}

// The messages are written by the script: a language change writes them again.
onLangChange(() => {
  for (const [input, p] of shown) paint(input, p);
});
