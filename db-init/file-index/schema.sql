PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE file_index_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  scope INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  mtime_unix INTEGER NOT NULL DEFAULT 0,
  indexed_at_unix INTEGER NOT NULL,
  UNIQUE(pool_id, rel_path)
);
CREATE INDEX idx_file_index_scope ON file_index_entries(scope);
