// The drawer of a table row whose detail has to be fetched. It opens at once with what the row already knows and is drawn again when
// the answer arrives; an answer that is no longer wanted (another row, a closed drawer, a newer reload) is dropped. The page's script
// only says how to load and how to draw. No DOM and no i18n here, so test/detail.test.ts can run it.
export interface DetailView<S, D> {
  key: string;
  /** What the row knew when it was opened. */
  seed: S;
  status: "loading" | "ready" | "failed";
  /** Only when ready. */
  detail?: D;
  /** Only when failed. */
  error?: unknown;
}

interface Panel {
  dlg: EventTarget & { readonly open: boolean };
  open(): void;
}

export function detailDrawer<S, D>(panel: Panel, on: { key(seed: S): string; load(key: string): Promise<D>; draw(view: DetailView<S, D>): void }) {
  let view: DetailView<S, D> | undefined;
  let turn = 0; // the request whose answer is wanted

  const set = (next: DetailView<S, D>): void => {
    view = next;
    on.draw(next);
  };

  async function fetchDetail({ key, seed }: DetailView<S, D>): Promise<void> {
    const mine = ++turn;
    let next: DetailView<S, D>;
    try {
      next = { key, seed, status: "ready", detail: await on.load(key) };
    } catch (error) {
      next = { key, seed, status: "failed", error };
    }
    if (mine === turn) set(next);
  }

  panel.dlg.addEventListener("close", () => {
    if (panel.dlg.open) return; // the event comes late: a row was opened again in between
    turn++;
    view = undefined;
  });

  return {
    current: () => view,
    /** Show a row. The one already shown (or loading) is left alone; one that failed is tried again. */
    async open(seed: S): Promise<void> {
      const key = on.key(seed);
      if (panel.dlg.open && view?.key === key && view.status !== "failed") return;
      const next: DetailView<S, D> = { key, seed, status: "loading" };
      set(next);
      if (!panel.dlg.open) panel.open();
      await fetchDetail(next);
    },
    /** Ask again: after an action (what is shown stays until the answer) or to retry a failure. Does nothing when the drawer is closed. */
    async reload(): Promise<void> {
      if (!view) return;
      if (view.status === "failed") set({ key: view.key, seed: view.seed, status: "loading" });
      await fetchDetail(view);
    },
    /** Draw the present state again, for a language change. */
    redraw(): void {
      if (view) on.draw(view);
    },
  };
}
