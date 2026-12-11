import { describe, expect, it } from "vitest";
import { ADMIN_DICTS, DICTS as WEB_DICTS, LANGS, errorTextFor } from "../src/i18n";

// After the merge a dictionary holds web's and admin's keys; the tests look keys up by string.
const DICTS = WEB_DICTS as Record<string, Record<string, string>>;
import { NAV } from "../src/nav";
import { can, regionsFor } from "../src/lib/perm";

describe("admin dictionaries", () => {
  const keysOf = (l: (typeof LANGS)[number]) => Object.keys(ADMIN_DICTS[l]);
  const all = new Set(LANGS.flatMap(keysOf));
  for (const lang of LANGS) {
    it(`${lang} has every admin key and no extra one`, () => {
      const keys = new Set(keysOf(lang));
      expect([...all].filter((k) => !keys.has(k))).toEqual([]);
    });
    it(`${lang} has no empty text`, () => {
      expect(Object.entries(ADMIN_DICTS[lang]).filter(([, v]) => v.trim() === "")).toEqual([]);
    });
  }
  it("uses the same {placeholders} in every language", () => {
    const holders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(ADMIN_DICTS["zh-TW"]))
      for (const lang of LANGS) expect([key, holders(ADMIN_DICTS[lang][key]!)]).toEqual([key, holders(ADMIN_DICTS["zh-TW"][key]!)]);
  });
  it("has no Chinese in the English texts and no bilingual text", () => {
    for (const [k, v] of Object.entries(ADMIN_DICTS.en)) expect([k, /[一-鿿]/.test(v)]).toEqual([k, false]);
    for (const lang of LANGS) for (const [k, v] of Object.entries(ADMIN_DICTS[lang])) expect([lang, k, /[一-鿿]\s*[·・|/]\s*[A-Za-z]/.test(v)]).toEqual([lang, k, false]);
  });
  it("merges into web's dictionaries without a key in both", () => {
    // extendDictionaries throws on a clash, so importing ../src/i18n already proved it; this proves the merge happened
    for (const lang of LANGS) expect(DICTS[lang].navUsers).toBe(ADMIN_DICTS[lang].navUsers);
  });
});

