// The admin navigation: the pages, the permission that shows each, and the group it sits in. The layout draws all of it hidden;
// lib/shell.ts removes what the signed-in person may not use (hidden, not disabled). NAV is the platform's pages, SCHOOL_NAV the
// ones of one school; who sees which is decided by scope (lib/menu.ts).
export interface NavItem {
  id: string;
  /** Path under /account/admin ('' is the dashboard). */
  path: string;
  /** Dictionary key of the label. */
  key: string;
  /** Permission that shows the item; null = any staff member. */
  perm: string | null;
  group: "groupOverview" | "groupPeople" | "groupSchools" | "groupPlatform";
  /** A region grant opens it too; every other platform page takes a global one. */
  regions?: true;
}

export interface SchoolItem {
  id: string;
  path: string;
  key: string;
  /** Permission that shows the item for the chosen school. */
  perm: string;
}

export const SCHOOL_NAV: SchoolItem[] = [
  { id: "school-sign-in", path: "school-sign-in", key: "navSchoolSignIn", perm: "schools.sso" },
  { id: "school-staff", path: "school-staff", key: "navSchoolStaff", perm: "school_staff.read" },
  { id: "student-ids", path: "student-ids", key: "navStudentIds", perm: "student_id.review" },
  { id: "verifications", path: "verifications", key: "navVerifications", perm: "school_verification.read" },
  { id: "audit", path: "audit", key: "navAudit", perm: "audit.read" },
];

export const NAV: NavItem[] = [
  { id: "dashboard", path: "", key: "navDashboard", perm: null, group: "groupOverview" },
  { id: "users", path: "users", key: "navUsers", perm: "users.read", group: "groupPeople" },
  { id: "staff", path: "staff", key: "navStaff", perm: "staff.read", group: "groupPeople" },
  { id: "schools", path: "schools", key: "navSchools", perm: "schools.read", group: "groupSchools" },
  { id: "student-ids", path: "student-ids", key: "navStudentIds", perm: "student_id.review", group: "groupSchools", regions: true },
  { id: "verifications", path: "verifications", key: "navVerifications", perm: "school_verification.read", group: "groupSchools", regions: true },
  { id: "clients", path: "clients", key: "navClients", perm: "clients.read", group: "groupPlatform" },
  { id: "terms", path: "terms", key: "navTerms", perm: "terms.read", group: "groupPlatform" },
  { id: "settings", path: "settings", key: "navSettings", perm: "settings.read", group: "groupPlatform" },
  { id: "audit", path: "audit", key: "navAudit", perm: "audit.read", group: "groupPlatform" },
];
export const GROUPS = ["groupOverview", "groupPeople", "groupSchools", "groupPlatform"] as const;
export const BASE = "/account/admin";
export const hrefOf = (item: Pick<NavItem, "path">): string => (item.path ? `${BASE}/${item.path}` : BASE);
