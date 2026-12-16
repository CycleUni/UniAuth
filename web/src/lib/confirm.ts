/** Whether a typed confirmation is one of the accepted phrases (the account's email, or the delete word of the language): outer spaces and case do not count. */
export function phraseMatches(typed: string, accepted: readonly string[]): boolean {
  const norm = (s: string) => s.trim().toLocaleLowerCase();
  const got = norm(typed);
  return got !== "" && accepted.some((a) => norm(a) !== "" && norm(a) === got);
}

export interface ConfirmOptions {
  title: string;
  text: string;
  /** The confirm button says what it does ("Remove", "Sign out", "Delete account"), never a bare OK. */
  ok: string;
  cancel: string;
  /** A destructive act: the confirm button is drawn as danger and the cancel button takes the focus. Default true. */
  danger?: boolean;
  /** Make the person type one of these phrases first (deleting an account): the confirm button stays disabled until it matches. */
  phrase?: { label: string; accepted: string[] };
}

let seq = 0;
/**
 * The page's own confirmation dialog (instead of the browser's `confirm()`, whose look and language the page cannot control).
 * Resolves true when the person pressed the confirm button, false on cancel or Esc. Built from text nodes only.
 */
export function confirmDialog(o: ConfirmOptions): Promise<boolean> {
  const id = `confirm-${++seq}`;
  const dlg = document.createElement("dialog");
  dlg.className = "confirm";
  dlg.setAttribute("aria-labelledby", `${id}-title`);
  dlg.setAttribute("aria-describedby", `${id}-text`);
  const form = document.createElement("form");
  form.method = "dialog";
  form.className = "stack";
  const h = document.createElement("h2");
  h.id = `${id}-title`;
  h.textContent = o.title;
  const p = document.createElement("p");
  p.id = `${id}-text`;
  p.textContent = o.text;
  form.append(h, p);
  const ok = document.createElement("button");
  ok.value = "ok";
  ok.className = o.danger === false ? "" : "danger";
  ok.textContent = o.ok;
  const cancel = document.createElement("button");
  cancel.value = "cancel";
  cancel.className = "secondary";
  cancel.textContent = o.cancel;
  let input: HTMLInputElement | undefined;
  if (o.phrase) {
    const field = document.createElement("div");
    field.className = "field";
    const label = document.createElement("label");
    label.htmlFor = `${id}-phrase`;
    label.textContent = o.phrase.label;
    input = document.createElement("input");
    input.id = `${id}-phrase`;
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    field.append(label, input);
    form.append(field);
    const accepted = o.phrase.accepted;
    const sync = () => (ok.disabled = !phraseMatches(input!.value, accepted));
    input.addEventListener("input", sync);
    sync();
  }
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(ok, cancel);
  form.append(actions);
  dlg.append(form);
  document.body.append(dlg);
  return new Promise((resolve) => {
    dlg.addEventListener(
      "close",
      () => {
        resolve(dlg.returnValue === "ok" && !ok.disabled);
        dlg.remove();
      },
      { once: true },
    );
    dlg.showModal();
    (input ?? (o.danger === false ? ok : cancel)).focus();
  });
}
