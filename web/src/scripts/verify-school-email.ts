import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { schoolName, type SchoolNames } from "../lib/school-view";
import { ApiError, api, errorText, publicConfig } from "../lib/api";
import { PRODUCT_NAMES } from "../lib/products";

interface Confirmed {
  status: "verified" | "already";
  regionCode: string;
  schoolId: string;
  expiresAt: number | null;
  /** The school's public names (api: toPublicSchool); null when the school is gone. */
  school: SchoolNames | null;
}

const msg = $("#msg");
const back = $("#back") as HTMLAnchorElement;
/** Where "back to product" goes: the site root of the product's About address (https://unicou.app/about/ -> https://unicou.app/). */
let productHome: { name: string; url: string } | undefined;
let result: Confirmed | undefined;
let failure: unknown;

function render(): void {
  if (result) {
    const vars = { school: schoolName(result.school ?? undefined, lang, result.schoolId), region: result.regionCode, expires: fmtTime(result.expiresAt) };
    const key = result.status === "already" ? "schoolEmailAlready" : result.expiresAt ? "schoolEmailVerifiedUntil" : "schoolEmailVerified";
    show(msg, t(key, vars), "ok");
    if (productHome) {
      back.textContent = t("returnToProduct", { product: productHome.name });
      back.href = productHome.url;
      back.hidden = false;
    }
  } else if (failure !== undefined) show(msg, errorText(failure), "error");
}

// The link carries a one-time token: take it out of the address bar (and the history entry) before anything else happens.
const q = new URLSearchParams(location.search);
const id = q.get("id") ?? "";
const token = q.get("token") ?? "";
const from = q.get("from") ?? "";
const clean = new URL(location.href);
clean.searchParams.delete("from");
clean.searchParams.delete("id");
clean.searchParams.delete("token");
history.replaceState(null, "", clean);

onLangChange(render);
// Only the two products are accepted; anything else in `from` is ignored, and only an https origin is ever linked.
if (from === "unibooks" || from === "unicou") {
  try {
    const url = new URL((await publicConfig()).about[from]);
    if (url.protocol === "https:" || url.hostname === "localhost") productHome = { name: PRODUCT_NAMES[from], url: `${url.origin}/` };
  } catch {
    // no configured address: no link
  }
}
try {
  if (!id || !token) throw new ApiError(400, { error: { code: "auth.errTokenInvalid" } });
  // POST only: a mail scanner that opens the link with GET must not spend the token (docs/06 §4.1).
  result = await api<Confirmed>("POST", "/school/email/confirm", { id, token });
} catch (e) {
  failure = e;
}
render();
