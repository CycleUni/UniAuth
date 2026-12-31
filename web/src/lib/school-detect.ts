// Which school a typed address signs in at, and what the sign-in form then shows. Pure (no DOM, so the tests can run it): the list is
// GET /sso/schools, and matching happens here, so no address is ever sent anywhere to find a school.
import type { SchoolNames } from "./school-view";

export interface SsoSchool extends SchoolNames {
  id: string;
  buttonLabel?: string | null;
  /** The mailbox domains this school's sign-in vouches for. */
  domains?: string[];
}

/** What follows the last "@", trimmed and in lower case; "" while there is no "@" with something before it. */
export function domainOf(address: string): string {
  const a = address.trim().toLowerCase();
  const at = a.lastIndexOf("@");
  return at < 1 ? "" : a.slice(at + 1);
}

/** The one school the address's domain belongs to. Compared exactly; a domain two schools list finds neither. */
export function findSchool(address: string, schools: readonly SsoSchool[]): SsoSchool | undefined {
  const domain = domainOf(address);
  const found = domain ? schools.filter((s) => s.domains?.includes(domain)) : [];
  return found.length === 1 ? found[0] : undefined;
}

/** Whether some address leads to this school. One that none does keeps a button of its own. */
export const findable = (school: SsoSchool, schools: readonly SsoSchool[]): boolean =>
  (school.domains ?? []).some((d) => findSchool(`a@${d}`, schools) === school);

/** What the person picked with the switch; undefined while the page decides. */
export type Choice = "school" | "password" | undefined;

/** The school the form signs in at; undefined: the password form. A password already there keeps it, unless the school was picked. */
export const schoolOfForm = (match: SsoSchool | undefined, passwordFilled: boolean, choice: Choice): SsoSchool | undefined =>
  choice === "school" || (choice === undefined && !passwordFilled) ? match : undefined;

/** Wait for `work`, but no longer than `ms`; its failure is no error here. */
export function within(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    work.then(done, done);
  });
}

/** `?link=sso:<answer>` is the school's answer to a link (api/src/routes/sso.ts); undefined: not one (Google's). */
export const schoolAnswer = (link: string): string | undefined => (link.startsWith("sso:") ? link.slice(4) : undefined);
