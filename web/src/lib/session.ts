import { api } from "./api";
import { getAssertion } from "./passkey";

/** Where to go after signing in: only a path inside /account. */
export function returnTarget(): string {
  const r = new URLSearchParams(location.search).get("return");
  return r && r.startsWith("/account") && !r.startsWith("//") && !r.includes("\\") ? r : "/account";
}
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
export function finishSignIn(result: SignInResult | null, onDone: () => void, secondStep: (sf: SecondFactor) => void): void {
  if (result?.secondFactor) return secondStep(result.secondFactor);
  onDone();
}

/** Answer the passkey challenge of a second step. A cancelled browser prompt rejects with a DOMException (see isCancelled). */
export async function answerSecondFactor(sf: SecondFactor): Promise<void> {
  const response = await getAssertion(sf.options);
  await api("POST", "/auth/second-factor/verify", { challenge_id: sf.challengeId, response });
}
