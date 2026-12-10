/** Product names by client id (product names are not translated). */
export const PRODUCT_NAMES: Record<string, string> = { cycleuni: "CycleUni", unibooks: "UniBooks", unicou: "UniCou" };

/** The product a sign-in is for, read from the `return` target when it points at the authorize page. */
export function productOfReturn(target: string): string | undefined {
  try {
    const url = new URL(target, location.origin);
    if (url.pathname !== "/account/authorize") return undefined;
    return PRODUCT_NAMES[url.searchParams.get("client_id") ?? ""];
  } catch {
    return undefined;
  }
}
