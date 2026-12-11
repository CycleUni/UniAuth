import { describe, expect, it } from "vitest";
import { LANGS, translate, type Lang } from "../src/i18n";
import { restrictionView } from "../src/lib/restriction-view";

const view = (lang: Lang, body: Record<string, unknown>) =>
  restrictionView(body, (k, v) => translate(lang, k, v), (ms) => new Date(ms).toISOString().slice(0, 10));
const UNTIL = Date.UTC(2027, 0, 5);

describe("restrictionView (auth.errAccountRestricted)", () => {
  for (const lang of LANGS) {
    it(`${lang}: a security lock shows only the fixed text, never a public note or an appeal link`, () => {
      const v = view(lang, { kind: "security_lock", reasonCode: "security", publicNote: "SECRET NOTE", expiresAt: null, appealUrl: "https://a.example/x" });
      expect(v).toEqual({ lines: [translate(lang, "restrictedLock")], appeal: null });
      expect(JSON.stringify(v)).not.toContain("SECRET NOTE");
    });
    it(`${lang}: a ban shows the headline, the reason and the appeal link`, () => {
      const v = view(lang, { kind: "ban", reasonCode: "harassment", publicNote: "Be kind.", expiresAt: null, appealUrl: "https://a.example/appeal" });
      expect(v?.lines).toEqual([translate(lang, "restrictedBan"), translate(lang, "restrictedReason", { reason: "Be kind." })]);
      expect(v?.appeal).toEqual({ url: "https://a.example/appeal", label: translate(lang, "restrictedAppeal") });
    });
    it(`${lang}: a suspension also says until when`, () => {
      const v = view(lang, { kind: "suspension", reasonCode: "spam", publicNote: "Spam.", expiresAt: UNTIL, appealUrl: null });
      expect(v?.lines[0]).toBe(translate(lang, "restrictedSuspension", { until: "2027-01-05" }));
      expect(v?.lines[0]).toContain("2027-01-05");
      expect(v?.appeal).toBeNull();
    });
  }
  it("never links anything but https, and ignores a missing note", () => {
    expect(view("en", { kind: "ban", publicNote: " ", appealUrl: "javascript:alert(1)" })).toEqual({ lines: [translate("en", "restrictedBan")], appeal: null });
    expect(view("en", { kind: "ban", appealUrl: "http://a.example" })?.appeal).toBeNull();
    expect(view("en", { kind: "ban", appealUrl: "not a url" })?.appeal).toBeNull();
  });
  it("gives null for a body it does not know, so the caller falls back to the generic code text", () => {
    expect(view("en", {})).toBeNull();
    expect(view("en", { kind: "other" })).toBeNull();
    expect(view("en", { kind: "suspension", expiresAt: "x" })?.lines).toEqual([translate("en", "restrictedSuspensionOpen")]);
  });
});

describe("error texts added for standing", () => {
  it("every language has the generic restricted text and the staff passkey text", () => {
    for (const lang of LANGS) for (const k of ["errAccountRestricted", "errStaffPasskeyRequired"]) expect(translate(lang, k)).not.toBe(k);
  });
});
