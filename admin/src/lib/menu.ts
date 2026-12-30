// What the console shows to whom, from the permissions and their scopes (GET /admin/me) and the school in the address. No DOM, so
// test/menu.test.ts can run it. A permission held for a school only never opens a platform page.
import { BASE, NAV, SCHOOL_NAV, type NavItem, type SchoolItem } from "../nav";
import type { Me, Scope } from "./perm";

type Who = Pick<Me, "permissions" | "roles">;

const onPlatform = (s: Scope | undefined, regions?: boolean): boolean => !!s && (s.global || (!!regions && s.regions.length > 0));

/** Whether a platform page is open to this person. The dashboard (no permission of its own) asks for any platform-wide or region grant. */
export const platformAllows = (me: Who, item: Pick<NavItem, "perm" | "regions">): boolean =>
  item.perm === null ? Object.values(me.permissions).some((s) => onPlatform(s, true)) : onPlatform(me.permissions[item.perm], item.regions);

const inSchool = (me: Who, permission: string, schoolId: string): boolean => !!me.permissions[permission]?.schools.includes(schoolId);

/** The schools the person has a part of this console for, in the order of their roles. */
export function schoolsOf(me: Who): string[] {
  const reached = new Set(SCHOOL_NAV.flatMap((i) => me.permissions[i.perm]?.schools ?? []));
  return [...new Set([...me.roles.filter((r) => r.scopeType === "school").map((r) => r.scopeValue), ...reached])].filter((id) => reached.has(id));
}

export const schoolHref = (item: Pick<SchoolItem, "path">, schoolId: string): string => `${BASE}/${item.path}?school=${encodeURIComponent(schoolId)}`;

/** The pages of one school's group. */
export const schoolItems = (me: Who, schoolId: string): SchoolItem[] => SCHOOL_NAV.filter((i) => inSchool(me, i.perm, schoolId));

/** The school the menu's group is about: the one in the address if it is theirs, else their first. */
export function menuSchool(me: Who, asked: string | null): string | undefined {
  const mine = schoolsOf(me);
  return asked && mine.includes(asked) ? asked : mine[0];
}

/** Where picking another school leads: the same page if it is open there, else that school's first. */
export function pickHref(me: Who, page: string, schoolId: string): string {
  const items = schoolItems(me, schoolId);
  return schoolHref(items.find((i) => i.id === page) ?? items[0]!, schoolId);
}

/** The home of somebody without platform pages: their first school page. */
export function schoolHome(me: Who): string | undefined {
  const id = schoolsOf(me)[0];
  return id === undefined ? undefined : schoolHref(schoolItems(me, id)[0]!, id);
}

export type View = { kind: "platform" } | { kind: "school"; schoolId: string } | { kind: "redirect"; href: string } | { kind: "none" };

/**
 * How a page opens for this person: the platform's (all they reach), one school's, somewhere else, or not at all. `asked` is the
 * `school` of the address: a school that is not theirs falls back to their first.
 */
export function viewOf(me: Who, page: string, asked: string | null): View {
  const platform = NAV.find((i) => i.id === page);
  const open = platform !== undefined && platformAllows(me, platform);
  const item = SCHOOL_NAV.find((i) => i.id === page);
  if (item) {
    const scope = me.permissions[item.perm];
    const mine = schoolsOf(me).filter((id) => inSchool(me, item.perm, id));
    if (asked && (scope?.global || mine.includes(asked))) return { kind: "school", schoolId: asked };
    if (!asked && open) return { kind: "platform" };
    if (mine[0] !== undefined) return { kind: "school", schoolId: mine[0] };
    if (open) return { kind: "platform" };
    // A school page without a school, for somebody who reaches every school: they choose one from the list.
    return scope?.global ? { kind: "redirect", href: `${BASE}/schools` } : { kind: "none" };
  }
  if (open) return { kind: "platform" };
  const home = page === "dashboard" ? schoolHome(me) : undefined;
  return home ? { kind: "redirect", href: home } : { kind: "none" };
}
