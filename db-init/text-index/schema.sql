PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE files (
  file_id TEXT PRIMARY KEY,
  path TEXT UNIQUE,
  name TEXT,
  owner_user_id TEXT NOT NULL DEFAULT '',
  is_public INTEGER NOT NULL DEFAULT 0,
  acl_epoch INTEGER NOT NULL DEFAULT 0,
  event_generation INTEGER NOT NULL DEFAULT 0,
  cover_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE file_visibility_tokens (
  file_id TEXT NOT NULL,
  token TEXT NOT NULL,
  PRIMARY KEY(file_id, token),
  FOREIGN KEY(file_id) REFERENCES files(file_id) ON DELETE CASCADE
);
CREATE INDEX idx_file_visibility_tokens_token ON file_visibility_tokens(token);

CREATE TABLE file_texts (
  file_id TEXT PRIMARY KEY,
  path TEXT UNIQUE,
  content_text TEXT,
  image_refs_json TEXT,
  ops_meta_json TEXT,
  exact_fields_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY(file_id) REFERENCES files(file_id) ON DELETE CASCADE
);

CREATE TABLE file_text_segments (
  file_id TEXT NOT NULL,
  source TEXT NOT NULL,
  content_text TEXT,
  status INTEGER NOT NULL DEFAULT 3,
  error TEXT,
  metadata_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(file_id, source),
  FOREIGN KEY(file_id) REFERENCES files(file_id) ON DELETE CASCADE
);

CREATE VIRTUAL TABLE file_texts_fts USING fts5(
  file_id UNINDEXED,
  path UNINDEXED,
  name,
  content_text
);
