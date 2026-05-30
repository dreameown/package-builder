PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE face_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE face_profiles (
  face_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL,
  primary_avatar TEXT NOT NULL DEFAULT '',
  avatars_json TEXT NOT NULL DEFAULT '[]',
  embedding_json TEXT NOT NULL DEFAULT '[]',
  embedding_count INTEGER NOT NULL DEFAULT 0,
  observation_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  last_asset_id TEXT NOT NULL DEFAULT '',
  last_path TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_face_profiles_owner ON face_profiles(owner_user_id);

CREATE TABLE face_members (
  segment_id TEXT PRIMARY KEY,
  face_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  file_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  avatar_path TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0,
  bbox_json TEXT NOT NULL DEFAULT '{}',
  embedding_json TEXT NOT NULL DEFAULT '[]',
  seen_at TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(face_id) REFERENCES face_profiles(face_id) ON DELETE CASCADE
);
CREATE INDEX idx_face_members_owner ON face_members(owner_user_id);
CREATE INDEX idx_face_members_face_seen ON face_members(face_id, seen_at DESC);
CREATE INDEX idx_face_members_file_id ON face_members(file_id);
CREATE INDEX idx_face_members_path ON face_members(path);

CREATE TABLE face_hidden_refs (
  owner_user_id TEXT NOT NULL DEFAULT '',
  ref TEXT NOT NULL,
  hidden_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(owner_user_id, ref)
);

CREATE TABLE face_manual_excluded (
  segment_id TEXT PRIMARY KEY
);

CREATE TABLE face_rename_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  face_id TEXT NOT NULL,
  entry TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
