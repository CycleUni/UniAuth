import { describe, expect, it } from "vitest";
import { DICTS as STRICT, errorTextFor } from "../src/i18n";
import { JOBS, JOB_TEXT_KEY, canManage, question, staffCalls } from "../src/lib/school-staff";

const DICTS: Record<"zh-TW" | "zh-HK" | "en", Record<string, string>> = STRICT;

describe("the administrators page", () => {
  const calls = staffCalls("tku");
  it("asks the API for each act", () => {
    expect(calls.list()).toEqual(["GET", "/admin/schools/tku/staff"]);
    expect(calls.invite("a@tku.edu.tw", "school_it")).toEqual(["POST", "/admin/schools/tku/staff", { email: "a@tku.edu.tw", role: "school_it" }]);
    expect(calls.change("g 1", "school_owner")).toEqual(["PATCH", "/admin/schools/tku/staff/g%201", { role: "school_owner" }]);
    expect(calls.remove("g1")).toEqual(["DELETE", "/admin/schools/tku/staff/g1"]);
    expect(calls.withdraw("i1")).toEqual(["DELETE", "/admin/schools/tku/invitations/i1"]);
    expect(calls.resend("i1")).toEqual(["POST", "/admin/schools/tku/invitations/i1/resend"]);
  });
  it("offers actions with school_staff.manage for this school only", () => {
    const at = (s: { global: boolean; schools: string[] }) => ({ permissions: { "school_staff.manage": { regions: [], ...s } } });
    expect(canManage(at({ global: true, schools: [] }), "tku")).toBe(true);
    expect(canManage(at({ global: false, schools: ["tku"] }), "tku")).toBe(true);
    expect(canManage(at({ global: false, schools: ["ntu"] }), "tku")).toBe(false);
    expect(canManage({ permissions: {} }, "tku")).toBe(false);
  });
  it("asks before removing, and says when it is oneself", () => {
    expect(question(false, null)).toBe("staffRemoveConfirm");
    expect(question(true, null)).toBe("staffRemoveSelfConfirm");
    expect(question(true, "school_academic")).toBe("staffSelfChangeConfirm");
    expect(question(false, "school_academic")).toBeNull();
    for (const k of ["staffRemoveConfirm", "staffRemoveSelfConfirm", "staffSelfChangeConfirm"]) expect(DICTS.en[k]).toBeTruthy();
  });
  it("has a line for every job and a text of its own for each refusal shown at a control", () => {
    for (const lang of ["zh-TW", "zh-HK", "en"] as const) {
      for (const j of JOBS) expect(DICTS[lang][JOB_TEXT_KEY[j]]).toBeTruthy();
      for (const code of ["admin.errLastSchoolOwner", "admin.errInviteLimit", "common.errThrottled"]) expect(errorTextFor(lang, code)).not.toBe(DICTS[lang].errInternal);
    }
  });
});
