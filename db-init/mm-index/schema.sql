PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE assets (
  asset_id TEXT PRIMARY KEY,
  meta_json TEXT NOT NULL
);

CREATE TABLE segments (
  segment_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL
);
CREATE INDEX idx_segments_asset ON segments(asset_id);

CREATE TABLE embeddings (
  embedding_id TEXT PRIMARY KEY,
  segment_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  model_version TEXT NOT NULL DEFAULT '',
  score_hint REAL NOT NULL DEFAULT 0,
  vector_json TEXT NOT NULL
);
CREATE INDEX idx_embeddings_asset ON embeddings(asset_id);
CREATE INDEX idx_embeddings_collection ON embeddings(collection);

CREATE TABLE cluster_members (
  cluster_id TEXT PRIMARY KEY,
  members_json TEXT NOT NULL
);

CREATE TABLE deleted_assets (
  asset_id TEXT PRIMARY KEY,
  deleted_at_unix INTEGER NOT NULL
);
