package querynorm

import (
	"strings"
	"testing"
)

func TestTokens_Unicode(t *testing.T) {
	got := Tokens("cat with rabbit")
	if !containsAll(got, []string{"cat", "with", "rabbit"}) {
		t.Fatalf("got %#v", got)
	}
}

func TestTokens_DropsSingleAsciiArticle(t *testing.T) {
	got := Tokens("a cat")
	hasA := false
	for _, x := range got {
		if x == "a" {
			hasA = true
		}
	}
	if hasA || !containsAll(got, []string{"cat"}) {
		t.Fatalf("got %#v", got)
	}
}

func TestFTSMatchClause_UsesOR(t *testing.T) {
	got := FTSMatchClause("cat with rabbit")
	want := `"cat" OR "with" OR "rabbit"`
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestFTSNearChainClause_ChainsNEAR(t *testing.T) {
	got := FTSNearChainClause("sustainable agriculture", 10)
	want := `("sustainable" NEAR/10 "agriculture")`
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
	got2 := FTSNearChainClause("foo bar baz", 5)
	if got2 != `("foo" NEAR/5 "bar") AND ("bar" NEAR/5 "baz")` {
		t.Fatalf("got %q", got2)
	}
	if FTSNearChainClause("single", 3) != "" {
		t.Fatal("expected empty for single token")
	}
}

func TestFTSMatchClause_Single(t *testing.T) {
	if FTSMatchClause("hello") != `"hello"` {
		t.Fatalf("got %q", FTSMatchClause("hello"))
	}
}

func TestFTSMatchClause_SkipsPinyinForCJKToken(t *testing.T) {
	got := FTSMatchClause("猫")
	if got != `"猫"` {
		t.Fatalf("got %q", got)
	}
}

func TestAugmentPinyinForFTS_Beijing(t *testing.T) {
	s := AugmentPinyinForFTS("北京")
	if s == "" {
		t.Fatal("empty")
	}
	if !strings.Contains(s, "beijing") || !strings.Contains(s, "bei") || !strings.Contains(s, "jing") {
		t.Fatalf("got %q", s)
	}
}

func TestAugmentPinyinForFTS_NoCJK(t *testing.T) {
	if AugmentPinyinForFTS("report only") != "" {
		t.Fail()
	}
}

func TestTokens_CJKRuns(t *testing.T) {
	// gse search mode splits unknown compounds; at minimum both characters must be covered.
	got := Tokens("猫兔")
	if len(got) < 1 {
		t.Fatalf("got %#v", got)
	}
	flat := strings.Join(got, "")
	if !strings.Contains(flat, "猫") || !strings.Contains(flat, "兔") {
		t.Fatalf("missing han in %#v", got)
	}
}

func TestContainsCJK(t *testing.T) {
	if !ContainsCJK("cat 猫") || ContainsCJK("cat") {
		t.Fail()
	}
}

func TestEmbedAuxPhrase_JoinsTokens(t *testing.T) {
	got := EmbedAuxPhrase("Bright cat")
	if got != "bright cat" {
		t.Fatalf("%q", got)
	}
}

func TestEmbedBridgePhrases_Cat(t *testing.T) {
	t.Setenv("NAS_MM_SEARCH_QUERY_BRIDGE", "")
	got := EmbedBridgePhrases("猫")
	if len(got) < 1 {
		t.Fatalf("got %#v", got)
	}
	joined := strings.Join(got, " ")
	if !strings.Contains(joined, "cat") {
		t.Fatalf("got %#v", got)
	}
}

func TestEmbedBridgePhrases_EnvOverride(t *testing.T) {
	t.Setenv("NAS_MM_SEARCH_QUERY_BRIDGE", "仓鼠=hamster rodent")
	got := EmbedBridgePhrases("我的仓鼠")
	if len(got) < 1 || !strings.Contains(strings.Join(got, " "), "hamster") {
		t.Fatalf("got %#v", got)
	}
}

func containsAll(haystack []string, need []string) bool {
	j := strings.Join(haystack, "\x00") + "\x00"
	for _, n := range need {
		if !strings.Contains("\x00"+j, "\x00"+n+"\x00") {
			return false
		}
	}
	return true
}
