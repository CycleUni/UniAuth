import { api } from "./api";
import { safeReturn } from "./return-target";
import { getAssertion } from "./passkey";

/** Where to go after signing in: only a path inside /account (lib/return-target.ts). */
export const returnTarget = (): string => safeReturn(new URLSearchParams(location.search).get("return"), location.origin);
/**
 * A local note that this browser was signed in (the session cookie itself is httpOnly, so a page cannot read it). It only decides whether a
 * language switch is also written to the account (i18n/runtime.ts).
 */
const HINT = "ua-signed-in";
export const setSignedInHint = (on: boolean): void => {
  try {
    if (on) localStorage.setItem(HINT, "1");
    else localStorage.removeItem(HINT);
  } catch {
    /* storage blocked: the switch stays in this page */
  }
};
export const goto = (path: string): void => location.assign(path);

export interface SecondFactor {
  challengeId: string;
  options: unknown;
}
export interface SignInResult {
  secondFactor?: SecondFactor;
}

/**
 * Sign in flow result from /auth/*: either a session (done) or a passkey challenge to answer. The challenge is not answered here:
 * the page first shows its second step and the person starts the browser's passkey prompt themselves (`answerSecondFactor`).
 */
export function finishSignIn(result: SignInResult | null, onDone: () => void | Promise<void>, secondStep: (sf: SecondFactor) => void): void | Promise<void> {
  if (result?.secondFactor) return secondStep(result.secondFactor);
  return onDone();
}

/** Answer the passkey challenge of a second step. A cancelled browser prompt rejects with a DOMException (see isCancelled). `client_id`: the product it is for. */
export async function answerSecondFactor(sf: SecondFactor, client_id?: string): Promise<void> {
  const response = await getAssertion(sf.options);
  await api("POST", "/auth/second-factor/verify", { challenge_id: sf.challengeId, response, client_id });
}
