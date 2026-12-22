// The human check's token through a page's life (lib/turnstile.ts): read at submit without touching the widget, renewed only when
// another attempt needs one. The pages are played with the real `api` over a fake fetch and a fake widget.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/i18n/runtime", () => ({ errorTextOf: (code: string) => code }));

let solve: (token: string) => void;
let expire: () => void;
const reset = vi.fn();
const fetched = vi.fn();
const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const sent = () => fetched.mock.calls.filter(([url]) => !String(url).endsWith("/config")).map(([, init]) => JSON.parse(init.body).turnstile);

async function page(siteKey = "0xKEY") {
  fetched.mockResolvedValueOnce(answer(200, { turnstile_site_key: siteKey }));
  const { startTurnstile } = await import("../src/lib/turnstile");
  const { api } = await import("../src/lib/api");
  const token = startTurnstile({} as HTMLElement);
  await new Promise((r) => setTimeout(r));
  // As login.ts does it: the getter is called while the body is built, and nothing else is told about the token.
  const submit = async () => api("POST", "/auth/login", { turnstile: token() });
  return { token, submit, api };
}

beforeEach(() => {
  vi.resetModules();
  reset.mockReset();
  fetched.mockReset();
  vi.stubGlobal("fetch", fetched);
  vi.stubGlobal("window", {
    turnstile: {
      render: (_: unknown, o: Record<string, any>) => {
        solve = o.callback;
        expire = o["expired-callback"];
        return "w1";
      },
      reset,
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const notReady = { code: "auth.errTurnstileNotReady" };

describe("the token of the human check", () => {
  it("leaves the widget alone while the request is in flight and after it succeeded", async () => {
    const { submit } = await page();
    solve("a");
    let release!: (r: Response) => void;
    fetched.mockReturnValueOnce(new Promise((r) => (release = r)));
    const run = submit();
    expect(sent()).toEqual(["a"]);
    expect(reset).not.toHaveBeenCalled();
    release(answer(200));
    await run;
    expect(reset).not.toHaveBeenCalled();
  });

  it.each([
    ["the server refused it", () => fetched.mockResolvedValueOnce(answer(401, { error: { code: "auth.errInvalidCredentials" } }))],
    ["the network failed", () => fetched.mockRejectedValueOnce(new TypeError("offline"))],
  ])("is renewed once after %s, and the retry sends the new one", async (_, fail) => {
    const { submit } = await page();
    solve("a");
    fail();
    await expect(submit()).rejects.toThrow();
    expect(reset.mock.calls).toEqual([["w1"]]);
    // Pressed again while the renewed widget is solving: refused locally, nothing sent, and the challenge is not started over.
    await expect(submit()).rejects.toMatchObject(notReady);
    await expect(submit()).rejects.toMatchObject(notReady);
    expect(reset).toHaveBeenCalledTimes(1);
    solve("b");
    fetched.mockResolvedValueOnce(answer(200));
    await submit();
    expect(sent()).toEqual(["a", "b"]);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("is not renewed by the failure of a request that did not carry it", async () => {
    const { api, submit } = await page();
    solve("a");
    fetched.mockResolvedValueOnce(answer(500));
    await expect(api("POST", "/auth/passkey/options", {})).rejects.toThrow();
    expect(reset).not.toHaveBeenCalled();
    fetched.mockResolvedValueOnce(answer(200));
    await submit();
    expect(sent().at(-1)).toBe("a");
  });

  it("is never handed out twice: asked again after a success, it renews and says not ready", async () => {
    const { submit } = await page();
    solve("a");
    fetched.mockResolvedValueOnce(answer(200));
    await submit();
    await expect(submit()).rejects.toMatchObject(notReady);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["a"]);
  });

  it("renew() replaces a used token only, so an unused one or a running challenge is kept", async () => {
    const { token, submit } = await page();
    token.renew();
    solve("a");
    token.renew();
    expect(reset).not.toHaveBeenCalled();
    fetched.mockResolvedValueOnce(answer(200));
    await submit();
    token.renew();
    token.renew();
    expect(reset).toHaveBeenCalledTimes(1);
    solve("b");
    expect(token()).toBe("b");
  });

  it("is not handed out once expired; the widget brings the next one by itself", async () => {
    const { token } = await page();
    solve("a");
    expire();
    expect(token).toThrow(expect.objectContaining(notReady));
    solve("b");
    expect(token()).toBe("b");
    expect(reset).not.toHaveBeenCalled();
  });

  it("keeps the token that arrived during a request which then failed", async () => {
    const { token, submit } = await page();
    solve("a");
    let release!: (r: Response) => void;
    fetched.mockReturnValueOnce(new Promise((r) => (release = r)));
    const run = submit();
    expire();
    solve("b");
    release(answer(500));
    await expect(run).rejects.toThrow();
    expect(reset).not.toHaveBeenCalled();
    expect(token()).toBe("b");
  });

  it("is always the same without a site key (local development)", async () => {
    const { token, submit } = await page("TODO_SITE_KEY");
    fetched.mockResolvedValueOnce(answer(500));
    await expect(submit()).rejects.toThrow();
    token.renew();
    expect([token(), token()]).toEqual(["dev", "dev"]);
    expect(reset).not.toHaveBeenCalled();
  });
});
