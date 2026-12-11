-- UniAuth migration 0011 — standing_version (docs/11-standing-sync.md §3.1). Time = epoch milliseconds.
-- One monotonic number per account that goes up in the SAME statement / batch as every write that can change what a product
-- sees of the person (their "standing"): account state, staff roles, school data, own terms acceptance, staff passkeys.
-- Products apply a snapshot only when its version is greater than the one they hold (docs/11 §7.1), so a duplicate, late or
-- re-sent event is a no-op. A version may jump by more than 1 (a batch with three writes bumps three times): only order matters.
--
-- Triggers (and not a bump at every write site) so that no write can be forgotten. NOTE for later migrations: SQLite drops a table's
-- triggers with the table. Any rebuild of users, staff_roles, user_schools, school_verifications, user_consents or passkeys
-- (CREATE new / copy / DROP old / RENAME) must re-create the triggers below; test/standing-version.test.ts fails if one is missing.
--
-- What bumps (and what must not):
--   users            : is_active, deleted_at, is_platform_admin, passkey_required, school_prompted_at — only when the value really changes.
--                      NOT token_version, password, profile columns, last_login_at (the snapshot carries tokenVersion; products take MAX).
--   staff_roles      : INSERT, DELETE (there is no UPDATE).
--   user_schools     : INSERT, DELETE, UPDATE of the columns the snapshot carries (merge moves rows to another user: both are bumped).
--   school_verifications : same. edu_email, student_number, expiry_reminded_for, revoked_* are NOT in the snapshot (privacy: docs/11 §14),
--                      so changing them (the daily housekeeping nulls the first two) does not bump.
--   user_consents    : INSERT (only a row that was really inserted; INSERT OR IGNORE of an existing one does not fire).
--   passkeys         : INSERT, DELETE, user_id change — but only for a person who holds a staff role (whether the power is dormant
--                      depends on having a passkey); an ordinary person registering a passkey is not a standing change.
ALTER TABLE users ADD COLUMN standing_version INTEGER NOT NULL DEFAULT 0 CHECK (standing_version >= 0);

CREATE TRIGGER trg_standing_users AFTER UPDATE OF is_active, deleted_at, is_platform_admin, passkey_required, school_prompted_at ON users
WHEN OLD.is_active IS NOT NEW.is_active OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.is_platform_admin IS NOT NEW.is_platform_admin
  OR OLD.passkey_required IS NOT NEW.passkey_required OR OLD.school_prompted_at IS NOT NEW.school_prompted_at
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.id; END;

CREATE TRIGGER trg_standing_staff_ins AFTER INSERT ON staff_roles
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
CREATE TRIGGER trg_standing_staff_del AFTER DELETE ON staff_roles
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = OLD.user_id; END;

CREATE TRIGGER trg_standing_us_ins AFTER INSERT ON user_schools
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
CREATE TRIGGER trg_standing_us_upd AFTER UPDATE OF user_id, region_code, school_id, updated_at ON user_schools
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id IN (OLD.user_id, NEW.user_id); END;
CREATE TRIGGER trg_standing_us_del AFTER DELETE ON user_schools
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = OLD.user_id; END;

CREATE TRIGGER trg_standing_sv_ins AFTER INSERT ON school_verifications
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
CREATE TRIGGER trg_standing_sv_upd AFTER UPDATE OF user_id, region_code, school_id, method, verified_at, last_reverified_at, expires_at, is_active ON school_verifications
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id IN (OLD.user_id, NEW.user_id); END;
CREATE TRIGGER trg_standing_sv_del AFTER DELETE ON school_verifications
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = OLD.user_id; END;

CREATE TRIGGER trg_standing_consent AFTER INSERT ON user_consents
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;

CREATE TRIGGER trg_standing_passkey_ins AFTER INSERT ON passkeys
BEGIN UPDATE users SET standing_version = standing_version + 1
  WHERE id = NEW.user_id AND (is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles WHERE user_id = NEW.user_id)); END;
CREATE TRIGGER trg_standing_passkey_del AFTER DELETE ON passkeys
BEGIN UPDATE users SET standing_version = standing_version + 1
  WHERE id = OLD.user_id AND (is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles WHERE user_id = OLD.user_id)); END;
-- merge moves passkeys to the surviving account (UPDATE passkeys SET user_id): without this the resync event would carry an unchanged version.
CREATE TRIGGER trg_standing_passkey_upd AFTER UPDATE OF user_id ON passkeys
BEGIN UPDATE users SET standing_version = standing_version + 1
  WHERE id IN (OLD.user_id, NEW.user_id) AND (is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles WHERE user_id = users.id)); END;
