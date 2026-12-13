package taskdelegation

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestNormalizeWikiContextSelector(t *testing.T) {
	t.Parallel()

	valid := map[string]string{
		"":                           "",
		"   ":                        "",
		"  auto  ":                   "auto",
		"AUTO":                       "auto",
		"projects/lingerx":           "projects/lingerx",
		"/projects/lingerx.md":       "projects/lingerx",
		"projects/alpha-secret.md/":  "projects/alpha-secret",
		"projects/lingerx/index":     "projects/lingerx",
		"projects/lingerx/index/":    "projects/lingerx",
		"projects/lingerx/index.md/": "projects/lingerx",
		"Projects/LingerX":           "projects/lingerx",
		"/Projects/LingerX.MD/":      "projects/lingerx",
	}
	for raw, want := range valid {
		if got, err := NormalizeWikiContextSelector(raw); err != nil || got != want {
			t.Fatalf("NormalizeWikiContextSelector(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
		}
	}
	invalid := []string{
		"/",
		"///",
		".md",
		".MD",
		"/.md",
		"///.md",
		"/.md/",
		".md/",
		"projects/.md",
		"projects//lingerx",
		".",
		"/.",
		"./projects",
		"../secret",
		`projects\lingerx`,
		"bad\x00key",
		strings.Repeat("a", maxWikiContextSelectorRunes+1),
	}
	for _, bad := range invalid {
		if got, err := NormalizeWikiContextSelector(bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("NormalizeWikiContextSelector(%q) = (%q, %v), want ErrInvalid", bad, got, err)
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

func TestSelectAndFormatWikiContextPagesRejectsDegenerateWildcardsAndNormalizesTrailingSlashes(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	candidates := []WikiContextCandidate{
		{
			PageKey:   "projects/alpha-secret.md",
			Content:   "# Alpha Secret\n\nConfidential roadmap notes.",
			UpdatedAt: now,
		},
		{
			PageKey:   "adrs/db-creds.md",
			Content:   "# DB Creds ADR\n\nPrivate database rotation policy.",
			UpdatedAt: now.Add(-time.Minute),
		},
		{
			PageKey:   "topics/personal-health.md",
			Content:   "# Personal Health\n\nPrivate annual checkup records.",
			UpdatedAt: now.Add(-2 * time.Minute),
		},
	}

	// Degenerate selectors must never collapse to "" and wildcard-dump private pages.
	for _, selector := range []string{"/", "///", ".md", "/.md", "///.md", "/.md/", "projects/.md", "../secret", "."} {
		block, mounted := SelectAndFormatWikiContextPages(selector, "Task", "Req", candidates, 2000)
		if block != "" || len(mounted) != 0 {
			t.Fatalf("degenerate selector %q leaked pages: mounted=%v block=%q", selector, mounted, block)
		}
	}

	// Trailing-slash and mixed-case selectors must normalize and match cleanly.
	for _, selector := range []string{"projects/alpha-secret.md/", "/Projects/Alpha-Secret.MD/", "projects/alpha-secret/index/"} {
		block, mounted := SelectAndFormatWikiContextPages(selector, "Task", "Req", candidates, 2000)
		if len(mounted) != 1 || mounted[0] != "projects/alpha-secret" || !strings.Contains(block, "Confidential roadmap notes.") {
			t.Fatalf("selector %q mounted=%v block=%q, want projects/alpha-secret", selector, mounted, block)
		}
	}
}

func TestCompactWikiContextExcerptHandlesLeadingHorizontalRuleAndEmptyFrontmatterOnlyPages(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)

	// 1. Leading horizontal rule "---" without closing frontmatter must preserve the full body.
	hrCandidates := []WikiContextCandidate{
		{
			PageKey:   "projects/hr-page.md",
			Content:   "---\n# Architecture Overview\n\nCritical details about failover and recovery.",
			UpdatedAt: now,
		},
		{
			PageKey:   "projects/hr-two-sections.md",
			Content:   "---\n# Architecture Overview\n\nCritical section one.\n\n---\n\nCritical section two.",
			UpdatedAt: now.Add(-time.Minute),
		},
		{
			PageKey:   "projects/valid-fm.md",
			Content:   "---\ntitle: Valid FM\ntags: [internal]\n---\n\n# Valid FM\n\nActual body content.",
			UpdatedAt: now.Add(-2 * time.Minute),
		},
		{
			PageKey:   "projects/empty-fm-only.md",
			Content:   "---\ntitle: Empty Only\n---\n",
			UpdatedAt: now.Add(-3 * time.Minute),
		},
	}

	block, mounted := SelectAndFormatWikiContextPages("projects/hr-page", "t", "r", hrCandidates, 2000)
	if len(mounted) != 1 || mounted[0] != "projects/hr-page" {
		t.Fatalf("leading hr mounted=%v, want [projects/hr-page]", mounted)
	}
	if !strings.Contains(block, "Critical details about failover and recovery.") {
		t.Fatalf("leading horizontal rule wiped excerpt body:\n%s", block)
	}

	twoBlock, twoMounted := SelectAndFormatWikiContextPages("projects/hr-two-sections", "t", "r", hrCandidates, 2000)
	if len(twoMounted) != 1 || !strings.Contains(twoBlock, "Critical section one.") || !strings.Contains(twoBlock, "Critical section two.") {
		t.Fatalf("leading hr with later section divider lost body:\n%s", twoBlock)
	}

	fmBlock, fmMounted := SelectAndFormatWikiContextPages("projects/valid-fm", "t", "r", hrCandidates, 2000)
	if len(fmMounted) != 1 || strings.Contains(fmBlock, "tags:") || !strings.Contains(fmBlock, "Actual body content.") {
		t.Fatalf("valid YAML frontmatter was not stripped cleanly:\n%s", fmBlock)
	}

	// Frontmatter-only page yields an empty excerpt and must be skipped rather than occupying a mount slot.
	emptyBlock, emptyMounted := SelectAndFormatWikiContextPages("projects/empty-fm-only", "t", "r", hrCandidates, 2000)
	if emptyBlock != "" || len(emptyMounted) != 0 {
		t.Fatalf("frontmatter-only page should be skipped, got mounted=%v block=%q", emptyMounted, emptyBlock)
	}
}

func TestResolvePersonalWikiMountAccessEnforcesUserArtifactOwnerBinding(t *testing.T) {
	t.Parallel()

	ctx := context.Background()

	// 1. Nil Principal is rejected fail-closed.
	if _, _, err := resolvePersonalWikiMountAccessInTx(ctx, nil, agentauth.Authorization{}, "actor_sponsor_1", false); !errors.Is(err, ErrForbidden) {
		t.Fatalf("nil principal err = %v, want ErrForbidden", err)
	}

	// 2. Unbound general Agent (UserArtifactOwnerActorID == "") MUST be rejected even when SponsorActorID matches.
	unboundAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentActorID:             "actor_general_1",
			AgentType:                "general",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "",
		},
		RoomID: "room_1",
	}
	if _, _, err := resolvePersonalWikiMountAccessInTx(ctx, nil, unboundAuth, "actor_sponsor_1", false); !errors.Is(err, ErrForbidden) {
		t.Fatalf("unbound general agent err = %v, want ErrForbidden", err)
	}

	// 3. Mismatched UserArtifactOwnerActorID vs SponsorActorID MUST be rejected fail-closed.
	mismatchAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentActorID:             "actor_bound_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "actor_other_human",
		},
		RoomID: "room_1",
	}
	if _, _, err := resolvePersonalWikiMountAccessInTx(ctx, nil, mismatchAuth, "actor_sponsor_1", false); !errors.Is(err, ErrForbidden) {
		t.Fatalf("mismatched owner err = %v, want ErrForbidden", err)
	}

	// 4. Bound Agent under external non-Owner taint skips mounting without error.
	boundAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentActorID:             "actor_bound_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "actor_sponsor_1",
		},
		RoomID: "room_1",
	}
	owner, allow, err := resolvePersonalWikiMountAccessInTx(ctx, nil, boundAuth, "actor_sponsor_1", true)
	if err != nil || allow || owner != "" {
		t.Fatalf("tainted bound agent = (%q, %v, %v), want ('', false, nil)", owner, allow, err)
	}

	// 5. Direct MountPersonalWikiContextInTx rejects degenerate selectors even when queries == nil.
	if _, _, err := MountPersonalWikiContextInTx(ctx, nil, "tenant_1", "actor_sponsor_1", "/", "Task", "Req", false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("MountPersonalWikiContextInTx('/') err = %v, want ErrInvalid", err)
	}
	if _, _, err := MountPersonalWikiContextInTx(ctx, nil, "tenant_1", "actor_sponsor_1", "/.md", "Task", "Req", false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("MountPersonalWikiContextInTx('/.md') err = %v, want ErrInvalid", err)
	}
}

