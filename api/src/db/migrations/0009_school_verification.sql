-- UniAuth migration 0009 — school verification (docs/06-school-verification.md): the declared school, the campus e-mail / student-ID
-- verification result and the student-ID requests move here from UniBooks. Time = epoch milliseconds.

-- A new one-time-token purpose. SQLite cannot alter a CHECK, and the column swap of 0008 does not work here (ix_ott_user_purpose indexes
-- `purpose`, so DROP COLUMN is refused), so the table is rebuilt. Nothing references one_time_tokens, so the rebuild cascades nowhere.
CREATE TABLE one_time_tokens_new (
  id          TEXT PRIMARY KEY NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users (id),
  purpose     TEXT NOT NULL CHECK (purpose IN ('verify_email', 'reset_password', 'email_change', 'activate_invite', 'school_email')),
  token_hash  TEXT NOT NULL UNIQUE,
  payload     TEXT,
  expires_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at  INTEGER NOT NULL
);
INSERT INTO one_time_tokens_new SELECT id, user_id, purpose, token_hash, payload, expires_at, consumed_at, created_at FROM one_time_tokens;
DROP TABLE one_time_tokens;
ALTER TABLE one_time_tokens_new RENAME TO one_time_tokens;
CREATE INDEX ix_ott_user_purpose ON one_time_tokens (user_id, purpose);

-- The person was asked (or skipped) "which school are you at".
ALTER TABLE users ADD COLUMN school_prompted_at INTEGER;

CREATE TABLE user_schools (
  user_id     TEXT NOT NULL REFERENCES users (id),
  region_code TEXT NOT NULL REFERENCES regions (code),
  school_id   TEXT NOT NULL REFERENCES schools (id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, region_code)
);

CREATE TABLE school_verifications (
  id                  TEXT PRIMARY KEY NOT NULL,
  user_id             TEXT NOT NULL REFERENCES users (id),
  region_code         TEXT NOT NULL REFERENCES regions (code),
  school_id           TEXT NOT NULL REFERENCES schools (id),
  -- Lower-case; unique across ALL rows, active or not (a row that was unbound still owns its address). NULL for student-ID / staff.
  edu_email           TEXT UNIQUE CHECK (edu_email IS NULL OR edu_email = lower(edu_email)),
  method              TEXT NOT NULL CHECK (method IN ('email', 'google', 'staff', 'student_id')),
  student_number      TEXT,
  is_manual           INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0, 1)),
  verified_at         INTEGER NOT NULL,
  last_reverified_at  INTEGER,
  expires_at          INTEGER,
  expiry_reminded_for INTEGER,
  is_active           INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  revoked_at          INTEGER,
  revoked_by          TEXT,
  revoked_reason      TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  UNIQUE (user_id, region_code)
);
CREATE INDEX ix_school_verifications_school ON school_verifications (school_id);
CREATE INDEX ix_school_verifications_expiry ON school_verifications (expires_at) WHERE is_active = 1;

CREATE TABLE student_id_requests (
  id             TEXT PRIMARY KEY NOT NULL,
  user_id        TEXT NOT NULL REFERENCES users (id),
  region_code    TEXT NOT NULL REFERENCES regions (code),
  school_id      TEXT NOT NULL REFERENCES schools (id),
  student_number TEXT NOT NULL,
  -- R2 key of the photo while the request is pending; cleared (and the object deleted) as soon as it is decided or cancelled.
  image_key      TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reject_reason  TEXT NOT NULL DEFAULT '',
  reviewed_by    TEXT,
  reviewed_at    INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX ix_student_id_requests_queue ON student_id_requests (region_code, status, created_at);
CREATE INDEX ix_student_id_requests_user ON student_id_requests (user_id);
CREATE UNIQUE INDEX ux_student_id_one_pending ON student_id_requests (user_id, region_code) WHERE status = 'pending';
CREATE UNIQUE INDEX ux_student_id_one_approved ON student_id_requests (school_id, student_number) WHERE status = 'approved';
