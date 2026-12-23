import { onLangChange, t } from "../i18n/runtime";
import { $, act, ask, bar, el, failNote, hush, say, show, stamp } from "../lib/dom";
import { api } from "../lib/api";
import { begin } from "../lib/shell";
import { can } from "../lib/perm";

interface TermsDoc {
  document: string;
  current: string;
  accepted: number;
  activeUsers: number;
  history: { version: string; publishedAt?: number; note?: string | null }[];
}
const NAMES: Record<string, string> = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };
const list = $("#list");
let terms: TermsDoc[] = [];
let canPublish = false;
/** What is typed for the next version of each document, and whether its form is unfolded: kept when the page is drawn again. */
const drafts = new Map<string, { open: boolean; version: string; note: string }>();

function strip(...sections: Node[]): void {
  const cards = el("div", undefined, "cards");
  cards.append(...sections);
  list.replaceChildren(cards);
}

function field(id: string, label: string, value: string, max: number): { wrap: HTMLElement; input: HTMLInputElement } {
  const wrap = el("div", undefined, "field");
  const l = el("label", label);
  l.htmlFor = id;
  const input = el("input");
  input.id = id;
  input.type = "text";
  input.autocomplete = "off";
  input.maxLength = max;
  input.value = value;
  wrap.append(l, input);
  return { wrap, input };
}

function publishForm(d: TermsDoc, name: string): HTMLElement {
  const draft = drafts.get(d.document) ?? { open: false, version: "", note: "" };
  drafts.set(d.document, draft);
  const fold = el("details", undefined, "fold");
  fold.open = draft.open;
  fold.addEventListener("toggle", () => (draft.open = fold.open));
  const form = el("form", undefined, "stack");
  const version = field(`v-${d.document}`, t("adminVersion"), draft.version, 32);
  version.input.required = true;
  const note = field(`n-${d.document}`, t("adminNote"), draft.note, 500);
  form.addEventListener("input", () => {
    draft.version = version.input.value;
    draft.note = note.input.value;
  });
  const err = el("p", undefined, "msg");
  err.setAttribute("role", "alert");
  const publish = el("button", t("adminPublish"));
  form.append(version.wrap, note.wrap, err, publish);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const body = { version: version.input.value.trim(), note: note.input.value.trim() || undefined };
    if (!(await ask(t("adminPublish"), t("adminConfirm", { name }), t("adminPublish"), false))) return;
    show(err, "");
    await act(
      publish,
      async () => {
        await api("POST", `/admin/terms/${d.document}`, body);
        drafts.delete(d.document);
        say(t("adminPublished"));
        await load();
      },
      (text) => show(err, text, "error"),
    );
  });
  fold.append(el("summary", t("adminPublish")), form);
  return fold;
}

function draw(): void {
  strip(
    ...terms.map((d) => {
      const name = NAMES[d.document] ?? d.document;
      const box = el("section", undefined, "card term");
      box.append(el("h2", name), el("p", d.current, "big"), el("p", t("adminStat", { accepted: d.accepted, total: d.activeUsers }), "muted"));
      const history = el("ul", undefined, "plain");
      for (const v of d.history) {
        const li = el("li", v.version);
        const when = el("span", undefined, "sub");
        if (v.publishedAt) when.append(stamp(v.publishedAt));
        li.append(when);
        if (v.note) li.append(el("span", v.note, "sub"));
        history.append(li);
      }
      box.append(el("h3", t("termsHistory")), history);
      if (canPublish) box.append(publishForm(d, name));
      return box;
    }),
  );
}

function wait(): void {
  strip(
    ...[1, 2, 3].map(() => {
      const box = el("section", undefined, "card term");
      box.setAttribute("aria-hidden", "true");
      const line = (tag: "h2" | "p" | "li", cls?: string) => {
        const node = el(tag, undefined, cls);
        node.append(bar());
        return node;
      };
      const history = el("ul", undefined, "plain");
      const li = line("li");
      li.append(line("p", "sub"));
      history.append(li);
      box.append(line("h2"), line("p", "big"), line("p", "muted"), el("h3", t("termsHistory")), history);
      return box;
    }),
  );
}

async function load(): Promise<void> {
  list.setAttribute("aria-busy", "true");
  try {
    ({ terms } = await api<{ terms: TermsDoc[] }>("GET", "/admin/terms"));
    draw();
  } catch (e) {
    list.replaceChildren(
      failNote(e, () => {
        wait();
        void load();
      }),
    );
  }
  list.setAttribute("aria-busy", "false");
}

wait();
canPublish = can(await begin("terms.read"), "terms.publish");
onLangChange(() => {
  hush();
  if (terms.length) draw();
});
await load();
