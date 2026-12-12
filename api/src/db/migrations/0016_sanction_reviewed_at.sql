-- UniAuth migration 0016 — periodic review of permanent bans (docs/08 C5; decided by Claude on 2026-12-12, the user may override).
-- A ban without an end date is reviewed by staff at least every two years. The review is recorded here (and in an `admin.sanction_reviewed`
-- audit row, which is deleted after 365 days, so the audit trail alone cannot answer "when was it last reviewed"). NULL = never reviewed:
-- the due date then counts from starts_at.
-- ADD COLUMN only (no table rebuild, so the triggers of 0012 stay). The column is not in the standing snapshot and the trigger
-- trg_standing_sanction_upd watches lifted_at and expires_at only, so a review does not raise standing_version.
ALTER TABLE account_sanctions ADD COLUMN reviewed_at INTEGER;
