// Pure helpers for showing a school (no DOM, so the tests can run them): the name in the person's language and a masked campus address.
import type { Lang } from "../i18n";

export interface SchoolNames {
  name: string;
  translations: Record<string, { name?: string }>;
}

/** The school's name in the active language: its translation, zh-HK falling back to zh-TW, then the registry name. */
export function schoolName(school: SchoolNames | undefined, lang: Lang, fallback: string): string {
  if (!school) return fallback;
  const tr = school.translations ?? {};
  return tr[lang]?.name ?? (lang === "zh-HK" ? tr["zh-TW"]?.name : undefined) ?? school.name ?? fallback;
}

/** n***@school.edu: the first character of the name and the whole domain; a malformed address shows nothing of itself. */
export function maskEmail(email: string | null | undefined): string {
  const at = email ? email.lastIndexOf("@") : -1;
  if (!email || at < 1) return "";
  return `${[...email.slice(0, at)][0]}***${email.slice(at)}`;
}
