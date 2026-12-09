-- UniAuth migration 0001 — baseline schema (docs/01-schema.md). Time = epoch milliseconds. Foreign keys are declared inline;
-- SQLite does not need referenced tables to exist yet. Short-lived data (codes, challenges, flows) lives in KV / Durable Objects.

-- ── accounts ──
CREATE TABLE users (
  id                  TEXT PRIMARY KEY NOT NULL,
  email               TEXT NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  email_verified_at   INTEGER,
  password_hash       TEXT,
  username            TEXT CHECK (username IS NULL OR (length(username) BETWEEN 3 AND 20 AND username = lower(username))),
  username_changed_at INTEGER,
  display_name        TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 50),
  given_name          TEXT,
  family_name         TEXT,
  avatar_url          TEXT,
  locale              TEXT NOT NULL DEFAULT 'zh-TW' CHECK (locale IN ('zh-TW', 'en')),
  is_active           INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  lock_reason         TEXT,
  passkey_required    INTEGER NOT NULL DEFAULT 0 CHECK (passkey_required IN (0, 1)),
  is_platform_admin   INTEGER NOT NULL DEFAULT 0 CHECK (is_platform_admin IN (0, 1)),
  token_version       INTEGER NOT NULL DEFAULT 0 CHECK (token_version >= 0),
  activated_at        INTEGER,
  invite_expires_at   INTEGER,
  last_login_at       INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  deleted_at          INTEGER
);
CREATE UNIQUE INDEX ux_users_email ON users (email) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX ux_users_username ON users (username) WHERE username IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ix_users_invite_expiry ON users (invite_expires_at) WHERE activated_at IS NULL;

CREATE TABLE user_identities (
  provider       TEXT NOT NULL CHECK (provider IN ('google', 'apple', 'sso')),
  subject        TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  user_id        TEXT NOT NULL REFERENCES users (id),
  school_id      TEXT REFERENCES schools (id),
  email          TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  created_at     INTEGER NOT NULL,
  last_used_at   INTEGER,
  PRIMARY KEY (provider, subject)
);
CREATE UNIQUE INDEX ux_identity_user_provider ON user_identities (user_id, provider);

CREATE TABLE passkeys (
  id           TEXT PRIMARY KEY NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key   TEXT NOT NULL,
  counter      INTEGER NOT NULL DEFAULT 0,
  transports   TEXT,
  device_type  TEXT NOT NULL,
  backed_up    INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
  aaguid       TEXT,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  rp_id        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX ix_passkeys_user ON passkeys (user_id);

CREATE TABLE one_time_tokens (
  id          TEXT PRIMARY KEY NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users (id),
  purpose     TEXT NOT NULL CHECK (purpose IN ('verify_email', 'reset_password', 'email_change', 'activate_invite')),
  token_hash  TEXT NOT NULL UNIQUE,
  payload     TEXT,
  expires_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX ix_ott_user_purpose ON one_time_tokens (user_id, purpose);

CREATE TABLE user_consents (
  user_id     TEXT NOT NULL REFERENCES users (id),
  document    TEXT NOT NULL CHECK (document IN ('cycleuni', 'unibooks', 'unicou')),
  version     TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 32),
  accepted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, document, version)
);

-- ── products and sign-in state ──
CREATE TABLE clients (
  id               TEXT PRIMARY KEY NOT NULL,
  name             TEXT NOT NULL,
  redirect_uris    TEXT NOT NULL DEFAULT '[]',
  allowed_origins  TEXT NOT NULL DEFAULT '[]',
  google_audiences TEXT NOT NULL DEFAULT '[]',
  apple_audiences  TEXT NOT NULL DEFAULT '[]',
  consent_document TEXT NOT NULL CHECK (consent_document IN ('unibooks', 'unicou')),
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at       INTEGER NOT NULL
);

CREATE TABLE user_products (
  user_id       TEXT NOT NULL REFERENCES users (id),
  client_id     TEXT NOT NULL REFERENCES clients (id),
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_id)
);

