// The API client is web's (same origin, /account/api, ApiError with the code). Imported through the admin runtime first so the
// admin dictionaries are registered before the client's error texts are looked up.
import "../i18n/runtime";
export { ApiError, api, apiBlob, errorText } from "@web/lib/api";