func TestWikiContextUsesMarkdownFrontmatterHeadingAndDocumentTitleFallback(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	candidates := []WikiContextCandidate{
		{
			PageKey: "adrs/storage-engine.md",
			Title:   "storage-engine.md",
			Content: "---\ntitle: Ignored FM\nupdated_at: 2026-12-13\n---\n\n# Postgres Advisory Lock Architecture\n\nAll single-writer leases use advisory transactions.",
			// Flattened search text lacks markdown heading syntax.
			SearchText: "Postgres Advisory Lock Architecture All single-writer leases use advisory transactions.",
			UpdatedAt:  now,
		},
		{
			PageKey:   "runbooks/fallback-plain.md",
			Title:     "Failover Playbook.md",
			Content:   "Flattened search text without heading marker describing failover checklist steps.",
			UpdatedAt: now.Add(-time.Minute),
		},
	}

	block, mounted := SelectAndFormatWikiContextPages("auto", "Audit advisory lock architecture", "Check lease handling", candidates, 2000)
	if len(mounted) == 0 || mounted[0] != "adrs/storage-engine" {
		t.Fatalf("mounted = %v, want adrs/storage-engine first via H1 title boost", mounted)
	}
	if !strings.Contains(block, "### Postgres Advisory Lock Architecture (`adrs/storage-engine`)") {
		t.Fatalf("expected H1 heading after YAML frontmatter, got:\n%s", block)
	}
	if strings.Contains(block, "updated_at:") {
		t.Fatalf("YAML frontmatter leaked into mounted context:\n%s", block)
	}

	fallbackBlock, fallbackMounted := SelectAndFormatWikiContextPages("runbooks/fallback-plain", "Task", "Req", candidates, 2000)
	if len(fallbackMounted) != 1 || !strings.Contains(fallbackBlock, "### Failover Playbook (`runbooks/fallback-plain`)") {
		t.Fatalf("expected cleaned document title fallback without .md suffix, got:\n%s", fallbackBlock)
	}
}