CREATE TABLE auth_sessions (
  sid_hash     TEXT PRIMARY KEY NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users (id),
  auth_time    INTEGER NOT NULL,
  amr          TEXT NOT NULL DEFAULT '[]',
  device_label TEXT CHECK (device_label IS NULL OR length(device_label) <= 60),
  ip_hash      TEXT,
  user_agent   TEXT,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  revoked_at   INTEGER
);
CREATE INDEX ix_auth_sessions_user ON auth_sessions (user_id);

-- ── shared school registry ──
CREATE TABLE regions (
  code         TEXT PRIMARY KEY NOT NULL,
  name         TEXT NOT NULL,
  translations TEXT NOT NULL DEFAULT '{}',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);

CREATE TABLE cities (
  region_code  TEXT NOT NULL REFERENCES regions (code),
  code         TEXT NOT NULL,
  name         TEXT NOT NULL,
  translations TEXT NOT NULL DEFAULT '{}',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (region_code, code)
);

CREATE TABLE schools (
  id                   TEXT PRIMARY KEY NOT NULL,
  region_code          TEXT NOT NULL REFERENCES regions (code),
  code                 TEXT NOT NULL,
  name                 TEXT NOT NULL,
  translations         TEXT NOT NULL DEFAULT '{}',
  email_domain         TEXT NOT NULL UNIQUE,
  email_domains        TEXT NOT NULL DEFAULT '[]',
  student_email_domain TEXT NOT NULL DEFAULT '',
  google_domains       TEXT NOT NULL DEFAULT '[]',
  city_code            TEXT,
  is_active            INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version              INTEGER NOT NULL DEFAULT 1,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  UNIQUE (region_code, code),
  CHECK (id = region_code || '-' || code),
  FOREIGN KEY (region_code, city_code) REFERENCES cities (region_code, code)
);

CREATE TABLE school_domains (
  domain    TEXT PRIMARY KEY NOT NULL,
  school_id TEXT NOT NULL REFERENCES schools (id) ON DELETE CASCADE
);

CREATE TABLE school_sso (
  school_id              TEXT PRIMARY KEY NOT NULL REFERENCES schools (id),
  enabled                INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  button_label           TEXT CHECK (button_label IS NULL OR length(button_label) BETWEEN 1 AND 40),
  issuer                 TEXT,
  authorization_endpoint TEXT NOT NULL,
  token_endpoint         TEXT NOT NULL,
  userinfo_endpoint      TEXT,
  jwks_uri               TEXT,
  client_id              TEXT NOT NULL,
  client_secret_sealed   TEXT,
  scopes                 TEXT NOT NULL DEFAULT 'openid email profile',
  claims_json            TEXT NOT NULL DEFAULT '{}',
  email_domains_json     TEXT NOT NULL DEFAULT '[]',
  updated_at             INTEGER NOT NULL,
  updated_by             TEXT
);

-- ── operations ──
CREATE TABLE audit_events (
  id          TEXT PRIMARY KEY NOT NULL,
  at          INTEGER NOT NULL,
  actor_id    TEXT,
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('user', 'admin', 'system', 'client')),
  client_id   TEXT,
  action      TEXT NOT NULL,
  target_id   TEXT,
  ip_hash     TEXT,
  detail_json TEXT
);
CREATE INDEX ix_audit_actor ON audit_events (actor_id, at);
CREATE INDEX ix_audit_action ON audit_events (action, at);

CREATE TABLE mail_sent (
  message_id TEXT PRIMARY KEY NOT NULL,
  sent_at    INTEGER NOT NULL
);

CREATE TABLE platform_settings (
  key        TEXT PRIMARY KEY NOT NULL,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

-- ── seed: the two products (redirect URIs are filled in per environment by the admin console) ──
INSERT INTO clients (id, name, consent_document, created_at) VALUES
  ('unibooks', 'UniBooks', 'unibooks', 0),
  ('unicou', 'UniCou', 'unicou', 0);
INSERT INTO platform_settings (key, value, updated_at) VALUES
  ('terms.cycleuni', '2026-12-01', 0),
  ('terms.unibooks', '2026-12-01', 0),
  ('terms.unicou', '2026-12-01', 0),
  ('username.cooldown_days', '30', 0),
  ('signup.paused', '0', 0);
