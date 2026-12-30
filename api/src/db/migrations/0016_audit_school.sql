-- The school an action was done in, for the log its administrators read (docs/07-admin-roles.md). One table a file (see 0011).
SET LOCAL lock_timeout = '5s';
ALTER TABLE audit_events ADD COLUMN school_id text;
-- Partial: sign-ins and the rest of the account's own events have no school.
CREATE INDEX ix_audit_school ON audit_events (school_id, at) WHERE school_id IS NOT NULL;
