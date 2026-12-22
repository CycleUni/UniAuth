// Lists that are drawn again after every change without flashing: a row whose data did not change stays the same element (its focus,
// hover and open form with it), and only what appeared, left or moved is animated.

export interface Item {
  key: string;
  /** Everything the row shows. The row is drawn again when this changes. */
  state: unknown;
  draw: () => HTMLElement;
}
const drawn = new WeakMap<Element, Item & { sig: string }>();

function mark(el: HTMLElement, item: Item & { sig: string }): HTMLElement {
  el.dataset.key = item.key;
  drawn.set(el, item);
  return el;
}

/** Make `list` show `items`. Anything in it that is not one of ours (placeholders, an empty note) goes. */
export function syncList(list: HTMLElement, items: readonly Item[]): void {
  const old = new Map<string, HTMLElement>();
  for (const el of [...list.children] as HTMLElement[]) {
    const item = drawn.get(el);
    if (item && items.some((i) => i.key === item.key)) old.set(item.key, el);
    else el.remove();
  }
  let next = list.firstElementChild;
  for (const i of items) {
    const item = { ...i, sig: JSON.stringify(i.state) };
    const el = old.get(i.key);
    if (el && (el.dataset.editing !== undefined || drawn.get(el)!.sig === item.sig)) mark(el, item); // an open form outlives new data
    else {
      const fresh = mark(i.draw(), item);
      if (el === next) next = el?.nextElementSibling ?? null;
      el?.remove();
      list.insertBefore(fresh, next);
      continue;
    }
    if (el === next) next = el.nextElementSibling;
    else list.insertBefore(el, next);
  }
}

/** Put a form in a row's place. It keeps the place when the list is drawn again, until `endEdit` or `delete form.dataset.editing`. */
export function startEdit(row: HTMLElement, form: HTMLElement): void {
  form.dataset.editing = "";
  mark(form, drawn.get(row)!);
  row.replaceWith(form);
}
/** Give the place back to the row, drawn from the newest data. */
export function endEdit(form: HTMLElement): HTMLElement {
  const item = drawn.get(form)!;
  const row = mark(item.draw(), item);
  form.replaceWith(row);
  return row;
}

/** What may move when something above it changes height. Parents come before their children, which the sums below rely on. */
const MOVERS = ".block, .panel > *, .stack > *, [data-acts] > *, [data-key]";
const TIMING: KeyframeAnimationOptions = { duration: 160, easing: "ease-out" };
let running: Animation[] = [];

/** Seen on the page: Chrome gives boxes even to what a closed <details> holds, which must neither move nor take the focus. */
export const visible = (el: Element): boolean => el.checkVisibility?.() ?? el.getClientRects().length > 0;

/** Run `change`, then let new and redrawn rows fade in and everything below slide from where it was. The page is in its final state at once. */
export function settle(root: HTMLElement, change: () => void): void {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return change();
  const movers = () => [...root.querySelectorAll<HTMLElement>(MOVERS)].filter(visible);
  const before = new Map(movers().map((el) => [el, el.getBoundingClientRect().top]));
  for (const a of running) a.cancel(); // or the places measured next would include a slide that is not over
  running = [];
  change();
  const after = movers();
  const moved = new Map<Element, number>();
  for (const el of after) if (before.has(el)) moved.set(el, before.get(el)! - el.getBoundingClientRect().top);
  for (const el of after) {
    const by = moved.get(el);
    if (by === undefined) {
      if (el.dataset.key) running.push(el.animate({ opacity: [0, 1] }, TIMING));
      continue;
    }
    const parent = el.parentElement?.closest(MOVERS);
    const own = by - ((parent && moved.get(parent)) || 0); // the parent already carries it that far
    if (Math.abs(own) >= 1) running.push(el.animate({ transform: [`translateY(${own}px)`, "none"] }, TIMING));
  }
}

/** The first data: what was a placeholder fades in where it stands. */
export function fadeIn(els: Iterable<Element>): void {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const el of els) running.push(el.animate({ opacity: [0, 1] }, TIMING));
}
