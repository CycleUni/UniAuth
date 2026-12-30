import { t } from "../i18n/runtime";
import { $, badge, button, el, reasonDialog, say, stamp, val, type Column } from "../lib/dom";
import { api } from "../lib/api";
import { listPage, onFilter } from "../lib/listpage";
import { begin, viewSchool } from "../lib/shell";
import { can, regionsFor } from "../lib/perm";
import { METHOD_KEY, oneSchool, regionFilter } from "../lib/views";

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
let canRevoke = true; // the shape of the table until the permissions are known
let target: Row | undefined;

const list = listPage<Row>({
  more: $<HTMLButtonElement>("#more"),
  cols: () => {
    const cols: Column<Row>[] = [
      { key: "colUser", title: (v) => v.user.displayName, subs: (v) => [v.user.email] },
      {
        key: "detailSchool",
        cell: (v) => {
          const d = el("div", `${v.schoolId} (${v.regionCode})`);
          d.append(el("span", t(METHOD_KEY[v.method]), "sub"));
          return d;
        },
      },
      { key: "colVerified", w: "date", cell: (v) => stamp(v.verifiedAt) },
      { key: "colExpires", w: "date", cell: (v) => stamp(v.expiresAt) },
      {
        key: "colState",
        w: "state",
        at: "corner",
        cell: (v) => {
          const expired = v.active && v.expiresAt !== null && v.expiresAt < Date.now();
          return badge(t(!v.active ? "stateRevoked" : expired ? "stateExpired" : "stateActive"), !v.active || expired ? "bad" : "ok");
        },
      },
    ];
    // What was done to a revoked one takes the place of its button
    cols.push({
      key: canRevoke ? "colActions" : "colDetail",
      w: "act",
      at: "foot",
      cell: (v) => {
        if (!v.active) {
          const d = el("div", v.revokedReason ?? "");
          d.append(el("span", undefined, "sub"));
          d.lastElementChild!.append(stamp(v.revokedAt));
          return d;
        }
        if (!canRevoke) return "";
        return button(t("revoke"), () => {
          target = v;
          revoke.open(t("revokeConfirm", { user: v.user.email, school: v.schoolId, region: v.regionCode }));
        }, "danger small");
      },
    });
    return cols;
  },
  key: (v) => v.id,
  async load(query, before) {
    const p = new URLSearchParams(query);
    p.set("limit", String(PAGE));
    if (before) p.set("before", before);
    const { verifications: rows } = await api<{ verifications: Row[] }>("GET", `/admin/school-verifications?${p}`);
    return { rows, next: rows.length < PAGE ? null : String(rows[rows.length - 1]!.createdAt) };
  },
});
const revoke = reasonDialog(
  "revoke",
  async (reason) => {
    const row = target;
    if (!row) return undefined;
    await api("POST", `/admin/school-verifications/${encodeURIComponent(row.id)}/revoke`, { reason });
    return () => {
      // The row follows at once; it leaves a list that shows only the valid ones.
      const gone = new URLSearchParams(list.query()).get("active") === "1";
      list.edit((rows) => ({ rows: gone ? rows.filter((v) => v.id !== row.id) : rows.map((v) => (v.id === row.id ? { ...v, active: false, revokedAt: Date.now(), revokedReason: reason } : v)) }));
      say(t("revokedDone"));
    };
  },
  () => t("reasonRequired"),
);

list.prepare();
const me = await begin("verifications");
const school = viewSchool();
const revokes = me.permissions["school_verification.revoke"];
canRevoke = school ? !!revokes && (revokes.global || revokes.schools.includes(school)) : can(me, "school_verification.revoke");
const regionOf = school ? oneSchool() : regionFilter(regionsFor(me, "school_verification.read"), $("#scope-notice"));

function search(): Promise<void> {
  const p = new URLSearchParams();
  if (val("f-active")) p.set("active", val("f-active"));
  if (val("f-user")) p.set("user", val("f-user"));
  if (regionOf()) p.set("region", regionOf());
  const asked = school ?? val("f-school");
  if (asked) p.set("school", asked);
  return list.start(p.toString());
}
onFilter(search);
await search();
