// Runs before the first paint (blocking, in <head>). The pages are written in zh-TW; for another language the stylesheet hides the
// translatable text (html.js:not(.i18n-ready)) until uaWords() below, or failing that the page's own script, has replaced it. Without JavaScript the class `js` is never set and the static zh-TW text shows.
document.documentElement.classList.add("js");

(function () {
  var q = location.search;
  var root = document.documentElement.classList;

  // Two things the address already says about a sign-in page, so the page's first paint has its final shape (account.css, scripts/login.ts):
  // a product is named above the title, or the form is not what comes first (off to Apple or Google, the asked-for button moved above it, or a second step waiting).
  if (/client_id(=|%3D)(cycleuni|unibooks|unicou)(&|%26|$)/i.test(q)) root.add("for-product");
  if (/^\/account\/login(\.html)?$/.test(location.pathname) && (/[?&]second_factor(=|&|$)/.test(q) || /method(=|%3D)(apple|google|passkey)(&|%26|$)/i.test(q))) root.add("no-form-yet");

  // The visitor's language, by the rules of i18n/index.ts (resolveLang; test/boot.test.ts holds the two together).
  var stored = null;
  try {
    stored = localStorage.getItem("uc_lang");
  } catch (e) {}
  var ours = function (v) {
    return { "zh-tw": "zh-TW", "zh-hk": "zh-HK", en: "en" }[String(v).toLowerCase()];
  };
  var tags = [].concat(navigator.languages || navigator.language || [], Intl.DateTimeFormat().resolvedOptions().locale);
  var tag = "en"; // the first Chinese one, wherever it stands
  for (var n = 0; n < tags.length && tag === "en"; n++) if (/^zh/i.test(tags[n])) tag = tags[n].toLowerCase();
  var lang = ours(new URLSearchParams(q).get("lang")) || ours(stored) || (/^zh(-hant)?-(hk|mo)(-|$)/.test(tag) ? "zh-HK" : tag.indexOf("zh") === 0 ? "zh-TW" : "en");
  if (lang === "zh-TW") root.add("i18n-ready");

  // Called by the next script in <head> (built by scripts/words.mjs) with the texts of the static page, by language and key. They go in
  // when the page is parsed, before any deferred script runs; i18n/runtime.ts does the same again once it is there.
  window.uaWords = function (texts) {
    var words = texts[lang];
    if (!words) return;
    var html = document.documentElement;
    html.lang = lang;
    document.title = words[html.dataset.title] + " | " + words.brand; // the page's own <title> comes after this one, so it never shows
    var each = function (name, put) {
      document.querySelectorAll("[data-" + name + "]").forEach(function (el) {
        var text = words[el.getAttribute("data-" + name)];
        if (text) put(el, text);
      });
    };
    var translate = function () {
      if (document.readyState === "loading") return;
      document.removeEventListener("readystatechange", translate);
      each("t", function (el, text) {
        el.textContent = text;
      });
      each("tp", function (el, text) {
        el.placeholder = text;
      });
      each("tl", function (el, text) {
        el.setAttribute("aria-label", text);
      });
      each("tt", function (el, text) {
        el.title = text;
      });
      var titles = document.querySelectorAll("head title");
      for (var i = 1; i < titles.length; i++) titles[i].remove();
      var switcher = document.querySelector("#lang-switch");
      if (switcher) switcher.value = lang;
      root.add("i18n-ready");
    };
    document.addEventListener("readystatechange", translate);
  };

  // Still loading after 8 seconds: say so. In this file and not in the page's script, because that may be the very thing that does not come.
  var WORDS = {
    "zh-TW": ["連線比平常慢，還在載入…", "重新載入"],
    "zh-HK": ["連線比平時慢，仍在載入…", "重新載入"],
    en: ["This is taking longer than usual…", "Reload"],
  };
  var since = 0;
  var note = null;
  var shown = function (selector) {
    var el = document.querySelector(selector);
    return !!el && el.getClientRects().length > 0;
  };
  setInterval(function () {
    var live = root.contains("live");
    var page = !live || shown('#shell[aria-busy="true"]') || shown('#page[aria-busy="true"]');
    if (!page && !shown(".auth-card .msg.loading")) {
      since = 0;
      if (note) note.remove();
      note = null;
      return;
    }
    since = since || Date.now();
    if (note || Date.now() - since < 7500 || !document.body) return;
    var words = WORDS[ours(document.documentElement.lang)] && live ? WORDS[document.documentElement.lang] : WORDS[lang];
    note = document.createElement("div");
    note.className = "slow";
    note.setAttribute("role", "status");
    document.body.append(note);
    var text = document.createElement("span");
    text.textContent = words[0];
    note.append(text);
    // Not where the page is in the middle of something it may do only once (confirming an address, going back to a product).
    if (!page) return;
    var again = document.createElement("button");
    again.type = "button";
    again.className = "secondary small";
    again.textContent = words[1];
    again.onclick = function () {
      location.reload();
    };
    note.append(again);
  }, 500);
})();
