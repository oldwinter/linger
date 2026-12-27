package app

import (
	"strings"
	"testing"
)

func TestParseWikiExcludePageKeys(t *testing.T) {
	t.Parallel()
	if keys, ok := parseWikiExcludePageKeys(nil); !ok || len(keys) != 0 {
		t.Fatalf("nil exclude got keys=%v ok=%v", keys, ok)
	}
	raw := " projects/atlas.md, contacts/maya.md , projects/atlas.md , "
	keys, ok := parseWikiExcludePageKeys(&raw)
	if !ok || len(keys) != 2 || keys[0] != "projects/atlas.md" || keys[1] != "contacts/maya.md" {
		t.Fatalf("unexpected parsed excludes: keys=%v ok=%v", keys, ok)
	}
	oversized := strings.Repeat("a", maxWikiExcludeQueryBytes+1)
	if _, ok := parseWikiExcludePageKeys(&oversized); ok {
		t.Fatal("oversized exclude query was accepted")
	}
}
