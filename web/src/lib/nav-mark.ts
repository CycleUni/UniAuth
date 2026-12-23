/** How far before a section's own scroll position it already counts as the one being read. */
const LEAD = 80;

/**
 * Which section the page navigation marks. `stops`: the scroll position each section is taken to by its link, in page order, before the
 * end of the page limits it. The last sections of a page are often too short to be scrolled to the top; those share what is left of the
 * way evenly, so each still has its turn and the last one is marked at the very end.
 */
export function readingIndex(stops: readonly number[], scrollY: number, maxScroll: number): number {
  const reach = stops.findIndex((s) => s > maxScroll);
  const from = reach === -1 ? stops.length : reach;
  const start = from > 0 ? stops[from - 1]! : 0;
  const share = (maxScroll - start) / (stops.length - from);
  const at = stops.map((s, i) => (i < from ? s : start + share * (i - from + 1)));
  let index = 0;
  for (let i = 1; i < at.length; i++) {
    const lead = Math.min(LEAD, (at[i]! - at[i - 1]!) / 2);
    if (scrollY >= at[i]! - lead - 1) index = i;
  }
  return index;
}
