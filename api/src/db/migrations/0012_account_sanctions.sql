-- UniAuth migration 0012 — platform-level sanctions (docs/08-account-boundary.md §C, decisions C0–C5). Time = epoch milliseconds.
-- Product-level bans stay in the products; this is the account-wide answer: one table, three kinds.
--   security_lock : takes effect now, no end date, the person sees only a fixed generic text (public_note is never shown)
--   ban           : policy violation, no end date, lifted by staff
--   suspension    : ends by itself at expires_at (required; nothing else may have one)
-- `users.is_active` stays the MATERIALISED flag every existing check reads (0 while any sanction is in force). The catalogue of
-- reason codes lives in code (services/sanctions.ts), not in a CHECK, so adding one needs no table rebuild.
-- internal_note: staff only. It is never selected by the standing snapshot, never in an RPC result, event or audit detail.
CREATE TABLE account_sanctions (
  id            TEXT PRIMARY KEY NOT NULL,
  user_id       TEXT NOT NULL REFERENCES users (id),
  kind          TEXT NOT NULL CHECK (kind IN ('security_lock', 'ban', 'suspension')),
  reason_code   TEXT NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 32),
  public_note   TEXT CHECK (public_note IS NULL OR length(public_note) <= 300),
  internal_note TEXT CHECK (internal_note IS NULL OR length(internal_note) <= 1000),
  appeal_url    TEXT CHECK (appeal_url IS NULL OR length(appeal_url) <= 500),
  starts_at     INTEGER NOT NULL,
  expires_at    INTEGER,
  created_by    TEXT,
  lifted_at     INTEGER,
  lifted_by     TEXT,
  lift_reason   TEXT CHECK (lift_reason IS NULL OR length(lift_reason) <= 300),
  created_at    INTEGER NOT NULL,
  CHECK ((kind = 'suspension') = (expires_at IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > starts_at)
);
CREATE INDEX ix_sanctions_user_active ON account_sanctions (user_id) WHERE lifted_at IS NULL;
CREATE INDEX ix_sanctions_expiry ON account_sanctions (expires_at) WHERE lifted_at IS NULL AND expires_at IS NOT NULL;

-- Accounts locked before this migration (is_active = 0, not deleted) have no row: give each a security_lock so that "locked" has one
-- representation and lifting a later ban cannot silently reopen them. lock_reason was the operator's own text: it becomes internal_note.
-- Before the triggers exist on purpose: the version of these accounts does not change (nothing about what products see changes).
INSERT INTO account_sanctions (id, user_id, kind, reason_code, internal_note, starts_at, created_at)
SELECT 'legacy-' || lower(hex(randomblob(8))), id, 'security_lock', 'security', substr(lock_reason, 1, 1000),
       COALESCE(updated_at, created_at), COALESCE(updated_at, created_at)
FROM users WHERE is_active = 0 AND deleted_at IS NULL;

CREATE TRIGGER trg_standing_sanction_ins AFTER INSERT ON account_sanctions
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
CREATE TRIGGER trg_standing_sanction_upd AFTER UPDATE OF lifted_at, expires_at ON account_sanctions
WHEN OLD.lifted_at IS NOT NEW.lifted_at OR OLD.expires_at IS NOT NEW.expires_at
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
