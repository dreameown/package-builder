CREATE TABLE IF NOT EXISTS user_memories (
  memory_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  conversation_id TEXT NOT NULL DEFAULT '',
  memory_type TEXT NOT NULL DEFAULT '',
  importance REAL NOT NULL DEFAULT 0,
  body TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  labels_json TEXT NOT NULL DEFAULT '{}',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_user_memories_owner_type ON user_memories(owner_user_id, memory_type, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_memories_visibility ON user_memories(visibility, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id TEXT NOT NULL,
  vector_kind TEXT NOT NULL DEFAULT 'body',
  embedding_model TEXT NOT NULL DEFAULT '',
  dim INTEGER NOT NULL DEFAULT 0,
  vector_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(memory_id, vector_kind),
  FOREIGN KEY(memory_id) REFERENCES user_memories(memory_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_memory_vectors_kind_dim ON memory_vectors(vector_kind, dim);
