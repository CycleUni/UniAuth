-- Events a product's queue refused when they were published; the cron sends them again (same eventId, so consumers de-duplicate).
CREATE TABLE event_outbox (
  id         TEXT NOT NULL,
  product    TEXT NOT NULL CHECK (product IN ('unibooks', 'unicou')),
  payload    TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, product)
);
