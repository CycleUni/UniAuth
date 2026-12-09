-- UniAuth migration 0004 — account merges (docs/02-rpc-api.md §5): the products move their own data first and say so (ackMerge);
-- only then does UniAuth fold the two accounts into one. First version: at most one product may know either account.
CREATE TABLE merge_requests (
  id           TEXT PRIMARY KEY NOT NULL,
  from_user_id TEXT NOT NULL REFERENCES users (id),
  to_user_id   TEXT NOT NULL REFERENCES users (id),
  status       TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  products     TEXT NOT NULL DEFAULT '[]',
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX ix_merge_from ON merge_requests (from_user_id, status);
CREATE INDEX ix_merge_to ON merge_requests (to_user_id, status);
