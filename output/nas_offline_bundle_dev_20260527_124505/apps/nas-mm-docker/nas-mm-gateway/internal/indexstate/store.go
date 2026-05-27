package indexstate

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"nas-mm-gateway/internal/events"

	_ "modernc.org/sqlite"
)

type FileState struct {
	FileID                  string                 `json:"file_id"`
	Path                    string                 `json:"path"`
	Ext                     string                 `json:"ext,omitempty"`
	MIME                    string                 `json:"mime,omitempty"`
	LastEvent               events.IngestEvent     `json:"last_event"`
	LastEventAtUnix         int64                  `json:"last_event_at_unix"`
	RunIDs                  []string               `json:"run_ids,omitempty"`
	NodeStates              map[string]NodeState   `json:"node_states,omitempty"`
	UpdatedAtUnix           int64                  `json:"updated_at_unix"`
	Attributes              map[string]interface{} `json:"attributes,omitempty"`
	RecentEventKeys         map[string]int64       `json:"recent_event_keys,omitempty"`
	RecentEventFingerprints map[string]int64       `json:"recent_event_fingerprints,omitempty"`
}

type NodeState struct {
	NodeID         string                 `json:"node_id"`
	Status         string                 `json:"status"`
	Attempts       int                    `json:"attempts"`
	Error          string                 `json:"error,omitempty"`
	SkipReason     string                 `json:"skip_reason,omitempty"`
	StartedAtUnix  int64                  `json:"started_at_unix,omitempty"`
	FinishedAtUnix int64                  `json:"finished_at_unix,omitempty"`
	Output         map[string]interface{} `json:"output,omitempty"`
	UpdatedAtUnix  int64                  `json:"updated_at_unix"`
}

type Store struct {
	mu       sync.RWMutex
	path     string
	db       *sql.DB
	files    map[string]*FileState
	pathToID map[string]string
}

func Open(path string) (*Store, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("indexstate path is empty")
	}
	dbPath := sqliteStatePath(path)
	db, err := openSQLite(dbPath)
	if err != nil {
		return nil, err
	}
	s := &Store{
		path:     dbPath,
		db:       db,
		files:    map[string]*FileState{},
		pathToID: map[string]string{},
	}
	if err := s.load(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) UpsertEvent(ev events.IngestEvent) error {
	_, _, err := s.AcceptAndUpsertEvent(ev)
	return err
}

func (s *Store) AcceptAndUpsertEvent(ev events.IngestEvent) (bool, string, error) {
	fileID := events.NormalizeFileID(ev.FileID, ev.Path)
	if fileID == "" {
		return false, "empty_file_id", errors.New("empty file_id")
	}
	now := time.Now().Unix()
	eventKey := buildEventKey(ev)
	s.mu.Lock()
	defer s.mu.Unlock()
	fs := s.files[fileID]
	if fs == nil {
		fs = &FileState{
			FileID:                  fileID,
			NodeStates:              map[string]NodeState{},
			Attributes:              map[string]interface{}{},
			RecentEventKeys:         map[string]int64{},
			RecentEventFingerprints: map[string]int64{},
		}
		s.files[fileID] = fs
	}
	oldPath := fs.Path
	if fs.RecentEventKeys == nil {
		fs.RecentEventKeys = map[string]int64{}
	}
	if fs.RecentEventFingerprints == nil {
		fs.RecentEventFingerprints = map[string]int64{}
	}
	pruneRecentEventKeys(fs, now)
	pruneRecentEventFingerprints(fs, now)
	if _, ok := fs.RecentEventKeys[eventKey]; ok {
		return false, "duplicate_event", nil
	}
	eventFingerprint := buildEventFingerprint(ev)
	if ts, ok := fs.RecentEventFingerprints[eventFingerprint]; ok {
		if ts > 0 && now-ts <= eventFingerprintCooldownSec {
			return false, "cooldown_duplicate_event", nil
		}
	}
	if fs.LastEventAtUnix > 0 && ev.TS > 0 && ev.TS < fs.LastEventAtUnix {
		return false, "out_of_order_event", nil
	}
	fs.FileID = fileID
	fs.Path = strings.TrimSpace(ev.Path)
	fs.Ext = strings.TrimSpace(ev.Ext)
	fs.MIME = strings.TrimSpace(ev.MIME)
	fs.LastEvent = ev
	fs.LastEvent.FileID = fileID
	fs.LastEventAtUnix = ev.TS
	if fs.LastEventAtUnix <= 0 {
		fs.LastEventAtUnix = now
	}
	fs.RecentEventKeys[eventKey] = now
	fs.RecentEventFingerprints[eventFingerprint] = now
	fs.UpdatedAtUnix = now
	if oldPath != "" && oldPath != fs.Path {
		delete(s.pathToID, oldPath)
	}
	if fs.Path != "" {
		s.pathToID[fs.Path] = fileID
	}
	return true, "accepted", s.persistFileLocked(fs)
}

