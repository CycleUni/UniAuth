-- UniAuth on Postgres (Neon, reached through Hyperdrive): the whole schema in one migration (nothing was deployed on D1, docs/01-schema.md).
-- Times are epoch milliseconds in BIGINT; 0/1 flags stay INTEGER so rows read the same as before. Hand-written: src/db/schema.ts mirrors it
-- and test/schema.test.ts fails when the two drift.

CREATE TABLE users (
  id                  TEXT PRIMARY KEY,
  email               TEXT NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  email_verified_at   BIGINT,
  password_hash       TEXT,
  username            TEXT CHECK (username IS NULL OR (length(username) BETWEEN 3 AND 20 AND username = lower(username))),
  username_changed_at BIGINT,
  display_name        TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 50),
  given_name          TEXT,
  family_name         TEXT,
  avatar_url          TEXT,
  is_active           INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  lock_reason         TEXT,
  passkey_required    INTEGER NOT NULL DEFAULT 0 CHECK (passkey_required IN (0, 1)),
  is_platform_admin   INTEGER NOT NULL DEFAULT 0 CHECK (is_platform_admin IN (0, 1)),
  token_version       INTEGER NOT NULL DEFAULT 0 CHECK (token_version >= 0),
  activated_at        BIGINT,
  invite_expires_at   BIGINT,
  last_login_at       BIGINT,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL,
  deleted_at          BIGINT,
  locale              TEXT NOT NULL DEFAULT 'zh-TW' CHECK (locale IN ('zh-TW', 'zh-HK', 'en')),
  school_prompted_at  BIGINT,
  standing_version    INTEGER NOT NULL DEFAULT 0 CHECK (standing_version >= 0)
);

CREATE TABLE user_identities (
  provider       TEXT NOT NULL CHECK (provider IN ('google', 'apple', 'sso')),
  subject        TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  user_id        TEXT NOT NULL REFERENCES users (id),
  school_id      TEXT,
  email          TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  created_at     BIGINT NOT NULL,
  last_used_at   BIGINT,
  PRIMARY KEY (provider, subject)
);

CREATE TABLE passkeys (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key   TEXT NOT NULL,
  counter      BIGINT NOT NULL DEFAULT 0,
  transports   TEXT,
  device_type  TEXT NOT NULL,
  backed_up    INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
  aaguid       TEXT,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  rp_id        TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT
);

CREATE TABLE user_consents (
  user_id     TEXT NOT NULL REFERENCES users (id),
  document    TEXT NOT NULL CHECK (document IN ('cycleuni', 'unibooks', 'unicou')),
  version     TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 32),
  accepted_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, document, version)
);

CREATE TABLE clients (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  redirect_uris    TEXT NOT NULL DEFAULT '[]',
  allowed_origins  TEXT NOT NULL DEFAULT '[]',
  google_audiences TEXT NOT NULL DEFAULT '[]',
  apple_audiences  TEXT NOT NULL DEFAULT '[]',
  consent_document TEXT NOT NULL CHECK (consent_document IN ('unibooks', 'unicou')),
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at       BIGINT NOT NULL
);

CREATE TABLE user_products (
  user_id       TEXT NOT NULL REFERENCES users (id),
  client_id     TEXT NOT NULL REFERENCES clients (id),
  first_seen_at BIGINT NOT NULL,
  last_seen_at  BIGINT NOT NULL,
  PRIMARY KEY (user_id, client_id)
);

CREATE TABLE auth_sessions (
  sid_hash     TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id),
  auth_time    BIGINT NOT NULL,
  amr          TEXT NOT NULL DEFAULT '[]',
  device_label TEXT CHECK (device_label IS NULL OR length(device_label) <= 60),
  ip_hash      TEXT,
  user_agent   TEXT,
  created_at   BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  revoked_at   BIGINT,
  school_id    TEXT,
  affiliation  TEXT
);

CREATE TABLE regions (
  code         TEXT PRIMARY KEY,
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
  id                   TEXT PRIMARY KEY,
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
  created_at           BIGINT NOT NULL,
  updated_at           BIGINT NOT NULL,
  UNIQUE (region_code, code),
  CHECK (id = region_code || '-' || code),
  FOREIGN KEY (region_code, city_code) REFERENCES cities (region_code, code)
);

