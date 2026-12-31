import { describe, expect, it } from "vitest";
import { LANGS, translate, type Lang } from "../src/i18n";
import wrangler from "../../api/wrangler.jsonc?raw";
import { SUPPORT_EMAILS, supportOf } from "../src/lib/products";
import { restrictionView } from "../src/lib/restriction-view";

const view = (lang: Lang, body: Record<string, unknown>) =>
  restrictionView(body, (k, v) => translate(lang, k, v), (ms) => new Date(ms).toISOString().slice(0, 10));
const viewFor = (lang: Lang, body: Record<string, unknown>, support?: string) =>
  restrictionView(body, (k, v) => translate(lang, k, v), (ms) => new Date(ms).toISOString().slice(0, 10), support);
const UNTIL = Date.UTC(2027, 0, 5);

describe("restrictionView (auth.errAccountRestricted)", () => {
  for (const lang of LANGS) {
    it(`${lang}: a security lock shows only the fixed text, never a public note or an appeal link`, () => {
      const v = view(lang, { kind: "security_lock", reasonCode: "security", publicNote: "SECRET NOTE", expiresAt: null, appealUrl: "https://a.example/x" });
      expect(v).toEqual({ lines: [translate(lang, "restrictedLock")], appeal: null, contact: null });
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
    expect(view("en", { kind: "ban", publicNote: " ", appealUrl: "javascript:alert(1)" })).toEqual({ lines: [translate("en", "restrictedBan")], appeal: null, contact: null });
    expect(view("en", { kind: "ban", appealUrl: "http://a.example" })?.appeal).toBeNull();
    expect(view("en", { kind: "ban", appealUrl: "not a url" })?.appeal).toBeNull();
  });
  it("gives null for a body it does not know, so the caller falls back to the generic code text", () => {
    expect(view("en", {})).toBeNull();
    expect(view("en", { kind: "other" })).toBeNull();
    expect(view("en", { kind: "suspension", expiresAt: "x" })?.lines).toEqual([translate("en", "restrictedSuspensionOpen")]);
  });
});

describe("a security lock's way to support", () => {
  for (const lang of LANGS) {
    it(`${lang}: the text that says to contact support comes with the mailbox, and still no note or appeal link`, () => {
      const v = viewFor(lang, { kind: "security_lock", publicNote: "SECRET NOTE", appealUrl: "https://a.example/x" }, supportOf(undefined));
      expect(v).toEqual({ lines: [translate(lang, "restrictedLock")], appeal: null, contact: { address: "support@cycleuni.com", label: translate(lang, "restrictedSupport") } });
    });
  }
});

describe("error texts added for standing", () => {
  it("every language has the generic restricted text and the staff passkey text", () => {
    for (const lang of LANGS) for (const k of ["errAccountRestricted", "errStaffPasskeyRequired"]) expect(translate(lang, k)).not.toBe(k);
  });
});

describe("support contact when a sanction has no appeal URL", () => {
  it("maps the product to its own mailbox; unknown or missing falls back to CycleUni", () => {
    expect(supportOf("unibooks")).toBe("support@unibooks.app");
    expect(supportOf("unicou")).toBe("support@unicou.app");
    expect(supportOf("cycleuni")).toBe("support@cycleuni.com");
    for (const id of [undefined, "", "other", "__proto__"]) expect(supportOf(id)).toBe("support@cycleuni.com");
  });
  it("each address is support@ + the host of that product's About address in api/wrangler.jsonc", () => {
    for (const id of Object.keys(SUPPORT_EMAILS)) {
      const m = wrangler.match(new RegExp(`"ABOUT_${id.toUpperCase()}":\\s*"https://([^/"]+)/`));
      expect(m, id).not.toBeNull();
      expect(SUPPORT_EMAILS[id]).toBe(`support@${m![1]}`);
    }
  });
  for (const lang of LANGS) {
    it(`${lang}: a ban or suspension without an appeal URL shows the mailbox; the address is not in any URL query`, () => {
      for (const body of [{ kind: "ban", appealUrl: null }, { kind: "suspension", expiresAt: UNTIL }, { kind: "ban", appealUrl: "http://insecure.example" }]) {
        const v = viewFor(lang, body, "support@unicou.app");
        expect(v?.appeal).toBeNull();
        expect(v?.contact).toEqual({ address: "support@unicou.app", label: translate(lang, "restrictedContact") });
        expect(translate(lang, "restrictedContact")).not.toBe("restrictedContact");
        // Neutral wording (decided 2026-12-12): it promises no appeal process or outcome (docs/08 C2, C6), so it must not say "appeal"/申訴.
        expect(translate(lang, "restrictedContact")).not.toMatch(/appeal|申訴/i);
      }
    });
  }
  it("an https appealUrl takes precedence and no mailbox is added; a lock has no appeal, so it gets the product's mailbox", () => {
    const v = viewFor("en", { kind: "ban", appealUrl: "https://a.example/appeal?x=1" }, "support@unicou.app");
    expect(v?.appeal?.url).toBe("https://a.example/appeal?x=1");
    expect(v?.contact).toBeNull();
    expect(viewFor("en", { kind: "security_lock", appealUrl: "https://a.example/appeal" }, "support@unicou.app")).toMatchObject({ appeal: null, contact: { address: "support@unicou.app" } });
  });
  it("no mailbox given means no contact", () => {
    expect(viewFor("en", { kind: "ban" })?.contact).toBeNull();
  });
});
