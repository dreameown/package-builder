package events

import (
	"strings"
	"testing"
)

func TestNormalizeFileID_BasenameDerivesFromPath(t *testing.T) {
	path := "users/uuid-1/documents/images.jpeg"
	got := NormalizeFileID("images.jpeg", path)
	if !strings.HasPrefix(got, "pathsha1:") {
		t.Fatalf("want pathsha1 prefix, got %q", got)
	}
	got2 := NormalizeFileID("", path)
	if got != got2 {
		t.Fatalf("empty id and basename id should match: %q vs %q", got, got2)
	}
}

func TestNormalizeFileID_ExplicitIDPreserved(t *testing.T) {
	path := "users/uuid-1/documents/images.jpeg"
	got := NormalizeFileID("stable-doc-id-7", path)
	if got != "stable-doc-id-7" {
		t.Fatalf("got %q want stable-doc-id-7", got)
	}
}