CREATE TABLE school_domains (
  domain    TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools (id) ON DELETE CASCADE
);

CREATE TABLE school_sso (
  school_id              TEXT PRIMARY KEY REFERENCES schools (id),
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
  updated_at             BIGINT NOT NULL,
  updated_by             TEXT
);

CREATE TABLE audit_events (
  id          TEXT PRIMARY KEY,
  at          BIGINT NOT NULL,
  actor_id    TEXT,
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('user', 'admin', 'system', 'client')),
  client_id   TEXT,
  action      TEXT NOT NULL,
  target_id   TEXT,
  ip_hash     TEXT,
  detail_json TEXT
);

CREATE TABLE mail_sent (
  message_id TEXT PRIMARY KEY,
  sent_at    BIGINT NOT NULL
);

CREATE TABLE platform_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by TEXT
);

CREATE TABLE merge_requests (
  id           TEXT PRIMARY KEY,
  from_user_id TEXT NOT NULL REFERENCES users (id),
  to_user_id   TEXT NOT NULL REFERENCES users (id),
  status       TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  products     TEXT NOT NULL DEFAULT '[]',
  reason       TEXT,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE TABLE terms_versions (
  document     TEXT NOT NULL CHECK (document IN ('cycleuni', 'unibooks', 'unicou')),
  version      TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 32),
  note         TEXT CHECK (note IS NULL OR length(note) <= 500),
  published_by TEXT,
  published_at BIGINT NOT NULL,
  PRIMARY KEY (document, version)
);

CREATE TABLE event_outbox (
  id         TEXT NOT NULL,
  product    TEXT NOT NULL CHECK (product IN ('unibooks', 'unicou')),
  payload    TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (id, product)
);

CREATE TABLE one_time_tokens (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id),
  purpose     TEXT NOT NULL CHECK (purpose IN ('verify_email', 'reset_password', 'email_change', 'activate_invite', 'school_email')),
  token_hash  TEXT NOT NULL UNIQUE,
  payload     TEXT,
  expires_at  BIGINT NOT NULL,
  consumed_at BIGINT,
  created_at  BIGINT NOT NULL
);

CREATE TABLE user_schools (
  user_id     TEXT NOT NULL REFERENCES users (id),
  region_code TEXT NOT NULL REFERENCES regions (code),
  school_id   TEXT NOT NULL REFERENCES schools (id),
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  PRIMARY KEY (user_id, region_code)
);

CREATE TABLE school_verifications (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users (id),
  region_code         TEXT NOT NULL REFERENCES regions (code),
  school_id           TEXT NOT NULL REFERENCES schools (id),
  -- Lower-case; unique across ALL rows, active or not (a row that was unbound still owns its address). NULL for student-ID / staff.
  edu_email           TEXT UNIQUE CHECK (edu_email IS NULL OR edu_email = lower(edu_email)),
  method              TEXT NOT NULL CHECK (method IN ('email', 'google', 'staff', 'student_id')),
  student_number      TEXT,
  is_manual           INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0, 1)),
  verified_at         BIGINT NOT NULL,
  last_reverified_at  BIGINT,
  expires_at          BIGINT,
  expiry_reminded_for BIGINT,
  is_active           INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  revoked_at          BIGINT,
  revoked_by          TEXT,
  revoked_reason      TEXT,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL,
  UNIQUE (user_id, region_code)
);

CREATE TABLE student_id_requests (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users (id),
  region_code    TEXT NOT NULL REFERENCES regions (code),
  school_id      TEXT NOT NULL REFERENCES schools (id),
  student_number TEXT NOT NULL,
  -- R2 key of the photo while the request is pending; cleared (and the object deleted) as soon as it is decided or cancelled.
  image_key      TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reject_reason  TEXT NOT NULL DEFAULT '',
  reviewed_by    TEXT,
  reviewed_at    BIGINT,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL
);

