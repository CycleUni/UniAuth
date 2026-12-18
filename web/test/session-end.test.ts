// A page left open after its UniAuth session ended (idle or past its lifetime): a change goes to sign-in, it does not stop at an error.
import { describe, expect, it } from "vitest";
import { sessionEnded } from "../src/lib/session-end";

/** What lib/api.ts throws for an error answer: its status and the API's code. */
const answer = (status: number, code: string) => Object.assign(new Error(code), { status, code });

describe("sessionEnded", () => {
  it("is the API's 'not signed in' answer", () => {
    expect(sessionEnded(answer(401, "common.errUnauthorized"))).toBe(true);
  });
  it("is the staff console's shorter session running out", () => {
    expect(sessionEnded(answer(401, "auth.errStaffSessionExpired"))).toBe(true);
  });
  it("is not a request to confirm the password again, a wrong password, or any other failure", () => {
    expect(sessionEnded(answer(401, "auth.errRecentSignInRequired"))).toBe(false);
    expect(sessionEnded(answer(401, "auth.errInvalidCredentials"))).toBe(false);
    expect(sessionEnded(answer(503, "common.errUnavailable"))).toBe(false);
    expect(sessionEnded(new Error("offline"))).toBe(false);
    expect(sessionEnded(undefined)).toBe(false);
  });
});
