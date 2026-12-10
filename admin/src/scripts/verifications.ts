import { fmtTime, onLangChange, t } from "../i18n/runtime";
import { $, badge, button, el, emptyNote, reasonDialog, show, table } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { can, regionsFor } from "../lib/perm";
import { METHOD_KEY, regionFilter } from "../lib/views";

// Shape: api/src/services/school-review.ts (listSchoolVerifications).
interface Row {
  id: string;
  user: { id: string; email: string; displayName: string };
  regionCode: string;
  schoolId: string;
  method: keyof typeof METHOD_KEY;
  verifiedAt: number;
  expiresAt: number | null;
  active: boolean;
  revokedAt: number | null;
  revokedReason: string | null;
  createdAt: number;
}

const PAGE = 50;
const me = await begin("verifications", "school_verification.read");
const canRevoke = can(me, "school_verification.revoke");
const regionOf = regionFilter(regionsFor(me, "school_verification.read"), $("#scope-notice"));
const msg = $("#msg");
const items = $("#items");
const more = $<HTMLButtonElement>("#more");
let rows: Row[] = [];
let filters = "";
let target: Row | undefined;

const confirmText = () => (target ? t("revokeConfirm", { user: target.user.email, school: target.schoolId, region: target.regionCode }) : "");
const revoke = reasonDialog(
  "revoke",
  async (why) => {
    if (!target) return;
    await api("POST", `/admin/school-verifications/${encodeURIComponent(target.id)}/revoke`, { reason: why });
    await load();
    show(msg, t("revokedDone"), "ok");
  },
  errorText,
  () => t("reasonRequired"),
);

function query(before?: number): string {
  const p = new URLSearchParams({ limit: String(PAGE) });
  const active = ($("#f-active") as HTMLSelectElement).value;
  const user = ($("#f-user") as HTMLInputElement).value.trim();
  const school = ($("#f-school") as HTMLInputElement).value.trim();
  if (active) p.set("active", active);
  if (user) p.set("user", user);
  if (regionOf()) p.set("region", regionOf());
  if (school) p.set("school", school);
  if (before !== undefined) p.set("before", String(before));
  return p.toString();
}

function renderList(): void {
  items.replaceChildren();
  if (!rows.length) return void items.append(emptyNote());
  items.append(
    table<Row>(
      [
        {
          key: "colUser",
          cell: (v) => {
            const d = el("div");
            d.append(el("strong", v.user.displayName), el("span", v.user.email, "sub"));
            return d;
          },
        },
        { key: "detailSchool", cell: (v) => `${v.schoolId} (${v.regionCode})` },
        { key: "colMethod", cell: (v) => t(METHOD_KEY[v.method]) },
        { key: "colVerified", nowrap: true, cell: (v) => fmtTime(v.verifiedAt) },
        { key: "colExpires", nowrap: true, cell: (v) => fmtTime(v.expiresAt) },
        {
          key: "colState",
          nowrap: true,
          cell: (v) => {
            const expired = v.active && v.expiresAt !== null && v.expiresAt < Date.now();
            const d = el("div");
            d.append(badge(t(!v.active ? "stateRevoked" : expired ? "stateExpired" : "stateActive"), !v.active || expired ? "bad" : "ok"));
            if (!v.active) d.append(el("span", t("verRevokedAt", { time: fmtTime(v.revokedAt), reason: v.revokedReason ?? "" }), "sub"));
            return d;
          },
        },
        ...(canRevoke
          ? [{ key: "colActions", cell: (v: Row) => (v.active ? button(t("revoke"), () => { target = v; revoke.open(confirmText()); }, "danger small") : "") }]
          : []),
      ],
      rows,
    ),
  );
}

async function load(append = false): Promise<void> {
  try {
    if (!append) filters = query();
    const before = append ? rows[rows.length - 1]?.createdAt : undefined;
    const res = await api<{ verifications: Row[] }>("GET", `/admin/school-verifications?${append ? query(before) : filters}`);
    rows = append ? [...rows, ...res.verifications] : res.verifications;
    more.hidden = res.verifications.length < PAGE;
    show(msg, "");
    renderList();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
}

$("#filters").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void load();
});
revoke.dlg.addEventListener("close", () => (target = undefined));
more.addEventListener("click", () => void load(true));
onLangChange(() => {
  show(msg, "");
  renderList();
  revoke.setText(confirmText());
});
await load();
