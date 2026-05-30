PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE file_states (
  file_id TEXT PRIMARY KEY,
  path TEXT,
  ext TEXT,
  mime TEXT,
  last_event_at_unix INTEGER NOT NULL DEFAULT 0,
  updated_at_unix INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL
);
CREATE INDEX idx_file_states_path ON file_states(path);
CREATE INDEX idx_file_states_updated ON file_states(updated_at_unix DESC);
