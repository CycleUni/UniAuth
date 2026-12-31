import { errorTextOf } from "../i18n/runtime";
import { sessionEnded } from "./session-end";

const API = "/account/api";

export interface ErrorBody {
  code?: string;
  documents?: string[];
  [k: string]: unknown;
}

export class ApiError extends Error {
  status: number;
  code: string;
  body: ErrorBody;
  constructor(status: number, body: { error?: ErrorBody } | null) {
    super(body?.error?.code ?? "common.errInternal");
    this.status = status;
    this.code = body?.error?.code ?? "common.errInternal";
    this.body = body?.error ?? {};
  }
}

/**
 * What a page does when its session ended while it stayed open (the API's "not signed in" answer, see session-end.ts): the account
 * page and the staff console register a redirect to sign-in. With one registered, `api` does not settle for that call (the page is
 * navigating away), so no call site needs its own check; without one the error is thrown as for any other failure.
 */
let onSessionEnd: (() => void) | undefined;
export const setSessionEndHandler = (handler: (() => void) | undefined): void => {
  onSessionEnd = handler;
};

/**
 * Told the body of every request that was sent and failed (refused by the server or lost on the network), before the caller sees the
 * error: the human check's token is spent then, and lib/turnstile.ts gets the next one without each page having to ask.
 */
let onRequestFailed: ((body: unknown) => void) | undefined;
export const setRequestFailedHandler = (handler: ((body: unknown) => void) | undefined): void => {
  onRequestFailed = handler;
};

// The API answers with JSON the pages do not validate; call sites say what they expect with the type argument.
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  return send<T>(method, path, body);
}

/** A file as the body itself, with what goes beside it in headers (never the URL, which is logged). */
export const upload = <T = unknown>(path: string, file: Blob, headers: Record<string, string>): Promise<T> =>
  send<T>("POST", path, undefined, { file, headers });

interface Upload {
  file: Blob;
  headers: Record<string, string>;
}

async function send<T>(method: string, path: string, body?: unknown, up?: Upload): Promise<T> {
  try {
    return await request<T>(method, path, body, up);
  } catch (e) {
    onRequestFailed?.(body);
    throw e;
  }
}

async function request<T>(method: string, path: string, body?: unknown, up?: Upload): Promise<T> {
  // A write with no payload still sends an empty JSON object: the API's CSRF guard requires application/json on
  // cookie-authenticated writes, and a bodyless POST/DELETE (sign-out, removing a device) carries no Content-Type
  // for it to accept — the guard refused those, so sign-out silently never cleared the session.
  const payload = body === undefined && method !== "GET" && method !== "HEAD" ? {} : body;
  const res = await fetch(API + path, {
    method,
    credentials: "same-origin",
    headers: up ? { ...up.headers, "Content-Type": up.file.type } : payload === undefined ? {} : { "Content-Type": "application/json" },
    body: up ? up.file : payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (res.status === 204) return null as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = new ApiError(res.status, data);
    if (onSessionEnd && sessionEnded(e)) {
      onSessionEnd();
      return new Promise<T>(() => undefined); // navigating away
    }
    throw e;
  }
  return data as T;
}

/** A binary response (a private photo): never cached, any failure is an ApiError with the API's code when it sent one. */
export async function apiBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(API + path, { credentials: "same-origin", cache: "no-store", ...(signal ? { signal } : {}) });
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null));
  return res.blob();
}

/** Text for any thrown value: the API's error code when it has one, the generic message otherwise. */
export const errorText = (e: unknown): string => errorTextOf(e instanceof ApiError ? e.code : undefined);

export interface PublicConfig {
  turnstile_site_key: string;
  google_client_ids: string[];
  apple_services_id: string;
  apple_enabled: boolean;
  about: Record<string, string>;
}
export interface Config extends PublicConfig {
  terms: Record<string, string>;
}
let configPromise: Promise<Config> | undefined;
/** GET /config: the dynamic part (`terms`, the published document versions) and everything else. Only the consent step needs it. */
export const config = (): Promise<Config> => (configPromise ??= api<Config>("GET", "/config"));
/** The settings that cannot change without a deploy: from the bundle, no request. Falls back to /config only when the build had none. */
export const publicConfig = (): Promise<PublicConfig> =>
  typeof __PUBLIC_CONFIG__ !== "undefined" && __PUBLIC_CONFIG__ ? Promise.resolve(__PUBLIC_CONFIG__) : config();