func (s *Store) AddRunID(fileID, runID string) error {
	fileID = strings.TrimSpace(fileID)
	runID = strings.TrimSpace(runID)
	if fileID == "" || runID == "" {
		return nil
	}
	now := time.Now().Unix()
	s.mu.Lock()
	defer s.mu.Unlock()
	fs := s.files[fileID]
	if fs == nil {
		fs = &FileState{
			FileID:                  fileID,
			NodeStates:              map[string]NodeState{},
			Attributes:              map[string]interface{}{},
			RecentEventKeys:         map[string]int64{},
			RecentEventFingerprints: map[string]int64{},
		}
		s.files[fileID] = fs
	}
	for _, v := range fs.RunIDs {
		if v == runID {
			fs.UpdatedAtUnix = now
			return s.persistFileLocked(fs)
		}
	}
	fs.RunIDs = append(fs.RunIDs, runID)
	if len(fs.RunIDs) > 50 {
		fs.RunIDs = fs.RunIDs[len(fs.RunIDs)-50:]
	}
	fs.UpdatedAtUnix = now
	return s.persistFileLocked(fs)
}

// EnsurePathHint sets FileState.Path when it was never filled by ingest (e.g. legacy syncer shells).
func (s *Store) EnsurePathHint(fileID, p string) error {
	fileID = strings.TrimSpace(fileID)
	p = strings.TrimSpace(p)
	if fileID == "" || p == "" {
		return nil
	}
	now := time.Now().Unix()
	s.mu.Lock()
	defer s.mu.Unlock()
	fs := s.files[fileID]
	if fs == nil || strings.TrimSpace(fs.Path) != "" {
		return nil
	}
	fs.Path = p
	s.pathToID[p] = fileID
	fs.UpdatedAtUnix = now
	return s.persistFileLocked(fs)
}

func (s *Store) UpsertNodeState(fileID string, st NodeState) error {
	fileID = strings.TrimSpace(fileID)
	if fileID == "" {
		return nil
	}
	now := time.Now().Unix()
	s.mu.Lock()
	defer s.mu.Unlock()
	fs := s.files[fileID]
	if fs == nil {
		fs = &FileState{
			FileID:                  fileID,
			NodeStates:              map[string]NodeState{},
			Attributes:              map[string]interface{}{},
			RecentEventKeys:         map[string]int64{},
			RecentEventFingerprints: map[string]int64{},
		}
		s.files[fileID] = fs
	}
	if fs.NodeStates == nil {
		fs.NodeStates = map[string]NodeState{}
	}
	st.NodeID = strings.TrimSpace(st.NodeID)
	st.UpdatedAtUnix = now
	fs.NodeStates[st.NodeID] = st
	fs.UpdatedAtUnix = now
	return s.persistFileLocked(fs)
}

func (s *Store) Get(fileID string) (*FileState, bool) {
	fileID = strings.TrimSpace(fileID)
	s.mu.RLock()
	defer s.mu.RUnlock()
	v, ok := s.files[fileID]
	if !ok || v == nil {
		return nil, false
	}
	cp := *v
	return &cp, true
}

func (s *Store) GetByPath(path string) (*FileState, bool) {
	path = strings.TrimSpace(path)
	s.mu.RLock()
	id := s.pathToID[path]
	s.mu.RUnlock()
	if id == "" {
		return nil, false
	}
	return s.Get(id)
}

// FindUniquePathSuffix finds a file whose indexed path ends with the given suffix
// (e.g. stored "/tank/u1/documents/a.pdf" for query "documents/a.pdf").
// Returns false if zero or multiple matches.
func (s *Store) FindUniquePathSuffix(suffix string) (*FileState, bool) {
	suffix = strings.TrimSpace(suffix)
	suffix = strings.Trim(suffix, "/")
	if suffix == "" {
		return nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var hitID string
	n := 0
	for p, id := range s.pathToID {
		p = strings.TrimSpace(p)
		if p == "" || id == "" {
			continue
		}
		if p == suffix || strings.HasSuffix(p, "/"+suffix) {
			n++
			hitID = id
		}
	}
	if n != 1 || hitID == "" {
		return nil, false
	}
	fs := s.files[hitID]
	if fs == nil {
		return nil, false
	}
	cp := *fs
	return &cp, true
}

func (s *Store) List(limit int) []*FileState {
	if limit <= 0 {
		limit = 200
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*FileState, 0, len(s.files))
	for _, v := range s.files {
		cp := *v
		out = append(out, &cp)
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func (s *Store) load() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	rows, err := s.db.Query(`
		SELECT state_json
		FROM file_states
		ORDER BY updated_at_unix DESC
	`)
	if err != nil {
		return err
	}
	defer rows.Close()
	files := map[string]*FileState{}
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return err
		}
		var fs FileState
		if err := json.Unmarshal([]byte(raw), &fs); err != nil {
			return err
		}
		if strings.TrimSpace(fs.FileID) == "" {
			continue
		}
		if fs.RecentEventKeys == nil {
			fs.RecentEventKeys = map[string]int64{}
		}
		if fs.RecentEventFingerprints == nil {
			fs.RecentEventFingerprints = map[string]int64{}
		}
		cp := fs
		files[fs.FileID] = &cp
	}
	if err := rows.Err(); err != nil {
		return err
	}
	s.files = files
	s.rebuildPathIndexLocked()
	return nil
}

