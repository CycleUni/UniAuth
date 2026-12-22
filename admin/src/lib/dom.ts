// DOM helpers: web's `$` and `show` plus the small element builders the admin lists use.
import { fmtTime, lang, t } from "../i18n/runtime";
import { joinClauses } from "@web/i18n/format";
import { errorText } from "@web/lib/api";
import { $, busy, show } from "@web/lib/dom";
export { $, show } from "@web/lib/dom";
import { confirmDialog } from "@web/lib/confirm";
import { syncList } from "@web/lib/lists";
import { rehost, say, working } from "./flash";
export { hush, say } from "./flash";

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

/**
 * Send an action from a button: the button is busy meanwhile (web's `busy`: a second press does nothing), `others` that would
 * contradict it are only disabled, and a failure is told by `fail` (the line at the bottom unless the form has its own).
 */
export async function act(button: HTMLButtonElement, work: () => Promise<unknown>, fail: (text: string) => void = (text) => say(text, "error"), others: HTMLButtonElement[] = []): Promise<void> {
  if (button.disabled) return;
  for (const b of others) b.disabled = true;
  const done = working(t("working"));
  await busy(button, t("working"), async () => {
    try {
      await work();
    } catch (e) {
      fail(errorText(e));
    } finally {
      done();
    }
  });
  for (const b of others) b.disabled = false;
}

