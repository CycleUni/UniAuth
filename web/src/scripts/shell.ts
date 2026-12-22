// The footer links (CycleUni's own terms and privacy pages) come from the server's configuration (about.cycleuni), so no
// address is written into the pages. Until it is known the links stay hidden.
import { afterApply, lang } from "../i18n/runtime";
import { publicConfig } from "../lib/api";

const terms = document.querySelector<HTMLAnchorElement>("#foot-terms");
const privacy = document.querySelector<HTMLAnchorElement>("#foot-privacy");
let base = "";

function fill(): void {
  if (!base || !terms || !privacy) return;
  // The About site has Chinese at the root and English under en/; there is no zh-HK document, so zh-HK falls back to the
  // root (zh-TW) document explicitly instead of linking to a path that does not exist.
  const prefix = lang === "en" ? "en/" : "";
  terms.href = `${base}${prefix}terms`;
  privacy.href = `${base}${prefix}privacy`;
  terms.hidden = privacy.hidden = false;
}
afterApply(fill);
publicConfig()
  .then((c) => {
    base = c.about.cycleuni ?? "";
    fill();
  })
  .catch(() => undefined);
