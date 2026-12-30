import { fmtTime, lang, onLangChange, t } from "../i18n/runtime";
import { $, busy, show } from "../lib/dom";
import { ApiError, api, errorText, publicConfig } from "../lib/api";
import { schoolName, type SchoolNames } from "../lib/school-view";
import { JOB_KEY, consoleLinks, dropLink, refusalOf, registerHref, signInHref, takeLink, type Refusal, type SchoolJob } from "../lib/school-invite";

interface Preview {
  schoolName: SchoolNames;
  role: SchoolJob;
  email: string;
  expiresAt: number;
}
type State = { at: "loading" } | { at: "ready" } | { at: "accepted"; schoolId: string } | { at: "failed"; why: Refusal; error: unknown };

const msg = $("#msg");
const facts = $("#facts");
const next = $("#next");
let preview: Preview | undefined;
let state: State = { at: "loading" };
/** The signed-in address. */
let email = "";
let unicou: string | undefined;

// The link carries a one-time token: out of the address bar (and the history entry) before anything else happens.
const { link, back } = takeLink(location.search, () => sessionStorage);
const clean = new URL(location.href);
clean.searchParams.delete("id");
clean.searchParams.delete("token");
history.replaceState(null, "", clean);

function action(text: string, href: string, primary = true): HTMLAnchorElement {
  const a = document.createElement("a");
  a.className = primary ? "button full" : "button secondary full";
  a.href = href;
  a.textContent = text;
  return a;
}
function press(text: string, run: (b: HTMLButtonElement) => unknown, primary = true): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = primary ? "full" : "secondary full";
  b.textContent = text;
  b.addEventListener("click", () => run(b));
  return b;
}
/** Another account: this session ends first, or the sign-in page would go straight back. */
const switchAccount = (primary: boolean) =>
  press(
    t("inviteSwitch"),
    (b) =>
      busy(b, t("working"), async () => {
        try {
          await api("POST", "/auth/logout");
          location.assign(signInHref(back));
        } catch (e) {
          show(msg, errorText(e), "error");
        }
      }),
    primary,
  );

function drawFacts(p: Preview): void {
  const rows = [
    ["inviteSchool", schoolName(p.schoolName, lang, p.schoolName.name)],
    ["inviteJob", t(JOB_KEY[p.role])],
    ["inviteAddress", p.email],
    ["inviteUntil", fmtTime(p.expiresAt)],
  ] as const;
  facts.replaceChildren(
    ...rows.map(([key, value]) => {
      const d = document.createElement("div");
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = t(key);
      dd.textContent = value;
      d.append(dt, dd);
      return d;
    }),
  );
  facts.hidden = false;
}

function render(): void {
  if (state.at === "loading") return;
  if (preview) drawFacts(preview);
  next.replaceChildren();
  if (state.at === "accepted") {
    const p = preview!;
    facts.hidden = true;
    show(msg, t("inviteAccepted", { school: schoolName(p.schoolName, lang, p.schoolName.name), job: t(JOB_KEY[p.role]) }), "ok");
    next.append(...consoleLinks(p.role, state.schoolId, unicou).map((l, i) => action(t(l.key), l.href, i === 0)), action(t("goAccount"), "/account", false));
  } else if (state.at === "ready") {
    show(msg, "");
    next.append(press(t("inviteAccept"), accept), switchAccount(false));
  } else if (state.why === "signedOut") {
    show(msg, t("inviteSignIn"));
    next.append(action(t("signIn"), signInHref(back)), action(t("inviteCreate"), registerHref(back), false));
  } else if (state.why === "otherAddress") {
    show(msg, t("inviteOtherAddress", { email }), "error");
    next.append(switchAccount(true), press(t("inviteAccept"), accept, false));
  } else if (state.why === "passkey") {
    show(msg, t("invitePasskey"), "error");
    const add = action(t("inviteAddPasskey"), "/account#methods");
    add.target = "_blank"; // this page stays, to sign in again from
    next.append(add, action(t("inviteSignInAgain"), signInHref(back, true), false));
  } else if (state.why === "recent") {
    show(msg, t("inviteRecent"));
    next.append(action(t("inviteSignInAgain"), signInHref(back, true)));
  } else {
    facts.hidden = state.why === "invalid";
    show(msg, errorText(state.error), "error");
    if (state.why === "other") next.append(preview && email ? press(t("tryAgain"), accept) : press(t("tryAgain"), () => location.reload()));
    else next.append(action(t("goAccount"), "/account", false));
  }
}
function go(to: State): void {
  state = to;
  render();
}
const failed = (error: unknown): State => ({ at: "failed", why: error instanceof ApiError ? refusalOf(error.status, error.code) : "other", error });

async function accept(b: HTMLButtonElement): Promise<void> {
  await busy(b, t("working"), async () => {
    try {
      const done = await api<{ schoolId: string }>("POST", "/staff-invites/accept", link);
      dropLink(() => sessionStorage);
      go({ at: "accepted", schoolId: done.schoolId });
      next.querySelector<HTMLElement>("a")?.focus();
    } catch (e) {
      const to = failed(e);
      if (to.at === "failed" && to.why === "invalid") dropLink(() => sessionStorage);
      go(to);
    }
  });
}

onLangChange(render);
try {
  if (!link) throw new ApiError(400, { error: { code: "admin.errInviteInvalid" } });
  preview = await api<Preview>("POST", "/staff-invites/preview", link);
  drawFacts(preview);
  // Who is signed in, if anybody: the page says what to do next for either.
  const [me, settings] = await Promise.all([api<{ email: string }>("GET", "/me"), publicConfig().catch(() => undefined)]);
  email = me.email;
  unicou = settings?.about.unicou;
  go({ at: "ready" });
} catch (e) {
  const to = failed(e);
  if (to.at === "failed" && to.why === "invalid") dropLink(() => sessionStorage);
  go(to);
}
