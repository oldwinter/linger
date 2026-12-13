package taskdelegation

import (
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestNormalizeWikiContextSelector(t *testing.T) {
	t.Parallel()

	if got, err := NormalizeWikiContextSelector("  auto  "); err != nil || got != "auto" {
		t.Fatalf("auto selector = (%q, %v), want (auto, nil)", got, err)
	}
	if got, err := NormalizeWikiContextSelector("projects/lingerx"); err != nil || got != "projects/lingerx" {
		t.Fatalf("project key selector = (%q, %v), want (projects/lingerx, nil)", got, err)
	}
	if got, err := NormalizeWikiContextSelector(""); err != nil || got != "" {
		t.Fatalf("empty selector = (%q, %v), want ('', nil)", got, err)
	}
	for _, bad := range []string{"../secret", `projects\lingerx`, "bad\x00key", strings.Repeat("a", maxWikiContextSelectorRunes+1)} {
		if _, err := NormalizeWikiContextSelector(bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("NormalizeWikiContextSelector(%q) err = %v, want ErrInvalid", bad, err)
		}
	}
}

func TestSelectAndFormatWikiContextPagesExplicitAndAuto(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	candidates := []WikiContextCandidate{
		{
			PageKey:   "projects/lingerx.md",
			Content:   "# LingerX Platform\n\nPostgreSQL-first architecture with River background queues and Personal Wiki.",
			UpdatedAt: now,
		},
		{
			PageKey:   "adrs/river-queue.md",
			Content:   "# ADR: River Queue for LingerX\n\nChosen over Redis to keep single-database transactional enqueueing.",
			UpdatedAt: now.Add(-time.Hour),
		},
		{
			PageKey:   "runbooks/migration-recovery.md",
			Content:   "# Migration Recovery Runbook\n\nVerify max+1 migration numbering before merging schema changes.",
			UpdatedAt: now.Add(-2 * time.Hour),
		},
		{
			PageKey:   "topics/cooking-notes.md",
			Content:   "# Sourdough Baking\n\nHydration ratio 75 percent with overnight fermentation.",
			UpdatedAt: now,
		},
	}

	// Explicit slug matches primary project page plus related ADR mentioning the slug.
	block, mounted := SelectAndFormatWikiContextPages("lingerx", "Refactor queue", "Update worker retries", candidates, 2000)
	if len(mounted) < 2 || mounted[0] != "projects/lingerx" || mounted[1] != "adrs/river-queue" {
		t.Fatalf("explicit lingerx mounted = %#v, want [projects/lingerx adrs/river-queue]", mounted)
	}
	if !strings.Contains(block, "## Mounted Personal Wiki Context") || !strings.Contains(block, "### LingerX Platform (`projects/lingerx`)") {
		t.Fatalf("unexpected explicit context block:\n%s", block)
	}
	if strings.Contains(block, "Sourdough") {
		t.Fatalf("unrelated page should not be mounted:\n%s", block)
	}

	// Auto mode matches migration runbook from task name and requirement keywords.
	autoBlock, autoMounted := SelectAndFormatWikiContextPages(
		"auto",
		"Audit SQL migration recovery",
		"Ensure schema changes verify numbering before merging.",
		candidates,
		2000,
	)
	if len(autoMounted) == 0 || autoMounted[0] != "runbooks/migration-recovery" {
		t.Fatalf("auto mounted = %#v, want runbooks/migration-recovery first", autoMounted)
	}
	if utf8.RuneCountInString(autoBlock) > 2000 {
		t.Fatalf("auto block exceeded budget: %d > 2000", utf8.RuneCountInString(autoBlock))
	}

	// Respects tight rune budget without overflowing.
	tightBlock, tightMounted := SelectAndFormatWikiContextPages("lingerx", "t", "r", candidates, 340)
	if len(tightMounted) == 0 || utf8.RuneCountInString(tightBlock) > 340 {
		t.Fatalf("tight budget failed: mounted=%v len=%d", tightMounted, utf8.RuneCountInString(tightBlock))
	}
}
