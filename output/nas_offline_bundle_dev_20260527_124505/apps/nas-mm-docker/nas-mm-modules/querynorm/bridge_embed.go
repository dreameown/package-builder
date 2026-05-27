package querynorm

import (
	"bufio"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// EmbedBridgePhrases provides deterministic query-phrase variants for multilingual
// embedding alignment (vector path). It does NOT require LLM output.
//
// Example: "猫" -> ["cat"] (plus optional "a photo of cat" style phrases).
func EmbedBridgePhrases(q string) []string {
	base := strings.TrimSpace(q)
	if base == "" {
		return nil
	}

	// Merge order: builtin -> .d files -> env overrides.
	// Later sources replace earlier ones for the same key.
	merged := make(map[string][]string, len(builtinBridge))
	for k, v := range builtinBridge {
		// Copy slice to avoid mutation.
		cp := make([]string, 0, len(v))
		cp = append(cp, v...)
		merged[k] = cp
	}
	for k, v := range parseBridgeDir() {
		merged[k] = v
	}

	for k, v := range parseBridgeEnv() {
		merged[k] = v
	}

	seen := map[string]struct{}{}
	out := make([]string, 0, 8)
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}

	// Substring match: if q contains the Chinese key, add its English phrase(s).
	for key, phrases := range merged {
		if strings.TrimSpace(key) == "" {
			continue
		}
		if !strings.Contains(base, key) {
			continue
		}
		for _, p := range phrases {
			add(p)
			// Extra natural-sentence forms (embedding-friendly).
			add("a photo of " + p)
			add("a photo depicting " + p)
		}
	}

	if len(out) == 0 {
		return nil
	}
	if len(out) > 12 {
		return out[:12]
	}
	return out
}

var builtinBridge = map[string][]string{
	// Animals
	"猫":    {"cat"},
	"狗":    {"dog"},
	"鼠":    {"mouse"},
	"仓鼠":  {"hamster"},
	"兔":    {"rabbit"},
	"鸟":    {"bird"},
	"鱼":    {"fish"},
	"鸭":    {"duck"},
	"鹿":    {"deer"},
	"马":    {"horse"},
	"牛":    {"cow"},
	"羊":    {"sheep"},
	"猪":    {"pig"},
	"狼":    {"wolf"},
	"熊":    {"bear"},
	"猴":    {"monkey"},
	"熊猫":  {"panda"},
	"老虎":  {"tiger"},
	"狮子":  {"lion"},
	"大象":  {"elephant"},
	// Some common objects/keywords
	"显卡":  {"GPU graphics card"},
	"手机":  {"phone"},
	"电脑":  {"computer"},
	"车":    {"car"},
}

const defaultBridgeDir = "/etc/nas/mm-search-query-bridge.d"

// NAS_MM_SEARCH_QUERY_BRIDGE_DIR configures a directory with incremental bridge files.
// File format: one mapping per line, same as env style: key=value
// - comments start with # (line head or trailing)
// - separators in value: comma/semicolon/slash (for multiple phrases)
// - files are loaded in lexical order; later files override earlier keys.
func parseBridgeDir() map[string][]string {
	dir := strings.TrimSpace(os.Getenv("NAS_MM_SEARCH_QUERY_BRIDGE_DIR"))
	if dir == "" {
		dir = defaultBridgeDir
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) == 0 {
		return nil
	}
	files := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		files = append(files, filepath.Join(dir, e.Name()))
	}
	if len(files) == 0 {
		return nil
	}
	sort.Strings(files)
	out := map[string][]string{}
	for _, fp := range files {
		m, err := parseBridgeFile(fp)
		if err != nil {
			continue
		}
		for k, v := range m {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func parseBridgeFile(path string) (map[string][]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	out := map[string][]string{}
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// strip trailing comments
		if idx := strings.Index(line, "#"); idx >= 0 {
			line = strings.TrimSpace(line[:idx])
		}
		if line == "" {
			continue
		}
		kv := strings.SplitN(line, "=", 2)
		if len(kv) != 2 {
			continue
		}
		key := strings.TrimSpace(kv[0])
		val := strings.TrimSpace(kv[1])
		if key == "" || val == "" {
			continue
		}
		out[key] = parseBridgeValuePhrases(val)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// NAS_MM_SEARCH_QUERY_BRIDGE format:
//   key=value|key2=value2
// where key is matched as substring against query text,
// and value is treated as an English phrase (may include spaces).
func parseBridgeEnv() map[string][]string {
	raw := strings.TrimSpace(os.Getenv("NAS_MM_SEARCH_QUERY_BRIDGE"))
	if raw == "" {
		return nil
	}
	// Split into pairs.
	pairs := strings.Split(raw, "|")
	out := map[string][]string{}
	for _, pair := range pairs {
		pair = strings.TrimSpace(pair)
		if pair == "" {
			continue
		}
		kv := strings.SplitN(pair, "=", 2)
		if len(kv) != 2 {
			continue
		}
		key := strings.TrimSpace(kv[0])
		val := strings.TrimSpace(kv[1])
		if key == "" || val == "" {
			continue
		}
		out[key] = parseBridgeValuePhrases(val)
	}
	return out
}

func parseBridgeValuePhrases(val string) []string {
	// Allow specifying multiple synonyms separated by commas/semicolons/slashes.
	// Keep as phrases where possible; always include the full value itself.
	parts := strings.FieldsFunc(val, func(r rune) bool {
		return r == ',' || r == ';' || r == '/' || r == '，' || r == '；'
	})
	phrases := make([]string, 0, len(parts)+1)
	phrases = append(phrases, val)
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		phrases = append(phrases, p)
	}
	return uniqueStrings(phrases)
}

func uniqueStrings(in []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

