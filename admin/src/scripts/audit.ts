import { onLangChange } from "../i18n/runtime";
import { $, show } from "../lib/dom";
import { api, errorText } from "../lib/api";
import { begin } from "../lib/shell";
import { auditTable, type AuditEvent } from "../lib/views";

const PAGE = 50;
await begin("audit", "audit.read");
const msg = $("#msg");
const more = $<HTMLButtonElement>("#more");
let events: AuditEvent[] = [];

function query(before?: number): string {
  const p = new URLSearchParams({ limit: String(PAGE) });
  for (const [key, id] of [["action", "f-action"], ["actor", "f-actor"], ["target", "f-target"]] as const) {
    const v = ($(`#${id}`) as HTMLInputElement).value.trim();
    if (v) p.set(key, v);
  }
  if (before !== undefined) p.set("before", String(before));
  return p.toString();
}
const draw = () => $("#items").replaceChildren(auditTable(events));

async function load(append = false): Promise<void> {
  try {
    const res = await api<{ events: AuditEvent[] }>("GET", `/admin/audit?${query(append ? events[events.length - 1]?.at : undefined)}`);
    events = append ? [...events, ...res.events] : res.events;
    more.hidden = res.events.length < PAGE;
    show(msg, "");
    draw();
  } catch (e) {
    show(msg, errorText(e), "error");
  }
}
$("#filters").addEventListener("submit", (ev) => {
  ev.preventDefault();
  void load();
});
more.addEventListener("click", () => void load(true));
onLangChange(draw);
await load();
