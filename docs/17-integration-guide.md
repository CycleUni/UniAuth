# Integrating a Product with UniAuth

This guide explains how a new CycleUni product connects to UniAuth, the shared account service. It is written for the developer doing the integration. It describes the system as implemented today, based on the UniAuth API source (`api/src/rpc/`, `api/src/services/`) and on UniCou, the reference integration. Where behavior is planned but not implemented, or where a detail could not be verified from source, the guide says so explicitly.

Related documents: `02-rpc-api.md` (full RPC reference), `08-account-boundary.md` (what belongs to UniAuth vs. the product), `11-standing-sync.md` (standing mirror design), `03-unibooks-migration.md` (migrating an existing local account base).

## 1. Overview

UniAuth is the single account authority for CycleUni products. One CycleUni account works across every product. UniAuth owns:

- Identity and credentials: email/password, Google and Apple sign-in, passkeys, school SSO, second factors.
- The account profile shown everywhere: display name, username, avatar, locale.
- Consent records for the CycleUni terms and each product's own terms document.
- School verification state (declared school, verified school email, student-ID review outcome).
- Staff roles per product.
- Platform sanctions (`security_lock`, `ban`, `suspension`) and account lock state.
- Account merge and account deletion.

The product owns everything else: its business data, its own roles and permissions inside the product, product-local sanctions, notification preferences and push devices, and its own sessions. The product keeps a local mirror row per user (keyed by the UniAuth user ID) holding product state plus a cached copy of the user's UniAuth "standing" (see §4). Steady-state request handling reads only the local row; UniAuth is contacted at sign-in, at refresh-token rotation, and through events.

The boundary test from `08-account-boundary.md`: "If the user switches products, is this still the same answer?" If yes, it belongs to UniAuth. If it references product data, it belongs to the product.

### Integration model

There are three channels between a product and UniAuth:

```
                        ┌──────────────────────────────┐
                        │           UniAuth            │
                        │  hosted pages  /account/*    │
   user ── browser ───▶ │  account center, authorize   │
                        │                              │
                        │  RPC entrypoints (per        │
                        │  product): UniBooksClient,   │
   product Worker ────▶ │  UniCouClient                │
   (service binding)    │                              │
                        │  event queues (per product): │
   product Worker ◀──── │  uniauth-events-<product>    │
   (queue consumer)     └──────────────────────────────┘
```

1. **RPC over a Cloudflare service binding.** The product Worker calls UniAuth methods directly. This is not an HTTP API. Each product has a dedicated `WorkerEntrypoint` subclass in UniAuth with its `clientId` hardcoded, so a caller cannot impersonate another product. There is no shared secret or API key; the binding itself is the credential.
2. **Hosted pages** at `https://cycleuni.com/account/*`: sign-in, registration, the account center (profile, linked sign-in methods, passkeys, merge, deletion), and `/account/authorize` for web SSO. Products link to these pages; they do not reimplement them.
3. **An event queue per product.** UniAuth produces account lifecycle events (locked, deleted, merged, signed out, and more); the product Worker consumes them with a `queue()` handler. There is no reverse binding for events.

The app or browser never talks to UniAuth RPC directly. Native sign-in (Google/Apple ID token, password) is forwarded by the product backend over RPC; the product then issues its own session. Web SSO uses authorization code + PKCE through the hosted authorize page, exchanged over RPC.

## 2. Prerequisites

### 2.1 Register the product in UniAuth

A new product is not a configuration-only change. Today `ClientId` is a hardcoded union (`'unibooks' | 'unicou'`) in `api/src/rpc/types.ts`, and each product has its own entrypoint class in `api/src/rpc/index.ts`. Adding a product requires a UniAuth code change:

