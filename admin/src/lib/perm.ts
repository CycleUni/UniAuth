// Pure permission helpers over GET /admin/me (api/src/services/staff.ts adminMe). The server checks every route again; this only
// decides what the app draws.
export interface Scope {
  global: boolean;
  regions: string[];
  schools: string[];
}
export interface Me {
  user: { id: string; email: string; displayName: string };
  roles: { id: string; role: string; scopeType: "global" | "region" | "school"; scopeValue: string }[];
  /** The step-up takes the password too (never in production). */
  passwordStepUp?: boolean;
  permissions: Record<string, Scope>;
  /** The products the person has a role in. */
  products?: string[];
  /** Schools' sign-in changes that wait; only for who approves them. */
  draftsWaiting?: number;
}

export const can = (me: Pick<Me, "permissions">, permission: string): boolean => permission in me.permissions;

/** Regions a region-scoped permission covers: null = every region, otherwise the list (empty when the permission is missing). */
export function regionsFor(me: Pick<Me, "permissions">, permission: string): string[] | null {
  const scope = me.permissions[permission];
  if (!scope) return [];
  return scope.global ? null : [...scope.regions].sort();
}

/** Role label parts for a grant: "student_id_reviewer", "region", "TW". */
export const scopeText = (g: { scopeType: string; scopeValue: string }): string => (g.scopeType === "global" ? "" : g.scopeValue);
