const CJK = /\p{Script=Han}/u;

/** One display name from the two parts, by the same rule as the pages (web/src/lib/names.ts): "FamilyGiven" for Chinese, "Given Family" otherwise. */
export function composeName(given: string | null | undefined, family: string | null | undefined): string {
  const g = given?.trim() ?? '';
  const f = family?.trim() ?? '';
  return CJK.test(g + f) ? `${f}${g}` : [g, f].filter(Boolean).join(' ');
}

/** Trimmed and cut to the 50 characters a name column takes, counted as Postgres counts them (code points); null when nothing is left. */
const clip = (name: string | null | undefined): string | null =>
  Array.from(name?.trim() ?? '')
    .slice(0, 50)
    .join('')
    .trim() || null;

/**
 * What `display_name` holds for an account with these stored parts; null when it has neither (only then is another name used).
 * Migration 0005 says the same in SQL; test/display-name-migration.test.ts holds the two together.
 */
export const displayNameFrom = (given: string | null | undefined, family: string | null | undefined): string | null =>
  clip(composeName(given, family));

/** The three name columns for what a form, provider or school sent. A whole name counts only when neither part came with it. */
export function nameColumns(n: {
  displayName?: string | null | undefined;
  givenName?: string | null | undefined;
  familyName?: string | null | undefined;
}): { displayName: string | null; givenName: string | null; familyName: string | null } {
  const givenName = clip(n.givenName);
  const familyName = clip(n.familyName);
  return { displayName: displayNameFrom(givenName, familyName) ?? clip(n.displayName), givenName, familyName };
}
