// DOM helpers: web's `$` and `show` plus the small element builders the admin lists use.
import { lang, t } from "../i18n/runtime";
import { joinClauses } from "@web/i18n/format";
import { $, show } from "@web/lib/dom";
export { $, show } from "@web/lib/dom";
import { confirmDialog } from "@web/lib/confirm";

/**
 * Ask before a consequential act, in the page's own dialog (not the browser's confirm()): a title and a confirm button that name
 * the act. `danger` (default) draws the confirm button as destructive and puts the focus on Cancel.
 */
export const ask = (title: string, text: string, ok: string, danger = true): Promise<boolean> =>
  confirmDialog({ title, text, ok, cancel: t("cancel"), danger });

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

export function button(label: string, onClick: () => unknown, cls = "secondary small"): HTMLButtonElement {
  const b = el("button", label, cls);
  b.type = "button";
  b.addEventListener("click", (ev) => {
    ev.stopPropagation(); // a button inside a clickable table row must not also open the row
    void onClick();
  });
  return b;
}

export type Tone = "ok" | "bad" | "warn";
/** A status pill (the table's state column). */
export function badge(text: string, tone?: Tone): HTMLSpanElement {
  return el("span", text, tone ? `badge ${tone}` : "badge");
}

/** The person as the list shows them: name and email, whichever exist. */
export const who = (u: { displayName?: string | null; email?: string | null }): string => joinClauses(lang, [u.displayName ?? "", u.email ?? ""]);

/** A "label | value" row of a definition list. */
export function fact(dl: HTMLElement, label: string, ...values: (string | Node)[]): void {
  const dd = el("dd");
  dd.append(...values);
  const row = el("div");
  row.append(el("dt", label), dd);
  dl.append(row);
}

export function code(text: string): HTMLElement {
  return el("code", text);
}

export interface Column<T> {
  /** Dictionary key of the header. */
  key: string;
  cell: (row: T) => string | Node;
  nowrap?: boolean;
}

/**
 * A dense table. A row with `onOpen` is clickable; for the keyboard and screen readers its first cell holds a real button (when that
 * cell is text; Enter and Space work natively), else the row itself takes the focus and answers Enter and Space.
 */
export function table<T>(cols: Column<T>[], rows: T[], onOpen?: (row: T) => unknown): HTMLElement {
  const wrap = el("div", undefined, "table-container");
  const tbl = el("table", undefined, onOpen ? "admin-table clickable" : "admin-table");
  const head = el("tr");
  for (const c of cols) {
    const th = el("th", t(c.key), c.nowrap ? "nowrap" : undefined);
    th.scope = "col";
    head.append(th);
  }
  const thead = el("thead");
  thead.append(head);
  const body = el("tbody");
  for (const r of rows) {
    const tr = el("tr");
    let button = false;
    cols.forEach((c, i) => {
      const td = el("td", undefined, c.nowrap ? "nowrap" : undefined);
      const content = c.cell(r);
      if (onOpen && i === 0 && typeof content === "string" && content !== "") {
        const b = el("button", content, "row-open");
        b.type = "button";
        td.append(b);
        button = true;
      } else td.append(content);
      tr.append(td);
    });
    if (onOpen) {
      tr.addEventListener("click", () => void onOpen(r));
      if (!button) {
        tr.tabIndex = 0;
        tr.addEventListener("keydown", (ev) => {
          if ((ev.key === "Enter" || ev.key === " ") && ev.target === tr) {
            ev.preventDefault(); // Space would scroll the page
            void onOpen(r);
          }
        });
      }
    }
    body.append(tr);
  }
  tbl.append(thead, body);
  wrap.append(tbl);
  return wrap;
}

/** Text that says the list is empty. */
export const emptyNote = (key = "listEmpty"): HTMLElement => el("p", t(key), "empty");

/** Value of a form control by id. */
export const val = (id: string): string => (document.getElementById(id) as HTMLInputElement).value.trim();
/** Lines of a textarea, trimmed, blanks dropped. */
export const lines = (text: string): string[] => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** A docked drawer (components/Drawer.astro): returns its body and open/close. */
export function drawer(id = "drawer") {
  const dlg = $<HTMLDialogElement>(`#${id}`);
  $(`#${id}-close`).addEventListener("click", () => dlg.close());
  return { dlg, body: $(`#${id}-body`), title: $(`#${id}-title`), open: () => dlg.showModal(), close: () => dlg.close() };
}

/**
 * A reason dialog (components/ReasonDialog.astro). `submit` gets the written reason; an empty one is refused here, a failure
 * stays in the dialog. Returns `open(text)`, `text` being the sentence that says what is about to happen.
 */
export function reasonDialog(id: string, submit: (reason: string) => Promise<void>, fail: (e: unknown) => string, requiredText: () => string) {
  const dlg = $<HTMLDialogElement>(`#${id}`);
  const msg = $(`#${id}-msg`);
  const reason = $<HTMLTextAreaElement>(`#${id}-reason`);
  const ok = $<HTMLButtonElement>(`#${id}-ok`);
  $(`#${id}-form`).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const why = reason.value.trim();
    if (!why) return show(msg, requiredText(), "error");
    ok.disabled = true;
    try {
      await submit(why);
      dlg.close();
    } catch (e) {
      show(msg, fail(e), "error");
    } finally {
      ok.disabled = false;
    }
  });
  $(`#${id}-cancel`).addEventListener("click", () => dlg.close());
  return {
    open(text: string) {
      reason.value = "";
      show(msg, "");
      $(`#${id}-text`).textContent = text;
      dlg.showModal();
    },
    setText(text: string) {
      $(`#${id}-text`).textContent = text;
    },
    dlg,
  };
}
