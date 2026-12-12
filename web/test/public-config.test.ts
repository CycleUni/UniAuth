// @ts-nocheck (node builtins and a plain .mjs; web/ has no @types/node)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPublicConfig, parseJsonc } from "../scripts/public-config.mjs";

describe("public config inlined at build time", () => {
  it("reads api/wrangler.jsonc (comments, URLs with //, trailing commas)", () => {
    expect(parseJsonc('{ "a": "https://x/y", // c\n "b": [1,], /* d */ }')).toEqual({ a: "https://x/y", b: [1] });
    const c = loadPublicConfig({});
    expect(c.about.cycleuni).toMatch(/^https:\/\/.+\/$/);
    expect(c.about.unibooks).toMatch(/^https:\/\//);
    expect(c.about.unicou).toMatch(/^https:\/\//);
    expect(typeof c.turnstile_site_key).toBe("string");
    expect(Array.isArray(c.google_client_ids)).toBe(true);
  });
  it("lets an environment variable win, and is null when the file is unreadable", () => {
    expect(loadPublicConfig({ TURNSTILE_SITE_KEY: "k", GOOGLE_CLIENT_IDS: "a,b,", APPLE_SERVICES_ID: "s" })).toMatchObject({
      turnstile_site_key: "k",
      google_client_ids: ["a", "b"],
      apple_services_id: "s",
      apple_enabled: true,
    });
    expect(loadPublicConfig({}, new URL("file:///nonexistent.jsonc"))).toBeNull();
  });
  it("a production build (UNIAUTH_PRODUCTION_BUILD=1) refuses a TODO or empty Turnstile site key; other builds do not", () => {
    const prod = { UNIAUTH_PRODUCTION_BUILD: "1" };
    expect(() => loadPublicConfig({ ...prod, TURNSTILE_SITE_KEY: "TODO_TURNSTILE_SITE_KEY" })).toThrow(/TURNSTILE_SITE_KEY/);
    expect(() => loadPublicConfig({ ...prod, TURNSTILE_SITE_KEY: "" })).toThrow(/TURNSTILE_SITE_KEY/);
    expect(() => loadPublicConfig({ ...prod, TURNSTILE_SITE_KEY: "0x4AAAAAAAreal" })).not.toThrow();
    expect(() => loadPublicConfig({ ...prod }, new URL("file:///nonexistent.jsonc"))).toThrow(/cannot be read/);
    // Not marked: the placeholder is fine (local dev, `npm run check`).
    expect(loadPublicConfig({ TURNSTILE_SITE_KEY: "TODO_x" })?.turnstile_site_key).toBe("TODO_x");
    expect(loadPublicConfig({ UNIAUTH_PRODUCTION_BUILD: "0", TURNSTILE_SITE_KEY: "TODO_x" })).not.toBeNull();
  });
  it("UNIAUTH_BUILD_ENV=staging reads env.staging.vars (not the production ones) and never falls back", () => {
    const staging = loadPublicConfig({ UNIAUTH_BUILD_ENV: "staging", UNIAUTH_PRODUCTION_BUILD: "1" });
    expect(staging.turnstile_site_key).toBe("1x00000000000000000000AA"); // Cloudflare's published always-passes test key
    expect(loadPublicConfig({ UNIAUTH_BUILD_ENV: "staging", TURNSTILE_SITE_KEY: "k" }).turnstile_site_key).toBe("k");
    expect(() => loadPublicConfig({ UNIAUTH_BUILD_ENV: "staging" }, new URL("file:///nonexistent.jsonc"))).toThrow();
    expect(loadPublicConfig({ UNIAUTH_BUILD_ENV: "other" }).turnstile_site_key).toBe(loadPublicConfig({}).turnstile_site_key);
  });
  it("only the consent step reads /config on load; every other page uses the inlined values", () => {
    const src = new URL("../src/", import.meta.url).pathname;
    const users: string[] = [];
    for (const dir of ["scripts", "lib"])
      for (const f of readdirSync(join(src, dir))) {
        const text = readFileSync(join(src, dir, f), "utf8").replace(/publicConfig\(\)/g, "");
        if (/\bconfig\(\)/.test(text)) users.push(`${dir}/${f}`);
      }
    expect(users.sort()).toEqual(["lib/api.ts", "scripts/authorize.ts"]);
  });
});
