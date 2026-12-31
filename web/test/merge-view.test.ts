// The refusals of merging two accounts, each told in every language (lib/merge-view.ts, docs/05 §7).
import { describe, expect, it } from "vitest";
import { errorTextFor, LANGS } from "../src/i18n";
import { mergeFailureKey, mergeRefusalKey, offerStands } from "../src/lib/merge-view";

describe("merge refusals", () => {
  it("names each reason the server gives", () => {
    expect(mergeRefusalKey("auth.errAccountDisabled")).toBe("errMergeRestricted");
    expect(mergeRefusalKey("auth.errPasskeyNeeded")).toBe("errMergePasskey");
    expect(mergeRefusalKey("auth.errTokenInvalid")).toBe("errMergeExpired");
    expect(mergeRefusalKey("common.errConflict", { merge: "pending" })).toBe("errMergePending");
    expect(mergeRefusalKey("common.errConflict", { merge: "cross_product" })).toBe("errMergeProducts");
    expect(mergeRefusalKey("common.errThrottled")).toBeUndefined();
    expect(mergeFailureKey("timeout")).toBe("errMergeTimeout");
    expect(mergeFailureKey("has open orders")).toBe("errMergeFailed");
  });
  it("has a text of its own for each, in every language", () => {
    for (const lang of LANGS)
      for (const key of ["errMergeRestricted", "errMergePasskey", "errMergeExpired", "errMergePending", "errMergeProducts", "errMergeTimeout", "errMergeFailed"])
        expect(errorTextFor(lang, `merge.${key}`)).not.toBe(errorTextFor(lang, "common.errInternal"));
  });
  it("keeps the offer only where nothing was used up", () => {
    expect(offerStands("auth.errRecentSignInRequired")).toBe(true);
    expect(offerStands("common.errThrottled")).toBe(true);
    expect(offerStands("auth.errPasskeyNeeded")).toBe(false);
  });
});
