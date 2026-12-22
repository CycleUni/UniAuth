// The drawer of a row that has to be fetched (src/lib/detail.ts): it opens at once, and only the answer that is still wanted is drawn.
import { describe, expect, it, vi } from "vitest";
import { detailDrawer, type DetailView } from "../src/lib/detail";

interface Row {
  id: string;
  name: string;
}
const ada: Row = { id: "a", name: "Ada" };
const bob: Row = { id: "b", name: "Bob" };

/** Just enough of a modal dialog: like the real one, it tells `close` a moment later. */
class FakeDialog extends EventTarget {
  open = false;
  close() {
    this.open = false;
    queueMicrotask(() => this.dispatchEvent(new Event("close")));
  }
}

function setup() {
  const dlg = new FakeDialog();
  const requests: { key: string; answer(d: string): void; fail(e: unknown): void }[] = [];
  const drawn: DetailView<Row, string>[] = [];
  const panel = { dlg, open: vi.fn(() => void (dlg.open = true)) };
  const load = (key: string) => new Promise<string>((answer, fail) => requests.push({ key, answer, fail }));
  const view = detailDrawer<Row, string>(panel, { key: (r) => r.id, load, draw: (v) => void drawn.push(v) });
  return { dlg, panel, requests, drawn, view, last: () => drawn[drawn.length - 1] };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("detailDrawer", () => {
  it("opens at once with what the row knows, before any answer", async () => {
    const s = setup();
    void s.view.open(ada);
    expect(s.dlg.open).toBe(true);
    expect(s.drawn).toEqual([{ key: "a", seed: ada, status: "loading" }]);
    s.requests[0]!.answer("detail of a");
    await settle();
    expect(s.last()).toMatchObject({ status: "ready", detail: "detail of a" });
  });

  it("does nothing more when the same row is opened again", async () => {
    const s = setup();
    for (let i = 0; i < 4; i++) void s.view.open(ada);
    expect(s.requests).toHaveLength(1);
    s.requests[0]!.answer("x");
    await settle();
    void s.view.open(ada);
    expect(s.requests).toHaveLength(1);
    expect(s.panel.open).toHaveBeenCalledTimes(1);
    expect(s.drawn).toHaveLength(2);
  });

  it("shows only the last row asked for, whichever answer comes first", async () => {
    const s = setup();
    void s.view.open(ada);
    void s.view.open(bob);
    s.requests[1]!.answer("detail of b");
    await settle();
    s.requests[0]!.answer("detail of a");
    await settle();
    expect(s.last()).toMatchObject({ key: "b", detail: "detail of b" });
    expect(s.drawn.some((v) => v.detail === "detail of a")).toBe(false);
  });

  it("stays closed when it was closed while loading, for an answer and for a failure", async () => {
    for (const end of ["answer", "fail"] as const) {
      const s = setup();
      void s.view.open(ada);
      s.dlg.close();
      await settle();
      s.requests[0]![end]("late");
      await settle();
      expect(s.dlg.open).toBe(false);
      expect(s.drawn).toHaveLength(1);
      expect(s.view.current()).toBeUndefined();
    }
  });

  it("asks again when a row is opened again after closing, and the late close event does not drop it", async () => {
    const s = setup();
    void s.view.open(ada);
    s.dlg.close();
    void s.view.open(ada); // before the close event of the line above arrived
    await settle();
    s.requests[1]!.answer("second");
    s.requests[0]!.answer("first");
    await settle();
    expect(s.last()).toMatchObject({ status: "ready", detail: "second" });
  });

  it("keeps a failure in the drawer, and reload() tries again from the skeleton", async () => {
    const s = setup();
    void s.view.open(ada);
    s.requests[0]!.fail("offline");
    await settle();
    expect(s.dlg.open).toBe(true);
    expect(s.last()).toEqual({ key: "a", seed: ada, status: "failed", error: "offline" });
    void s.view.reload();
    expect(s.last()).toEqual({ key: "a", seed: ada, status: "loading" });
    s.requests[1]!.answer("ok");
    await settle();
    expect(s.last()).toMatchObject({ status: "ready", detail: "ok" });
  });

  it("reload() after an action keeps what is on screen until the new answer, and never reopens", async () => {
    const s = setup();
    void s.view.open(ada);
    s.requests[0]!.answer("before");
    await settle();
    const done = s.view.reload();
    expect(s.last()).toMatchObject({ status: "ready", detail: "before" });
    s.requests[1]!.answer("after");
    await done;
    expect(s.last()).toMatchObject({ status: "ready", detail: "after" });
    s.dlg.close();
    await settle();
    await s.view.reload();
    expect(s.requests).toHaveLength(2);
    expect(s.dlg.open).toBe(false);
  });

  it("redraw() draws the present state again (a language change), and nothing when closed", () => {
    const s = setup();
    s.view.redraw();
    expect(s.drawn).toHaveLength(0);
    void s.view.open(ada);
    s.view.redraw();
    expect(s.drawn).toHaveLength(2);
    expect(s.last()?.status).toBe("loading");
  });
});
