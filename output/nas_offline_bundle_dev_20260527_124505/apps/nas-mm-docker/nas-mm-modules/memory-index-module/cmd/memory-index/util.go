package main

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func writeInvoke(w http.ResponseWriter, resp InvokeResponse) {
	writeJSON(w, resp)
}

func moduleInput(input map[string]any) map[string]any {
	if input == nil {
		return map[string]any{}
	}
	if inner, ok := input["input"].(map[string]any); ok && inner != nil {
		return inner
	}
	return input
}

func readString(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	s, _ := m[k].(string)
	return strings.TrimSpace(s)
}

func readBool(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	switch v := m[k].(type) {
	case bool:
		return v
	case string:
		s := strings.TrimSpace(strings.ToLower(v))
		return s == "true" || s == "1" || s == "yes"
	case float64:
		return v != 0
	case int:
		return v != 0
	default:
		return false
	}
}

func readInt64(m map[string]any, k string) int64 {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case float64:
		return int64(v)
	case int:
		return int64(v)
	case int64:
		return v
	default:
		return 0
	}
}

func normalizeVisibility(input map[string]any) string {
	visibility := strings.ToLower(readString(input, "visibility"))
	if visibility == "public" {
		return "public"
	}
	if readBool(input, "is_public") {
		return "public"
	}
	return "private"
}

func visibilityCode(visibility string) int {
	if strings.EqualFold(strings.TrimSpace(visibility), "public") {
		return 2
	}
	return 1
}

func visibilityFromCode(code int) string {
	if code == 2 {
		return "public"
	}
	return "private"
}

func artifactStatusCode(status string) int {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "deleted":
		return 2
	default:
		return 1
	}
}

func artifactStatusFromCode(code int) string {
	if code == 2 {
		return "deleted"
	}
	return "active"
}

func indexLinkStatusCode(status string) int {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "deleted":
		return 2
	case "failed":
		return 3
	default:
		return 1
	}
}

func indexLinkStatusFromCode(code int) string {
	switch code {
	case 2:
		return "deleted"
	case 3:
		return "failed"
	default:
		return "indexed"
	}
}

func normalizeJSON(v any) string {
	if v == nil {
		return ""
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return string(raw)
}

func truncateBytesUTF8(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s, false
	}
	out := s[:maxBytes]
	for !utf8.ValidString(out) && len(out) > 0 {
		out = out[:len(out)-1]
	}
	return out, true
}

func extOf(path, ext string) string {
	ext = strings.ToLower(strings.TrimSpace(ext))
	if ext == "" {
		ext = strings.ToLower(filepath.Ext(strings.TrimSpace(path)))
	}
	if ext != "" && !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	return ext
}

func containsStringFold(items []string, s string) bool {
	s = strings.ToLower(strings.TrimSpace(s))
	for _, item := range items {
		if strings.ToLower(strings.TrimSpace(item)) == s {
			return true
		}
	}
	return false
}

func parseCSVish(v any) []string {
	switch t := v.(type) {
	case []any:
		out := make([]string, 0, len(t))
		for _, it := range t {
			if s, ok := it.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	case []string:
		return t
	case string:
		parts := strings.Split(t, ",")
		out := make([]string, 0, len(parts))
		for _, p := range parts {
			if s := strings.TrimSpace(p); s != "" {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}
