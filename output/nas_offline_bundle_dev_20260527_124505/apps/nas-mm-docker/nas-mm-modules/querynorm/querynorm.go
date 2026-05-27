// Package querynorm tokenizes queries for keyword fallbacks (FTS/substring) and
// optionally augments indexed text so SQLite FTS5 sees spaced Chinese words.
//
// Chinese + mixed text use github.com/go-ego/gse (search mode + HMM); Latin-heavy
// text still segments cleanly for OR-style MATCH clauses. If the embedded dictionary
// fails to load, the package falls back to Unicode letter/number clusters (legacy behavior).
//
// Han-derived pinyin (toneless syllables, optional glued runs) may be appended for FTS
// recall; this overlaps Latin spellings in the corpus (same-string English vs pinyin ambiguity).
//
// Multimodal search should still rely on the gateway semantic (vector) path with the raw
// query string; FTS remains supplementary recall aligned with these tokens.
package querynorm

import (
	"fmt"
	"regexp"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/go-ego/gse"
)

// Han ideographs + compatibility block used by CJK detection elsewhere.
const cjkCompatLo, cjkCompatHi = 0x4E00, 0x9FFF

var (
	gseOnce   sync.Once
	gseSeg    *gse.Segmenter
	gseOK     bool
	gseCutMu sync.Mutex
)

// tokenSplitter extracts letter/number runs (Unicode-aware) when gse is unavailable.
var tokenSplitter = regexp.MustCompile(`[\p{L}\p{M}\p{N}]+`)

func regexSegments(s string) []string {
	return tokenSplitter.FindAllString(s, -1)
}

func ensureGSE() {
	gseOnce.Do(func() {
		var s gse.Segmenter
		s.SkipLog = true
		if err := s.LoadDictEmbed(); err != nil {
			return
		}
		gseSeg = &s
		gseOK = true
	})
}

// Warmup loads the embedded gse dictionary synchronously. The first call to
// segmentation otherwise happens on the first multimodal search and can take
// multiple seconds (mis-reported as slow "query expand" in gateway timing).
func Warmup() {
	ensureGSE()
}

func cutSearchRaw(s string) []string {
	ensureGSE()
	if !gseOK || gseSeg == nil {
		return nil
	}
	gseCutMu.Lock()
	out := gseSeg.CutSearch(s, true)
	gseCutMu.Unlock()
	return out
}

func normalizeToken(seg string) string {
	seg = strings.TrimSpace(seg)
	if seg == "" {
		return ""
	}
	// Lowercase Latin for stable dedup / case-insensitive substring paths.
	return strings.ToLower(seg)
}

func keepToken(seg string) bool {
	if seg == "" {
		return false
	}
	for _, r := range seg {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return true
		}
		if unicode.Is(unicode.Han, r) || (r >= cjkCompatLo && r <= cjkCompatHi) {
			return true
		}
	}
	return false
}

func omitSingleAsciiLetter(seg string) bool {
	if utf8.RuneCountInString(seg) != 1 {
		return false
	}
	r, _ := utf8.DecodeRuneInString(seg)
	return unicode.IsLetter(r) && r < utf8.RuneSelf
}

func appendDedupedTokens(dst []string, seen map[string]struct{}, segs []string, max int) []string {
	for _, seg := range segs {
		if len(dst) >= max {
			break
		}
		seg = strings.TrimSpace(seg)
		if !keepToken(seg) {
			continue
		}
		low := normalizeToken(seg)
		if omitSingleAsciiLetter(low) {
			continue
		}
		if _, ok := seen[low]; ok {
			continue
		}
		seen[low] = struct{}{}
		dst = append(dst, low)
	}
	return dst
}

// tokensFromQuery produces search-oriented tokens (gse when possible).
func tokensFromQuery(q string, max int) []string {
	raw := strings.TrimSpace(q)
	if raw == "" {
		return nil
	}
	seen := make(map[string]struct{})
	var out []string

	if gseToks := cutSearchRaw(raw); len(gseToks) > 0 {
		out = appendDedupedTokens(out, seen, gseToks, max)
	}
	if len(out) == 0 {
		out = appendDedupedTokens(out, seen, regexSegments(raw), max)
	}
	return out
}

// ContainsCJK reports Han / common CJK compatibility range (for bilingual prompts etc.).
func ContainsCJK(q string) bool {
	for _, r := range q {
		if unicode.Is(unicode.Han, r) || (r >= cjkCompatLo && r <= cjkCompatHi) {
			return true
		}
	}
	return false
}

