-- UniAuth migration 0013 — drop ix_audit_action (docs/09-performance.md P1-3, docs/11 S12).
-- EXPLAIN shows no query uses it (queryAudit filters `action LIKE 'prefix%'` and is served by ix_audit_at); every audit INSERT
-- paid one more index write for it. Reversible: CREATE INDEX ix_audit_action ON audit_events (action, at);
DROP INDEX IF EXISTS ix_audit_action;
