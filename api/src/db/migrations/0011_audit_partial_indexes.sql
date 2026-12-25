-- Indexes only (0011, 0012), one table a file: a file is one transaction, and one that locked both tables could deadlock with a
-- sign-in, which writes them the other way round. One that has to wait too long fails and is run again.
SET LOCAL lock_timeout = '5s';
-- 1. Most audit rows (sign-ins, codes) have no target, yet each wrote an entry to the target index. Every reader asks for one target.
-- 2. Failed sign-ins are kept 30 days, everything else 365: without its own index the cleanup walks eleven months of rows a day.
DROP INDEX IF EXISTS ix_audit_target;
CREATE INDEX ix_audit_target ON audit_events (target_id, at) WHERE target_id IS NOT NULL;
CREATE INDEX ix_audit_login_failed ON audit_events (at) WHERE action = 'auth.login_failed';
