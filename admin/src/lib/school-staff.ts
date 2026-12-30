// What the administrators page asks the API and asks the person. No DOM (test/school-staff.test.ts).
import type { Me } from "./perm";

export const JOBS = [
  "school_owner",
  "school_it",
  "school_academic",
] as const;
export type Job = (typeof JOBS)[number];
export const JOB_TEXT_KEY: Record<Job, string> = { school_owner: "jobOwnerText", school_it: "jobItText", school_academic: "jobAcademicText" };

export const canManage = (me: Pick<Me, "permissions">, schoolId: string): boolean => {
  const s = me.permissions["school_staff.manage"];
  return !!s && (s.global || s.schools.includes(schoolId));
};

export type Call = [method: string, path: string, body?: unknown];
export function staffCalls(schoolId: string) {
  const at = `/admin/schools/${encodeURIComponent(schoolId)}`;
  const one = (kind: string, id: string) => `${at}/${kind}/${encodeURIComponent(id)}`;
  return {
    list: (): Call => ["GET", `${at}/staff`],
    invite: (email: string, role: Job): Call => ["POST", `${at}/staff`, { email, role }],
    change: (grantId: string, role: Job): Call => ["PATCH", one("staff", grantId), { role }],
    remove: (grantId: string): Call => ["DELETE", one("staff", grantId)],
    withdraw: (inviteId: string): Call => ["DELETE", one("invitations", inviteId)],
    resend: (inviteId: string): Call => ["POST", `${one("invitations", inviteId)}/resend`],
  };
}

/** The question before removing somebody, or before changing one's own job; null when a change needs none. Own acts say so. */
export function question(own: boolean, to: Job | null): string | null {
  if (to === null) return own ? "staffRemoveSelfConfirm" : "staffRemoveConfirm";
  return own ? "staffSelfChangeConfirm" : null;
}
