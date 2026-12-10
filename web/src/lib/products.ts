/** Product names by client id (product names are not translated). */
export const PRODUCT_NAMES: Record<string, string> = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };

/** Products that have their own brand (a mark and an accent); CycleUni itself has none. */
const BRANDED = new Set(["unibooks", "unicou"]);

/** The client id a sign-in is for, read from the `return` target when it points at the authorize page. */
export function clientOfReturn(target: string): string | undefined {
  try {
    const url = new URL(target, location.origin);
    if (url.pathname !== "/account/authorize") return undefined;
    const id = url.searchParams.get("client_id") ?? "";
    return id in PRODUCT_NAMES ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The product a sign-in is for (its name), read from the `return` target. */
export function productOfReturn(target: string): string | undefined {
  const id = clientOfReturn(target);
  return id ? PRODUCT_NAMES[id] : undefined;
}

/** Wear the product's brand: its accent (html[data-product]) and its mark in the card head (#product-mark). */
export function applyProduct(clientId: string | undefined): void {
  if (!clientId || !BRANDED.has(clientId)) return;
  document.documentElement.dataset.product = clientId;
  const mark = document.querySelector<HTMLElement>("#product-mark");
  if (!mark) return;
  mark.dataset.product = clientId;
  mark.classList.remove("hidden");
}

/** The product's brand-colored mark for lists (account home): a span styled by data-product. */
export function productMark(name: string): HTMLElement | undefined {
  const id = Object.entries(PRODUCT_NAMES).find(([, n]) => n.toLowerCase() === name.toLowerCase())?.[0];
  if (!id || !BRANDED.has(id)) return undefined;
  const mark = document.createElement("span");
  mark.className = "product-mark";
  mark.dataset.product = id;
  mark.setAttribute("aria-hidden", "true");
  return mark;
}