1. Add the new client ID to the `ClientId` union and create its entrypoint subclass.
2. Add a per-product event queue binding on the UniAuth side (`UNIAUTH_EVENTS_<PRODUCT>`) and create the queue plus its dead-letter queue.
3. Insert a row for the product in the `clients` table. It holds the id, the name and `consent_document` (the product's terms document key). Everything else is deploy configuration in `api/wrangler.jsonc`: `CLIENT_REDIRECT_URIS` (redirect URIs for web SSO, matched exactly at authorize time), `CLIENT_GOOGLE_AUDIENCES` and `CLIENT_APPLE_AUDIENCES` (ID-token audiences accepted for this product), and `CLIENT_ORIGINS` (the exact origins permitted for passkey ceremonies).
4. If the product has its own terms document, register its current version so consent checks include it. Every product's consent set is the CycleUni document plus its own document.

Until the `clients` row exists, and while `CLIENTS_OFF` lists the product, every RPC method except `ping` fails with `common.errForbidden`. `ping()` returns `{ client, env }` without checking the row, which makes it the first connectivity test.

### 2.2 Bind the product Worker

In the product's Wrangler configuration, add a service binding to the UniAuth Worker with your product's entrypoint. The binding name is yours to choose (UniCou uses `UNICOU_AUTH`):

```jsonc
"services": [
  { "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }
]
```

Add a queue consumer for your event queue and its DLQ:

```jsonc
"queues": {
  "consumers": [
    { "queue": "uniauth-events-<product>", "max_batch_size": 10 },
    { "queue": "uniauth-events-<product>-dlq", "max_batch_size": 10 }
  ]
}
```

The product holds no UniAuth secrets. UniAuth's own secrets (signing keys, Turnstile, mail) stay inside UniAuth. Product-side configuration is limited to the binding, the queue consumer, and product policy values such as the refresh grace period (§3.4). UniCou exposes `AUTH_BACKEND`, `UNIAUTH_CHECK_GRACE_HOURS`, and `ACCOUNT_CENTER_URL` as vars; a new product should expect equivalents.

### 2.3 Local schema

The product database needs, per user:

- A mirror row keyed by the UniAuth user ID (same ID, not a product-generated one). UniCou stores `id = UniAuth id`, a product role (default `student`), normalized email, display name, username, locale, and activation timestamps. Credential columns, if the schema has them from a local-auth era, stay null.
- Standing mirror columns (the `ua_*` columns in the design): standing version, status, token version, restriction, staff roles, terms state, school state, and `ua_checked_at` (last successful reconciliation).
- A dedupe table for queue events keyed by `eventId`, if the product processes side-effecting events (§5.3).

## 3. Authentication flow

### 3.1 Sign-in paths

All sign-in paths end the same way: UniAuth returns the authenticated user, the product creates or updates its mirror row, and the product issues its own session (access token + refresh family). UniAuth does not issue product sessions.

- **Password**: `signInWithPassword({ email, password, turnstileToken?, clientIp? })`. Turnstile verification and rate limiting run inside UniAuth; pass the client IP so limits apply per user, not per product Worker.
- **Google / Apple**: `signInWithIdToken({ provider, credential, nonce?, name?, clientIp? })`. The ID token is verified against your product's registered audiences. If the identity belongs to a different account than the email suggests, the call returns a conflict with `extra.rebindToken`; complete the flow with `rebind({ rebindToken, proof })` after the user proves ownership of the existing account.
- **Passkey**: `passkeyLoginOptions` then `signInWithPasskey`. The WebAuthn ceremony runs on your origin; the origin must exactly match one of your origins in `CLIENT_ORIGINS` (or the UniAuth site origin). The relying party ID is `cycleuni.com`. A passkey alone signs in, including for accounts that require a passkey as second factor.
- **Web SSO**: redirect the browser to `/account/authorize` with PKCE (S256). The authorization code is single-use, lives 60 seconds, and is bound to client, redirect URI, and PKCE challenge. Exchange it with `exchangeCode({ code, codeVerifier, redirectUri })`. Consent is checked before the code is issued; missing consent returns `auth.errConsentRequired` and the user completes consent on the hosted page. The product must bind `state` to the browser session and verify it on return.
- **Registration and password reset** happen in UniAuth only: `register` and `requestPasswordReset` always return `{ status: 'pending' }` and send mail, whether or not the email already has an account. Do not build product-local registration.

A successful sign-in returns the `AuthUser` (`id`, `email`, `emailVerified`, `username`, `displayName`, `avatarUrl`, `picture`, `avatarVisibility`, `locale`, `tokenVersion`, `profileVersion`, `hasPassword`, `passkeyRequired`), an auth context (`authTime`, `amr` — the method used), whether this is the user's first visit to your product, any outstanding consent requirements, and the user's standing snapshot. Record `tokenVersion` and the check time on the refresh family; §3.4 depends on them.

Refuse sign-in locally if `emailVerified` is false, before writing anything. UniCou rejects with its own email-not-verified error at this point.

### 3.2 First sign-in and the mirror row

On first sign-in, insert the mirror row with the UniAuth ID and your default product role. Two conflict cases need defined behavior:

- **Same email, different ID.** A pre-existing local row (for example a roster or invite row created before UniAuth) already holds that email under another ID. Do not re-key silently. UniCou rejects with a conflict error; resolve these rows through your migration or support process instead.
- **Pre-created row with the UniAuth ID.** If an invite flow created the row ahead of time, first sign-in claims it: set activation and email-verified timestamps, clear invite expiry, refresh the profile mirror.

Concurrent first sign-ins can race the insert; catch the unique violation, re-read the row, and continue. On later sign-ins and refreshes, sync display name, email, and locale from UniAuth; a username collision on sync should warn and keep the old username rather than block sign-in.

### 3.3 Session checking at refresh

The product checks UniAuth when the refresh token rotates, not on every request. The current entry point is `getStanding({ userId })`, which returns the full standing snapshot plus the `AuthUser` when status is `ok`. (`checkSession` still exists and returns `{ status, tokenVersion, consentsOutdated, user?, deletion? }`, but it is superseded by `getStanding`; new integrations should use `getStanding`. Both `getStanding` and `checkSession` backfill the `user_products` marker on success — see §6.2.)

Interpret the result:

- `status` other than `ok` (`locked`, `deleted`, `not_found`): revoke the refresh family. For `not_found`, revoke only if the family has a recorded `tokenVersion`; a family with no recorded version may predate UniAuth integration (for example a legacy school login) and should be allowed to continue while stamping the check time.
- `deleted` from `checkSession` may carry `deletion`: only `'account'` (the person deleted the account) lets a product run its account deletion here, as a fallback for a lost `account.deleted` event. On `'merged'`, a missing or an unknown value, only revoke: a merged-away account's data belongs to the surviving account.
- `emailVerified === false`: revoke.
- Returned `tokenVersion` differs from the family's recorded version: the credentials changed (password change, sign-out-everywhere). Revoke the family.
- Otherwise: rotate, update the recorded `tokenVersion` and check time, refresh the profile mirror and standing mirror.

Revocation at refresh affects only that family. Other devices are judged at their own refresh, unless an event revokes everything first (§4, §5).

### 3.4 Grace period: refusal vs. unreachable

UniAuth is a login dependency. Existing sessions must survive a UniAuth outage, but a definitive answer from UniAuth must never be treated as an outage. The reference implementation (`UniCou/api/src/services/accounts/uniauthSession.ts`) separates three outcomes of the refresh check:

| Outcome | Meaning | Behavior |
| --- | --- | --- |
| Answered | UniAuth returned a result | Apply §3.3 |
| Refused | UniAuth answered `ok: false` (for example forbidden, client misconfiguration) | No grace. Return 503, issue no token, keep the session. Log at error level: this is a configuration or permission problem, not downtime |
| Unreachable | The call threw, timed out, or the circuit breaker is open | Grace applies |

During grace, refresh proceeds and the old check stamp is kept unchanged, so the grace window does not extend itself. The window runs from the last successful check (or family start if never checked) and defaults to 6 hours in UniCou (`UNIAUTH_CHECK_GRACE_HOURS` overrides; `0` disables grace). Past the window, refresh returns 503 and keeps the session; once UniAuth recovers, the user continues without signing in again. A known lock is never lifted by failure or expiry; it ends only at its own `expiresAt` or when a newer snapshot says so.

This three-state handling (refusal gets no grace) was added on 2026-12-19. Earlier behavior treated an explicit refusal as unreachable, which could keep sessions alive for hours against a definitive UniAuth answer. New integrations should implement the three-state version from the start.

## 4. Standing and sanctions

Standing is the product's cached view of everything UniAuth decides about a user: account status, restriction, staff roles for your product, terms state, school state, and `tokenVersion`. Events and write-through RPC responses carry a complete snapshot filtered to your product, so the consumer never needs a follow-up RPC to interpret an event.

Key fields (`Standing` in `api/src/rpc/types.ts`):

- `version`: monotonically increasing per user. Apply a snapshot only if its version is strictly greater than the version you hold. Equal means duplicate; lower means late or replayed. This single rule makes event delivery order irrelevant.
- `status`: `ok | locked | deleted | not_found`.
- `tokenVersion`: only ever increases; apply with `MAX()` independently of the version gate. If it rises above what your sessions recorded, revoke all of the user's refresh families.
- `restriction`: non-null exactly when `status` is `locked`. Contains `kind` (`security_lock | ban | suspension`), a `reasonCode` from a fixed catalog (your product renders its own copy), `publicNote` (safe to show the user; always null for `security_lock`, which gets generic copy), `expiresAt` (when all active sanctions end; null if any is indefinite), and `appealUrl`. Internal notes never leave UniAuth.
- `staff`: roles for your product only, plus `dormant`. A staff member without a passkey is dormant: roles are empty until they register one. Locked or deleted users have empty roles.
- `terms`: accepted vs. current versions for the CycleUni document and your document.
- `school`: declared schools and verification snapshots. No school email, no student number; those are available only to the user themselves through `getSchoolStatus`.

Platform sanctions and product-local sanctions coexist and union. A platform lock does not copy into a product sanction row, lifting one side does not lift the other, and there is no RPC for a product to request a platform sanction; product admins escalate through support. When a platform sanction takes effect, content visibility consequences are product policy (UniBooks soft-hides listings via the mirror status; UniCou does not hide rosters).

Sanction expiry sends no event. The snapshot's `restriction.expiresAt` lets the product treat the restriction as ended by its own clock; staff permissions, however, return only with the next snapshot at refresh. Terms updates also do not bump every user's version; the `consent.changed` event carries `publishedAt` as its ordering key, and each user's version bumps when they accept.

Reconciliation: call `getStanding` at every refresh rotation, and when the mirror is missing or older than your staleness bound (design value 30 minutes, single-flight per isolate). Events do not update the "last checked" time, because an event cannot prove another event was not missed. Write-through responses (`acceptConsents`, `declareSchool`, school email verification, `verifyPasskeyRegistration`, and similar) include the new snapshot; apply it through the same version gate instead of waiting for the event.

Immediate revocation: `account.locked` and `sanction.created` events should revoke all of the user's product sessions at once, not wait for refresh. UniCou bumps the local `token_version`, revokes every refresh row, and deletes push tokens in one batch, together with the standing version update. Because its middleware re-reads the account and family per request, existing access tokens stop working immediately. If your product validates access tokens statelessly, revocation latency is bounded by access-token lifetime; keep it short (design value 15 minutes).

## 5. Events

### 5.1 Envelope and delivery

Each message is the event payload plus `{ eventId, at, v: 1 }`. Schema changes are additive and do not bump `v`; consumers must ignore unknown fields and unknown event types. Delivery is at-least-once and unordered, one queue per product. UniAuth writes events through a transactional outbox, so a committed state change eventually produces its event; events older than 7 days in the outbox are dropped (with a metric that should be alerted on), except `account.deleted` and `school.pii_cleared`, which never expire. Events are the fast path, not the only path: `getStanding` at refresh is the reconciliation backstop.

Most user events carry the standing snapshot. Exceptions: `account.signed_out`, `profile.changed` and `school.pii_cleared` carry no snapshot, and the non-user events (`account.merged`, `school.changed`, `consent.changed`) carry none either.

Recipients: personal events go to products that know the user (the `user_products` marker, §6.2). `staff.changed` goes only to the named product. `school.changed` and `consent.changed` go to all products. `account.merged` goes to the union of both accounts' products. `school.pii_cleared` goes only to products holding a school-data copy (currently UniBooks only).

### 5.2 Event catalog

| Event | Payload (besides envelope) | Snapshot | Expected consumer behavior |
| --- | --- | --- | --- |
| `account.deleted` | `userId` | yes | Delete or anonymize product data for the user; revoke sessions. If the user owns things that cannot vanish (UniCou archives courses where they are lead teacher first), retain and mark as deleted user |
| `account.merged` | `requestId, fromUserId, toUserId` | no | Move product data from source to target, then report via `ackMerge` (§6.3) |
| `account.locked` | `userId` | yes | Apply snapshot; revoke all sessions immediately |
| `account.unlocked` | `userId` | yes | Apply snapshot. Does not resurrect revoked sessions; the user signs in again |
| `sanction.created` | `userId, sanctionId, kind` | yes | Same as `account.locked` (a further sanction on an already locked account) |
| `sanction.lifted` | `userId, sanctionId` | yes | Apply snapshot; account may still be locked by another sanction |
| `standing.changed` | `userId, reason: 'passkey' \| 'resync'` | yes | Apply snapshot |
| `account.signed_out` | `userId, scope: 'all'` | no | Revoke all of the user's product sessions immediately (§5.4) |
| `profile.changed` | `userId` | no | Who sees the avatar changed: read the person's `AuthUser` again (`checkSession` or `getStanding`) and update the mirror. Retry when UniAuth cannot be reached |
| `staff.changed` | `userId, product` | yes | Apply snapshot (staff roles) |
| `consent.changed` | `document, version, publishedAt` | no | Update current-terms state; order by `publishedAt`, ignore older |
| `school.changed` | `version` | no | Refresh the school registry (`listSchools` with `since`) |
| `school.verified` | `userId, regionCode, schoolId, method, verifiedAt, expiresAt` | yes | Apply snapshot |
| `school.verification_revoked` | `userId, regionCode, schoolId, reason` | yes | Apply snapshot |
| `school.declared` | `userId, regionCode, schoolId` | yes | Apply snapshot |
| `school.student_id_decided` | `userId, regionCode, requestId, status, rejectReason?` | yes | Apply snapshot; notify the user if your product submitted the request |
| `school.pii_cleared` | `userId, clearedAt` | no | Delete your copies of the user's school email / student number. Sent only to products holding such copies |

One state transition produces one event: unrestricted to restricted is `account.locked`; an additional sanction while restricted is `sanction.created`; lifting one of several is `sanction.lifted`; lifting the last is `account.unlocked`. Sanction expiry produces no event (§4).

### 5.3 Consumer requirements

- **Idempotent handlers.** The version gate makes snapshot events naturally idempotent. Side-effecting events (`account.deleted`, `account.merged`, `account.signed_out`) need their own dedupe: record `eventId` after the work succeeds, not before, so a crash re-runs the handler instead of losing it. Handlers must therefore be safe to re-run.
- **Ack discipline.** Ack on success, including duplicates, stale versions, ignored types, and unparseable messages (log and metric the last two; retrying a malformed message never helps). Retry only when the apply step throws, with backoff (UniCou uses 30s / 120s / 600s / 1800s capped). The DLQ consumer logs, metrics, and acks; recovery is manual replay. Effects are not auto-completed from the DLQ.
- **Tolerant parsing.** Do not use strict schemas. A malformed `standing` field should be treated as absent, not as a poison message.
- **Unknown user.** If the mirror row does not exist, the user has never signed in to your product; ignore the event. First sign-in builds the row from the sign-in result's snapshot.

### 5.4 Sign-out propagation

`account.signed_out` was added on 2026-12-19. When a user chooses "sign out everywhere" in the account center, UniAuth increments `token_version`, revokes its own sessions, and publishes this event to every product that knows the user. It deliberately carries no standing snapshot: sign-out does not change standing, and a version gate could swallow the event. Consumers revoke all local sessions for the user on receipt. Single-session sign-out in the account center does not propagate; there is no mapping between a UniAuth session and product sessions. Before this event existed, sign-out-everywhere reached products only at next refresh via the `tokenVersion` change; that path still works as backstop.

## 6. User lifecycle

### 6.1 Registration and profile changes

Registration, email change, password change entry points, linked sign-in methods, username changes after the initial one, merge, and deletion live in the account center. The product links there instead of building its own screens. Two narrow write RPCs exist for in-product flows: `setLocale` and `setInitialUsername` (only while the account has no username). Display name and avatar are global, and so is who sees the avatar: the person chooses `self`, `friends` or `everyone` in the account center (`avatarVisibility`). `avatarUrl` is set only for `everyone`, so a product that shows nothing else is always safe. A product that has friends mirrors `picture` and `avatarVisibility` instead and checks them for each viewer: the person always sees their own, accepted friends unless it is `self`, anybody else only with `everyone`. Profile changes reach the mirror at refresh via `profileVersion`; a change of `avatarVisibility` also sends `profile.changed`, because narrowing it must not wait for the person's next visit.

Sensitive RPCs that take a `userId` (`changePassword`, school verification, passkey management, and similar) rely on the product's assertion that its session is fresh. The binding proves which product is calling, not which user is present. Check session age in the product before calling them; `reauthProof` exists to re-verify the user (password, Google/Apple, or passkey) when the session is too old. A short-lived presence ticket to strengthen this is proposed in `15-rpc-user-presence.md` but not implemented; do not design against it yet.

### 6.2 The `user_products` marker

UniAuth records which products know each user in `user_products (user_id, client_id, first_seen_at, last_seen_at)`. This marker decides who receives personal events. It is written on product sign-in, invite claim, and merge. If a mirror row exists in your product without the marker — created before the marker existed, or mirrored without a product sign-in — `account.deleted` and `account.locked` will never reach you and the mirror becomes an orphan.

Since 2026-12-19, a successful `checkSession` — and `getStanding` as well — backfills the marker insert-only (existing rows are not rewritten, refresh pays no extra write when the marker exists, and backfill failure never blocks refresh).

### 6.3 Account merge

Merge starts in the account center when a user links a Google/Apple identity that belongs to another account. Current limits: if neither account knows any product, merge completes immediately; if exactly one product knows either account, UniAuth sends `account.merged` and waits for that product's `ackMerge`; if two or more products are involved, merge is refused with `common.errConflict` (`fields.merge = 'cross_product'`) and needs manual handling. Cross-product merge is planned, not implemented. An account under an active sanction cannot be merged away, and a sanction added while waiting for ack is copied to the surviving account at commit. A passkey-protected account cannot be the merge source.

Consumer behavior for `account.merged`: move the source user's product data to the target, then call `ackMerge({ requestId, ok, reason? })`. `ackMerge` is idempotent. If the source is unknown locally, ack `ok: true`. If the target has no mirror row yet, create a placeholder row first, then move data. A business refusal should be recorded locally and acked `ok: false` with a reason; the event itself is acked, not retried, and both accounts remain. Transient failures throw and retry through the queue. After commit, UniAuth sends `standing.changed { reason: 'resync' }` for the surviving account.

### 6.4 Deletion

Account deletion in UniAuth is a soft delete: email, username, name, avatar, and all sign-in methods are released; the user row remains so product foreign keys still resolve; sessions, consents, and product markers are deleted; sanctions and audit records are retained. UniAuth does not ask products for permission and there is no before-delete hook. The `account.deleted` event is the product's cue to delete or anonymize its own data. Recipients are read from `user_products` before the markers are deleted, and the event never expires from the outbox.

Product-local "delete my account" is a different action: leaving the product. It deletes product data only, must state that the CycleUni account remains, and links to the account center for full deletion. Signing in again afterwards is a fresh start.

## 7. Error handling and resilience

RPC business errors return as values, not exceptions: `Result<T>` is `{ ok: true, data }` or `{ ok: false, code, status, fields?, extra? }`. Map the error straight to your HTTP response; codes are stable (`common.errForbidden`, `auth.errAccountDisabled`, `auth.errConsentRequired`, and so on). A thrown exception means a bug or an unreachable UniAuth, and the two must be handled differently (§3.4).

Wrap every UniAuth call with a timeout and a circuit breaker. The reference implementation (`UniCou/api/src/lib/uniauthCall.ts`):

- 5-second timeout per call. Workers RPC has no abort signal, so a timeout abandons the wait; UniAuth may still complete the operation. Treat a timed-out write as outcome-unknown (503), never auto-retry it.
- Read calls retry once with jittered backoff. The refresh check does not retry; grace covers it.
- Breaker: 5 consecutive failures (throws or timeouts) open the circuit for 10 seconds; calls fail immediately as unreachable. Any answered call, including `ok: false`, resets the failure count. There is no explicit half-open state; the first call after the open window is the probe.

Degradation rules:

- New sign-ins stop when UniAuth is down. There is no local fallback, by design. Availability claims to users or schools must account for this.
- Existing sessions continue through the grace window (§3.4), then pause at refresh until UniAuth recovers. Sessions are not destroyed by an outage.
- Staff permissions fail closed: if the mirror is older than the grace bound, staff roles read as empty even though ordinary use continues.
- A known lock never opens because checks are failing.

Things a product must not do:

- Store passwords, password hashes, or second-factor secrets locally. (Migrated hashes live in UniAuth; see §8.)
- Build product-local registration, password reset, or account deletion for the CycleUni account.
- Copy platform sanctions into product sanction rows, or write product sanctions back to UniAuth.
- Treat a UniAuth refusal (`ok: false`) as downtime and apply grace.
- Cache standing beyond the staleness bound for authorization decisions, or update the last-checked time from events.
- Show `internal_note` or a `security_lock` reason; neither is ever sent to products, and product copy for security locks stays generic.
- Hold school email or student number copies unless the product needs them; if it does, it must consume `school.pii_cleared` and delete on request.

## 8. Migration from local auth

For a product with existing local accounts, the UniBooks migration (`03-unibooks-migration.md`) is the worked example. Principles that transfer:

- **Preserve user IDs.** Import accounts into UniAuth under their existing IDs so product foreign keys do not move. Password hashes in the `pbkdf2_sha256$100000$<salt>$<hash>` format import as-is; users keep their passwords. Google identities import as linked identities.
- **Bans first, before the column disappears.** The most dangerous ordering trap: if the product schema is about to drop its local ban flag, export and import must run before that migration, or banned users import as active. Local bans become permanent UniAuth `ban` sanctions with deterministic IDs (idempotent re-runs), `is_active = 0`, and a `tokenVersion` bump. Free-text ban reasons are not copied.
- **Passkeys do not migrate.** The relying party ID differs, so existing passkeys cannot move. Import those accounts with passkey-required off, export the owner list, notify them to register a new passkey in the account center, and only then re-enable the requirement.
- **Local inactive is not platform locked.** A local `is_active = 0` usually means pending activation, product-disabled, or deleting — none of which is a platform lock. Import as active in UniAuth, keep product-disabled state local, and report the categories separately. Merged-away tombstone rows are skipped.
- **Consent does not migrate.** Users accept current terms at next sign-in.
- **Order of operations.** Rehearse the export; generate SQL plus a conflict report without writing; verify sign-in on a staging import; then maintenance window, fresh export, apply to production UniAuth, deploy the product with UniAuth sign-in enabled, register redirect URIs and audiences, notify passkey owners, and watch audit logs. School verification data and staff roles import after users (foreign keys), and staff import after bans so banned accounts receive no roles. Conflicts are reported and skipped, never guessed.
- **Rollback.** The import is inserts only; removing the imported IDs from `user_products`, identities, and users restores the pre-import state. Until cutover, the product's local sign-in is untouched.
- **Resolve merge stock before cutover.** Accounts known to more than one product cannot merge (§6.3). Clear pending cross-product merge cases manually before enabling UniAuth sign-in for a second product, or they become permanent support cases.

UniCou had no production users at integration time and needed no account import; there is no UniCou user-import tool. A product with real users must not flip its auth backend until its import path is built and rehearsed.

## 9. Integration checklist

Registration and configuration:

- [ ] Client ID added to UniAuth, entrypoint class created, event queue and DLQ created
- [ ] `clients` row inserted: id, name, consent document
- [ ] `CLIENT_REDIRECT_URIS`, `CLIENT_GOOGLE_AUDIENCES`, `CLIENT_APPLE_AUDIENCES` and `CLIENT_ORIGINS` in `api/wrangler.jsonc` list the product
- [ ] Service binding and queue consumers configured in the product Worker
- [ ] `ping()` returns your client ID and environment; a real RPC succeeds (proves the product is registered and on)

Sign-in and sessions:

- [ ] At least one sign-in path working end to end (password, ID token, passkey, or web SSO with PKCE and `state` verification)
- [ ] Client IP forwarded on password / ID-token / passkey sign-in
- [ ] Unverified email refused before any local write
- [ ] Mirror row created with UniAuth ID and default role; same-email-different-ID conflict handled; invite claim handled; concurrent first sign-in race handled
- [ ] Refresh records `tokenVersion` and check time; credential change, lock, deletion, and unverified email revoke the family
- [ ] Three-state refresh handling: refusal gets no grace and logs an error; unreachable gets bounded grace that does not extend itself
- [ ] Consent requirements from sign-in result enforced; `acceptConsents` write-through snapshot applied

Standing and events:

- [ ] Standing mirror columns in place; snapshots applied only when version strictly increases; `tokenVersion` applied with `MAX()`
- [ ] `account.locked` / `sanction.created` / `account.signed_out` revoke all sessions immediately
- [ ] All 16 event types handled or explicitly ignored with ack; unknown types and fields ignored
- [ ] Dedupe recorded after successful apply; malformed messages acked with metric; DLQ consumer logs and acks; retry backoff configured
- [ ] `account.merged` moves data and calls `ackMerge` in all paths (unknown source, missing target, business refusal)
- [ ] `account.deleted` deletes or anonymizes product data, including owned-content handling
- [ ] `consent.changed` ordered by `publishedAt`; sanction expiry honored by local clock without an event

Resilience and operations:

- [ ] Timeout and circuit breaker around every UniAuth call; timed-out writes treated as outcome-unknown
- [ ] Staff permissions fail closed when the mirror is stale; known locks never open on check failure
- [ ] Alerts on outbox expiry metric, DLQ arrivals, and refusal-rate at refresh
- [ ] Deploy order respected: UniAuth first, product second (additive RPC and event changes are safe for old consumers)
- [ ] Account center linked for profile, sign-in methods, merge, and deletion; product-local "leave" flow worded distinctly

Migration (if applicable):

- [ ] Import rehearsed on staging; conflict report reviewed; IDs preserved
- [ ] Bans imported before any local ban column is dropped
- [ ] Passkey owners listed and notified; requirement re-enabled only after re-registration
- [ ] Cross-product merge stock cleared manually

## 10. Reference implementation pointers

UniCou is the reference integration. Start here:

- `UniCou/api/src/services/accounts/uniauthSession.ts` — refresh-time check, three-state verdict (answered / refused / unreachable), grace window.
- `UniCou/api/src/lib/uniauthCall.ts` and `api/src/lib/policy.ts` — timeout, retries, circuit breaker, policy constants.
- `UniCou/api/src/queues/uniauthEvents.ts` — event consumer: handled and ignored types, dedupe, version gate, revocation, merge handling, ack/retry discipline.
- `UniCou/api/src/services/accounts/uniauth.ts` — first-sign-in mirror creation, invite claim, profile sync.
- `UniCou/api/src/services/accounts/sessions.ts` — product session issuance and family revocation.

UniAuth side:

- `UniAuth/api/src/rpc/index.ts` — entrypoints and the full RPC method surface.
- `UniAuth/api/src/rpc/types.ts` — `AuthUser`, `Standing`, `Restriction`, shared types.
- `UniAuth/api/src/services/events.ts` — event catalog, recipients, outbox behavior.
- `UniAuth/api/src/services/sessions.ts` — `checkSession` and the `user_products` backfill.
- `UniAuth/api/src/services/users.ts` — product marker (`touchProduct`, `ensureProduct`), sign-out-everywhere.
- `UniAuth/api/src/routes/auth.ts` — hosted auth endpoints, including logout-all publishing `account.signed_out`.

## Appendix: changes of 2026-12-19 reflected in this guide

- `account.signed_out` event added; sign-out-everywhere now propagates immediately instead of only at next refresh (§5.4). Single-session sign-out still does not propagate.
- `user_products` marker backfill on successful `checkSession` and `getStanding` (§6.2).
- Refresh grace narrowed to unreachable-only; an explicit UniAuth refusal no longer receives grace (§3.4).
- `sanction.created` treated as immediate-revocation trigger in the reference consumer, covering a missed `account.locked` (§4, §5.2).

Open points to confirm with the UniAuth maintainer before relying on them: the exact `clients` table provisioning procedure for a new product; cross-product merge timeline; presence-ticket enforcement (`15-rpc-user-presence.md`, proposed only).
