/**
 * `fresh=1` on /account/authorize: the product's own session was signed out in this browser, so whoever is still signed in here must not
 * answer for the next person. `prompt=login` alone would still accept a sign-in of the last two minutes (docs/02-rpc-api.md §4.1).
 */

/** The same address without the marker, for after the new sign-in (which must not be ended again); null when it was not asked for. */
export function afterFreshSignIn(pathname: string, search: string): string | null {
  const q = new URLSearchParams(search);
  if (q.get("fresh") !== "1") return null;
  q.delete("fresh");
  return `${pathname}?${q.toString()}`;
}
