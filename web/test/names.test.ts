import { describe, expect, it } from "vitest";
import { composeName } from "../src/lib/names";

describe("composeName", () => {
  it("puts the family name first, without a space, for Chinese", () => {
    expect(composeName("\u606d\u7165", "\u5468")).toBe("\u5468\u606d\u7165");
  });
  it("puts the given name first, with a space, otherwise", () => {
    expect(composeName("Eddie", "Lin")).toBe("Eddie Lin");
  });
  it("copes with one name missing", () => {
    expect(composeName("Eddie", " ")).toBe("Eddie");
    expect(composeName("", "\u5468")).toBe("\u5468");
  });
});
