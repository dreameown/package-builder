package main

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

func loadStore(path string) (Store, error) {
	dbPath := sqliteStorePath(path)
	db, err := openStoreDB(dbPath)
	if err != nil {
		return Store{}, err
	}
	defer db.Close()
	st, err := loadStoreFromDB(db)
	if err != nil {
		return Store{}, err
	}
	return ensureStoreMaps(st), nil
}

func saveStore(path string, st Store) error {
	db, err := openStoreDB(sqliteStorePath(path))
	if err != nil {
		return err
	}
	defer db.Close()
	return syncStoreToDB(db, ensureStoreMaps(st))
}

func sqliteStorePath(path string) string {
	path = strings.TrimSpace(path)
	ext := strings.ToLower(filepath.Ext(path))
	if ext == ".sqlite" || ext == ".sqlite3" {
		return path
	}
	if ext != "" {
		return strings.TrimSuffix(path, filepath.Ext(path)) + ".sqlite"
	}
	return path + ".sqlite"
}

func openStoreDB(path string) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	for _, stmt := range []string{
		`PRAGMA journal_mode=WAL`,
		`PRAGMA synchronous=NORMAL`,
		`PRAGMA busy_timeout=5000`,
		`CREATE TABLE IF NOT EXISTS assets (asset_id TEXT PRIMARY KEY, meta_json TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS segments (segment_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL DEFAULT '', meta_json TEXT NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS idx_segments_asset ON segments(asset_id)`,
		`CREATE TABLE IF NOT EXISTS embeddings (embedding_id TEXT PRIMARY KEY, segment_id TEXT NOT NULL, asset_id TEXT NOT NULL, collection TEXT NOT NULL, model_version TEXT NOT NULL DEFAULT '', score_hint REAL NOT NULL DEFAULT 0, vector_json TEXT NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS idx_embeddings_asset ON embeddings(asset_id)`,
		`CREATE INDEX IF NOT EXISTS idx_embeddings_collection ON embeddings(collection)`,
		`CREATE TABLE IF NOT EXISTS cluster_members (cluster_id TEXT PRIMARY KEY, members_json TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS deleted_assets (asset_id TEXT PRIMARY KEY, deleted_at_unix INTEGER NOT NULL)`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	return db, nil
}

func loadStoreFromDB(db *sql.DB) (Store, error) {
	st := ensureStoreMaps(Store{})
	assetRows, err := db.Query(`SELECT asset_id, meta_json FROM assets`)
	if err != nil {
		return Store{}, err
	}
	defer assetRows.Close()
	for assetRows.Next() {
		var id, raw string
		if err := assetRows.Scan(&id, &raw); err != nil {
			return Store{}, err
		}
		var meta map[string]any
		if err := json.Unmarshal([]byte(raw), &meta); err != nil {
			return Store{}, err
		}
		st.Assets[id] = meta
	}
	if err := assetRows.Err(); err != nil {
		return Store{}, err
	}

	segmentRows, err := db.Query(`SELECT segment_id, meta_json FROM segments`)
	if err != nil {
		return Store{}, err
	}
	defer segmentRows.Close()
	for segmentRows.Next() {
		var id, raw string
		if err := segmentRows.Scan(&id, &raw); err != nil {
			return Store{}, err
		}
		var meta map[string]any
		if err := json.Unmarshal([]byte(raw), &meta); err != nil {
			return Store{}, err
		}
		st.Segments[id] = meta
	}
	if err := segmentRows.Err(); err != nil {
		return Store{}, err
	}

	embeddingRows, err := db.Query(`SELECT embedding_id, segment_id, asset_id, collection, model_version, score_hint, vector_json FROM embeddings`)
	if err != nil {
		return Store{}, err
	}
	defer embeddingRows.Close()
	for embeddingRows.Next() {
		emb := Embedding{}
		var vectorJSON string
		if err := embeddingRows.Scan(&emb.EmbeddingID, &emb.SegmentID, &emb.AssetID, &emb.Collection, &emb.ModelVersion, &emb.ScoreHint, &vectorJSON); err != nil {
			return Store{}, err
		}
		if err := json.Unmarshal([]byte(vectorJSON), &emb.Vector); err != nil {
			return Store{}, err
		}
		st.Embeddings[emb.EmbeddingID] = emb
	}
	if err := embeddingRows.Err(); err != nil {
		return Store{}, err
	}

	clusterRows, err := db.Query(`SELECT cluster_id, members_json FROM cluster_members`)
	if err != nil {
		return Store{}, err
	}
	defer clusterRows.Close()
	for clusterRows.Next() {
		var id, raw string
		var members []string
		if err := clusterRows.Scan(&id, &raw); err != nil {
			return Store{}, err
		}
		if err := json.Unmarshal([]byte(raw), &members); err != nil {
			return Store{}, err
		}
		st.ClusterMembers[id] = members
	}
	if err := clusterRows.Err(); err != nil {
		return Store{}, err
	}

	deletedRows, err := db.Query(`SELECT asset_id, deleted_at_unix FROM deleted_assets`)
	if err != nil {
		return Store{}, err
	}
	defer deletedRows.Close()
	for deletedRows.Next() {
		var id string
		var ts int64
		if err := deletedRows.Scan(&id, &ts); err != nil {
			return Store{}, err
		}
		st.DeletedAssets[id] = ts
	}
	if err := deletedRows.Err(); err != nil {
		return Store{}, err
	}
	return st, nil
}