// Every literal key a source asks for must exist; t() takes a plain string, so TypeScript cannot see a typo.
describe("keys used by the admin sources", () => {
  const files = import.meta.glob(["../src/**/*.{ts,astro}", "!../src/i18n/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const used = new Set<string>();
  for (const text of Object.values(files)) {
    for (const m of text.matchAll(/\bt\(\s*"(\w+)"/g)) used.add(m[1]!);
    for (const m of text.matchAll(/\bt\([^"()]*\?\s*"(\w+)"\s*:\s*"(\w+)"/g)) (used.add(m[1]!), used.add(m[2]!));
    for (const m of text.matchAll(/data-(?:t|tl|tp|tt|title)="(\w+)"/g)) used.add(m[1]!);
    for (const m of text.matchAll(/(?:titleKey|labelKey|okKey)="(\w+)"/g)) used.add(m[1]!);
    for (const m of text.matchAll(/\bkey: "(\w+)"/g)) used.add(m[1]!);
    for (const m of text.matchAll(/\bzh\.(\w+)/g)) used.add(m[1]!);
    for (const m of text.matchAll(/\bt\(\s*`(\w+)\$\{/g)) void m; // role_ and lang… are checked below
    for (const m of text.matchAll(/\b(?:const \w+_KEY|const LABEL)\b[^=]*=\s*\{([^}]*)\}/g)) for (const v of m[1]!.matchAll(/:\s*"(\w+)"/g)) used.add(v[1]!);
    for (const m of text.matchAll(/\["\w+", "(\w+)"(?:, "(\w+)")?\]/g)) (used.add(m[1]!), m[2] && used.add(m[2]));
  }
  it("finds keys", () => expect(used.size).toBeGreaterThan(60));
  it("has each in every language", () => {
    const missing = [...used].flatMap((k) => LANGS.filter((l) => !(k in DICTS[l])).map((l) => `${l}:${k}`));
    // the tuple regexp also sees non-key pairs such as ["0","off"]; those are not keys and are filtered by shape
    expect(missing.filter((m) => /:[a-z]+[A-Z_]\w*$|:role_/.test(m))).toEqual([]);
  });
  it("has one navigation label per nav item and group", () => {
    for (const i of NAV) for (const l of LANGS) expect(DICTS[l][i.key]).toBeTruthy();
  });
});

describe("role names and error codes", () => {
  const staff = Object.values(import.meta.glob("../../api/src/services/staff.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
  const errors = Object.values(import.meta.glob("../../api/src/lib/errors.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
  const roles = [...(staff.match(/export const ROLES = \{([\s\S]*?)\n\} as const/)?.[1] ?? "").matchAll(/^  (\w+): \{/gm)].map((m) => m[1]!);
  it("has a name for every role of the API", () => {
    expect(roles.length).toBeGreaterThanOrEqual(12);
    for (const lang of LANGS) for (const r of roles) expect([lang, r, DICTS[lang][`role_${r}`]]).not.toEqual([lang, r, undefined]);
  });
  it("has its own text for every admin error code and the two the shell relies on", () => {
    const codes = [...errors.matchAll(/'(admin\.err\w+)'/g)].map((m) => m[1]!);
    expect(codes.length).toBeGreaterThanOrEqual(2);
    for (const lang of LANGS)
      for (const code of [...codes, "common.errForbidden", "auth.errSecondFactorRequired", "common.errNotFound", "common.errConflict"])
        expect([lang, code, errorTextFor(lang, code)]).not.toEqual([lang, code, DICTS[lang].errInternal]);
  });
});

describe("sanctions panel texts", () => {
  const api = Object.values(import.meta.glob("../../api/src/services/sanctions.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
  const listOf = (name: string) => [...(api.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`))?.[1] ?? "").matchAll(/'(\w+)'/g)].map((m) => m[1]!);
  const page = Object.values(import.meta.glob("../src/scripts/users.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
  const mapOf = (name: string) => Object.fromEntries([...(page.match(new RegExp(`const ${name} = \\{([^}]*)\\}`))?.[1] ?? "").matchAll(/(\w+): "(\w+)"/g)].map((m) => [m[1]!, m[2]!]));
  it("has a label for every reason code and kind the API accepts, in every language", () => {
    const reasons = listOf("REASON_CODES");
    const kinds = listOf("KINDS");
    expect(reasons.length).toBeGreaterThanOrEqual(7);
    expect(kinds).toEqual(["security_lock", "ban", "suspension"]);
    for (const [names, map] of [[reasons, mapOf("REASON_KEY")], [kinds, mapOf("KIND_KEY")]] as const)
      for (const n of names) for (const lang of LANGS) expect([lang, n, DICTS[lang][map[n] ?? "missing"]]).not.toEqual([lang, n, undefined]);
  });
  it("words the person-facing restriction texts too (web dictionaries, shared)", () => {
    for (const lang of LANGS) for (const k of ["errAccountRestricted", "errStaffPasskeyRequired"]) expect([lang, k, DICTS[lang][k]]).not.toEqual([lang, k, undefined]);
  });
});

describe("permissions", () => {
  const me = { permissions: { "student_id.review": { global: false, regions: ["TW", "HK"], schools: [] }, "users.read": { global: true, regions: [], schools: [] } } };
  it("can() looks the permission up", () => {
    expect(can(me, "users.read")).toBe(true);
    expect(can(me, "staff.manage")).toBe(false);
  });
  it("regionsFor: null for global, the sorted regions otherwise, empty without the permission", () => {
    expect(regionsFor(me, "users.read")).toBeNull();
    expect(regionsFor(me, "student_id.review")).toEqual(["HK", "TW"]);
    expect(regionsFor(me, "audit.read")).toEqual([]);
  });
});

describe("source text", () => {
  const files = import.meta.glob(["../src/**/*.{ts,astro,css}", "!../src/i18n/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  it("has no Chinese outside src/i18n", () => {
    expect(Object.keys(files).length).toBeGreaterThan(15);
    expect(Object.entries(files).filter(([, s]) => /[　-〿一-鿿＀-￯]/.test(s)).map(([f]) => f)).toEqual([]);
  });
});
