import { describe, expect, it } from "vitest";
import { afterFreshSignIn } from "../src/lib/fresh";
import { safeReturn } from "../src/lib/return-target";

const PATH = "/account/authorize";
const ASKED = "client_id=unicou&redirect_uri=https%3A%2F%2Funicou.app%2Fauth%2Fcallback&state=app.x-_&prompt=login&method=google";

describe("fresh=1 on the authorize page", () => {
  it("comes back to the same request without the marker, so the new sign-in is not ended again", () => {
    const back = afterFreshSignIn(PATH, `?${ASKED}&fresh=1`);
    expect(back).toBe(`${PATH}?${ASKED}`);
    expect(afterFreshSignIn(PATH, new URL(back ?? "", "https://cycleuni.com").search)).toBeNull();
    // The sign-in page takes it as it is.
    expect(safeReturn(back, "https://cycleuni.com")).toBe(back);
  });

  it.each(["", `?${ASKED}`, `?${ASKED}&fresh=0`, `?${ASKED}&fresh=`])("is not asked for by %j", (search) => {
    expect(afterFreshSignIn(PATH, search)).toBeNull();
  });
});
