package events

import (
	"encoding/json"
	"errors"
	"mime"
	"path/filepath"
	"strings"
	"time"
)

func DecodeIncomingEvents(raw []byte) ([]IngestEvent, error) {
	if len(raw) == 0 {
		return nil, errors.New("empty body")
	}
	if evs, err := decodeStandard(raw); err == nil {
		return evs, nil
	}
	return decodeSeaweedWebhook(raw)
}

func Validate(ev IngestEvent) error {
	if strings.TrimSpace(ev.Path) == "" {
		return errors.New("path is required")
	}
	switch ev.Op {
	case OpUpsert, OpDelete:
	default:
		return errors.New("op must be upsert or delete")
	}
	switch ev.Source {
	case SourceAPI, SourceWatcher, SourceScan, SourceSeaweed:
	default:
		return errors.New("source must be api|watcher|scan|seaweedfs")
	}
	if ev.TS <= 0 {
		return errors.New("ts must be unix seconds")
	}
	return nil
}

func decodeStandard(raw []byte) ([]IngestEvent, error) {
	var body any
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, err
	}
	switch vv := body.(type) {
	case map[string]any:
		ev, err := mapToEvent(vv)
		if err != nil {
			return nil, err
		}
		return []IngestEvent{ev}, nil
	case []any:
		out := make([]IngestEvent, 0, len(vv))
		for _, item := range vv {
			m, ok := item.(map[string]any)
			if !ok {
				return nil, errors.New("array items must be objects")
			}
			ev, err := mapToEvent(m)
			if err != nil {
				return nil, err
			}
			out = append(out, ev)
		}
		return out, nil
	default:
		return nil, errors.New("body must be object or array")
	}
}

func mapToEvent(m map[string]any) (IngestEvent, error) {
	path, _ := m["path"].(string)
	fileID := firstStringAny(m, "file_id", "fileId", "id", "fid")
	ownerUserID := firstStringAny(m, "owner_user_id", "ownerUserId")
	ext, _ := m["ext"].(string)
	mimeType, _ := m["mime"].(string)
	indexMode, _ := m["index_mode"].(string)
	op, _ := m["op"].(string)
	source, _ := m["source"].(string)
	sizeBytes := int64(0)
	if v, ok := toInt64(m["size_bytes"]); ok {
		sizeBytes = v
	}
	ts := time.Now().Unix()
	switch v := m["ts"].(type) {
	case float64:
		ts = int64(v)
	case string:
		ts = parseInt64(v, ts)
	case nil:
	default:
		return IngestEvent{}, errors.New("ts must be number or string")
	}
	if source == "" {
		source = string(SourceAPI)
	}
	path = strings.TrimSpace(path)
	fileID = NormalizeFileID(fileID, path)
	ext = normalizeExt(ext, path)
	mimeType = normalizeMIME(mimeType, ext)
	return IngestEvent{
		FileID:      fileID,
		Path:        path,
		OwnerUserID: ownerUserID,
		Ext:         ext,
		MIME:        mimeType,
		SizeBytes:   sizeBytes,
		IndexMode:   strings.TrimSpace(strings.ToLower(indexMode)),
		Op:          FileOp(strings.TrimSpace(strings.ToLower(op))),
		Source:      EventSource(strings.TrimSpace(strings.ToLower(source))),
		TS:          normalizeTS(ts),
	}, nil
}

