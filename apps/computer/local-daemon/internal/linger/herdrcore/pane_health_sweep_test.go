package herdrcore

import (
	"context"
	"strings"
	"testing"
	"time"
	"unsafe"
)

func TestPaneHealthSweepIdleClearsScreenPreservesHealthThenEvictsOrphan(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 25, 15, 0, 0, 0, time.UTC)
	eval := NewPaneHealthEvaluator(PaneHealthOptions{
		Now:     func() time.Time { return now },
		HomeDir: t.TempDir(),
	})

	bigScreen := strings.Repeat("normal output line\n", 40) + "You've hit your 5-hour limit; resets at 2026-12-25T20:00:00Z\n"
	term := Terminal{
		Address:   "t1",
		State:     TerminalStateLive,
		CreatedMS: 1000,
		Turn:      1,
		Screen:    bigScreen,
	}

	res := eval.Evaluate(context.Background(), term, nil)
	if res.Health.Kind != PaneHealthUsageLimit {
		t.Fatalf("expected usage_limit, got %+v", res.Health)
	}
	if eval.CacheLen() != 1 {
		t.Fatalf("expected 1 cached entry, got %d", eval.CacheLen())
	}

	// At 1m (<2m): nothing cleared.
	now = now.Add(1 * time.Minute)
	cleared, removed := eval.SweepIdle(2 * time.Minute)
	if cleared != 0 || removed != 0 {
		t.Fatalf("expected (0, 0) at 1m, got (%d, %d)", cleared, removed)
	}

	// At 3m (>=2m, <10m): screenText cleared while cached PaneHealth stays usable!
	now = now.Add(2 * time.Minute)
	cleared, removed = eval.SweepIdle(2 * time.Minute)
	if cleared != 1 || removed != 0 {
		t.Fatalf("expected (1, 0) at 3m, got (%d, %d)", cleared, removed)
	}
	eval.mu.Lock()
	entry := eval.cache["t1"]
	screenCleared := entry != nil && entry.screenText == "" && !entry.hasScreen
	eval.mu.Unlock()
	if !screenCleared {
		t.Fatalf("expected screenText cleared and hasScreen=false")
	}

	// ApplyCached still returns the computed PaneHealth without I/O.
	applied := eval.ApplyCached(Terminal{
		Address:   "t1",
		State:     TerminalStateLive,
		CreatedMS: 1000,
		Turn:      1,
	})
	if applied.Health == nil || applied.Health.Kind != PaneHealthUsageLimit {
		t.Fatalf("expected cached usage_limit preserved after screenText clear, got %+v", applied.Health)
	}

	// ApplyCached refreshed lastAccess; advance 10m with no access -> orphan deleted.
	now = now.Add(10 * time.Minute)
	cleared, removed = eval.SweepIdle(2 * time.Minute)
	if cleared != 0 || removed != 1 {
		t.Fatalf("expected (0, 1) at 10m idle, got (%d, %d)", cleared, removed)
	}
	if eval.CacheLen() != 0 {
		t.Fatalf("expected CacheLen == 0 after orphan sweep, got %d", eval.CacheLen())
	}
}

func TestPaneHealthStringsCloneReleasesBackingBuffer(t *testing.T) {
	t.Parallel()

	// Build a single >64 KiB line with no ANSI codes so stripANSI and lastNonEmptyLines
	// would otherwise alias directly into the giant source string's backing array.
	padding := strings.Repeat("x", 64<<10)
	raw := padding + " usage limit reached; resets at 2026-12-25T21:00:00Z; run claude --resume sess-12345"

	rawStart := uintptr(unsafe.Pointer(unsafe.StringData(raw)))
	rawEnd := rawStart + uintptr(len(raw))
	aliasesRaw := func(s string) bool {
		if len(s) == 0 {
			return false
		}
		ptr := uintptr(unsafe.Pointer(unsafe.StringData(s)))
		return ptr >= rawStart && ptr < rawEnd
	}

	extracted := extractLineContaining(raw, len(padding)+5)
	if aliasesRaw(extracted) {
		t.Fatalf("extractLineContaining pinned the 64 KiB backing buffer")
	}

	health := classifyHealthText(raw, "")
	if health.Kind != PaneHealthUsageLimit {
		t.Fatalf("expected usage_limit, got %+v", health)
	}
	if health.ResetAt != "2026-12-25T21:00:00Z" || health.ResumeCmd != "claude --resume sess-12345" || health.Message == "" {
		t.Fatalf("unexpected extracted health fields: %+v", health)
	}
	if aliasesRaw(health.ResetAt) {
		t.Fatalf("ResetAt pinned the 64 KiB backing buffer")
	}
	if aliasesRaw(health.ResumeCmd) {
		t.Fatalf("ResumeCmd pinned the 64 KiB backing buffer")
	}
	if aliasesRaw(health.Message) {
		t.Fatalf("Message pinned the 64 KiB backing buffer")
	}
}
