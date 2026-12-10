// The admin navigation: the pages, the permission that shows each, and the group it sits in. The layout draws all of it hidden;
// lib/shell.ts removes what the signed-in person may not use (hidden, not disabled).
export interface NavItem {
  id: string;
  /** Path under /account/admin ('' is the dashboard). */
  path: string;
  /** Dictionary key of the label. */
  key: string;
  /** Permission that shows the item; null = any staff member. */
  perm: string | null;
  group: "groupOverview" | "groupPeople" | "groupSchools" | "groupPlatform";
}

export const NAV: NavItem[] = [
  { id: "dashboard", path: "", key: "navDashboard", perm: null, group: "groupOverview" },
  { id: "users", path: "users", key: "navUsers", perm: "users.read", group: "groupPeople" },
  { id: "staff", path: "staff", key: "navStaff", perm: "staff.read", group: "groupPeople" },
  { id: "schools", path: "schools", key: "navSchools", perm: "schools.read", group: "groupSchools" },
  { id: "student-ids", path: "student-ids", key: "navStudentIds", perm: "student_id.review", group: "groupSchools" },
  { id: "verifications", path: "verifications", key: "navVerifications", perm: "school_verification.read", group: "groupSchools" },
  { id: "clients", path: "clients", key: "navClients", perm: "clients.read", group: "groupPlatform" },
  { id: "terms", path: "terms", key: "navTerms", perm: "terms.read", group: "groupPlatform" },
  { id: "settings", path: "settings", key: "navSettings", perm: "settings.read", group: "groupPlatform" },
  { id: "audit", path: "audit", key: "navAudit", perm: "audit.read", group: "groupPlatform" },
];
export const GROUPS = ["groupOverview", "groupPeople", "groupSchools", "groupPlatform"] as const;
export const BASE = "/account/admin";
export const hrefOf = (item: Pick<NavItem, "path">): string => (item.path ? `${BASE}/${item.path}` : BASE);
