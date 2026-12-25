// The visual tokens (src/styles/tokens.css) and the hosted pages' style sheets: contrast (docs/05 sections 3 and 12) and type sizes.
// @ts-expect-error web/ has no @types/node
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dir = new URL("../src/styles/", import.meta.url);
const read = (file: string): string => readFileSync(new URL(file, dir), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = read("tokens.css");

type Vars = Record<string, string>;
const declarations = (css: string): Vars => Object.fromEntries([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const darkAt = tokens.indexOf("@media (prefers-color-scheme: dark)");
const light = declarations(tokens.slice(0, darkAt));
const themes: Record<string, Vars> = { light, dark: { ...light, ...declarations(tokens.slice(darkAt)) } };

/** The colour a token comes down to, through any var(). */
function hex(vars: Vars, name: string): string {
  const value = vars[name] ?? "";
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  if (alias) return hex(vars, alias[1]);
  if (!/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`${name} is not a #rrggbb colour: "${value}"`);
  return value;
}

/** WCAG 2 relative luminance and contrast ratio. */
function luminance(colour: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(colour.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = 4.5;
const GRAPHIC = 3;
/** [foreground, grounds it is used on, the least ratio] */
const PAIRS: [string, string[], number][] = [
  ["--ink", ["--surface", "--paper", "--sunken"], TEXT],
  ["--ink-2", ["--surface", "--paper", "--sunken"], TEXT],
  ["--muted", ["--surface", "--paper", "--sunken"], TEXT],
  ["--on-ink", ["--ink", "--primary", "--primary-hover"], TEXT],
  ["--danger", ["--surface", "--danger-bg"], TEXT],
  ["--warn", ["--surface", "--warn-bg"], TEXT],
  ["--ok", ["--surface", "--ok-bg"], TEXT],
  ["--line-strong", ["--surface", "--paper"], GRAPHIC],
  ["--signal", ["--surface", "--paper"], GRAPHIC],
];

describe("contrast of the colour tokens", () => {
  it("computes the WCAG ratio", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#e5533c", "#ffffff")).toBeCloseTo(3.73, 2); // docs/05 section 3
  });

  for (const [theme, vars] of Object.entries(themes)) {
    it.each(PAIRS.flatMap(([fg, grounds, least]) => grounds.map((bg) => [fg, bg, least] as const)))(`${theme}: %s on %s is at least %s:1`, (fg, bg, least) => {
      expect(contrast(hex(vars, fg), hex(vars, bg))).toBeGreaterThanOrEqual(least);
    });
  }
});

describe("type sizes", () => {
  it("come from the token scale", () => {
    const off: string[] = [];
    for (const file of (readdirSync(dir) as string[]).filter((f) => f.endsWith(".css") && f !== "tokens.css")) {
      // A size relative to the text around it (em, %) is fine; an absolute one is a token.
      for (const m of read(file).matchAll(/(?<![\w-])font(?:-size)?:[^;}]*?\d(?:px|rem|pt)\b[^;}]*/g)) off.push(`${file}: ${m[0]}`);
    }
    expect(off).toEqual([]);
  });
});
