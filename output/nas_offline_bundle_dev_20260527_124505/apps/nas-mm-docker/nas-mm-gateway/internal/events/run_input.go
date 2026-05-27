package events

import "strings"

// fileGatewayLogicalPath converts an absolute object path (e.g. /tank/users/<uid>/documents/a.jpg)
// into the logical relative path required by file-gateway POST /v1/files/read.
// After this normalization, modules should treat "path" as logical relative, not absolute.
func fileGatewayLogicalPath(absPath, ownerUserID string) string {
	p := strings.TrimSpace(strings.ReplaceAll(absPath, `\`, `/`))
	if p == "" {
		return ""
	}
	// Already logical relative.
	if !strings.HasPrefix(p, "/") {
		return strings.TrimLeft(p, "/")
	}
	uid := strings.TrimSpace(ownerUserID)
	if uid != "" {
		lowerP := strings.ToLower(p)
		needle := "/users/" + strings.ToLower(uid) + "/"
		if idx := strings.Index(lowerP, needle); idx >= 0 {
			start := idx + len(needle)
			if start < len(p) {
				out := strings.TrimLeft(p[start:], "/")
				if out != "" {
					return out
				}
			}
		}
	}
	// Fallback: strip common mount roots, leaving a stable logical-ish suffix.
	for _, root := range []string{
		"/mnt/data/tank/", "/data/tank/", "/tank/",
		"/mnt/data/users/", "/mnt/data/",
	} {
		if len(p) >= len(root) && strings.EqualFold(p[:len(root)], root) {
			out := strings.TrimLeft(p[len(root):], "/")
			if out != "" {
				return out
			}
			break
		}
	}
	return strings.TrimLeft(p, "/")
}

// BuildSchedulerRunInput converts one normalized ingest event to the
// canonical scheduler run input payload used by all gateway ingest entries.
func BuildSchedulerRunInput(ev IngestEvent) map[string]any {
	fileID := NormalizeFileID(ev.FileID, ev.Path)
	ownerUserID := strings.TrimSpace(ev.OwnerUserID)
	if ownerUserID == "" {
		ownerUserID = ownerUserIDFromPath(ev.Path)
	}
	// Canonical module path: logical relative (file-gateway /v1/files/read compatible).
	// Keep abs_path for troubleshooting only; modules should not rely on it.
	logicalPath := fileGatewayLogicalPath(ev.Path, ownerUserID)
	return map[string]any{
		"file": map[string]any{
			"id":            fileID,
			"path":          logicalPath,
			"abs_path":      ev.Path,
			"ext":           ev.Ext,
			"mime":          ev.MIME,
			"size_bytes":    ev.SizeBytes,
			"owner_user_id": ownerUserID,
		},
		"event": map[string]any{
			"file_id":       fileID,
			"op":            string(ev.Op),
			"source":        string(ev.Source),
			"ext":           ev.Ext,
			"mime":          ev.MIME,
			"size_bytes":    ev.SizeBytes,
			"index_mode":    ev.IndexMode,
			"ts":            ev.TS,
			"owner_user_id": ownerUserID,
			"path":          logicalPath,
			"abs_path":      ev.Path,
		},
	}
}

func ownerUserIDFromPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	segs := strings.Split(strings.Trim(p, "/"), "/")
	for i := 0; i+1 < len(segs); i++ {
		if strings.EqualFold(strings.TrimSpace(segs[i]), "users") {
			return strings.TrimSpace(segs[i+1])
		}
	}
	return ""
}
