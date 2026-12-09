/** Worker environment. Binding names: UNIAUTH_* (see wrangler.jsonc). */
export interface Env {
  ENVIRONMENT: 'production' | 'development' | 'test';
  SITE_ORIGIN: string;
  /** WebAuthn RP ID (the registrable domain, so passkeys are shared by anything under it). */
  RP_ID: string;
  TURNSTILE_SITE_KEY: string;
  GOOGLE_CLIENT_IDS: string;
  APPLE_CLIENT_IDS: string;
  APPLE_SERVICES_ID: string;

  // Secrets
  SECRET_KEY: string;
  TURNSTILE_SECRET: string;

  UNIAUTH_DB: D1Database;
  UNIAUTH_KV: KVNamespace;
  UNIAUTH_CODE_STORE: DurableObjectNamespace;
  UNIAUTH_API_READ_LIMIT: RateLimit;
  UNIAUTH_API_WRITE_LIMIT: RateLimit;
  UNIAUTH_LIMIT_10_PER_MIN: RateLimit;
  UNIAUTH_LIMIT_30_PER_MIN: RateLimit;
  UNIAUTH_LIMIT_60_PER_MIN: RateLimit;
}

export interface AppEnv {
  Bindings: Env;
}

// Make `env` from 'cloudflare:workers' (used by tests and any module-level access) carry the same bindings.
type Bindings = Env;
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Cloudflare {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface Env extends Bindings {}
  }
}
