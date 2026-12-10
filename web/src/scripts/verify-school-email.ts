import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { schoolName, type SchoolNames } from "../lib/school-view";
import { ApiError, api, errorText } from "../lib/api";

interface Confirmed {
  status: "verified" | "already";
  regionCode: string;
  schoolId: string;
  expiresAt: number | null;
  /** The school's public names (api: toPublicSchool); null when the school is gone. */
  school: SchoolNames | null;
}

const msg = $("#msg");
const back = $("#back");
let result: Confirmed | undefined;
let failure: unknown;

function render(): void {
  if (result) {
    const vars = { school: schoolName(result.school ?? undefined, lang, result.schoolId), region: result.regionCode, expires: fmtTime(result.expiresAt) };
    const key = result.status === "already" ? "schoolEmailAlready" : result.expiresAt ? "schoolEmailVerifiedUntil" : "schoolEmailVerified";
    show(msg, t(key, vars), "ok");
    back.hidden = false;
  } else if (failure !== undefined) show(msg, errorText(failure), "error");
}

// The link carries a one-time token: take it out of the address bar (and the history entry) before anything else happens.
const q = new URLSearchParams(location.search);
const id = q.get("id") ?? "";
const token = q.get("token") ?? "";
const clean = new URL(location.href);
clean.searchParams.delete("id");
clean.searchParams.delete("token");
history.replaceState(null, "", clean);

onLangChange(render);
try {
  if (!id || !token) throw new ApiError(400, { error: { code: "auth.errTokenInvalid" } });
  // POST only: a mail scanner that opens the link with GET must not spend the token (docs/06 §4.1).
  result = await api<Confirmed>("POST", "/school/email/confirm", { id, token });
} catch (e) {
  failure = e;
}
render();
