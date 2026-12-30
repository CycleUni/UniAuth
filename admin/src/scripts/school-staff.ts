import { onLangChange, t } from "../i18n/runtime";
import { $, act, ask, badge, button, el, emptyNote, failNote, liveTable, say, show, skeletonTable, stamp, who, type Column } from "../lib/dom";
import { api } from "../lib/api";
import { begin, viewSchool } from "../lib/shell";
import { JOBS, canManage, question, staffCalls, type Call, type Job } from "../lib/school-staff";

// Shapes: api/src/services/school-staff.ts (listSchoolStaff, inviteSchoolStaff).
interface Person {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: Job;
  createdAt: number;
  dormant: boolean;
}
interface Invitation {
  id: string;
  email: string;
  role: Job;
  expiresAt: number;
  /** The link does not work any more (time, or the inviter lost the right): sending it again is the way out. */
  expired: boolean;
}
interface Answer {
  staff: Person[];
  invitations: Invitation[];
}

const items = $("#items");
const status = $("#list-status");
const inviteBox = $("#invites");
let manages = true; // the shape of the table until the permissions are known
let answer: Answer | undefined;

const roleName = (r: string) => t(`role_${r}`);

function staffColumns(): Column<Person>[] {
  const cols: Column<Person>[] = [
    { key: "colName", title: (p) => p.name || p.email, subs: (p) => (p.name ? [p.email] : []) },
    {
      key: "staffJob",
      cell: (p) => {
        const d = el("div", roleName(p.role));
        d.className = "job";
        if (p.dormant) d.append(badge(t("staffNeedsPasskey"), "warn"));
        return d;
      },
    },
    { key: "staffSince", w: "date", cell: (p) => stamp(p.createdAt) },
  ];
  if (manages)
    cols.push({
      key: "colActions",
      w: "wide",
      at: "foot",
      cell: (p) => actions(
        [t("staffChange"), t("staffChangeOf", { user: who({ displayName: p.name, email: p.email }) }), () => openJob(p)],
        [t("remove"), t("staffRemoveOf", { user: who({ displayName: p.name, email: p.email }) }), (b, fail) => remove(p, b, fail), "danger small"],
      ),
    });
  return cols;
}

function inviteColumns(): Column<Invitation>[] {
  const cols: Column<Invitation>[] = [
    { key: "email", title: (i) => i.email, lines: 1 },
    { key: "staffJob", cell: (i) => roleName(i.role) },
    { key: "staffUntil", w: "date", cell: (i) => (i.expired ? badge(t("staffExpired"), "bad") : stamp(i.expiresAt)) },
  ];
  if (manages)
    cols.push({
      key: "colActions",
      w: "wide",
      at: "foot",
      cell: (i) => actions(
        [t("staffResend"), t("staffResendTo", { email: i.email }), (b, fail) => resend(i, b, fail)],
        [t("staffWithdraw"), t("staffWithdrawTo", { email: i.email }), (b, fail) => withdraw(i, b, fail), "danger small"],
      ),
    });
  return cols;
}

type Action = [label: string, name: string, run: (b: HTMLButtonElement, fail: (text: string) => void) => unknown, cls?: string];
/** The buttons of a row and, under them, why one of them did not work. */
function actions(...list: Action[]): HTMLElement {
  const box = el("div");
  const row = el("div", undefined, "row-actions");
  const why = el("p", undefined, "msg");
  why.setAttribute("role", "alert");
  for (const [label, name, run, cls] of list) {
    const b: HTMLButtonElement = button(label, () => {
      show(why, "");
      return run(b, (text) => show(why, text, "error"));
    }, cls);
    b.setAttribute("aria-label", name);
    row.append(b);
  }
  box.append(row, why);
  return box;
}

function draw(): void {
  if (!answer) return;
  status.textContent = "";
  if (answer.staff.length) {
    const table = liveTable(staffColumns(), (p) => p.id);
    table.sync(answer.staff);
    items.replaceChildren(table.wrap);
  } else items.replaceChildren(emptyNote("staffNone"));
  inviteBox.hidden = !answer.invitations.length;
  if (answer.invitations.length) {
    const table = liveTable(inviteColumns(), (i) => i.id);
    table.sync(answer.invitations);
    $("#invite-items").replaceChildren(table.wrap);
  }
}

