// Pure formatting by language (no `document`): separators that read right in Chinese and English, and the time format of the pages.
import type { Lang } from "./index";

const zh = (lang: Lang): boolean => lang !== "en";

/** Items of a list ("Password、Google" / "Password, Google"); empty items are dropped. */
export const joinList = (lang: Lang, parts: readonly string[]): string => parts.filter(Boolean).join(zh(lang) ? "、" : ", ");

/** Parts of one sentence ("目前裝置，最近活動 …" / "This device, last active …"); empty parts are dropped. */
export const joinClauses = (lang: Lang, parts: readonly string[]): string => parts.filter(Boolean).join(zh(lang) ? "，" : ", ");

/** A date and a time to the minute ("2026年12月15日 下午3:04" / "Dec 15, 2026, 3:04 PM"). `timeZone` is for tests. */
export const formatTime = (lang: Lang, ms: number, timeZone?: string): string =>
  new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short", ...(timeZone ? { timeZone } : {}) }).format(ms);

/** A date alone ("2026年12月15日" / "Dec 15, 2026"), where the minute says nothing. */
export const formatDay = (lang: Lang, ms: number, timeZone?: string): string => new Intl.DateTimeFormat(lang, { dateStyle: "medium", ...(timeZone ? { timeZone } : {}) }).format(ms);

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];
const WEEK = 7 * 86_400_000;

/** How long ago, for a time in the last 7 days ("3 小時前" / "3 hours ago"); the date otherwise, and for a future time. */
export function formatAgo(lang: Lang, ms: number, now = Date.now(), timeZone?: string): string {
  const ago = now - ms;
  if (ago < 0 || ago >= WEEK) return formatDay(lang, ms, timeZone);
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  for (const [unit, size] of UNITS) if (ago >= size) return rtf.format(-Math.floor(ago / size), unit);
  return rtf.format(0, "second");
}
