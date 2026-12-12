/** Product names by client id (product names are not translated). */
export const PRODUCT_NAMES: Record<string, string> = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };

/**
 * Support mailbox per product (decided 2026-12-12: appeal and support contacts are split by product). Each is support@<host of the
 * product's About address> (api/wrangler.jsonc ABOUT_*); a constant here because the message area is synchronous and the address is
 * public anyway. test/restriction.test.ts checks the table against wrangler.jsonc.
 */
export const SUPPORT_EMAILS: Record<string, string> = {
  cycleuni: "support@cycleuni.com",
  unibooks: "support@unibooks.app",
  unicou: "support@unicou.app",
};

/** The support mailbox for a client id; CycleUni's own for an unknown or missing one. */
export const supportOf = (clientId: string | undefined): string => (clientId !== undefined && Object.hasOwn(SUPPORT_EMAILS, clientId) ? SUPPORT_EMAILS[clientId] : undefined) ?? SUPPORT_EMAILS.cycleuni!;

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

/** Show which product a sign-in is for: its small mark beside the context line in the card head (#product-mark). Colors never change. */
export function applyProduct(clientId: string | undefined): void {
  if (!clientId || !BRANDED.has(clientId)) return;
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
