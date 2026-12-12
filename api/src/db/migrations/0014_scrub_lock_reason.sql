-- UniAuth migration 0014 — scrub users.lock_reason (privacy fix: staff-typed internal notes were copied into it).
-- Until now createSanction wrote the first 200 characters of the INTERNAL note into users.lock_reason, and GET /admin/users/:id returned
-- that column to every staff member with users.read. From now on the column holds only the sanction's reason code (an enumerated value).
-- Rule (UPDATE only, no table rebuild, so the 15 trg_standing_* triggers stay): a non-NULL lock_reason becomes
--   * the reason_code of the newest in-force sanction (lifted_at IS NULL) when the account is not deleted and has one;
--   * NULL otherwise (no sanction in force, or a deleted account): any text there is a leftover copy of a note.
-- The 0012 backfill already keeps the original text in account_sanctions.internal_note, so nothing is lost. Only rows whose value
-- changes are touched, and trg_standing_users watches is_active / deleted_at / ... (not lock_reason), so standing_version does not move.
UPDATE users
SET lock_reason = (
  SELECT s.reason_code FROM account_sanctions s
  WHERE s.user_id = users.id AND s.lifted_at IS NULL AND users.deleted_at IS NULL
  ORDER BY s.created_at DESC, s.id DESC LIMIT 1
)
WHERE lock_reason IS NOT NULL
  AND lock_reason IS NOT (
    SELECT s.reason_code FROM account_sanctions s
    WHERE s.user_id = users.id AND s.lifted_at IS NULL AND users.deleted_at IS NULL
    ORDER BY s.created_at DESC, s.id DESC LIMIT 1
  );
