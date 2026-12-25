-- Smaller indexes, and two for the daily cleanup.
-- 1. Most audit rows (sign-ins, codes) have no target, yet each wrote an entry to the target index. Every reader asks for one target.
-- 2. Failed sign-ins are kept 30 days, everything else 365: without its own index the cleanup walks eleven months of rows a day.
-- 3. Self-registrations nobody confirmed: the cleanup read every account to find them.
DROP INDEX IF EXISTS ix_audit_target;
CREATE INDEX ix_audit_target ON audit_events (target_id, at) WHERE target_id IS NOT NULL;
CREATE INDEX ix_audit_login_failed ON audit_events (at) WHERE action = 'auth.login_failed';
CREATE INDEX ix_users_unconfirmed ON users (created_at)
  WHERE activated_at IS NULL AND invite_expires_at IS NULL AND email_verified_at IS NULL AND deleted_at IS NULL;
