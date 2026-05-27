package main

import (
	"path/filepath"
	"strings"
)

func (s *server) decide(input map[string]any, sourceType string) Decision {
	path := readString(input, "path")
	absPath := readString(input, "abs_path")
	if path == "" {
		path = absPath
	}
	lowerPath := strings.ToLower(strings.ReplaceAll(path, `\`, `/`))
	for _, kw := range s.cfg.DropPathKeywords {
		kw = strings.ToLower(strings.TrimSpace(strings.ReplaceAll(kw, `\`, `/`)))
		if kw != "" && strings.Contains(lowerPath, kw) {
			return Decision{Process: false, Reason: "drop_path_keyword", Tier: "discard", Kind: sourceType}
		}
	}
	ext := extOf(path, readString(input, "ext"))
	sizeBytes := readInt64(input, "size_bytes")
	if sourceType != "chat" && len(s.cfg.AllowedExts) > 0 && ext != "" && !containsStringFold(s.cfg.AllowedExts, ext) {
		return Decision{Process: false, Reason: "ext_not_allowed", Tier: "discard", Kind: sourceType}
	}
	if sourceType != "chat" && s.cfg.MaxFileSizeBytes > 0 && sizeBytes > s.cfg.MaxFileSizeBytes {
		return Decision{Process: false, Reason: "file_too_large", Tier: "metadata_only", Kind: sourceType}
	}
	switch sourceType {
	case "chat":
		if !s.cfg.ProcessChatEvents {
			return Decision{Process: false, Reason: "chat_disabled", Tier: "discard", Kind: sourceType}
		}
	case "image":
		if !s.cfg.ProcessImageEvents {
			return Decision{Process: false, Reason: "image_disabled", Tier: "discard", Kind: sourceType}
		}
	case "video":
		if !s.cfg.ProcessVideoEvents {
			return Decision{Process: false, Reason: "video_disabled", Tier: "discard", Kind: sourceType}
		}
	default:
		if !s.cfg.ProcessDocumentEvents {
			return Decision{Process: false, Reason: "document_disabled", Tier: "discard", Kind: sourceType}
		}
	}
	text := candidateText(input)
	if s.cfg.DiscardLowValue && sourceType != "image" && len(strings.TrimSpace(text)) < s.cfg.MinTextChars {
		base := strings.TrimSpace(filepath.Base(path))
		if len(base) < s.cfg.MinTextChars {
			return Decision{Process: false, Reason: "low_value_text", Tier: "discard", Kind: sourceType}
		}
	}
	tier := "semantic_map"
	if sizeBytes > 0 && sizeBytes > s.cfg.MaxFileSizeBytes/2 {
		tier = "summary_only"
	}
	return Decision{Process: true, Reason: "accepted", Tier: tier, Kind: sourceType}
}

func inferSourceType(input map[string]any) string {
	if s := strings.ToLower(readString(input, "source_type")); s != "" {
		return s
	}
	mime := strings.ToLower(readString(input, "mime"))
	ext := extOf(readString(input, "path"), readString(input, "ext"))
	if strings.HasPrefix(mime, "image/") || containsStringFold([]string{".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"}, ext) {
		return "image"
	}
	if strings.HasPrefix(mime, "video/") || containsStringFold([]string{".mp4", ".mov", ".mkv", ".avi", ".webm"}, ext) {
		return "video"
	}
	if strings.EqualFold(readString(input, "event_source"), "chat") {
		return "chat"
	}
	return "document"
}

func candidateText(input map[string]any) string {
	for _, key := range []string{"memory_text", "content_text", "index_text", "summary", "text", "markdown", "image_global_embed_text"} {
		if v := readString(input, key); v != "" {
			return v
		}
	}
	if v := input["context"]; v != nil {
		return normalizeJSON(v)
	}
	return ""
}
