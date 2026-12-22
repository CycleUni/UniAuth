import { describe, expect, it } from "vitest";
import { canRemoveMethod } from "../src/lib/methods";

const google = { provider: "google" };
const school = { provider: "sso" };
const key = (id: string) => ({ id });

// The server's rule: methodCount in api/src/services/profile.ts (identities, password) and deletePasskeyFor in passkeys.ts.
describe("removing a sign-in method", () => {
  it("offers none when Google is the only way in", () => {
    expect(canRemoveMethod({ identities: [google], hasPassword: false, passkeys: [] })).toBe(false);
  });
  it("offers both when there is Google and one passkey", () => {
    expect(canRemoveMethod({ identities: [google], hasPassword: false, passkeys: [key("a")] })).toBe(true);
  });
  it("offers none for a password only, a passkey only or a school account only", () => {
    expect(canRemoveMethod({ identities: [], hasPassword: true, passkeys: [] })).toBe(false);
    expect(canRemoveMethod({ identities: [], hasPassword: false, passkeys: [key("a")] })).toBe(false);
    expect(canRemoveMethod({ identities: [school], hasPassword: false, passkeys: [] })).toBe(false);
  });
  it("counts every passkey, the password and identities of any provider", () => {
    expect(canRemoveMethod({ identities: [], hasPassword: false, passkeys: [key("a"), key("b")] })).toBe(true);
    expect(canRemoveMethod({ identities: [school], hasPassword: true, passkeys: [] })).toBe(true);
    expect(canRemoveMethod({ identities: [google, school], hasPassword: false, passkeys: [] })).toBe(true);
  });
  // The page does not know about staff roles: a staff member's last passkey is offered, and the server answers errStaffPasskeyRequired.
  it("does not special-case staff", () => {
    expect(canRemoveMethod({ identities: [google], hasPassword: true, passkeys: [key("a")] })).toBe(true);
  });
  it("offers none when there is nothing to remove", () => {
    expect(canRemoveMethod({ identities: [], hasPassword: false, passkeys: [] })).toBe(false);
  });
});
