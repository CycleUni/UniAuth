import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { passkeyAutofill, RENEW_AFTER } from "../src/lib/passkey-autofill";

/** A browser that keeps each request open until it is answered or aborted. */
function setup() {
  let n = 0;
  const open: { signal: AbortSignal; pick: (v: unknown) => void }[] = [];
  const state = { visible: true };
  const picked = vi.fn();
  const challenge = vi.fn(async () => ({ challengeId: `c${++n}`, options: {} }));
  const auto = passkeyAutofill({
    challenge,
    ask: (_o, signal) =>
      new Promise((pick, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
        open.push({ signal, pick });
      }),
    picked,
    visible: () => state.visible,
  });
  return { auto, open, state, picked, challenge };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("passkeys in the e-mail field's suggestions", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("hands over the one picked, with its challenge", async () => {
    const s = setup();
    void s.auto.offer();
    void s.auto.offer(); // already offered
    await settle();
    expect(s.open).toHaveLength(1);
    s.open[0]!.pick("answer");
    await settle();
    expect(s.picked).toHaveBeenCalledExactlyOnceWith({ challengeId: "c1", response: "answer" });
  });
  it("ends when told to, also before the challenge has arrived, and can be offered again", async () => {
    const s = setup();
    void s.auto.offer();
    s.auto.stop();
    await settle();
    expect(s.open).toHaveLength(0);
    void s.auto.offer();
    await settle();
    s.auto.stop();
    expect(s.open[0]!.signal.aborted).toBe(true);
    await settle();
    expect(s.picked).not.toHaveBeenCalled();
  });
  it("gets a new challenge before the old one runs out; in the background only once it is looked at again", async () => {
    const s = setup();
    void s.auto.offer();
    await vi.advanceTimersByTimeAsync(RENEW_AFTER);
    expect(s.open.map((o) => o.signal.aborted)).toEqual([true, false]);
    s.state.visible = false;
    await vi.advanceTimersByTimeAsync(RENEW_AFTER * 3);
    expect(s.challenge).toHaveBeenCalledTimes(2);
    void s.auto.offer();
    await settle();
    expect(s.open.map((o) => o.signal.aborted)).toEqual([true, true, false]);
  });
  it("a failure stays silent and does not repeat by itself", async () => {
    const s = setup();
    s.challenge.mockRejectedValueOnce(new Error("offline"));
    await s.auto.offer();
    await vi.advanceTimersByTimeAsync(RENEW_AFTER * 2);
    expect(s.challenge).toHaveBeenCalledTimes(1);
  });
});
