// Runs before the first paint (blocking, in <head>). The page's own script applies the language later, so until then the
// stylesheet hides the translatable text (html.js:not(.i18n-ready)). Without JavaScript this class is never set and the
// static zh-TW text shows.
document.documentElement.classList.add("js");
