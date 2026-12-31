// The sign-in and registration forms' school way (docs/05 §10): a school address with no password typed turns the main button into
// "go to the school". The password and its extras fold away (the button moves up), but never from under the focus. A school that
// checks passwords (docs/18) is not in the list: its addresses keep the password form.
import { lang, onLangChange, t } from "../i18n/runtime";
import { api } from "./api";
import { leaving } from "./dom";
import { findSchool, schoolOfForm, within, type Choice, type SsoSchool } from "./school-detect";
import { schoolName } from "./school-view";

/** The schools with a sign-in page of their own; `password`: there are schools checked by password, which are not listed. */
export const listSchoolWays = () => api<{ schools: SsoSchool[]; password?: boolean }>("GET", "/sso/schools");
export const listSchools = async (): Promise<SsoSchool[]> => (await listSchoolWays()).schools;

/** How long Enter waits for a list that is still on its way. */
const PATIENCE = 1500;

export function schoolMode(o: {
  schools: Promise<SsoSchool[]>;
  email: HTMLInputElement;
  password: HTMLInputElement;
  /** Fold away while the form goes to a school. */
  away: HTMLElement[];
  /** Hidden with them: what has no place of its own in the form. */
  gone?: HTMLElement[];
  submit: HTMLButtonElement;
  submitKey: string;
  switcher: HTMLButtonElement;
  backKey: string;
  /** A polite live region. */
  say: HTMLElement;
  returnTo: string;
}) {
  let list: SsoSchool[] | undefined;
  let match: SsoSchool | undefined;
  let school: SsoSchool | undefined;
  let choice: Choice;
  const name = (s: SsoSchool) => schoolName(s, lang, s.name);
  const label = (s: SsoSchool) => s.buttonLabel ?? t("goToSchool", { school: name(s) });
  const draw = () => {
    for (const el of o.away) el.toggleAttribute("data-away", !!school);
    for (const el of o.gone ?? []) el.classList.toggle("hidden", !!school);
    if (school) {
      delete o.submit.dataset.t;
      o.submit.textContent = label(school);
    } else if (!o.submit.dataset.t) o.submit.textContent = t((o.submit.dataset.t = o.submitKey));
    o.switcher.classList.toggle("hidden", !match);
    if (match) o.switcher.textContent = school ? t(o.backKey) : t("useSchoolSignIn", { school: name(match) });
  };
  const decide = () => {
    const found = findSchool(o.email.value, list ?? []);
    if (found?.id !== match?.id) choice = undefined;
    match = found;
    let next = schoolOfForm(match, o.password.value !== "", choice);
    // Never take a field from under the keyboard (the switch is the person's own doing, whatever keeps the focus).
    if (next && !choice && o.away.some((el) => el.contains(document.activeElement))) next = undefined;
    const changed = next?.id !== school?.id;
    school = next;
    draw();
    if (changed) o.say.textContent = school ? label(school) : t("passwordShown");
  };
  for (const input of [o.email, o.password]) for (const type of ["input", "change"]) input.addEventListener(type, decide);
  o.switcher.addEventListener("click", () => {
    choice = school ? "password" : "school";
    decide();
  });
  onLangChange(draw);
  const arrived = o.schools.then((s) => {
    list = s;
    decide();
  });
  arrived.catch(() => undefined); // without the list the page is the password form

  return {
    /** The school the main button goes to now. */
    school: () => school,
    listed: () => list !== undefined,
    ready: () => within(arrived, PATIENCE),
    /** Off to the school's own page; the address travels in the request's body, never in an address of ours. */
    async start(to: SsoSchool): Promise<never> {
      const { location: there } = await api<{ location: string }>("POST", "/sso/start", {
        school: to.id,
        return_to: o.returnTo,
        lang,
        hint: o.email.value.trim(),
      });
      location.assign(there);
      return leaving();
    },
  };
}
