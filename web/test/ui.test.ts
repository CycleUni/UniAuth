// Behaviour of the small page helpers the design review asked for (docs/05 §14): busy buttons, the resend countdown, a cancelled
// passkey prompt, typed confirmations, list and clause separators by language, and the time format.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { busy, cooldown, googleWidth } from "../src/lib/dom";
import { isCancelled } from "../src/lib/passkey";
import { phraseMatches } from "../src/lib/confirm";
import { formatAgo, formatTime, joinClauses, joinList } from "../src/i18n/format";
import { DICTS, LANGS } from "../src/i18n";

/** Just enough of a button for the helpers: they only touch these members. */
function fakeButton(text = "Send") {
  const attrs = new Map<string, string>();
  return {
    disabled: false,
    textContent: text as string | null,
    attrs,
    setAttribute: (n: string, v: string) => void attrs.set(n, v),
    removeAttribute: (n: string) => void attrs.delete(n),
  };
}

describe("busy", () => {
  it("disables the button and marks it busy until the work ends; the label (and so the width) stays", async () => {
    const b = fakeButton("Sign in");
    let release!: () => void;
    const work = new Promise<void>((r) => (release = r));
    const run = busy(b, "Working…", () => work);
    expect(b.disabled).toBe(true);
    expect(b.attrs.get("aria-busy")).toBe("true");
    expect(b.textContent).toBe("Sign in");
    release();
    await run;
    expect(b.disabled).toBe(false);
    expect(b.attrs.has("aria-busy")).toBe(false);
    expect(b.textContent).toBe("Sign in");
  });

  it("ignores a second press while the first is running (no double submit)", async () => {
    const b = fakeButton();
    const fn = vi.fn(() => new Promise<void>((r) => setTimeout(r, 5)));
    const first = busy(b, "…", fn);
    const second = busy(b, "…", fn);
    await Promise.all([first, second]);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("gives the button back when the work fails, and passes the error on", async () => {
    const b = fakeButton("Save");
    await expect(busy(b, "…", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(b.disabled).toBe(false);
    expect(b.textContent).toBe("Save");
  });
});

describe("cooldown", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("counts down once a second, then enables the button with its own label", () => {
    const b = fakeButton("Resend");
    cooldown(b, 3, (left) => `Resend (${left})`, "Resend");
    expect(b.disabled).toBe(true);
    expect(b.textContent).toBe("Resend (3)");
    vi.advanceTimersByTime(1000);
    expect(b.textContent).toBe("Resend (2)");
    vi.advanceTimersByTime(2000);
    expect(b.disabled).toBe(false);
    expect(b.textContent).toBe("Resend");
  });

  it("can be stopped early", () => {
    const b = fakeButton("Resend");
    const stop = cooldown(b, 60, (left) => `${left}`, "Resend");
    stop();
    expect(b.disabled).toBe(false);
    expect(b.textContent).toBe("Resend");
    vi.advanceTimersByTime(5000);
    expect(b.textContent).toBe("Resend");
  });
});

describe("isCancelled", () => {
  it("is true for the browser's cancelled or aborted passkey prompt", () => {
    expect(isCancelled(new DOMException("The operation either timed out or was not allowed.", "NotAllowedError"))).toBe(true);
    expect(isCancelled(new DOMException("aborted", "AbortError"))).toBe(true);
  });
  it("is false for anything else", () => {
    expect(isCancelled(new DOMException("bad", "SecurityError"))).toBe(false);
    expect(isCancelled(new Error("NotAllowedError"))).toBe(false);
    expect(isCancelled(undefined)).toBe(false);
  });
});

describe("phraseMatches", () => {
  it("accepts any of the phrases, ignoring outer spaces and letter case", () => {
    expect(phraseMatches(" Me@Example.com ", ["me@example.com", "刪除"])).toBe(true);
    expect(phraseMatches("刪除", ["me@example.com", "刪除"])).toBe(true);
  });
  it("refuses an empty or a different text", () => {
    expect(phraseMatches("", ["me@example.com"])).toBe(false);
    expect(phraseMatches("me@example.co", ["me@example.com"])).toBe(false);
    expect(phraseMatches("   ", ["", "  "])).toBe(false);
  });
});

describe("separators by language", () => {
  it("joins a list with 、 in Chinese and a comma in English", () => {
    expect(joinList("zh-TW", ["密碼", "Google"])).toBe("密碼、Google");
    expect(joinList("zh-HK", ["A", "", "B"])).toBe("A、B");
    expect(joinList("en", ["Password", "Google"])).toBe("Password, Google");
  });
  it("joins clauses with ， in Chinese and a comma in English", () => {
    expect(joinClauses("zh-TW", ["目前裝置", "最近活動 3 小時前"])).toBe("目前裝置，最近活動 3 小時前");
    expect(joinClauses("en", ["This device", "last active 3 hours ago"])).toBe("This device, last active 3 hours ago");
  });
});

describe("time format", () => {
  const at = Date.UTC(2026, 11, 15, 7, 4, 5);
  it("shows the date and the time to the minute, never the seconds", () => {
    for (const lang of LANGS) expect(formatTime(lang, at, "UTC")).not.toMatch(/:05/);
    expect(formatTime("en", at, "UTC")).toBe("Dec 15, 2026, 7:04 AM");
  });
  it("says how long ago for the last 7 days, and the date before that or in the future", () => {
    expect(formatAgo("en", at - 3 * 3_600_000, at, "UTC")).toBe("3 hours ago");
    expect(formatAgo("zh-TW", at - 3 * 86_400_000, at, "UTC")).toBe("3 天前");
    expect(formatAgo("en", at - 8 * 86_400_000, at, "UTC")).toBe("Dec 7, 2026, 7:04 AM");
    expect(formatAgo("en", at + 3_600_000, at, "UTC")).toBe("Dec 15, 2026, 8:04 AM");
  });
});

describe("Google button width (design review #4)", () => {
  it("fills the column it sits in, within what GIS can draw", () => {
    expect(googleWidth(334)).toBe(334);
    expect(googleWidth(324)).toBe(324);
    expect(googleWidth(720)).toBe(400);
    expect(googleWidth(120)).toBe(200);
  });
});

describe("wording (design review #8, #16)", () => {
  const zh = ["zh-TW", "zh-HK"] as const;
  it("calls a passkey 通行密鑰 in Chinese, as the iOS and Android prompts do", () => {
    for (const lang of zh) for (const [k, v] of Object.entries(DICTS[lang])) expect([lang, k, /passkey/i.test(v)]).toEqual([lang, k, false]);
  });
  it("writes Email in zh-TW and 電郵 in zh-HK, never e-mail, 電子郵件 or a mix", () => {
    for (const [k, v] of Object.entries(DICTS["zh-TW"])) expect([k, /e-mail|電子郵件|電郵/i.test(v)]).toEqual([k, false]);
    for (const [k, v] of Object.entries(DICTS["zh-HK"])) expect([k, /e-?mail|電子郵件/i.test(v.replace(/\{\w+\}/g, ""))]).toEqual([k, false]);
  });
  it("has one word for the school mailbox", () => {
    expect(Object.values(DICTS["zh-TW"]).filter((v) => v.includes("學校信箱"))).toEqual([]);
    expect(Object.values(DICTS["zh-HK"]).filter((v) => v.includes("學校電郵"))).toEqual([]);
  });
  it("has no doubled character typo and no English punctuation between Chinese words", () => {
    for (const lang of zh)
      for (const [k, v] of Object.entries(DICTS[lang])) {
        expect([lang, k, /請請/.test(v)]).toEqual([lang, k, false]);
        expect([lang, k, /[一-鿿][,.;:?!]\s*[一-鿿]/.test(v)]).toEqual([lang, k, false]);
      }
  });
  it("never puts 'never' after a label: a missing time has its own sentence", () => {
    expect(DICTS["zh-TW"].passkeyMetaUnused).not.toContain("{used}");
  });
});
