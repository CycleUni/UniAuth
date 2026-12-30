import { api } from "../lib/api";
import { $, val } from "../lib/dom";
import { listPage, onFilter } from "../lib/listpage";
import { begin, viewSchool } from "../lib/shell";
import { auditColumns, type AuditEvent } from "../lib/views";

const PAGE = 50;
const FIELDS = [["action", "f-action"], ["actor", "f-actor"], ["target", "f-target"]] as const;

/** An id in the list filters by it: the fields take whole ids, and the list shows short ones. */
const only = (field: string) => (id: string) => {
  $<HTMLInputElement>(`#${field}`).value = id;
  void search();
};
const list = listPage<AuditEvent>({
  more: $<HTMLButtonElement>("#more"),
  cols: () => auditColumns({ actor: only("f-actor"), target: only("f-target") }),
  key: (e) => e.id,
  async load(query, before) {
    const p = new URLSearchParams(query);
    p.set("limit", String(PAGE));
    if (before) p.set("before", before);
    const { events } = await api<{ events: AuditEvent[] }>("GET", `/admin/audit?${p}`);
    return { rows: events, next: events.length < PAGE ? null : String(events[events.length - 1]!.at) };
  },
});
function search(): Promise<void> {
  const p = new URLSearchParams();
  for (const [key, id] of FIELDS) if (val(id)) p.set(key, val(id));
  const school = viewSchool();
  if (school) p.set("school", school);
  return list.start(p.toString());
}

list.prepare();
await begin("audit");
onFilter(search);
await search();