func decodeSeaweedWebhook(raw []byte) ([]IngestEvent, error) {
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	key := firstStringAny(m, "key", "Key", "path", "Path")
	var msg map[string]any
	if mv, ok := m["message"].(map[string]any); ok {
		msg = mv
	}
	getFrom := func(k string) any {
		if msg != nil {
			if v, ok := msg[k]; ok {
				return v
			}
		}
		return m[k]
	}
	var oldEntry map[string]any
	if v, ok := getFrom("old_entry").(map[string]any); ok {
		oldEntry = v
	}
	var newEntry map[string]any
	if v, ok := getFrom("new_entry").(map[string]any); ok {
		newEntry = v
	}
	oldPath := buildPath(key, getFrom("old_parent_path"), oldEntry)
	newPath := buildPath(key, getFrom("new_parent_path"), newEntry)
	if oldPath == "" && newPath == "" {
		return nil, errors.New("missing path in seaweed payload")
	}
	ts := time.Now().Unix()
	if attrs, ok := newEntry["attributes"].(map[string]any); ok {
		if v, ok := toInt64(attrs["mtime"]); ok && v > 0 {
			ts = v
		}
	} else if attrs, ok := oldEntry["attributes"].(map[string]any); ok {
		if v, ok := toInt64(attrs["mtime"]); ok && v > 0 {
			ts = v
		}
	}
	if newEntry != nil && oldEntry != nil && oldPath != "" && newPath != "" && oldPath != newPath {
		oldExt := normalizeExt("", oldPath)
		newExt := normalizeExt("", newPath)
		oldFileID := NormalizeFileID(extractSeaweedFileID(oldEntry), oldPath)
		newFileID := NormalizeFileID(extractSeaweedFileID(newEntry), newPath)
		return []IngestEvent{
			{FileID: oldFileID, Path: oldPath, OwnerUserID: ownerUserIDFromPath(oldPath), Ext: oldExt, MIME: normalizeMIME("", oldExt), Op: OpDelete, Source: SourceSeaweed, TS: ts},
			{FileID: newFileID, Path: newPath, OwnerUserID: ownerUserIDFromPath(newPath), Ext: newExt, MIME: normalizeMIME("", newExt), Op: OpUpsert, Source: SourceSeaweed, TS: ts},
		}, nil
	}
	if newEntry == nil && oldEntry != nil {
		ext := normalizeExt("", oldPath)
		fileID := NormalizeFileID(extractSeaweedFileID(oldEntry), oldPath)
		return []IngestEvent{{FileID: fileID, Path: oldPath, OwnerUserID: ownerUserIDFromPath(oldPath), Ext: ext, MIME: normalizeMIME("", ext), Op: OpDelete, Source: SourceSeaweed, TS: ts}}, nil
	}
	p := newPath
	if p == "" {
		p = oldPath
	}
	ext := normalizeExt("", p)
	fileID := NormalizeFileID(extractSeaweedFileID(newEntry), p)
	return []IngestEvent{{
		FileID:      fileID,
		Path:        p,
		OwnerUserID: ownerUserIDFromPath(p),
		Ext:         ext,
		MIME:        normalizeMIME("", ext),
		Op:          OpUpsert,
		Source:      SourceSeaweed,
		TS:          ts,
	}}, nil
}

func extractSeaweedFileID(entry map[string]any) string {
	if entry == nil {
		return ""
	}
	if s := firstStringAny(entry, "file_id", "fileId", "fid", "id"); s != "" {
		return s
	}
	chunks, _ := entry["chunks"].([]any)
	for _, ch := range chunks {
		m, ok := ch.(map[string]any)
		if !ok {
			continue
		}
		if s := firstStringAny(m, "file_id", "fileId", "fid", "id"); s != "" {
			return s
		}
	}
	return ""
}

func normalizeExt(ext string, path string) string {
	ext = strings.ToLower(strings.TrimSpace(ext))
	if ext == "" && strings.TrimSpace(path) != "" {
		ext = strings.ToLower(filepath.Ext(path))
	}
	if ext == "" {
		return ""
	}
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	return ext
}

func normalizeMIME(mimeType string, ext string) string {
	mimeType = strings.ToLower(strings.TrimSpace(mimeType))
	if mimeType != "" {
		return mimeType
	}
	if ext == "" {
		return ""
	}
	mimeType = strings.ToLower(strings.TrimSpace(mime.TypeByExtension(ext)))
	// mime.TypeByExtension often returns "application/pdf; charset=utf-8"
	if i := strings.Index(mimeType, ";"); i > 0 {
		mimeType = strings.TrimSpace(mimeType[:i])
	}
	return mimeType
}

func buildPath(key string, parentAny any, entry map[string]any) string {
	name, _ := entry["name"].(string)
	parent, _ := parentAny.(string)
	parent = normalizePath(parent)
	name = strings.TrimSpace(name)
	if parent != "" && name != "" {
		if strings.HasSuffix(parent, "/") {
			return normalizePath(parent + name)
		}
		return normalizePath(parent + "/" + name)
	}
	return normalizePath(key)
}

func normalizePath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	return p
}

func firstStringAny(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func toInt64(v any) (int64, bool) {
	switch vv := v.(type) {
	case float64:
		return int64(vv), true
	case int64:
		return vv, true
	case string:
		if vv == "" {
			return 0, false
		}
		return parseInt64(vv, 0), true
	default:
		return 0, false
	}
}

func parseInt64(s string, def int64) int64 {
	s = strings.TrimSpace(s)
	if s == "" {
		return def
	}
	var n int64
	for _, r := range s {
		if r < '0' || r > '9' {
			return def
		}
		n = n*10 + int64(r-'0')
	}
	if n <= 0 {
		return def
	}
	return n
}
