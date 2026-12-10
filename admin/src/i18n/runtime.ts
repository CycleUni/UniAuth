// Browser side of the language handling is web's, unchanged (language choice, data-t translation, no flash, switcher). This
// wrapper only makes sure the admin texts are registered first: ES modules evaluate in import order, and the runtime translates
// the page the moment it is evaluated.
import "./index";
export * from "@web/i18n/runtime";
