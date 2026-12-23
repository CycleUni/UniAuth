// The password typed twice (lib/validate.ts): the second field names the first with data-match, and its message behaves like the others.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/i18n/runtime", () => ({ t: (key: string) => key, onLangChange: () => undefined }));
import { validateForm } from "../src/lib/validate";

/** Just enough of an input and its error line for validateForm. */
function field(id: string, match?: string) {
  const listeners: (() => void)[] = [];
  const attrs = new Map<string, string>();
  const line = { textContent: "", hidden: true };
  const input = {
    id,
    type: "password",
    value: "",
    required: true,
    minLength: match ? -1 : 8,
    maxLength: -1,
    dataset: (match ? { match } : {}) as Record<string, string>,
    focus: vi.fn(),
    setAttribute: (n: string, v: string) => void attrs.set(n, v),
    removeAttribute: (n: string) => void attrs.delete(n),
    addEventListener: (_: string, fn: () => void) => void listeners.push(fn),
  };
  const type = (v: string) => {
    input.value = v;
    for (const fn of listeners) fn();
  };
  return { input, attrs, line, type };
}

describe("a field that repeats another", () => {
  let password: ReturnType<typeof field>;
  let again: ReturnType<typeof field>;
  let check: () => boolean;
  beforeEach(() => {
    password = field("password");
    again = field("password-again", "password");
    const all = [password, again];
    const byId = (id: string) => all.find((f) => f.input.id === id)?.input ?? all.find((f) => `${f.input.id}-err` === id)?.line ?? null;
    vi.stubGlobal("document", { getElementById: byId });
    check = () => validateForm({ querySelectorAll: () => all.map((f) => f.input) } as unknown as HTMLElement);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("passes when both are the same", () => {
    password.type("longenough");
    again.type("longenough");
    expect(check()).toBe(true);
    expect(again.line.hidden).toBe(true);
  });

  it("is required like any field", () => {
    password.type("longenough");
    expect(check()).toBe(false);
    expect(again.line.textContent).toBe("fieldRequired");
  });

  it("says so at the second field, focuses it, and clears once it is corrected", () => {
    password.type("longenough");
    again.type("longenouhg");
    expect(check()).toBe(false);
    expect(again.line).toEqual({ textContent: "fieldPasswordMismatch", hidden: false });
    expect(again.attrs.get("aria-invalid")).toBe("true");
    expect(again.input.focus).toHaveBeenCalledTimes(1);
    expect(password.line.hidden).toBe(true);
    again.type("longenough");
    expect(again.line.hidden).toBe(true);
    expect(again.attrs.has("aria-invalid")).toBe(false);
  });

  it("also clears when the first field is the one corrected", () => {
    password.type("longenouhg");
    again.type("longenough");
    expect(check()).toBe(false);
    password.type("longenough");
    expect(again.line.hidden).toBe(true);
  });

  it("does not trim: a trailing space is a different password", () => {
    password.type("longenough");
    again.type("longenough ");
    expect(check()).toBe(false);
  });
});
