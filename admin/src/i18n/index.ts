// The admin dictionaries are web's (shared: brand, language names, error texts, a few buttons) plus the admin-only texts of this
// folder, merged once here. Importing this module is what registers them, so everything in admin/ imports i18n from here or
// from ./runtime, never from @web/i18n directly. A key in both sets throws (extendDictionaries).
import { extendDictionaries, type Lang } from "@web/i18n";
import { adminEn } from "./en";
import { adminZhHK } from "./zh-HK";
import { adminZhTW } from "./zh-TW";

export type { AdminKey } from "./zh-TW";
export const ADMIN_DICTS: Record<Lang, Record<string, string>> = { "zh-TW": adminZhTW, "zh-HK": adminZhHK, en: adminEn };
extendDictionaries(ADMIN_DICTS);

export * from "@web/i18n";

import { DICTS as ALL } from "@web/i18n";
/** The zh-TW text of any key (web's or admin's): the static text of the pages, which the page script replaces by the chosen language. */
export const zh: Record<string, string> = ALL["zh-TW"];
