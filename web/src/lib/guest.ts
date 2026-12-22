import { goto, returnTarget } from "./session";

/**
 * For the pages only a signed-out person needs (sign in, register, forgot password): when a session is already there, go on to the
 * `return` target (the account page by default). Not awaited by the pages, so a signed-out visitor never waits for it.
 */
export function leaveIfSignedIn(): void {
  // Stays when a fresh sign-in is the point: a product asked for prompt=login or a max_age, or the account page wants the password again.
  const ret = new URLSearchParams(location.search).get("return") ?? "";
  // So does a sign-in waiting for its second step: an older session still there must not skip it.
  if (["reauth", "second_factor"].some((k) => new URLSearchParams(location.search).has(k)) || /[?&](prompt=login|max_age=)/.test(ret)) return;
  void fetch("/account/api/me", { credentials: "same-origin", cache: "no-store" })
    .then((res) => {
      if (res.ok) goto(returnTarget());
    })
    .catch(() => undefined);
}
