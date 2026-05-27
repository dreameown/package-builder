package querynorm

import (
	"strings"
	"unicode"

	"github.com/mozillazg/go-pinyin"
)

const maxPinyinSourceRunes = maxFTSIndexAugmentRunes
const maxPinyinTokensTotal = maxFTSIndexAugmentTokens

func hanSubstringGroups(s string) []string {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	rs := []rune(s)
	if len(rs) > maxPinyinSourceRunes {
		rs = rs[:maxPinyinSourceRunes]
	}
	var out []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		out = append(out, cur.String())
		cur.Reset()
	}
	for _, r := range rs {
		if unicode.Is(unicode.Han, r) || (r >= cjkCompatLo && r <= cjkCompatHi) {
			cur.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	return out
}

// AugmentPinyinForFTS appends space-separated toneless pinyin tokens for Han runs in plain
// text (LazyPinyin per character): glued whole-run tokens plus individual syllables for OR-style FTS recall.
func AugmentPinyinForFTS(originalPlain string) string {
	originalPlain = strings.TrimSpace(originalPlain)
	if originalPlain == "" || !ContainsCJK(originalPlain) {
		return ""
	}
	groups := hanSubstringGroups(originalPlain)
	if len(groups) == 0 {
		return ""
	}
	pyArgs := pinyin.NewArgs()
	pyArgs.Style = pinyin.Normal

	seen := make(map[string]struct{})
	var parts []string

	for _, g := range groups {
		g = strings.TrimSpace(g)
		if g == "" {
			continue
		}
		lazy := pinyin.LazyPinyin(g, pyArgs)
		if len(lazy) == 0 {
			continue
		}
		syls := make([]string, 0, len(lazy))
		for _, p := range lazy {
			p = strings.ToLower(strings.TrimSpace(p))
			if p == "" || strings.IndexByte(p, ' ') >= 0 {
				continue
			}
			syls = append(syls, p)
		}
		if len(syls) == 0 {
			continue
		}
		glued := strings.Join(syls, "")
		emit := func(key string) {
			if key == "" || len(key) > 48 {
				return
			}
			if _, ok := seen[key]; ok {
				return
			}
			seen[key] = struct{}{}
			parts = append(parts, key)
		}
		if len(glued) >= 2 {
			emit(glued)
		}
		for _, syl := range syls {
			emit(syl)
		}
		if len(parts) >= maxPinyinTokensTotal {
			break
		}
	}
	if len(parts) == 0 {
		return ""
	}
	return strings.Join(parts, " ")
}
