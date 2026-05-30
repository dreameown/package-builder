PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  ext TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  topics_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  visibility INTEGER NOT NULL DEFAULT 1,
  status INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_artifacts_owner_kind ON artifacts(owner_user_id, kind, status);
CREATE INDEX idx_artifacts_path ON artifacts(path);

CREATE TABLE episodes (
  episode_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  source_type TEXT NOT NULL DEFAULT '',
  episode_kind TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  token_budget_hint INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE
);
CREATE INDEX idx_episodes_artifact ON episodes(artifact_id, created_at DESC);

CREATE TABLE facts (
  fact_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  subject TEXT NOT NULL DEFAULT '',
  predicate TEXT NOT NULL DEFAULT '',
  object TEXT NOT NULL DEFAULT '',
  fact_text TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0,
  valid_from INTEGER NOT NULL DEFAULT 0,
  valid_to INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE
);
CREATE INDEX idx_facts_artifact ON facts(artifact_id, created_at DESC);
CREATE INDEX idx_facts_subject ON facts(subject);

CREATE TABLE index_links (
  artifact_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  index_kind TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  status INTEGER NOT NULL DEFAULT 1,
  collections_json TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(artifact_id, module_id, index_kind),
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE
);
CREATE INDEX idx_index_links_artifact ON index_links(artifact_id, updated_at DESC);

CREATE TABLE topics (
  topic TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  artifact_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(topic, owner_user_id, visibility)
);

CREATE TABLE processing_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  op TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE tombstones (
  artifact_id TEXT PRIMARY KEY,
  path TEXT NOT NULL DEFAULT '',
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER NOT NULL DEFAULT (unixepoch()),
  hard_deleted_at INTEGER NOT NULL DEFAULT 0
);
