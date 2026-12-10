import { api } from "./api";
import { getAssertion } from "./passkey";

/** Where to go after signing in: only a path inside /account. */
export function returnTarget(): string {
  const r = new URLSearchParams(location.search).get("return");
  return r && r.startsWith("/account") && !r.startsWith("//") && !r.includes("\\") ? r : "/account";
}
export const goto = (path: string): void => location.assign(path);

export interface SignInResult {
  secondFactor?: { challengeId: string; options: unknown };
}

/** Sign in flow result from /auth/*: either a session (user) or a passkey challenge to answer. */
export async function finishSignIn(result: SignInResult | null, onDone: () => void): Promise<void> {
  if (result?.secondFactor) {
    const response = await getAssertion(result.secondFactor.options);
    await api("POST", "/auth/second-factor/verify", {
      challenge_id: result.secondFactor.challengeId,
      response,
    });
  }
  onDone();
}
