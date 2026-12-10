import { describe, expect, it } from "vitest";
import { maskEmail, schoolName } from "../src/lib/school-view";

const ntu = { name: "NTU", translations: { "zh-TW": { name: "國立臺灣大學" }, en: { name: "National Taiwan University" } } };

describe("schoolName", () => {
  it("uses the translation of the language, zh-HK falling back to zh-TW, then the registry name", () => {
    expect(schoolName(ntu, "en", "?")).toBe("National Taiwan University");
    expect(schoolName(ntu, "zh-TW", "?")).toBe("國立臺灣大學");
    expect(schoolName(ntu, "zh-HK", "?")).toBe("國立臺灣大學");
    expect(schoolName({ name: "NTU", translations: {} }, "en", "?")).toBe("NTU");
  });
  it("uses the fallback for a school the map does not have", () => expect(schoolName(undefined, "en", "Unknown")).toBe("Unknown"));
});

describe("maskEmail", () => {
  it("keeps the first character and the domain", () => {
    expect(maskEmail("n12345@ntu.edu.tw")).toBe("n***@ntu.edu.tw");
    expect(maskEmail("a@b.edu")).toBe("a***@b.edu");
  });
  it("shows nothing for a missing or malformed address", () => {
    expect(maskEmail(null)).toBe("");
    expect(maskEmail("")).toBe("");
    expect(maskEmail("@x.edu")).toBe("");
    expect(maskEmail("nodomain")).toBe("");
  });
});
