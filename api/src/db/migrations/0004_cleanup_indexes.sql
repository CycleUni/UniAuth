-- The daily cleanup (services/invites.ts `cleanup`) deletes by age: auth_sessions.expires_at, one_time_tokens.expires_at,
-- mail_sent.sent_at. None had an index, so each delete scanned the whole table. Plain CREATE INDEX (a short lock): these tables are
-- small at launch; on a large table run the same statements by hand with CONCURRENTLY first (IF NOT EXISTS makes this a no-op then).
CREATE INDEX IF NOT EXISTS ix_auth_sessions_expires ON auth_sessions (expires_at);
CREATE INDEX IF NOT EXISTS ix_ott_expires ON one_time_tokens (expires_at);
CREATE INDEX IF NOT EXISTS ix_mail_sent_at ON mail_sent (sent_at);
