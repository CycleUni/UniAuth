/**
 * Passkeys offered by the browser itself, in the suggestions of the e-mail field (WebAuthn "conditional mediation"): the request waits
 * silently until the person picks one. A page can have only one passkey request, so `stop` comes before any other.
 */
export interface Assertion {
  challengeId: string;
  response: unknown;
}
export interface PasskeyAutofill {
  /** Offer them (again). Does nothing while they are offered already. */
  offer(): Promise<void>;
  stop(): void;
}

/** The server keeps a sign-in challenge for ten minutes (api/src/services/passkeys.ts): a page left open gets a new one before that. */
export const RENEW_AFTER = 9 * 60_000;

export function passkeyAutofill(io: {
  challenge: () => Promise<{ challengeId: string; options: unknown }>;
  /** Resolves when a passkey is picked; rejects when `signal` ends the request. */
  ask: (options: unknown, signal: AbortSignal) => Promise<unknown>;
  picked: (answer: Assertion) => unknown;
  /** Whether anyone is looking: a page in the background renews when it comes back (the caller calls `offer`), not by itself. */
  visible: () => boolean;
}): PasskeyAutofill {
  let current: { ctl: AbortController; since: number; timer?: ReturnType<typeof setTimeout> } | null = null;
  const stop = () => {
    if (!current) return;
    clearTimeout(current.timer);
    current.ctl.abort();
    current = null;
  };
  async function offer(): Promise<void> {
    if (current && Date.now() - current.since < RENEW_AFTER) return;
    stop();
    const mine: NonNullable<typeof current> = (current = { ctl: new AbortController(), since: Date.now() });
    try {
      const { challengeId, options } = await io.challenge();
      if (current !== mine) return;
      mine.timer = setTimeout(() => void (io.visible() && offer()), RENEW_AFTER);
      const response = await io.ask(options, mine.ctl.signal);
      if (current !== mine) return;
      stop();
      io.picked({ challengeId, response });
    } catch {
      // Ended by `stop`, offline, or refused by the browser: only an offer, the other ways to sign in are on the page.
      if (current === mine) stop();
    }
  }
  return { offer, stop };
}
