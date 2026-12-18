// The API client is web's (same origin, /account/api, ApiError with the code). Imported through the admin runtime first so the
// admin dictionaries are registered before the client's error texts are looked up.
import "../i18n/runtime";
import { setSessionEndHandler } from "@web/lib/api";

export { ApiError, api, apiBlob, errorText } from "@web/lib/api";

/** Sign-in, and back to this console page afterwards. */
export const loginUrl = (): string => `/account/login?return=${encodeURIComponent(location.pathname)}`;

// A console page that outlived its session goes to sign-in on its next call.
setSessionEndHandler(() => location.assign(loginUrl()));
