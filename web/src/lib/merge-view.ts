// What a refusal of merging two accounts is told as (api/src/services/merge.ts). Pure (no DOM), tested in test/merge-view.test.ts.

/** The dictionary key for the server's refusal; undefined: the code's own text says it. */
export function mergeRefusalKey(code: string, fields?: unknown): string | undefined {
  if (code === "auth.errAccountDisabled") return "errMergeRestricted";
  if (code === "auth.errPasskeyNeeded") return "errMergePasskey";
  if (code === "auth.errTokenInvalid") return "errMergeExpired";
  if (code !== "common.errConflict") return undefined;
  return (fields as { merge?: string } | undefined)?.merge === "cross_product" ? "errMergeProducts" : "errMergePending";
}

/** Why a request that waited for a product did not go through. */
export const mergeFailureKey = (reason: string): string => (reason === "timeout" ? "errMergeTimeout" : "errMergeFailed");

/** The refusals after which the same offer may be pressed again: nothing of it was used up. */
export const offerStands = (code: string): boolean => code === "auth.errRecentSignInRequired" || code === "common.errThrottled";
