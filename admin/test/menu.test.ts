import { describe, expect, it } from "vitest";
import { menuSchool, pickHref, platformAllows, schoolHome, schoolItems, schoolsOf, viewOf } from "../src/lib/menu";
import type { Me, Scope } from "../src/lib/perm";
import { NAV } from "../src/nav";

const scope = (s: Partial<Scope>): Scope => ({ global: false, regions: [], schools: [], ...s });
type Who = Pick<Me, "permissions" | "roles">;
/** A person: permissions with their scope, and the schools of their roles in order. */
const person = (permissions: Record<string, Partial<Scope>>, roleSchools: string[] = []): Who => ({
  permissions: Object.fromEntries(Object.entries(permissions).map(([p, s]) => [p, scope(s)])),
  roles: roleSchools.map((id) => ({ id: `r-${id}`, role: "school_owner", scopeType: "school" as const, scopeValue: id })),
});
const owner = (...ids: string[]) =>
  person(Object.fromEntries(["schools.read", "schools.sso", "audit.read", "school_staff.read", "student_id.review", "school_verification.read"].map((p) => [p, { schools: ids }])), ids);
const admin = person(Object.fromEntries(["users.read", "schools.read", "schools.sso", "audit.read", "staff.read", "school_staff.read", "student_id.review", "school_verification.read"].map((p) => [p, { global: true }])));
const regional = person({ "student_id.review": { regions: ["tw"] } });
const platform = (me: Who) => NAV.filter((i) => platformAllows(me, i)).map((i) => i.id);

describe("what the menu shows", () => {
  it("gives a platform-wide grant the platform's pages its permissions open, and no school group", () => {
    expect(platform(admin)).toEqual(["dashboard", "users", "staff", "schools", "student-ids", "verifications", "audit"]);
    expect(schoolsOf(admin)).toEqual([]);
  });
  it("gives a region grant only the pages a region can use", () => {
    expect(platform(regional)).toEqual(["dashboard", "student-ids"]);
  });
  it("opens no platform page for a permission held for a school only", () => {
    expect(platform(owner("a"))).toEqual([]);
    expect(schoolsOf(owner("a"))).toEqual(["a"]);
    expect(schoolItems(owner("a"), "a").map((i) => i.id)).toEqual(["school-sign-in", "school-staff", "student-ids", "verifications", "audit"]);
  });
  it("shows a school item only with its permission for that school", () => {
    const me = person({ "school_staff.read": { schools: ["a", "b"] }, "schools.sso": { schools: ["b"] } }, ["a", "b"]);
    expect(schoolItems(me, "a").map((i) => i.id)).toEqual(["school-staff"]);
    expect(schoolItems(me, "b").map((i) => i.id)).toEqual(["school-sign-in", "school-staff"]);
  });
  it("leaves out a school whose role opens nothing here", () => {
    expect(schoolsOf(person({ "school_staff.read": { schools: ["b"] } }, ["a", "b"]))).toEqual(["b"]);
  });
  it("gives somebody with both kinds of grant both groups", () => {
    const me = person({ "users.read": { global: true }, "school_staff.read": { schools: ["a"] } }, ["a"]);
    expect(platform(me)).toEqual(["dashboard", "users"]);
    expect(menuSchool(me, null)).toBe("a");
  });
});

describe("the school in the address", () => {
  const two = owner("a", "b");
  it("takes the school asked for, and falls back to the first", () => {
    expect(menuSchool(two, "b")).toBe("b");
    expect(menuSchool(two, "somebody-elses")).toBe("a");
    expect(viewOf(two, "school-staff", "b")).toEqual({ kind: "school", schoolId: "b" });
    expect(viewOf(two, "school-staff", "somebody-elses")).toEqual({ kind: "school", schoolId: "a" });
    expect(viewOf(two, "school-staff", null)).toEqual({ kind: "school", schoolId: "a" });
  });
  it("keeps the page when another school is picked, or goes to that school's first page", () => {
    expect(pickHref(two, "audit", "b")).toBe("/account/admin/audit?school=b");
    expect(pickHref(two, "users", "b")).toBe("/account/admin/school-sign-in?school=b");
  });
  it("sends a school-only person from the dashboard to their first page", () => {
    expect(schoolHome(two)).toBe("/account/admin/school-sign-in?school=a");
    expect(viewOf(two, "dashboard", null)).toEqual({ kind: "redirect", href: "/account/admin/school-sign-in?school=a" });
  });
  it("opens a shared page as the platform's without a school, and as one school's with one", () => {
    expect(viewOf(admin, "student-ids", null)).toEqual({ kind: "platform" });
    expect(viewOf(admin, "student-ids", "x")).toEqual({ kind: "school", schoolId: "x" });
    expect(viewOf(two, "student-ids", null)).toEqual({ kind: "school", schoolId: "a" });
    expect(viewOf(regional, "student-ids", null)).toEqual({ kind: "platform" });
  });
  it("sends a platform administrator without a school to the list, and refuses what nothing opens", () => {
    expect(viewOf(admin, "school-sign-in", null)).toEqual({ kind: "redirect", href: "/account/admin/schools" });
    expect(viewOf(two, "users", null)).toEqual({ kind: "none" });
    expect(viewOf(regional, "school-staff", "a")).toEqual({ kind: "none" });
  });
});
