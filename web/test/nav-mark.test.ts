import { describe, expect, it } from "vitest";
import { readingIndex } from "../src/lib/nav-mark";

describe("the section the page navigation marks", () => {
  // Overview, Profile, Sign-in methods, Devices; School, Products and Delete lie beyond the end of the scroll way.
  const stops = [0, 40, 500, 1000, 1400, 1550, 1650];
  const max = 1300;

  it("is the one its link scrolls to, also for a short step like the first", () => {
    expect([0, 40, 500, 1000].map((y) => readingIndex(stops, y, max))).toEqual([0, 1, 2, 3]);
  });
  it("gives every section that cannot reach the top its turn, the last one at the end", () => {
    const seen = new Set(Array.from({ length: max + 1 }, (_, y) => readingIndex(stops, y, max)));
    expect([...seen]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(readingIndex(stops, max, max)).toBe(6);
  });
  it("needs no special case when every section can be reached", () => {
    expect(readingIndex([0, 300, 600], 600, 900)).toBe(2);
    expect(readingIndex([0, 300, 600], 210, 900)).toBe(0);
  });
});
