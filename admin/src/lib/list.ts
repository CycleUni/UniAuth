// The state of a list that is asked for page by page: which filters it shows, which answer is still wanted, what may be asked next.
// A new search drops the answer of the one before it; the next page always uses the filters of the list on screen, never what is
// typed in the form by then; a second press while a page is on its way asks nothing. No DOM and no i18n here (test/list.test.ts);
// lib/listpage.ts draws it.
export interface Page<T, X = undefined> {
  rows: T[];
  /** What to pass for the page after this one; null when there is none. */
  next: string | null;
  /** Whatever else the answer carries (a total, a count). */
  extra?: X;
}
export interface ListView<T, X = undefined> {
  /** idle: nothing asked yet. The rows of the last list stay while a new one loads. */
  status: "idle" | "loading" | "ready" | "failed";
  rows?: T[];
  extra?: X;
  next: string | null;
  /** The next page: on its way, or refused (the rows stay either way). */
  more: "idle" | "loading" | "failed";
  /** Only when `status` or `more` is failed. */
  error?: unknown;
}

export function pagedList<T, X = undefined>(on: { load(query: string, cursor: string | null): Promise<Page<T, X>>; draw(view: ListView<T, X>): void }) {
  let view: ListView<T, X> = { status: "idle", next: null, more: "idle" };
  let query = "";
  let turn = 0; // the request whose answer is wanted
  let running: Promise<void> | undefined;

  const set = (next: ListView<T, X>): void => {
    view = next;
    on.draw(next);
  };

  async function ask(keepOnFailure: boolean): Promise<void> {
    const mine = ++turn;
    const asked = query;
    set({ ...view, status: "loading", more: "idle", error: undefined });
    let next: ListView<T, X>;
    try {
      const page = await on.load(asked, null);
      next = { status: "ready", rows: page.rows, extra: page.extra, next: page.next, more: "idle" };
    } catch (error) {
      // Rows of other filters would be a wrong answer to this search; the same list, asked again, may stay.
      next = keepOnFailure ? { ...view, status: "failed", error } : { status: "failed", next: null, more: "idle", error };
    }
    if (mine === turn) set(next);
  }

  return {
    current: () => view,
    /** The filters of the list on screen (or on its way). */
    query: () => query,
    /** Show the list of these filters. The very same question, still unanswered, is not asked twice. */
    start(filters: string): Promise<void> {
      if (view.status === "loading" && filters === query && running) return running;
      const same = filters === query && view.rows !== undefined;
      query = filters;
      return (running = ask(same));
    },
    /** Ask again for the list on screen: to retry a failure, or because it changed on the server. Rows stay until the answer. */
    reload: (): Promise<void> => (running = ask(view.rows !== undefined)),
    /** Add the next page. */
    async more(): Promise<void> {
      if (view.status !== "ready" || view.next === null || view.more === "loading") return;
      const mine = ++turn;
      set({ ...view, more: "loading", error: undefined });
      let next: (now: ListView<T, X>) => ListView<T, X>;
      try {
        const page = await on.load(query, view.next);
        next = (now) => ({ ...now, rows: [...(now.rows ?? []), ...page.rows], next: page.next, more: "idle" });
      } catch (error) {
        next = (now) => ({ ...now, more: "failed", error });
      }
      if (mine === turn) set(next(view));
    },
    /** Change the rows here, after an action whose result is known, without asking for the list again. */
    edit(change: (rows: T[], extra: X | undefined) => { rows: T[]; extra?: X }): void {
      if (view.rows) set({ ...view, ...change(view.rows, view.extra) });
    },
    /** Draw the present state again, for a language change. */
    redraw: (): void => on.draw(view),
  };
}
