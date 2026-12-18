-- event_outbox: a drain claims rows with a lease (FOR UPDATE SKIP LOCKED in one UPDATE ... RETURNING) so the OutboxRetry alarm and
-- the daily cron never send the same row at the same time. Nullable and unused by the previous Worker: expand/contract safe.
ALTER TABLE event_outbox ADD COLUMN claimed_until BIGINT;
