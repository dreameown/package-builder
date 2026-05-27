package main

import (
	"context"
	"database/sql"
	"strings"
)

func initSchema(db *sql.DB) error {
	_, err := db.Exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS artifacts (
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

CREATE INDEX IF NOT EXISTS idx_artifacts_owner_kind ON artifacts(owner_user_id, kind, status);
CREATE INDEX IF NOT EXISTS idx_artifacts_path ON artifacts(path);

CREATE TABLE IF NOT EXISTS episodes (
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

CREATE INDEX IF NOT EXISTS idx_episodes_artifact ON episodes(artifact_id, created_at DESC);

CREATE TABLE IF NOT EXISTS facts (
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

CREATE INDEX IF NOT EXISTS idx_facts_artifact ON facts(artifact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_facts_subject ON facts(subject);

CREATE TABLE IF NOT EXISTS index_links (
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

CREATE INDEX IF NOT EXISTS idx_index_links_artifact ON index_links(artifact_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS topics (
  topic TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
	  visibility INTEGER NOT NULL DEFAULT 1,
  artifact_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(topic, owner_user_id, visibility)
);

CREATE TABLE IF NOT EXISTS processing_decisions (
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

CREATE TABLE IF NOT EXISTS tombstones (
  artifact_id TEXT PRIMARY KEY,
  path TEXT NOT NULL DEFAULT '',
  owner_user_id TEXT NOT NULL DEFAULT '',
	  visibility INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER NOT NULL DEFAULT (unixepoch()),
  hard_deleted_at INTEGER NOT NULL DEFAULT 0
);
`)
	if err != nil {
		return err
	}
	return migrateMemorySchema(db)
}

func migrateMemorySchema(db *sql.DB) error {
	cols := map[string][]string{
		"episodes":             {"owner_user_id TEXT NOT NULL DEFAULT ''", "visibility INTEGER NOT NULL DEFAULT 1"},
		"facts":                {"owner_user_id TEXT NOT NULL DEFAULT ''", "visibility INTEGER NOT NULL DEFAULT 1"},
		"index_links":          {"owner_user_id TEXT NOT NULL DEFAULT ''", "visibility INTEGER NOT NULL DEFAULT 1"},
		"topics":               {"visibility INTEGER NOT NULL DEFAULT 1"},
		"processing_decisions": {"owner_user_id TEXT NOT NULL DEFAULT ''", "visibility INTEGER NOT NULL DEFAULT 1"},
		"tombstones":           {"visibility INTEGER NOT NULL DEFAULT 1"},
	}
	for table, defs := range cols {
		existing, err := tableColumns(db, table)
		if err != nil {
			return err
		}
		for _, def := range defs {
			name := strings.Fields(def)[0]
			if existing[name] {
				continue
			}
			if _, err := db.Exec(`ALTER TABLE ` + table + ` ADD COLUMN ` + def); err != nil {
				return err
			}
		}
	}
	return migrateTopicsCompositeKey(db)
}

func tableColumns(db *sql.DB, table string) (map[string]bool, error) {
	rows, err := db.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var dflt any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			return nil, err
		}
		out[name] = true
	}
	return out, rows.Err()
}

func migrateTopicsCompositeKey(db *sql.DB) error {
	rows, err := db.Query(`PRAGMA table_info(topics)`)
	if err != nil {
		return err
	}
	pk := map[string]int{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var dflt any
		var pkOrder int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pkOrder); err != nil {
			rows.Close()
			return err
		}
		if pkOrder > 0 {
			pk[name] = pkOrder
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if pk["topic"] > 0 && pk["owner_user_id"] > 0 && pk["visibility"] > 0 {
		return nil
	}
	_, err = db.Exec(`
ALTER TABLE topics RENAME TO topics_legacy_single_key;
CREATE TABLE topics (
  topic TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  visibility INTEGER NOT NULL DEFAULT 1,
  artifact_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(topic, owner_user_id, visibility)
);
INSERT OR IGNORE INTO topics(topic,owner_user_id,visibility,artifact_count,updated_at)
	SELECT topic, owner_user_id,
	  CASE visibility WHEN 'public' THEN 2 WHEN 2 THEN 2 ELSE 1 END,
	  artifact_count, updated_at
FROM topics_legacy_single_key;
DROP TABLE topics_legacy_single_key;
`)
	return err
}

func countRows(ctx context.Context, db *sql.DB, table string) int {
	var n int
	_ = db.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+table).Scan(&n)
	return n
}
