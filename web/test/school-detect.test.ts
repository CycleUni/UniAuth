import { afterEach, describe, expect, it, vi } from "vitest";
import { domainOf, findable, findSchool, schoolAnswer, schoolOfForm, within, type SsoSchool } from "../src/lib/school-detect";

const school = (id: string, ...domains: string[]): SsoSchool => ({ id, name: id, translations: {}, domains });
const ntu = school("ntu", "ntu.edu.tw", "g.ntu.edu.tw");
const other = school("other", "other.edu.tw", "shared.edu.tw");
const twin = school("twin", "shared.edu.tw");
const bare = school("bare");
const all = [ntu, other, twin, bare];

describe("finding the school by the address", () => {
  it("compares the domain after the last @, trimmed and in lower case, exactly", () => {
    expect(domainOf("  A@B@NTU.edu.TW ")).toBe("ntu.edu.tw");
    expect(findSchool(" Me@G.NTU.edu.tw ", all)).toBe(ntu);
    for (const address of ["me@ntu.edu.t", "me@cs.ntu.edu.tw", "me@ntu.edu.tw.evil.example", "@ntu.edu.tw", "ntu.edu.tw", "me@", ""])
      expect(findSchool(address, all)).toBeUndefined();
  });
  it("finds none when two schools list the domain, or there is no list", () => {
    expect(findSchool("me@shared.edu.tw", all)).toBeUndefined();
    expect(findSchool("me@ntu.edu.tw", [])).toBeUndefined();
    expect(findSchool("me@ntu.edu.tw", [{ id: "old", name: "old", translations: {} }])).toBeUndefined();
  });
  it("leaves a button to a school no address leads to", () => {
    expect(all.filter((s) => !findable(s, all))).toEqual([twin, bare]);
  });
});

describe("what the form shows", () => {
  it("is the password form without a match", () => {
    for (const choice of [undefined, "school", "password"] as const) expect(schoolOfForm(undefined, false, choice)).toBeUndefined();
  });
  it("goes to the school for a match and an empty password", () => {
    expect(schoolOfForm(ntu, false, undefined)).toBe(ntu);
  });
  it("keeps the password form when a password is already there", () => {
    expect(schoolOfForm(ntu, true, undefined)).toBeUndefined();
  });
  it("follows what was picked by hand", () => {
    expect(schoolOfForm(ntu, false, "password")).toBeUndefined();
    expect(schoolOfForm(ntu, true, "school")).toBe(ntu);
  });
});

describe("a list that is late", () => {
  afterEach(() => vi.useRealTimers());
  it("is waited for only so long, and its failure is no error", async () => {
    vi.useFakeTimers();
    let over = false;
    const waiting = within(new Promise(() => undefined), 1500).then(() => (over = true));
    await vi.advanceTimersByTimeAsync(1499);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(over).toBe(true);
    await within(Promise.reject(new Error("offline")), 1500);
    await within(Promise.resolve(), 1500);
  });
});

describe("the answer of a link", () => {
  it("is told apart from Google's", () => {
    expect(schoolAnswer("sso:linked")).toBe("linked");
    expect(schoolAnswer("sso:auth.errIdentityTaken")).toBe("auth.errIdentityTaken");
    for (const google of ["ready", "cancelled", "auth.errIdTokenInvalid"]) expect(schoolAnswer(google)).toBeUndefined();
  });
});
