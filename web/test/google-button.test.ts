// @ts-nocheck (node builtins; web/ has no @types/node)
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// login.ts shows Google's own button once its frame has a size, and Google sizes the frame only after drawing the button in it. A frame
// under visibility: hidden or display: none is never drawn, so hiding the box that way keeps our fallback there for good.
it("keeps Google's button painted while it waits unseen", () => {
  const css = readFileSync(new URL("../src/styles/account.css", import.meta.url), "utf8");
  const rule = css.match(/\n\.google-fedcm \{([^}]*opacity[^}]*)\}/)?.[1].replace(/\/\*[\s\S]*?\*\//g, "");
  expect(rule).toMatch(/opacity: 0;/);
  expect(rule).not.toMatch(/visibility|display: none/);
});
