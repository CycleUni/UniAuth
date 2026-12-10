-- Every published version of each document, so the history is kept (platform_settings 'terms.<doc>' holds the current one).
CREATE TABLE terms_versions (
  document     TEXT NOT NULL CHECK (document IN ('cycleuni', 'unibooks', 'unicou')),
  version      TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 32),
  note         TEXT CHECK (note IS NULL OR length(note) <= 500),
  published_by TEXT,
  published_at INTEGER NOT NULL,
  PRIMARY KEY (document, version)
);

INSERT INTO terms_versions (document, version, note, published_by, published_at)
  SELECT substr(key, 7), value, NULL, NULL, 0 FROM platform_settings WHERE key IN ('terms.cycleuni', 'terms.unibooks', 'terms.unicou');
