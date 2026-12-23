import { describe, expect, it } from "vitest";
import { cleanUsername, composeName, initialOf } from "../src/lib/names";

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

describe("cleanUsername", () => {
  it("drops the @ the field already shows, and outer spaces", () => {
    expect(cleanUsername("@ken")).toBe("ken");
    expect(cleanUsername("  @ken ")).toBe("ken");
    expect(cleanUsername("@@ ken")).toBe("ken");
    expect(cleanUsername("＠ken")).toBe("ken"); // the full-width one a Chinese input method types
    expect(cleanUsername("ken")).toBe("ken");
    expect(cleanUsername("@")).toBe("");
  });
  it("leaves an @ elsewhere for the server to refuse", () => {
    expect(cleanUsername("ken@example.com")).toBe("ken@example.com");
  });
});

describe("initialOf", () => {
  it("is the first character, whole and in capitals", () => {
    expect(initialOf(" ken")).toBe("K");
    expect(initialOf("王小明")).toBe("王");
    expect(initialOf("😀x")).toBe("😀");
    expect(initialOf("  ")).toBe("");
  });
});
