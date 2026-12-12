import { describe, expect, it } from "vitest";
import { buildAssetlinks } from "../scripts/well-known.mjs";
import affiliations from "../site-affiliations.json";

const wrangler = import.meta.glob("../../api/wrangler.jsonc", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const built = import.meta.glob("../dist/.well-known/assetlinks.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("site-affiliations.json -> assetlinks.json", () => {
  const statements = buildAssetlinks(affiliations.sites);
  const sites = statements.map((s: { target: { site: string } }) => s.target.site);
  it("every target is an https origin, no duplicates", () => {
    for (const s of sites) expect(new URL(s).origin).toBe(s), expect(s).toMatch(/^https:\/\//);
    expect(new Set(sites).size).toBe(sites.length);
  });
  it("includes cycleuni.com and unibooks.app", () => {
    expect(sites).toContain("https://cycleuni.com");
    expect(sites).toContain("https://unibooks.app");
  });
  it("statement shape is the get_login_creds delegation", () => {
    for (const s of statements) expect(s).toEqual({ relation: ["delegate_permission/common.get_login_creds"], target: { namespace: "web", site: s.target.site } });
  });
  it("drift: the About origins in wrangler vars (except the undecided UniCou one) are listed", () => {
    const text = Object.values(wrangler)[0] ?? "";
    for (const k of ["ABOUT_CYCLEUNI", "ABOUT_UNIBOOKS"]) {
      const url = text.match(new RegExp(`"${k}":\\s*"([^"]+)"`))?.[1];
      expect(sites).toContain(new URL(url ?? "").origin);
    }
  });
  const raw = Object.values(built)[0];
  it.skipIf(!raw)("dist/.well-known/assetlinks.json is the generated content", () => {
    expect(JSON.parse(raw as string)).toEqual(statements);
  });
});
