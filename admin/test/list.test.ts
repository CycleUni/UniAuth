// A paged list (src/lib/list.ts): only the answer that is still wanted is drawn, pages use the filters on screen, nothing is asked twice.
import { describe, expect, it } from "vitest";
import { pagedList, type ListView, type Page } from "../src/lib/list";

function setup() {
  const asked: { query: string; cursor: string | null; answer(p: Page<number, number>): void; fail(e: unknown): void }[] = [];
  let last!: ListView<number, number>;
  const list = pagedList<number, number>({
    load: (query, cursor) => new Promise((answer, fail) => asked.push({ query, cursor, answer, fail })),
    draw: (v) => void (last = v),
  });
  return { list, asked, last: () => last };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("pagedList", () => {
  it("drops the answer of an older search that comes last", async () => {
    const s = setup();
    void s.list.start("q=a");
    void s.list.start("q=b");
    s.asked[1]!.answer({ rows: [2], next: null });
    await settle();
    s.asked[0]!.answer({ rows: [1], next: null });
    await settle();
    expect(s.last()).toMatchObject({ status: "ready", rows: [2] });
  });
  it("does not ask the same question twice while it is unanswered", () => {
    const s = setup();
    for (let i = 0; i < 3; i++) void s.list.start("q=a");
    expect(s.asked).toHaveLength(1);
  });
  it("asks for the next page once per press, with the filters on screen, and keeps the extra of the first page", async () => {
    const s = setup();
    void s.list.start("q=a");
    s.asked[0]!.answer({ rows: [1], next: "c1", extra: 9 });
    await settle();
    for (let i = 0; i < 3; i++) void s.list.more();
    expect(s.asked).toHaveLength(2);
    expect(s.asked[1]).toMatchObject({ query: "q=a", cursor: "c1" });
    s.asked[1]!.answer({ rows: [2], next: null });
    await settle();
    expect(s.last()).toMatchObject({ rows: [1, 2], next: null, extra: 9, more: "idle" });
  });
  it("drops a next page when a new search started meanwhile", async () => {
    const s = setup();
    void s.list.start("q=a");
    s.asked[0]!.answer({ rows: [1], next: "c1" });
    await settle();
    void s.list.more();
    void s.list.start("q=b");
    s.asked[2]!.answer({ rows: [3], next: null });
    s.asked[1]!.answer({ rows: [2], next: null });
    await settle();
    expect(s.last()).toMatchObject({ status: "ready", rows: [3], more: "idle" });
  });
  it("keeps the rows when the next page fails and can ask again", async () => {
    const s = setup();
    void s.list.start("");
    s.asked[0]!.answer({ rows: [1], next: "c1" });
    await settle();
    void s.list.more();
    s.asked[1]!.fail("x");
    await settle();
    expect(s.last()).toMatchObject({ status: "ready", rows: [1], next: "c1", more: "failed", error: "x" });
    void s.list.more();
    expect(s.asked).toHaveLength(3);
  });
  it("keeps the rows when a reload fails, not when another search does", async () => {
    const s = setup();
    void s.list.start("q=a");
    s.asked[0]!.answer({ rows: [1], next: null });
    await settle();
    void s.list.reload();
    s.asked[1]!.fail("x");
    await settle();
    expect(s.last()).toMatchObject({ status: "failed", rows: [1] });
    void s.list.start("q=b");
    s.asked[2]!.fail("y");
    await settle();
    expect(s.last()).toMatchObject({ status: "failed", error: "y" });
    expect(s.last().rows).toBeUndefined();
  });
  it("keeps an edit made while the next page was on its way", async () => {
    const s = setup();
    void s.list.start("");
    s.asked[0]!.answer({ rows: [1, 2], next: "c1" });
    await settle();
    void s.list.more();
    s.list.edit((rows) => ({ rows: rows.filter((r) => r !== 1) }));
    s.asked[1]!.answer({ rows: [3], next: null });
    await settle();
    expect(s.last().rows).toEqual([2, 3]);
  });
});
