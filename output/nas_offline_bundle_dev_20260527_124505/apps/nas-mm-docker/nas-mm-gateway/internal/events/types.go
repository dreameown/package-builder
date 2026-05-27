package events

import (
	"crypto/sha1"
	"encoding/hex"
	"path/filepath"
	"strings"
	"time"
)

type FileOp string

const (
	OpUpsert FileOp = "upsert"
	OpDelete FileOp = "delete"
)

type EventSource string

const (
	SourceAPI     EventSource = "api"
	SourceWatcher EventSource = "watcher"
	SourceScan    EventSource = "scan"
	SourceSeaweed EventSource = "seaweedfs"
)

type IngestEvent struct {
	FileID      string      `json:"file_id,omitempty"`
	Path        string      `json:"path"`
	OwnerUserID string      `json:"owner_user_id,omitempty"`
	Ext         string      `json:"ext,omitempty"`
	MIME        string      `json:"mime,omitempty"`
	SizeBytes   int64       `json:"size_bytes,omitempty"`
	IndexMode   string      `json:"index_mode,omitempty"` // full|meta_only
	Op          FileOp      `json:"op"`
	Source      EventSource `json:"source"`
	TS          int64       `json:"ts"`
}

func normalizeTS(ts int64) int64 {
	if ts > 0 {
		return ts
	}
	return time.Now().Unix()
}

// NormalizeFileID derives a stable identity from path when needed.
// If path has directory segments and file_id is empty or equals filepath.Base(path)
// (common mistake from upstream senders), use SHA1(path) so index state and GET ?path=… align.
func NormalizeFileID(fileID string, path string) string {
	fileID = strings.TrimSpace(fileID)
	path = strings.TrimSpace(strings.ReplaceAll(path, `\`, `/`))
	if path != "" && strings.Contains(path, "/") {
		base := filepath.Base(path)
		if fileID == "" || strings.EqualFold(fileID, base) {
			sum := sha1.Sum([]byte(path))
			return "pathsha1:" + hex.EncodeToString(sum[:])
		}
	}
	if fileID != "" {
		return fileID
	}
	if path == "" {
		return ""
	}
	sum := sha1.Sum([]byte(path))
	return "pathsha1:" + hex.EncodeToString(sum[:])
}

func IsTrashPath(p string) bool {
	p = strings.TrimSpace(strings.ReplaceAll(p, `\`, `/`))
	if p == "" {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".trash" {
			return true
		}
	}
	return false
}
