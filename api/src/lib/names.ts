const CJK = /\p{Script=Han}/u;

/** One display name from the two parts, by the same rule as the pages (web/src/lib/names.ts): "FamilyGiven" for Chinese, "Given Family" otherwise. */
export function composeName(given: string | null | undefined, family: string | null | undefined): string {
  const g = given?.trim() ?? '';
  const f = family?.trim() ?? '';
  return CJK.test(g + f) ? `${f}${g}` : [g, f].filter(Boolean).join(' ');
}
