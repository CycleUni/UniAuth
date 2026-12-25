import type { CodeStore } from './durable-objects/CodeStore';
import type { OutboxRetry } from './durable-objects/OutboxRetry';
import type { MailMessage } from './mail/types';
import type { AuthEventMessage } from './services/events';
import type { AuthSession } from './services/sessions';
import type { Grant, Permission, Scope } from './services/staff';

/** Worker environment. Binding names: UNIAUTH_* (see wrangler.jsonc). */
export interface Env {
  ENVIRONMENT: 'production' | 'development' | 'test';
  SITE_ORIGIN: string;
  /**
   * Rollout switch for docs/11-standing-sync.md. 'mirror' (default): events carry the standing snapshot and the new event types are sent.
   * 'legacy': events are sent as before (no snapshot, no new types). `getStanding` and the sanctions admin work either way.
   */
  UA_STANDING?: 'mirror' | 'legacy';
  /** WebAuthn RP ID (the registrable domain, so passkeys are shared by anything under it). */
  RP_ID: string;
  TURNSTILE_SITE_KEY: string;
  GOOGLE_CLIENT_IDS: string;
  APPLE_CLIENT_IDS: string;
  /**
   * Google client ids of the native apps whose ID tokens may carry no nonce (old app versions); every other Google token needs one.
   * Comma separated, default none. GOOGLE_NATIVE_NONCE_UNTIL (ISO date, optional) ends the exemption on that day. See lib/providers.ts.
   */
  GOOGLE_NATIVE_CLIENT_IDS?: string;
  GOOGLE_NATIVE_NONCE_UNTIL?: string;
  APPLE_SERVICES_ID: string;
  /** The About sites that publish each document (terms and privacy), with a trailing slash; see routes/config.ts. */
  ABOUT_CYCLEUNI: string;
  ABOUT_UNIBOOKS: string;
  ABOUT_UNICOU: string;
  /** Sender of every account mail (docs: services@cycleuni.com) and its display name. */
  MAIL_FROM: string;
  MAIL_FROM_NAME: string;
  /** Support address shown in the mail footer; empty = none shown (never invented). */
  MAIL_SUPPORT?: string;
  /** Mails one client address (IPv6: /64) may cause through sign-up and forgot-password: per hour (default 10) and per day (default 50). */
  MAIL_IP_PER_HOUR?: string;
  MAIL_IP_PER_DAY?: string;
  /** Circuit breaker: sign-up and forgot-password answer 503 while the platform sent this many mails in the last 24 hours (default 5000). */
  MAIL_DAILY_CAP?: string;
  /**
   * Staff console limits (middleware/admin.ts). A staff session may be used on /admin/* for this many hours after sign-in (default 8)
   * and this many minutes since it was last used (default 60); a sensitive route (clients, SSO secrets, role grants, student-ID photos)
   * wants a sign-in or step-up no older than STAFF_STEPUP_MINUTES (default 15). Account (non-staff) sessions keep 30 days / 7 days idle.
   */
  STAFF_SESSION_HOURS?: string;
  STAFF_IDLE_MINUTES?: string;
  STAFF_STEPUP_MINUTES?: string;
  /**
   * The origins each product may run passkeys from: `unicou=https://unicou.app,android:apk-key-hash:...;unibooks=...`. The only place they
   * are set (lib/client-config.ts); published at /.well-known/webauthn, https ones only.
   */
  CLIENT_ORIGINS?: string;
  /** Where each product's sign-in codes may go, `unibooks=https://...,https://...;unicou=...`: https, or an app's own scheme. Exact match. */
  CLIENT_REDIRECT_URIS?: string;
  /** The Google / Apple client ids whose ID tokens count for each product, `unibooks=<id>,<id>;unicou=...`. */
  CLIENT_GOOGLE_AUDIENCES?: string;
  CLIENT_APPLE_AUDIENCES?: string;
  /** Products switched off (comma-separated ids): nobody signs in to them and their calls are refused. Default none. */
  CLIENTS_OFF?: string;
  /** '0' turns the edge cache of the public GETs off (lib/edgeCache.ts). */
  EDGE_CACHE?: string;
  /** '1' = Mailjet validates but delivers nothing. */
  MAILJET_SANDBOX?: string;

  // Secrets
  /** At least 32 characters (enforced where it is used: lib/seal.ts). Rotation: docs/04-deployment.md. */
  SECRET_KEY: string;
  /** Id of SECRET_KEY in sealed values (var, default "k1"); change it together with the secret. */
  SECRET_KEY_ID?: string;
  /** The secret before the last rotation and its id, kept until every sealed value is re-sealed (the daily job does it). */
  SECRET_KEY_PREVIOUS?: string;
  SECRET_KEY_PREVIOUS_ID?: string;
  TURNSTILE_SECRET: string;
  MAILJET_API_KEY?: string;
  MAILJET_SECRET_KEY?: string;

  UNIAUTH_DB: Hyperdrive;
  UNIAUTH_KV: KVNamespace;
  /** Private bucket for student-ID photos (never public; docs/06-school-verification.md §5). */
  UNIAUTH_STUDENT_IDS: R2Bucket;
  UNIAUTH_CODE_STORE: DurableObjectNamespace<CodeStore>;
  /** One object: retries the events the queues refused (durable-objects/OutboxRetry.ts). */
  UNIAUTH_OUTBOX_RETRY: DurableObjectNamespace<OutboxRetry>;
  UNIAUTH_MAIL_QUEUE: Queue<MailMessage>;
  UNIAUTH_EVENTS_UNIBOOKS: Queue<AuthEventMessage>;
  UNIAUTH_EVENTS_UNICOU: Queue<AuthEventMessage>;
  /** The hosted pages (web/dist); only read for the "not found" page (middleware/error.ts). */
  ASSETS: Fetcher;
  UNIAUTH_LOGIN_IP_LIMIT: RateLimit;
  /** Looser than UNIAUTH_LOGIN_IP_LIMIT and counted before the Turnstile call (see limits.ts preChallengeLimit). */
  UNIAUTH_PRECHALLENGE_IP_LIMIT: RateLimit;
  UNIAUTH_API_READ_LIMIT: RateLimit;
  UNIAUTH_API_WRITE_LIMIT: RateLimit;
  UNIAUTH_LIMIT_10_PER_MIN: RateLimit;
  UNIAUTH_LIMIT_30_PER_MIN: RateLimit;
  UNIAUTH_LIMIT_60_PER_MIN: RateLimit;
}

export interface AppEnv {
  Bindings: Env;
  Variables: { session: AuthSession; carried: unknown; staff: { grants: Grant[]; perms: Map<Permission, Scope> }; scope: Scope };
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
