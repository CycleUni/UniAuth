// The API client is web's (same origin, /account/api, ApiError with the code). Imported through the admin runtime first so the
// admin dictionaries are registered before the client's error texts are looked up.
import "../i18n/runtime";
import { api as call } from "@web/lib/api";
import { sessionEnded } from "@web/lib/session-end";

export { ApiError, apiBlob, errorText } from "@web/lib/api";

/** web's client, plus: a console page that outlived its session goes to sign-in (and back to this page) on its next call. */
// The API answers with JSON the pages do not validate; call sites say what they expect with the type argument.
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  try {
    return await call<T>(method, path, body);
  } catch (e) {
    if (!sessionEnded(e)) throw e;
    location.assign(`/account/login?return=${encodeURIComponent(location.pathname)}`);
    return new Promise<T>(() => undefined); // navigating away
  }
}
