// The invitation page without its DOM (test/school-invite.test.ts): where the link is kept, which state a refusal leads to, and the
// consoles a job can use.
export interface InviteLink {
  id: string;
  token: string;
}

export type SchoolJob = "school_owner" | "school_it" | "school_academic";
export const JOB_KEY = { school_owner: "role_school_owner", school_it: "role_school_it", school_academic: "role_school_academic" } as const;
/** Which consoles a job has something in (api: the role's permissions; test compares them). */
export const JOB_CONSOLES: Record<SchoolJob, ("uniauth" | "unicou")[]> = {
  school_owner: ["uniauth", "unicou"],
  school_it: ["uniauth", "unicou"],
  school_academic: ["unicou"],
};

export const INVITE_PATH = "/account/school-invite";
const KEY = "ua-school-invite";

/**
 * The link's two values. They come in the address, which loses them at once; they are kept for this tab so that signing in can
 * return to the page. Where storage is blocked, the address to return to carries them instead (our own origin only).
 */
export function takeLink(search: string, storage: () => Pick<Storage, "getItem" | "setItem">): { link: InviteLink | null; back: string } {
  const q = new URLSearchParams(search);
  const id = q.get("id");
  const token = q.get("token");
  const given = id && token ? { id, token } : null;
  try {
    if (given) storage().setItem(KEY, JSON.stringify(given));
    const kept = JSON.parse(storage().getItem(KEY) ?? "null") as InviteLink | null;
    return { link: given ?? (kept?.id && kept.token ? kept : null), back: INVITE_PATH };
  } catch {
    return { link: given, back: given ? `${INVITE_PATH}?${new URLSearchParams({ ...given })}` : INVITE_PATH };
  }
}

export function dropLink(storage: () => Pick<Storage, "removeItem">): void {
  try {
    storage().removeItem(KEY);
  } catch {
    /* nothing was kept */
  }
}

export type Refusal = "invalid" | "otherAddress" | "passkey" | "recent" | "signedOut" | "other";
export function refusalOf(status: number, code: string): Refusal {
  if (code === "admin.errInviteInvalid") return "invalid";
  if (code === "admin.errInviteOtherAddress") return "otherAddress";
  if (code === "auth.errSecondFactorRequired") return "passkey";
  if (code === "auth.errRecentSignInRequired") return "recent";
  return status === 401 ? "signedOut" : "other";
}

export const signInHref = (back: string, again = false): string => `/account/login?${again ? "reauth=1&" : ""}return=${encodeURIComponent(back)}`;
export const registerHref = (back: string): string => `/account/register?return=${encodeURIComponent(back)}`;

/** The links after accepting. `unicou` is the product's address from the configuration; without a usable one there is no link to it. */
export interface ConsoleLink {
  key: "inviteConsoleUniauth" | "inviteConsoleUnicou";
  href: string;
}
export function consoleLinks(job: SchoolJob, schoolId: string, unicou: string | undefined): ConsoleLink[] {
  return (JOB_CONSOLES[job] ?? []).flatMap((c): ConsoleLink[] => {
    if (c === "uniauth") return [{ key: "inviteConsoleUniauth", href: `/account/admin/school-staff?school=${encodeURIComponent(schoolId)}` }];
    try {
      const url = new URL("/admin/", unicou);
      return url.protocol === "https:" || url.hostname === "localhost" ? [{ key: "inviteConsoleUnicou", href: url.href }] : [];
    } catch {
      return [];
    }
  });
}
