// A list on a page: draws lib/list.ts into the page's `#items`, status line and "load more" button, the same way everywhere. The first
// load shows the table's own shape; a new search keeps the old rows, dimmed, until the answer; a failure says why and offers a retry.
import { onLangChange, t } from "../i18n/runtime";
import { errorText } from "@web/lib/api";
import { busy } from "@web/lib/dom";
import { $, emptyNote, failNote, liveTable, say, skeletonTable, type Column } from "./dom";
import { pagedList, type ListView, type Page } from "./list";

export interface ListPageOptions<T, X> {
  items?: HTMLElement;
  status?: HTMLElement;
  /** Absent on a page whose list comes whole. */
  more?: HTMLButtonElement;
  cols(): Column<T>[];
  key(row: T): string;
  open?(row: T): unknown;
  load(query: string, cursor: string | null): Promise<Page<T, X>>;
  /** The status line of a loaded list; "Showing 20" when left out. */
  count?(view: ListView<T, X>): string;
  /** Dictionary key of the text for no rows. */
  empty?: string;
  /** Dictionary key of the text before anything was searched. */
  idle?: string;
}

export function listPage<T, X = undefined>(o: ListPageOptions<T, X>) {
  const items = o.items ?? $("#items");
  const status = o.status ?? $("#list-status");
  let drawn: T[] | undefined; // the rows on screen
  let live: ReturnType<typeof liveTable<T>> | undefined; // and their table, while there is one
  items.tabIndex = -1;

  const countText = (v: ListView<T, X>): string => o.count?.(v) ?? (v.rows?.length ? t(v.next === null ? "listCount" : "listCountMore", { count: v.rows.length }) : "");

  function drawRows(rows: T[]): void {
    // A button at work is disabled, which takes its focus away: it still counts as where the person is.
    const at = items.contains(document.activeElement) ? document.activeElement : document.activeElement === document.body ? items.querySelector("button[aria-busy='true']") : null;
    if (!rows.length) {
      live = undefined;
      items.replaceChildren(emptyNote(o.empty));
    } else {
      const now = live ?? liveTable<T>(o.cols(), o.key, o.open);
      now.sync(rows);
      if (!live) items.replaceChildren(now.wrap);
      live = now;
    }
    drawn = rows;
    if (at && !items.contains(at)) items.focus({ preventScroll: true }); // the row it was in is gone
  }

  function draw(v: ListView<T, X>): void {
    status.classList.remove("bad");
    items.setAttribute("aria-busy", String(v.status === "loading"));
    status.textContent = v.status === "loading" ? t("listLoading") : v.status === "ready" ? countText(v) : "";
    if (o.more) o.more.hidden = !v.rows || v.next === null || v.status === "failed";
    items.querySelector(":scope > .fail")?.remove();
    if (v.rows) {
      if (v.rows !== drawn) drawRows(v.rows);
    } else {
      drawn = live = undefined;
      if (v.status === "loading") items.replaceChildren(skeletonTable(o.cols()));
      else items.replaceChildren(...(v.status === "idle" && o.idle ? [emptyNote(o.idle)] : []));
    }
    if (v.status === "failed")
      items.prepend(
        failNote(v.error, () => {
          void list.reload();
          items.focus({ preventScroll: true }); // the button is gone now
        }),
      );
    if (v.more === "failed") say(errorText(v.error), "error");
  }

  const list = pagedList<T, X>({ load: o.load, draw });

  o.more?.addEventListener("click", async () => {
    const before = drawn?.length ?? 0;
    await busy(o.more!, t("working"), () => list.more());
    // The last page takes the button away: the focus goes on to the first of the new rows.
    if (o.more!.hidden && drawn && drawn.length > before) items.querySelectorAll<HTMLElement>("tbody tr")[before]?.querySelector<HTMLElement>("button")?.focus();
  });
  onLangChange(() => {
    drawn = live = undefined;
    list.redraw();
  });

  return {
    ...list,
    /** Before the first question: the shape of the table, so the page does not change when its rows come. */
    prepare(): void {
      items.replaceChildren(skeletonTable(o.cols()));
      status.textContent = t("listLoading");
    },
    /** The columns are other ones now: the next draw builds the table anew. */
    reshape(): void {
      drawn = live = undefined;
    },
    /** Why a search was not sent, in the status line. */
    refuse(text: string): void {
      status.textContent = text;
      status.classList.add("bad");
    },
  };
}

/** The filter form: Enter or its button searches, a dropdown searches as soon as it changes. */
export function onFilter(search: () => unknown, form = $("#filters")): void {
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void search();
  });
  form.addEventListener("change", (ev) => {
    if (ev.target instanceof HTMLSelectElement) void search();
  });
}