/** A time in a table: digits only, so a column of them lines up; the page's usual wording is the tooltip. */
export function stamp(ms: number | null | undefined): string | Node {
  if (!ms) return t("never");
  const time = el(
    "time",
    new Intl.DateTimeFormat(lang, { year: "numeric", month: lang === "en" ? "short" : "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms),
  );
  time.dateTime = new Date(ms).toISOString();
  time.title = fmtTime(ms);
  return time;
}

/** An identifier that may break after its dots and underscores, not in the middle of a word. */
export function breakable(text: string): HTMLElement {
  const node = el("code");
  for (const part of text.split(/(?<=[._])/)) node.append(part, el("wbr"));
  return node;
}

/** A bar in place of something still loading, in the line box of the text to come. */
export const bar = (cls = ""): HTMLElement => el("span", undefined, `skeleton ${cls}`.trim());

/** Something could not be loaded: why, and a button to try again. */
export function failNote(error: unknown, retry: () => unknown): HTMLElement {
  const box = el("div", undefined, "fail");
  const text = el("p", errorText(error), "msg error");
  text.setAttribute("role", "alert");
  box.append(text, button(t("retry"), retry, "secondary"));
  return box;
}

export interface Column<T> {
  /** Dictionary key of the header. */
  key: string;
  cell?: (row: T) => string | Node;
  /** Instead of `cell`: the column that names the row. It is the button that opens the row, with the lines under it. */
  title?: (row: T) => string;
  subs?: (row: T) => (string | null | undefined)[];
  /**
   * Where the cell goes when there is no room for columns and each row becomes a block: `title` heads it (implied by `title` above),
   * `corner` is right of that, `foot` a line of its own without a label (buttons). Anything else is a "label  value" line.
   */
  at?: "title" | "corner" | "foot";
  /** Width of the column in a table (admin.css .w-…); the others share what is left. */
  w?: "date" | "state" | "act" | "code" | "wide";
  /** Lines of the title cell while it loads (default 2). */
  lines?: number;
}

/** Rows and columns, or where there is no room (a phone, a drawer) one block per row: the style sheet decides by the width of the box. */
function frame<T>(cols: Column<T>[], cls: string): { wrap: HTMLElement; body: HTMLElement; line: () => HTMLElement; cell: (c: Column<T>) => HTMLElement } {
  const wrap = el("div", undefined, "table-container");
  const tbl = el("table", undefined, `admin-table ${cls}`.trim());
  // Said outright: a browser stops treating a table as one once its rows are laid out as blocks.
  const role = <E extends HTMLElement>(node: E, name: string): E => (node.setAttribute("role", name), node);
  role(tbl, "table");
  const head = role(el("tr"), "row");
  for (const c of cols) {
    const th = role(el("th", t(c.key), c.w ? `w-${c.w}` : undefined), "columnheader");
    th.scope = "col";
    head.append(th);
  }
  const thead = role(el("thead"), "rowgroup");
  thead.append(head);
  const body = role(el("tbody"), "rowgroup");
  tbl.append(thead, body);
  wrap.append(tbl);
  return {
    wrap,
    body,
    line: () => role(el("tr"), "row"),
    cell: (c) => {
      const td = role(el("td", undefined, c.title ? "at-title" : c.at ? `at-${c.at}` : undefined), "cell");
      if (!c.title && !c.at) td.dataset.label = t(c.key);
      return td;
    },
  };
}

/**
 * A dense table whose rows can be drawn again: a row whose data did not change stays the same element (web's `syncList`), with its focus
 * and a button that is at work. With `onOpen` a click anywhere on a row opens it, and its title is the button for the keyboard and
 * screen readers.
 */
export function liveTable<T>(cols: Column<T>[], keyOf: (row: T) => string, onOpen?: (row: T) => unknown): { wrap: HTMLElement; sync(rows: T[]): void } {
  const f = frame(cols, onOpen ? "clickable" : "");
  const draw = (r: T): HTMLElement => {
    const tr = f.line();
    for (const c of cols) {
      const td = f.cell(c);
      if (c.title) {
        const name = el(onOpen ? "button" : "strong", c.title(r), onOpen ? "row-open" : undefined);
        if (name instanceof HTMLButtonElement) name.type = "button";
        td.append(name, ...(c.subs?.(r) ?? []).filter((x): x is string => !!x).map((x) => el("span", x, "sub")));
      } else {
        const content = c.cell?.(r) ?? "";
        if (content === "") td.classList.add("void");
        else td.append(content);
      }
      tr.append(td);
    }
    if (onOpen)
      tr.addEventListener("click", () => {
        if (getSelection()?.toString()) return; // copying an address, not opening the row
        void onOpen(r);
      });
    return tr;
  };
  return { wrap: f.wrap, sync: (rows) => syncList(f.body, rows.map((r) => ({ key: keyOf(r), state: r, draw: () => draw(r) }))) };
}

/** A table drawn once. */
export function table<T>(cols: Column<T>[], rows: T[], keyOf: (row: T) => string): HTMLElement {
  const live = liveTable(cols, keyOf);
  live.sync(rows);
  return live.wrap;
}

/** The same table before its rows are known: real headers, a bar in every line box. Hidden from screen readers; the status line speaks. */
export function skeletonTable<T>(cols: Column<T>[], rows = 8): HTMLElement {
  const f = frame(cols, "loading");
  f.wrap.setAttribute("aria-hidden", "true");
  for (let i = 0; i < rows; i++) {
    const tr = f.line();
    for (const c of cols) {
      const td = f.cell(c);
      if (c.title) {
        td.append(bar("name"));
        for (let n = 1; n < (c.lines ?? 2); n++) {
          const sub = el("span", undefined, "sub");
          sub.append(bar());
          td.append(sub);
        }
      } else td.append(bar());
      tr.append(td);
    }
    f.body.append(tr);
  }
  return f.wrap;
}

/** Text that says the list is empty. */
export const emptyNote = (key = "listEmpty"): HTMLElement => el("p", t(key), "empty");

/** Value of a form control by id. */
export const val = (id: string): string => (document.getElementById(id) as HTMLInputElement).value.trim();
/** Lines of a textarea, trimmed, blanks dropped. */
export const lines = (text: string): string[] => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/**
 * A docked drawer (components/Drawer.astro): its body and open/close. `from` names the row it was opened for: when the drawer closes and
 * the browser has nowhere to put the focus back (the list was drawn again, or the row was clicked), it goes to that row, else to the page.
 */
export function drawer(id = "drawer") {
  const dlg = $<HTMLDialogElement>(`#${id}`);
  let key: string | undefined;
  $(`#${id}-close`).addEventListener("click", () => dlg.close());
  dlg.addEventListener("close", () => {
    rehost();
    if (dlg.open || (document.activeElement && document.activeElement !== document.body)) return;
    const row = key === undefined ? null : document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"] .row-open`);
    (row ?? $("#main")).focus({ preventScroll: true });
  });
  return {
    dlg,
    body: $(`#${id}-body`),
    title: $(`#${id}-title`),
    from(row: string | undefined) {
      key = row;
    },
    open() {
      dlg.showModal();
      dlg.scrollTop = 0;
    },
    close: () => dlg.close(),
  };
}

/**
 * A reason dialog (components/ReasonDialog.astro). `submit` gets the written reason; an empty one is refused here, a failure
 * stays in the dialog. What `submit` gives back runs once the dialog is closed (saying so, drawing the result). Returns `open(text)`,
 * `text` being the sentence that says what is about to happen.
 */
export function reasonDialog(id: string, submit: (reason: string) => Promise<(() => unknown) | undefined>, requiredText: () => string) {
  const dlg = $<HTMLDialogElement>(`#${id}`);
  const msg = $(`#${id}-msg`);
  const reason = $<HTMLTextAreaElement>(`#${id}-reason`);
  const ok = $<HTMLButtonElement>(`#${id}-ok`);
  let turn = 0; // an answer that comes after the dialog was closed (and perhaps opened for something else) does not touch it
  $(`#${id}-form`).addEventListener("submit", (ev) => {
    ev.preventDefault();
    const why = reason.value.trim();
    if (!why) {
      show(msg, requiredText(), "error");
      return reason.focus();
    }
    const mine = turn;
    const here = () => mine === turn && dlg.open;
    void act(
      ok,
      async () => {
        const done = await submit(why);
        if (here()) dlg.close();
        void done?.();
      },
      (text) => (here() ? show(msg, text, "error") : say(text, "error")),
    );
  });
  $(`#${id}-cancel`).addEventListener("click", () => dlg.close());
  return {
    open(text: string) {
      turn++;
      reason.value = "";
      show(msg, "");
      $(`#${id}-text`).textContent = text;
      dlg.showModal();
    },
    dlg,
  };
}
