import { describe, expect, it } from "vitest";
import { buildAppleAssociation, buildAssetlinks } from "../scripts/well-known.mjs";
import affiliations from "../site-affiliations.json";

const wrangler = import.meta.glob("../../api/wrangler.jsonc", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const built = import.meta.glob("../dist/.well-known/assetlinks.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("site-affiliations.json -> assetlinks.json", () => {
  const statements = buildAssetlinks({ sites: affiliations.sites });
  const sites = statements.map((s) => s.target.site ?? "");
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
  it("drift: CLIENT_ORIGINS in wrangler vars has only listed sites, and exactly the listed Android certificates", () => {
    const list = (Object.values(wrangler)[0] ?? "").match(/"CLIENT_ORIGINS":\s*"([^"]*)"/)?.[1] ?? "";
    const origins = list.split(";").flatMap((p) => p.slice(p.indexOf("=") + 1).split(","));
    for (const o of origins.filter((x) => x.startsWith("https:"))) expect(sites).toContain(o);
    const hash = (print: string) => btoa(String.fromCharCode(...print.split(":").map((x) => parseInt(x, 16)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    expect(origins.filter((x) => x.startsWith("android:")).sort()).toEqual(affiliations.androidApps.flatMap((a) => a.sha256.map((f) => `android:apk-key-hash:${hash(f)}`)).sort());
  });
  const raw = Object.values(built)[0];
  it.skipIf(!raw)("dist/.well-known/assetlinks.json is the generated content", () => {
    expect(JSON.parse(raw as string)).toEqual(buildAssetlinks(affiliations));
  });
});

describe("site-affiliations.json: the products' apps", () => {
  it("an Android app is listed with its certificates, and left out while it has none", () => {
    const print = Array.from({ length: 32 }, () => "AB").join(":");
    const app = (sha256: string[]) => buildAssetlinks({ sites: [], androidApps: [{ package: "com.cycleuni.unicou", sha256 }] });
    expect(app([])).toEqual([]);
    expect(app([print])).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
        target: { namespace: "android_app", package_name: "com.cycleuni.unicou", sha256_cert_fingerprints: [print] },
      },
    ]);
  });
  it("the committed entries have the platforms' shapes", () => {
    for (const id of affiliations.iosApps) expect(id).toMatch(/^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/);
    for (const a of affiliations.androidApps as { package: string; sha256: string[] }[]) {
      expect(a.package).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
      for (const f of a.sha256) expect(f).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    }
  });
  it("iOS apps are named for web credentials only", () =>
    expect(buildAppleAssociation(affiliations)).toEqual({ webcredentials: { apps: ["B77T3HT7Y9.com.cycleuni.unicou"] } }));
});
