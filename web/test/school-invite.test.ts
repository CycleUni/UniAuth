import { describe, expect, it } from "vitest";
import { DICTS } from "../src/i18n";
import { INVITE_PATH, JOB_CONSOLES, JOB_KEY, consoleLinks, dropLink, refusalOf, registerHref, signInHref, takeLink, type SchoolJob } from "../src/lib/school-invite";
import { safeReturn } from "../src/lib/return-target";

const memory = () => {
  const m = new Map<string, string>();
  return () => ({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
};
const blocked = () => {
  throw new Error("blocked");
};

describe("the invitation link", () => {
  it("is kept for this tab, so that the way back needs no token", () => {
    const storage = memory();
    expect(takeLink("?id=i1&token=t1", storage)).toEqual({ link: { id: "i1", token: "t1" }, back: INVITE_PATH });
    expect(takeLink("", storage).link).toEqual({ id: "i1", token: "t1" });
    dropLink(storage);
    expect(takeLink("", storage).link).toBeNull();
  });
  it("travels in the return address, on our origin, only where storage is blocked", () => {
    const { link, back } = takeLink("?id=i1&token=t%261", blocked);
    expect(link).toEqual({ id: "i1", token: "t&1" });
    expect(safeReturn(back, "https://cycleuni.com")).toBe("/account/school-invite?id=i1&token=t%261");
    expect(new URLSearchParams(signInHref(back).split("?")[1]).get("return")).toBe(back);
  });
  it("leads through sign-in and registration back to the page", () => {
    expect(signInHref(INVITE_PATH)).toBe("/account/login?return=%2Faccount%2Fschool-invite");
    expect(signInHref(INVITE_PATH, true)).toBe("/account/login?reauth=1&return=%2Faccount%2Fschool-invite");
    expect(registerHref(INVITE_PATH)).toBe("/account/register?return=%2Faccount%2Fschool-invite");
  });
});

describe("the states of the invitation page", () => {
  it("has one for each refusal", () => {
    expect(refusalOf(401, "common.errUnauthorized")).toBe("signedOut");
    expect(refusalOf(404, "admin.errInviteInvalid")).toBe("invalid");
    expect(refusalOf(403, "admin.errInviteOtherAddress")).toBe("otherAddress");
    expect(refusalOf(403, "auth.errSecondFactorRequired")).toBe("passkey");
    expect(refusalOf(401, "auth.errRecentSignInRequired")).toBe("recent");
    expect(refusalOf(429, "common.errThrottled")).toBe("other");
  });
});

describe("after accepting", () => {
  it("links each job to the consoles it can use", () => {
    expect(consoleLinks("school_owner", "tku", "https://unicou.app/about/")).toEqual([
      { key: "inviteConsoleUniauth", href: "/account/admin/school-staff?school=tku" },
      { key: "inviteConsoleUnicou", href: "https://unicou.app/admin/" },
    ]);
    expect(consoleLinks("school_academic", "tku", "https://unicou.app/about/").map((l) => l.key)).toEqual(["inviteConsoleUnicou"]);
    expect(consoleLinks("school_academic", "tku", undefined)).toEqual([]);
    expect(consoleLinks("school_academic", "tku", "javascript:alert(1)")).toEqual([]);
  });
  it("agrees with the API about which product each job reaches", () => {
    const source = Object.values(import.meta.glob("../../api/src/services/staff.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0]!;
    for (const job of Object.keys(JOB_CONSOLES) as SchoolJob[]) {
      // The role's row, up to the next role or comment; COU_OWNER is a list of unicou.* permissions.
      const body = source.match(new RegExp(`\\n  ${job}: \\{([\\s\\S]*?)\\n  (?:\\w+: \\{|//)`))?.[1] ?? "";
      expect([job, body]).not.toEqual([job, ""]);
      expect([job, /unicou\.|COU_OWNER/.test(body)]).toEqual([job, JOB_CONSOLES[job].includes("unicou")]);
      expect([job, /'(schools|school_staff|audit)\./.test(body)]).toEqual([job, JOB_CONSOLES[job].includes("uniauth")]);
    }
  });
  it("names every job in every language", () => {
    for (const lang of ["zh-TW", "zh-HK", "en"] as const) for (const key of Object.values(JOB_KEY)) expect(DICTS[lang][key]).toBeTruthy();
  });
});
