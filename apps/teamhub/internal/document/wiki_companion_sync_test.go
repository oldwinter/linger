package document

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestNormalizeCompanionWikiPageKey(t *testing.T) {
	t.Parallel()

	valid := map[string]string{
		"index.md":                         "index.md",
		"/topics/Architecture.MD":          "topics/architecture.md",
		"  topics\\Sub-Topic\\note_1.md  ": "topics/sub-topic/note_1.md",
		"topics/Dossier.conflict-DeviceBeta-20261213T180000Z.md": "topics/dossier.conflict-devicebeta-20261213t180000z.md",
		"projects/2026/q4-review.md":                             "projects/2026/q4-review.md",
	}
	for raw, want := range valid {
		got, ok := normalizeCompanionWikiPageKey(raw)
		if !ok || got != want {
			t.Fatalf("normalizeCompanionWikiPageKey(%q) = (%q, %v), want (%q, true)", raw, got, ok, want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"/",
		"topics/no-extension",
		"../secret.md",
		"topics/../secret.md",
		"topics/./note.md",
		"topics//double.md",
		".hidden.md",
		"topics/space in name.md",
		strings.Repeat("a", 510) + ".md",
	}
	for _, raw := range invalid {
		if got, ok := normalizeCompanionWikiPageKey(raw); ok {
			t.Fatalf("normalizeCompanionWikiPageKey(%q) unexpectedly accepted as %q", raw, got)
		}
	}
}

func TestApplyCompanionWikiPagesInputValidation(t *testing.T) {
	t.Parallel()
	var nilSvc *Service
	if err := nilSvc.ApplyCompanionWikiPages(context.Background(), "ten_1", "acct_1", []CompanionWikiPageWrite{
		{PageKey: "index.md", Markdown: []byte("# Index")},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Service ApplyCompanionWikiPages err = %v, want ErrInvalidInput", err)
	}
}
