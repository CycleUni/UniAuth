// The schools the person may see (GET /admin/schools): asked once per page load, their names kept for this tab so that the menu can
// name a school without asking on every page. The server answers each person with their own schools only.
import { lang } from "../i18n/runtime";
import { schoolName, type SchoolNames } from "@web/lib/school-view";
import { api } from "./api";

export interface SchoolInfo extends SchoolNames {
  id: string;
  regionCode: string;
  emailDomain: string;
  emailDomains: string[];
}

const KEY = "ua-admin-schools";
let asked: Promise<SchoolInfo[]> | undefined;
let known: Record<string, SchoolNames> = {};
let owner = "";

/** The whole list, once per page load. */
export const allSchools = (): Promise<SchoolInfo[]> =>
  (asked ??= api<{ schools: SchoolInfo[] }>("GET", "/admin/schools").then(({ schools }) => {
    for (const s of schools) known[s.id] = { name: s.name, translations: s.translations };
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ owner, known }));
    } catch {
      /* storage blocked: the next page asks again */
    }
    return schools;
  }));

/** Make the names of these schools known. A failure leaves ids in place of names; the page's own calls report it. */
export async function loadNames(userId: string, ids: string[]): Promise<void> {
  owner = userId;
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as { owner: string; known: Record<string, SchoolNames> } | null;
    if (kept?.owner === userId) known = { ...kept.known, ...known };
  } catch {
    /* as above */
  }
  if (ids.every((id) => known[id])) return;
  await allSchools().catch(() => {
    asked = undefined;
  });
}

export const nameOfSchool = (id: string): string => schoolName(known[id], lang, id);