func syncStoreToDB(db *sql.DB, st Store) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := syncMapTable(tx, "assets", "asset_id", keysMapAny(st.Assets)); err != nil {
		return err
	}
	for id, meta := range st.Assets {
		raw, err := json.Marshal(meta)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO assets(asset_id, meta_json) VALUES(?, ?) ON CONFLICT(asset_id) DO UPDATE SET meta_json=excluded.meta_json WHERE meta_json<>excluded.meta_json`, id, string(raw)); err != nil {
			return err
		}
	}
	if err := syncMapTable(tx, "segments", "segment_id", keysMapAny(st.Segments)); err != nil {
		return err
	}
	for id, meta := range st.Segments {
		raw, err := json.Marshal(meta)
		if err != nil {
			return err
		}
		assetID := strings.TrimSpace(readString(meta, "asset_id"))
		if _, err := tx.Exec(`INSERT INTO segments(segment_id, asset_id, meta_json) VALUES(?, ?, ?) ON CONFLICT(segment_id) DO UPDATE SET asset_id=excluded.asset_id, meta_json=excluded.meta_json WHERE asset_id<>excluded.asset_id OR meta_json<>excluded.meta_json`, id, assetID, string(raw)); err != nil {
			return err
		}
	}
	if err := syncMapTable(tx, "embeddings", "embedding_id", keysEmbeddings(st.Embeddings)); err != nil {
		return err
	}
	for id, emb := range st.Embeddings {
		vector := emb.Vector
		if strings.EqualFold(cfgGlobal.StorageBackend, "qdrant") {
			vector = nil
		}
		raw, err := json.Marshal(vector)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO embeddings(embedding_id, segment_id, asset_id, collection, model_version, score_hint, vector_json) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(embedding_id) DO UPDATE SET segment_id=excluded.segment_id, asset_id=excluded.asset_id, collection=excluded.collection, model_version=excluded.model_version, score_hint=excluded.score_hint, vector_json=excluded.vector_json WHERE segment_id<>excluded.segment_id OR asset_id<>excluded.asset_id OR collection<>excluded.collection OR model_version<>excluded.model_version OR score_hint<>excluded.score_hint OR vector_json<>excluded.vector_json`, id, emb.SegmentID, emb.AssetID, emb.Collection, emb.ModelVersion, emb.ScoreHint, string(raw)); err != nil {
			return err
		}
	}
	if err := syncMapTable(tx, "cluster_members", "cluster_id", keysStringSlices(st.ClusterMembers)); err != nil {
		return err
	}
	for id, members := range st.ClusterMembers {
		raw, err := json.Marshal(members)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO cluster_members(cluster_id, members_json) VALUES(?, ?) ON CONFLICT(cluster_id) DO UPDATE SET members_json=excluded.members_json WHERE members_json<>excluded.members_json`, id, string(raw)); err != nil {
			return err
		}
	}
	if err := syncMapTable(tx, "deleted_assets", "asset_id", keysDeleted(st.DeletedAssets)); err != nil {
		return err
	}
	for id, ts := range st.DeletedAssets {
		if _, err := tx.Exec(`INSERT INTO deleted_assets(asset_id, deleted_at_unix) VALUES(?, ?) ON CONFLICT(asset_id) DO UPDATE SET deleted_at_unix=excluded.deleted_at_unix WHERE deleted_at_unix<>excluded.deleted_at_unix`, id, ts); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func syncMapTable(tx *sql.Tx, table, keyColumn string, keep map[string]struct{}) error {
	rows, err := tx.Query(`SELECT ` + keyColumn + ` FROM ` + table)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		if _, ok := keep[id]; !ok {
			if _, err := tx.Exec(`DELETE FROM `+table+` WHERE `+keyColumn+`=?`, id); err != nil {
				return err
			}
		}
	}
	return rows.Err()
}

func keysMapAny(in map[string]map[string]any) map[string]struct{} {
	out := make(map[string]struct{}, len(in))
	for k := range in {
		out[k] = struct{}{}
	}
	return out
}

func keysEmbeddings(in map[string]Embedding) map[string]struct{} {
	out := make(map[string]struct{}, len(in))
	for k := range in {
		out[k] = struct{}{}
	}
	return out
}

func keysStringSlices(in map[string][]string) map[string]struct{} {
	out := make(map[string]struct{}, len(in))
	for k := range in {
		out[k] = struct{}{}
	}
	return out
}

func keysDeleted(in map[string]int64) map[string]struct{} {
	out := make(map[string]struct{}, len(in))
	for k := range in {
		out[k] = struct{}{}
	}
	return out
}