CREATE TABLE staff_roles (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id),
  role        TEXT NOT NULL,
  scope_type  TEXT NOT NULL CHECK (scope_type IN ('global', 'region', 'school')),
  scope_value TEXT NOT NULL DEFAULT '',
  granted_by  TEXT,
  created_at  BIGINT NOT NULL,
  CHECK ((scope_type = 'global' AND scope_value = '') OR (scope_type != 'global' AND scope_value != '')),
  UNIQUE (user_id, role, scope_type, scope_value)
);

CREATE TABLE account_sanctions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users (id),
  kind          TEXT NOT NULL CHECK (kind IN ('security_lock', 'ban', 'suspension')),
  reason_code   TEXT NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 32),
  public_note   TEXT CHECK (public_note IS NULL OR length(public_note) <= 300),
  internal_note TEXT CHECK (internal_note IS NULL OR length(internal_note) <= 1000),
  appeal_url    TEXT CHECK (appeal_url IS NULL OR length(appeal_url) <= 500),
  starts_at     BIGINT NOT NULL,
  expires_at    BIGINT,
  created_by    TEXT,
  lifted_at     BIGINT,
  lifted_by     TEXT,
  lift_reason   TEXT CHECK (lift_reason IS NULL OR length(lift_reason) <= 300),
  created_at    BIGINT NOT NULL,
  reviewed_at   BIGINT,
  CHECK ((kind = 'suspension') = (expires_at IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > starts_at)
);

CREATE UNIQUE INDEX ux_users_email ON users (email) WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX ux_users_username ON users (username) WHERE username IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX ix_users_invite_expiry ON users (invite_expires_at) WHERE activated_at IS NULL;

CREATE UNIQUE INDEX ux_identity_user_provider ON user_identities (user_id, provider);

CREATE INDEX ix_passkeys_user ON passkeys (user_id);

CREATE INDEX ix_auth_sessions_user ON auth_sessions (user_id);

CREATE INDEX ix_audit_actor ON audit_events (actor_id, at);

CREATE INDEX ix_merge_from ON merge_requests (from_user_id, status);

CREATE INDEX ix_merge_to ON merge_requests (to_user_id, status);

CREATE INDEX ix_audit_target ON audit_events (target_id, at);

CREATE INDEX ix_audit_at ON audit_events (at);

CREATE INDEX ix_consents_version ON user_consents (document, version);

CREATE INDEX ix_ott_user_purpose ON one_time_tokens (user_id, purpose);

CREATE INDEX ix_school_verifications_school ON school_verifications (school_id);

CREATE INDEX ix_school_verifications_expiry ON school_verifications (expires_at) WHERE is_active = 1;

CREATE INDEX ix_student_id_requests_queue ON student_id_requests (region_code, status, created_at);

CREATE INDEX ix_student_id_requests_user ON student_id_requests (user_id);

CREATE UNIQUE INDEX ux_student_id_one_pending ON student_id_requests (user_id, region_code) WHERE status = 'pending';

CREATE UNIQUE INDEX ux_student_id_one_approved ON student_id_requests (school_id, student_number) WHERE status = 'approved';

CREATE INDEX ix_staff_roles_role ON staff_roles (role);

CREATE INDEX ix_sanctions_user_active ON account_sanctions (user_id) WHERE lifted_at IS NULL;

CREATE INDEX ix_sanctions_expiry ON account_sanctions (expires_at) WHERE lifted_at IS NULL AND expires_at IS NOT NULL;


-- user_identities is created before schools.
ALTER TABLE user_identities ADD FOREIGN KEY (school_id) REFERENCES schools (id);


-- ── standing_version (docs/11-standing-sync.md) ──────────────────────────────────────────────────────────────────────────────
-- Every change to what the products mirror of an account bumps users.standing_version, so an event or a getStanding answer can be
-- applied only when it is newer than what a product holds. On users itself the bump is a BEFORE trigger (no second UPDATE, no recursion);
-- an explicit `standing_version = standing_version + 1` in the same statement still adds its own step (the merge relies on that).

