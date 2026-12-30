// The API client is web's (same origin, /account/api, ApiError with the code). Imported through the admin runtime first so the
// admin dictionaries are registered before the client's error texts are looked up.
import "../i18n/runtime";
import { api as plainApi, apiBlob as plainBlob, setSessionEndHandler } from "@web/lib/api";
import { withStepUp } from "./stepup";

export { ApiError, errorText } from "@web/lib/api";

/**
 * Every console call goes through the step-up: a sensitive route that wants a fresher sign-in makes the page confirm it in a dialog
 * (lib/stepup.ts) and runs the call again, without leaving the page, so a half-filled form keeps its input.
 */
export const api = <T = any>(method: string, path: string, body?: unknown): Promise<T> => withStepUp(() => plainApi<T>(method, path, body));
export const apiBlob = (path: string, signal?: AbortSignal): Promise<Blob> => withStepUp(() => plainBlob(path, signal));

/** Sign-in, and back to this console page afterwards. `reauth` keeps the sign-in page from sending a person with a stale staff session straight back. */
export const loginUrl = (): string => `/account/login?reauth=1&return=${encodeURIComponent(location.pathname + location.search)}`;

// A console page that outlived its session (or its staff lifetime) goes to sign-in on its next call.
setSessionEndHandler(() => location.assign(loginUrl()));
