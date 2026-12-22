import { describe, expect, it } from "vitest";
import { parseShape } from "../src/lib/shape";

describe("the remembered shape of the account page", () => {
  it("reads back what was written", () => {
    const shape = { width: 1280, rows: { "device-list": [67.4, 67.4], facts: [44] }, parts: ["required-hint"] };
    expect(parseShape(JSON.stringify(shape))).toEqual(shape);
  });
  it("is nothing for a missing or foreign value", () => {
    for (const text of [null, "", "{", "3", "null", "{}", '{"width":1}', '{"width":"1","rows":{}}']) expect(parseShape(text)).toBeNull();
  });
  it("drops what cannot be a height", () => {
    expect(parseShape('{"width":1,"rows":{"a":[1,"2",-3,1e9,null],"b":7},"parts":[1,"x"]}')).toEqual({ width: 1, rows: { a: [1], b: [] }, parts: ["x"] });
  });
});
