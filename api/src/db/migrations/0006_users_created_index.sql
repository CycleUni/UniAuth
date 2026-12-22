-- The console's user list (services/admin.ts `searchUsers`) reads accounts newest first, page by page: ORDER BY created_at DESC, id DESC
-- from a cursor. Without this index every page sorted the whole table; the index is read backwards for the descending order. Additive:
-- the previous Worker keeps working. Plain CREATE INDEX (a short lock on writes); on a large table run the same statement by hand with
-- CONCURRENTLY first (IF NOT EXISTS makes this a no-op then).
CREATE INDEX IF NOT EXISTS ix_users_created ON users (created_at, id);