CREATE FUNCTION standing_bump_self() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.standing_version := NEW.standing_version + 1;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_standing_users BEFORE UPDATE OF is_active, deleted_at, is_platform_admin, passkey_required, school_prompted_at ON users
FOR EACH ROW WHEN (OLD.is_active IS DISTINCT FROM NEW.is_active OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
  OR OLD.is_platform_admin IS DISTINCT FROM NEW.is_platform_admin OR OLD.passkey_required IS DISTINCT FROM NEW.passkey_required
  OR OLD.school_prompted_at IS DISTINCT FROM NEW.school_prompted_at)
EXECUTE FUNCTION standing_bump_self();

-- The owner of the row (both owners when user_id itself changed).
CREATE FUNCTION standing_bump_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE users SET standing_version = standing_version + 1 WHERE id = OLD.user_id;
  ELSE
    UPDATE users SET standing_version = standing_version + 1 WHERE id IN (OLD.user_id, NEW.user_id);
  END IF;
  RETURN NULL;
END $$;

-- A passkey counts only for staff (platform admins and holders of a staff role), whose standing requires one.
CREATE FUNCTION standing_bump_passkey_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE users SET standing_version = standing_version + 1
  WHERE id IN (CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.user_id END, CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW.user_id END)
    AND (is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles r WHERE r.user_id = users.id));
  RETURN NULL;
END $$;

CREATE TRIGGER trg_standing_staff AFTER INSERT OR DELETE ON staff_roles FOR EACH ROW EXECUTE FUNCTION standing_bump_owner();
CREATE TRIGGER trg_standing_us_ins_del AFTER INSERT OR DELETE ON user_schools FOR EACH ROW EXECUTE FUNCTION standing_bump_owner();
CREATE TRIGGER trg_standing_us_upd AFTER UPDATE OF user_id, region_code, school_id, updated_at ON user_schools
FOR EACH ROW EXECUTE FUNCTION standing_bump_owner();
CREATE TRIGGER trg_standing_sv_ins_del AFTER INSERT OR DELETE ON school_verifications FOR EACH ROW EXECUTE FUNCTION standing_bump_owner();
CREATE TRIGGER trg_standing_sv_upd AFTER UPDATE OF user_id, region_code, school_id, method, verified_at, last_reverified_at, expires_at, is_active
ON school_verifications FOR EACH ROW EXECUTE FUNCTION standing_bump_owner();
CREATE TRIGGER trg_standing_consent AFTER INSERT ON user_consents FOR EACH ROW EXECUTE FUNCTION standing_bump_owner();
CREATE TRIGGER trg_standing_passkey AFTER INSERT OR DELETE ON passkeys FOR EACH ROW EXECUTE FUNCTION standing_bump_passkey_owner();
-- A merge moves passkeys to the surviving account (UPDATE passkeys SET user_id): without this the resync event would carry an unchanged version.
CREATE TRIGGER trg_standing_passkey_upd AFTER UPDATE OF user_id ON passkeys FOR EACH ROW EXECUTE FUNCTION standing_bump_passkey_owner();
CREATE TRIGGER trg_standing_sanction_ins AFTER INSERT ON account_sanctions FOR EACH ROW EXECUTE FUNCTION standing_bump_owner();
CREATE TRIGGER trg_standing_sanction_upd AFTER UPDATE OF lifted_at, expires_at ON account_sanctions
FOR EACH ROW WHEN (OLD.lifted_at IS DISTINCT FROM NEW.lifted_at OR OLD.expires_at IS DISTINCT FROM NEW.expires_at)
EXECUTE FUNCTION standing_bump_owner();

-- ── seed: the two products (redirect URIs are filled in per environment by the admin console), the settings, the first terms ──
INSERT INTO clients (id, name, consent_document, created_at) VALUES
  ('unibooks', 'UniBooks', 'unibooks', 0),
  ('unicou', 'UniCou', 'unicou', 0);
INSERT INTO platform_settings (key, value, updated_at) VALUES
  ('terms.cycleuni', '2026-12-01', 0),
  ('terms.unibooks', '2026-12-01', 0),
  ('terms.unicou', '2026-12-01', 0),
  ('username.cooldown_days', '30', 0),
  ('signup.paused', '0', 0);
INSERT INTO terms_versions (document, version, note, published_by, published_at)
  SELECT substr(key, 7), value, NULL, NULL, 0 FROM platform_settings WHERE key LIKE 'terms.%';
