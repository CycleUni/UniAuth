// Runs before the first paint (blocking, in <head>). The page's own script applies the language later, so until then the
// stylesheet hides the translatable text (html.js:not(.i18n-ready)). Without JavaScript this class is never set and the
// static zh-TW text shows.
document.documentElement.classList.add("js");

// Two things the address already says about a sign-in page, so the page's first paint has its final shape (account.css, scripts/login.ts):
// a product is named above the title, or the form is not what comes first (off to Apple or Google, the asked-for button moved above it, or a second step waiting).
(function () {
  var q = location.search;
  var root = document.documentElement.classList;
  if (/client_id(=|%3D)(cycleuni|unibooks|unicou)(&|%26|$)/i.test(q)) root.add("for-product");
  if (/^\/account\/login(\.html)?$/.test(location.pathname) && (/[?&]second_factor(=|&|$)/.test(q) || /method(=|%3D)(apple|google|passkey)(&|%26|$)/i.test(q))) root.add("no-form-yet");
})();