func (s *Store) persistFileLocked(fs *FileState) error {
	if fs == nil || strings.TrimSpace(fs.FileID) == "" {
		return nil
	}
	raw, err := json.Marshal(fs)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`
		INSERT INTO file_states (
			file_id, path, ext, mime, last_event_at_unix, updated_at_unix, state_json
		) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(file_id) DO UPDATE SET
			path = excluded.path,
			ext = excluded.ext,
			mime = excluded.mime,
			last_event_at_unix = excluded.last_event_at_unix,
			updated_at_unix = excluded.updated_at_unix,
			state_json = excluded.state_json
	`, fs.FileID, fs.Path, fs.Ext, fs.MIME, fs.LastEventAtUnix, fs.UpdatedAtUnix, string(raw))
	return err
}

func (s *Store) persistAllLocked() error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM file_states`); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`
		INSERT INTO file_states (
			file_id, path, ext, mime, last_event_at_unix, updated_at_unix, state_json
		) VALUES (?, ?, ?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, fs := range s.files {
		if fs == nil || strings.TrimSpace(fs.FileID) == "" {
			continue
		}
		raw, err := json.Marshal(fs)
		if err != nil {
			return err
		}
		if _, err := stmt.Exec(fs.FileID, fs.Path, fs.Ext, fs.MIME, fs.LastEventAtUnix, fs.UpdatedAtUnix, string(raw)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) rebuildPathIndexLocked() {
	s.pathToID = map[string]string{}
	for id, fs := range s.files {
		if fs == nil {
			continue
		}
		if strings.TrimSpace(fs.FileID) == "" {
			fs.FileID = id
		}
		if strings.TrimSpace(fs.Path) != "" {
			s.pathToID[fs.Path] = fs.FileID
		}
	}
}

func sqliteStatePath(path string) string {
	path = strings.TrimSpace(path)
	ext := strings.ToLower(filepath.Ext(path))
	if ext == ".sqlite" || ext == ".db" || ext == ".sqlite3" {
		return path
	}
	if ext != "" {
		return strings.TrimSuffix(path, filepath.Ext(path)) + ".sqlite"
	}
	return path + ".sqlite"
}

func openSQLite(path string) (*sql.DB, error) {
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
		`CREATE TABLE IF NOT EXISTS file_states (
			file_id TEXT PRIMARY KEY,
			path TEXT,
			ext TEXT,
			mime TEXT,
			last_event_at_unix INTEGER NOT NULL DEFAULT 0,
			updated_at_unix INTEGER NOT NULL DEFAULT 0,
			state_json TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_file_states_path ON file_states(path)`,
		`CREATE INDEX IF NOT EXISTS idx_file_states_updated ON file_states(updated_at_unix DESC)`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	return db, nil
}

func buildEventKey(ev events.IngestEvent) string {
	return strings.TrimSpace(ev.Path) + "|" +
		strings.TrimSpace(string(ev.Op)) + "|" +
		strings.TrimSpace(ev.Ext) + "|" +
		strings.TrimSpace(ev.MIME) + "|" +
		strings.TrimSpace(string(ev.Source)) + "|" +
		strconv.FormatInt(ev.TS, 10)
}

func buildEventFingerprint(ev events.IngestEvent) string {
	return strings.TrimSpace(ev.Path) + "|" +
		strings.TrimSpace(string(ev.Op)) + "|" +
		strings.TrimSpace(ev.Ext) + "|" +
		strings.TrimSpace(ev.MIME) + "|" +
		strings.TrimSpace(string(ev.Source))
}

const eventFingerprintCooldownSec = int64(10 * 60)

func pruneRecentEventKeys(fs *FileState, now int64) {
	const maxKeys = 128
	const ttlSec = int64(24 * 3600)
	for k, ts := range fs.RecentEventKeys {
		if ts <= 0 || now-ts > ttlSec {
			delete(fs.RecentEventKeys, k)
		}
	}
	if len(fs.RecentEventKeys) <= maxKeys {
		return
	}
	dropN := len(fs.RecentEventKeys) - maxKeys
	for k := range fs.RecentEventKeys {
		delete(fs.RecentEventKeys, k)
		dropN--
		if dropN <= 0 {
			break
		}
	}
}

func pruneRecentEventFingerprints(fs *FileState, now int64) {
	const maxKeys = 256
	const ttlSec = int64(24 * 3600)
	for k, ts := range fs.RecentEventFingerprints {
		if ts <= 0 || now-ts > ttlSec {
			delete(fs.RecentEventFingerprints, k)
		}
	}
	if len(fs.RecentEventFingerprints) <= maxKeys {
		return
	}
	dropN := len(fs.RecentEventFingerprints) - maxKeys
	for k := range fs.RecentEventFingerprints {
		delete(fs.RecentEventFingerprints, k)
		dropN--
		if dropN <= 0 {
			break
		}
	}
}