async function load(): Promise<void> {
  if (!answer) {
    status.textContent = t("listLoading");
    items.replaceChildren(skeletonTable(staffColumns(), 4));
  }
  try {
    answer = await api<Answer>(...calls.list());
  } catch (e) {
    status.textContent = "";
    answer = undefined;
    inviteBox.hidden = true;
    return items.replaceChildren(failNote(e, load));
  }
  draw();
}

items.replaceChildren(skeletonTable(staffColumns(), 4));
const me = await begin("school-staff");
const school = viewSchool()!;
const calls = staffCalls(school);
manages = canManage(me, school);

/** Run a call, then show the list as it is now. One's own role changed: everything the menu shows may have. */
async function send(b: HTMLButtonElement, call: Call, done: string, fail: (text: string) => void, own = false): Promise<void> {
  await act(
    b,
    async () => {
      await api(...call);
      if (own) return location.reload();
      say(t(done));
      await load();
      if (!b.isConnected) items.focus({ preventScroll: true });
    },
    fail,
  );
}

async function remove(p: Person, b: HTMLButtonElement, fail: (text: string) => void): Promise<void> {
  const own = p.userId === me.user.id;
  const text = t(question(own, null)!, { user: who({ displayName: p.name, email: p.email }), role: roleName(p.role) });
  if (await ask(t("staffRemoveTitle"), text, t("remove"))) await send(b, calls.remove(p.id), "staffRemovedDone", fail, own);
}
const resend = (i: Invitation, b: HTMLButtonElement, fail: (text: string) => void) => send(b, calls.resend(i.id), "staffResentDone", fail);
async function withdraw(i: Invitation, b: HTMLButtonElement, fail: (text: string) => void): Promise<void> {
  if (await ask(t("staffWithdraw"), t("staffWithdrawConfirm", { email: i.email }), t("staffWithdraw"))) await send(b, calls.withdraw(i.id), "staffWithdrawnDone", fail);
}

// ── the job dialog: to invite somebody, or to change somebody's job ──

const dlg = $<HTMLDialogElement>("#job");
const msg = $("#job-msg");
const email = $<HTMLInputElement>("#job-email");
const ok = $<HTMLButtonElement>("#job-ok");
const choices = [...dlg.querySelectorAll<HTMLInputElement>('input[name="job"]')];
/** The person whose job is changed; undefined: an invitation. */
let subject: Person | undefined;

function openJob(p?: Person): void {
  subject = p;
  show(msg, "");
  $("#job-title").textContent = t(p ? "staffChange" : "staffInvite");
  ok.textContent = t(p ? "save" : "staffSendInvite");
  const line = $("#job-who");
  line.hidden = !p;
  line.textContent = p ? who({ displayName: p.name, email: p.email }) : "";
  $("#job-email-wrap").hidden = !!p;
  email.value = "";
  const current = p?.role ?? JOBS[2];
  for (const c of choices) c.checked = c.value === current;
  dlg.showModal();
  (p ? choices.find((c) => c.checked)! : email).focus();
}

$("#job-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (ok.disabled) return;
  const role = choices.find((c) => c.checked)!.value as Job;
  const p = subject;
  const fail = (text: string) => show(msg, text, "error");
  show(msg, "");
  if (p) {
    if (role === p.role) return dlg.close();
    const own = p.userId === me.user.id;
    const asks = question(own, role);
    if (asks && !(await ask(t("staffChange"), t(asks, { from: roleName(p.role), to: roleName(role) }), t("save")))) return;
    await act(ok, async () => {
      await api(...calls.change(p.id, role));
      if (own) return location.reload();
      dlg.close();
      say(t("staffChangedDone"));
      await load();
    }, fail);
    return;
  }
  const address = email.value.trim();
  if (!address || !email.validity.valid) {
    fail(t("staffEmailInvalid"));
    return email.focus();
  }
  await act(ok, async () => {
    // A platform administrator's invitation of an existing account is the grant itself.
    const made = await api<{ grant?: unknown }>(...calls.invite(address, role));
    dlg.close();
    say(t(made.grant ? "staffAddedDone" : "staffInvitedDone"));
    await load();
  }, fail);
});
$("#job-cancel").addEventListener("click", () => dlg.close());

const invite = $<HTMLButtonElement>("#invite-open");
invite.hidden = !manages;
invite.addEventListener("click", () => openJob());
onLangChange(draw);
await load();
