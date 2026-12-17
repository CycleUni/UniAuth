const CJK = /\p{Script=Han}/u;

/** The one name the account shows, made from the two the person types: "FamilyGiven" with no space for Chinese, "Given Family" otherwise. */
export function composeName(given: string, family: string): string {
  const g = given.trim();
  const f = family.trim();
  return CJK.test(g + f) ? `${f}${g}` : [g, f].filter(Boolean).join(" ");
}