// Tokens splits using gse search mode when available, else Unicode letter/mark/number clusters.
// Results are lowercased for Latin, deduplicated, and capped (32).
func Tokens(q string) []string {
	return tokensFromQuery(q, 32)
}

// fts5Quote wraps a single FTS5 token literal (double-quote escaping per SQLite FTS5 rules).
func fts5Quote(s string) string {
	s = strings.ReplaceAll(s, `"`, `""`)
	return `"` + s + `"`
}

// FTSMatchClause is passed to FTS5 MATCH: OR across tokens so no token is implicitly required.
// Tokens are quoted so punctuation / reserved spellings do not break the parser.
func FTSMatchClause(q string) string {
	raw := strings.TrimSpace(q)
	if raw == "" {
		return ""
	}
	toks := Tokens(q)
	switch len(toks) {
	case 0:
		return fts5Quote(raw)
	case 1:
		return fts5Quote(toks[0])
	default:
		parts := make([]string, len(toks))
		for i, t := range toks {
			parts[i] = fts5Quote(t)
		}
		return strings.Join(parts, " OR ")
	}
}

// FTSNearChainClause builds an FTS5 MATCH clause that chains NEAR between consecutive
// query tokens (order-sensitive proximity). Helps multi-token headings broken across
// lines/tokens where OR matches unrelated documents. Returns "" if fewer than two tokens.
// Token count is capped (same family as Tokens) to avoid huge expressions.
func FTSNearChainClause(q string, near int) string {
	toks := Tokens(q)
	if len(toks) < 2 {
		return ""
	}
	if near <= 0 {
		near = 12
	}
	const maxToks = 8
	if len(toks) > maxToks {
		toks = toks[:maxToks]
	}
	parts := make([]string, 0, len(toks)-1)
	for i := 0; i < len(toks)-1; i++ {
		a := fts5Quote(toks[i])
		b := fts5Quote(toks[i+1])
		parts = append(parts, fmt.Sprintf("(%s NEAR/%d %s)", a, near, b))
	}
	return strings.Join(parts, " AND ")
}

// TokensForContains returns tokens checked with substring AND — skips lone ASCII letters.
func TokensForContains(q string) []string {
	toks := Tokens(q)
	if len(toks) == 0 {
		return nil
	}
	out := make([]string, 0, minInt(12, len(toks)))
	for _, t := range toks {
		out = append(out, t)
		if len(out) >= 12 {
			break
		}
	}
	return out
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// EmbedAuxPhrase collapses segmented tokens into a single phrase for embedding-side pooling.
func EmbedAuxPhrase(q string) string {
	toks := Tokens(q)
	if len(toks) < 2 {
		return ""
	}
	return strings.Join(toks[:minInt(24, len(toks))], " ")
}

const (
	maxFTSIndexAugmentTokens = 512
	maxFTSIndexAugmentRunes  = 98304
)

// AugmentBlobForFTS appends space-separated gse tokens after the original blob when it
// contains CJK, so indexed documents expose word-sized tokens to FTS5 (unicode61) in
// addition to raw text. Long blobs are truncated on rune boundaries before segmentation
// to bound CPU. No-op when there is no CJK or gse is unavailable.
func AugmentBlobForFTS(s string) string {
	s = strings.TrimSpace(s)
	if s == "" || !ContainsCJK(s) {
		return s
	}
	rs := []rune(s)
	if len(rs) > maxFTSIndexAugmentRunes {
		rs = rs[:maxFTSIndexAugmentRunes]
	}
	src := string(rs)
	ensureGSE()
	if !gseOK {
		return s
	}
	raw := cutSearchRaw(src)
	if len(raw) == 0 {
		return s
	}
	seen := make(map[string]struct{}, len(raw))
	var b strings.Builder
	n := 0
	for _, seg := range raw {
		if n >= maxFTSIndexAugmentTokens {
			break
		}
		seg = strings.TrimSpace(seg)
		if !keepToken(seg) {
			continue
		}
		low := normalizeToken(seg)
		if omitSingleAsciiLetter(low) {
			continue
		}
		if _, ok := seen[low]; ok {
			continue
		}
		seen[low] = struct{}{}
		if b.Len() > 0 {
			b.WriteByte(' ')
		}
		b.WriteString(low)
		n++
	}
	if b.Len() == 0 {
		return s
	}
	return s + " " + b.String()
}
