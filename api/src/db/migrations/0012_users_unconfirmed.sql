SET LOCAL lock_timeout = '5s';
-- Self-registrations nobody confirmed: the daily cleanup read every account to find them.
CREATE INDEX ix_users_unconfirmed ON users (created_at)
  WHERE activated_at IS NULL AND invite_expires_at IS NULL AND email_verified_at IS NULL AND deleted_at IS NULL;
