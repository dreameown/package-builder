PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE animal_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE animal_profiles (
  animal_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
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

CREATE TABLE animal_members (
  segment_id TEXT PRIMARY KEY,
  animal_id TEXT NOT NULL,
  file_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  avatar_path TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0,
  bbox_json TEXT NOT NULL DEFAULT '{}',
  attributes_json TEXT NOT NULL DEFAULT '{}',
  seen_at TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(animal_id) REFERENCES animal_profiles(animal_id) ON DELETE CASCADE
);
CREATE INDEX idx_animal_members_animal_seen ON animal_members(animal_id, seen_at DESC);
CREATE INDEX idx_animal_members_file_id ON animal_members(file_id);
CREATE INDEX idx_animal_members_path ON animal_members(path);
