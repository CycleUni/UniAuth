import { errorTextOf } from "../i18n/runtime";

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

// The API answers with JSON the pages do not validate; call sites say what they expect with the type argument.
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(API + path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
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

export interface Config {
  turnstile_site_key: string;
  google_client_ids: string[];
  apple_services_id: string;
  apple_enabled: boolean;
  terms: Record<string, string>;
  about: Record<string, string>;
}
let configPromise: Promise<Config> | undefined;
export const config = (): Promise<Config> => (configPromise ??= api<Config>("GET", "/config"));
