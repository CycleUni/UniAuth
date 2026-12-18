// Where a sign-in goes next (?return=): only a path inside /account, on this origin, whatever the spelling.
import { describe, expect, it } from "vitest";
import { safeReturn } from "../src/lib/return-target";
import { clientOfReturn, productName, productOfReturn } from "../src/lib/products";

const ORIGIN = "https://cycleuni.com";
const here = (raw: string | null | undefined) => safeReturn(raw, ORIGIN);

describe("safeReturn", () => {
  it("keeps paths inside /account, with their query and hash", () => {
    expect(here("/account")).toBe("/account");
    expect(here("/account/")).toBe("/account/");
    expect(here("/account/authorize?client_id=unicou&state=a%2Fb")).toBe("/account/authorize?client_id=unicou&state=a%2Fb");
    expect(here("/account?x=1#y")).toBe("/account?x=1#y");
    expect(here("/account/admin/users")).toBe("/account/admin/users");
  });

  it("falls back to /account for nothing", () => {
    expect(here(null)).toBe("/account");
    expect(here(undefined)).toBe("/account");
    expect(here("")).toBe("/account");
  });

  const hostile = [
    "/",
    "/evil",
    "/accountx",
    "/account-evil/x",
    "/ACCOUNT",
    "/account/..",
    "/account/../evil",
    "/account/./../evil",
    "/account/%2e%2e/evil",
    "/account/%2E%2E/evil",
    "/account/.%2e/evil",
    "/account/..%2f..%2fevil", // stays inside /account as one segment: the browser does not decode %2f, so it is checked as written below
    "//evil.example",
    "//evil.example/account",
    "///evil.example",
    "/\\evil.example",
    "/account\\..\\evil",
    "\\\\evil.example",
    "/%2fevil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/ /evil.example",
    "/account\t/../evil",
    "https://evil.example/account",
    "http://cycleuni.com/account",
    "javascript:alert(1)",
    "data:text/html,x",
    "account",
    "../account",
    "?return=/account",
    "/account%2f..%2fevil.example",
    "/account%00",
  ];
  for (const raw of hostile)
    it(`does not follow ${JSON.stringify(raw)} out of /account`, () => {
      const got = here(raw);
      // Either the default, or (for the ones that really are inside /account once resolved) a path that is under /account.
      expect(got === "/account" || got === "/account/" || got.startsWith("/account/") || got.startsWith("/account?")).toBe(true);
      const resolved = new URL(got, ORIGIN);
      expect(resolved.origin).toBe(ORIGIN);
      expect(resolved.pathname === "/account" || resolved.pathname.startsWith("/account/")).toBe(true);
    });

  it("sends the outright escapes to the default", () => {
    for (const raw of ["/", "/evil", "/accountx", "/account/..", "/account/%2e%2e/evil", "//evil.example", "/\\evil.example", "/\t/evil.example", "https://evil.example/account", "javascript:alert(1)"])
      expect(here(raw)).toBe("/account");
  });
});

describe("product names and the client of a return target", () => {
  it("names only real products, never an inherited property", () => {
    expect(productName("unicou")).toBe("UniCou");
    expect(productName("unibooks")).toBe("UniBooks");
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "", "UniCou", null, undefined])
      expect(productName(id)).toBeUndefined();
  });

  it("reads client_id only from the authorize page of this origin, and only a known one", () => {
    expect(clientOfReturn("/account/authorize?client_id=unicou", ORIGIN)).toBe("unicou");
    expect(productOfReturn("/account/authorize?client_id=unibooks", ORIGIN)).toBe("UniBooks");
    for (const id of ["constructor", "__proto__", "toString", "nope"]) {
      expect(clientOfReturn(`/account/authorize?client_id=${id}`, ORIGIN)).toBeUndefined();
    }
    expect(clientOfReturn("/account/other?client_id=unicou", ORIGIN)).toBeUndefined();
    expect(clientOfReturn("https://evil.example/account/authorize?client_id=unicou", ORIGIN)).toBeUndefined();
    expect(clientOfReturn("//evil.example/account/authorize?client_id=unicou", ORIGIN)).toBeUndefined();
  });
});
