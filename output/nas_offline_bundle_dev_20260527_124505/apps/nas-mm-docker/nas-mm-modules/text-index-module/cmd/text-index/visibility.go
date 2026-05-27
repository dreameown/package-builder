package main

import (
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
)

const (
	visibilityTokenPublic = "public"
	visibilityTokenLegacy = "legacy"
)

func normalizeVisibilityTokens(ownerUserID, filePath string, isPublic bool, explicit []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, 16)
	add := func(tok string) {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			return
		}
		if _, ok := seen[tok]; ok {
			return
		}
		seen[tok] = struct{}{}
		out = append(out, tok)
	}
	if owner := strings.TrimSpace(ownerUserID); owner != "" {
		add("u:" + owner)
	} else {
		add(visibilityTokenLegacy)
	}
	if isPublic {
		add(visibilityTokenPublic)
	}
	for _, tok := range pathVisibilityTokens(filePath) {
		add(tok)
	}
	for _, tok := range explicit {
		add(tok)
	}
	return capVisibilityTokens(out)
}

func requesterVisibilityTokens(requesterUserID string, explicit []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(explicit)+3)
	add := func(tok string) {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			return
		}
		if _, ok := seen[tok]; ok {
			return
		}
		seen[tok] = struct{}{}
		out = append(out, tok)
	}
	add(visibilityTokenPublic)
	add(visibilityTokenLegacy)
	if requester := strings.TrimSpace(requesterUserID); requester != "" {
		add("u:" + requester)
	}
	for _, tok := range explicit {
		add(tok)
	}
	return capVisibilityTokens(out)
}

func capVisibilityTokens(tokens []string) []string {
	sort.Strings(tokens)
	maxTokens := 0
	if s := strings.TrimSpace(os.Getenv("NAS_VISIBILITY_MAX_QUERY_TOKENS")); s != "" {
		maxTokens, _ = strconv.Atoi(s)
	}
	if maxTokens <= 0 {
		maxTokens = 2048
	}
	if len(tokens) <= maxTokens {
		return tokens
	}
	nonPath := make([]string, 0, len(tokens))
	pathTokens := make([]string, 0, len(tokens))
	for _, tok := range tokens {
		if strings.HasPrefix(tok, "p:") {
			pathTokens = append(pathTokens, tok)
		} else {
			nonPath = append(nonPath, tok)
		}
	}
	sort.Slice(pathTokens, func(i, j int) bool {
		li, lj := strings.Count(pathTokens[i], "/"), strings.Count(pathTokens[j], "/")
		if li != lj {
			return li < lj
		}
		return pathTokens[i] < pathTokens[j]
	})
	out := append([]string{}, nonPath...)
	for _, tok := range pathTokens {
		if len(out) >= maxTokens {
			break
		}
		out = append(out, tok)
	}
	sort.Strings(out)
	return out
}

func pathVisibilityTokens(p string) []string {
	clean := normalizeVisibilityPath(p)
	if clean == "" {
		return nil
	}
	parts := strings.Split(clean, "/")
	out := make([]string, 0, len(parts))
	for i := 1; i <= len(parts); i++ {
		out = append(out, "p:"+strings.Join(parts[:i], "/"))
	}
	return out
}

func normalizeVisibilityPath(p string) string {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return ""
	}
	clean := path.Clean("/" + p)
	clean = strings.TrimPrefix(clean, "/")
	if clean == "." || clean == "" || strings.HasPrefix(clean, "../") {
		return ""
	}
	return clean
}

func readStringList(m map[string]any, k string) []string {
	if m == nil {
		return nil
	}
	switch arr := m[k].(type) {
	case []string:
		out := make([]string, 0, len(arr))
		for _, it := range arr {
			if s := strings.TrimSpace(it); s != "" {
				out = append(out, s)
			}
		}
		return out
	case []any:
		out := make([]string, 0, len(arr))
		for _, it := range arr {
			if s := strings.TrimSpace(asString(it)); s != "" {
				out = append(out, s)
			}
		}
		return out
	case string:
		if s := strings.TrimSpace(arr); s != "" {
			return []string{s}
		}
	}
	return nil
}

func readInt64(m map[string]any, k string) int64 {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case int64:
		return v
	case int:
		return int64(v)
	case float64:
		return int64(v)
	default:
		return 0
	}
}

func visibilityWhereSQL(tokens []string, requesterUserID string) (string, []any) {
	args := make([]any, 0, len(tokens)+2)
	conds := []string{"f.is_public = 1", "f.owner_user_id = ''"}
	if requester := strings.TrimSpace(requesterUserID); requester != "" {
		conds = append(conds, "f.owner_user_id = ?")
		args = append(args, requester)
	}
	if len(tokens) > 0 {
		ph := make([]string, 0, len(tokens))
		for _, tok := range tokens {
			if tok = strings.TrimSpace(tok); tok != "" {
				ph = append(ph, "?")
				args = append(args, tok)
			}
		}
		if len(ph) > 0 {
			conds = append(conds, "EXISTS (SELECT 1 FROM file_visibility_tokens vt WHERE vt.file_id = f.file_id AND vt.token IN ("+strings.Join(ph, ",")+"))")
		}
	}
	return "(" + strings.Join(conds, " OR ") + ")", args
}

func qdrantVisibilityShould(tokens []string, requesterUserID string) []map[string]any {
	should := make([]map[string]any, 0, len(tokens)+4)
	if len(tokens) > 0 {
		should = append(should, map[string]any{
			"key":   "visibility_tokens",
			"match": map[string]any{"any": tokens},
		})
	}
	should = append(should,
		map[string]any{"key": "is_public", "match": map[string]any{"value": true}},
		map[string]any{"key": "owner_user_id", "match": map[string]any{"value": ""}},
	)
	if requester := strings.TrimSpace(requesterUserID); requester != "" {
		should = append(should, map[string]any{"key": "owner_user_id", "match": map[string]any{"value": requester}})
	}
	return should
}
