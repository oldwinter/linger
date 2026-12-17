package agentruntimestate

import (
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestComputeConflictAwareUndoLatestRevisionRestoresExactly(t *testing.T) {
	target := store.AgentMemoryRevision{
		ID:            "amrev_2",
		Revision:      2,
		BeforeSummary: "Old summary",
		AfterSummary:  "New summary",
		BeforeMemory:  "## Preferences\n\n- Prefer concise diffs.\n",
		AfterMemory:   "## Preferences\n\n- Prefer verbose diffs.\n",
	}
	gotMemory, gotSummary, conflicts := computeConflictAwareUndo(
		target.AfterMemory,
		target.AfterSummary,
		target,
		nil,
	)
	if gotMemory != target.BeforeMemory || gotSummary != target.BeforeSummary || len(conflicts) != 0 {
		t.Fatalf("memory=%q summary=%q conflicts=%v", gotMemory, gotSummary, conflicts)
	}
}

func TestComputeConflictAwareUndoPreservesNewerEditsAndReportsConflicts(t *testing.T) {
	// Revision 2 added "- Use dark mode." and removed "- Legacy rule."
	// Revision 3 later added "- Deploy only on Tuesdays." and modified "- Use dark mode." by deleting it.
	target := store.AgentMemoryRevision{
		ID:            "amrev_2",
		Revision:      2,
		BeforeSummary: "Summary v1",
		AfterSummary:  "Summary v2",
		BeforeMemory:  "## Rules\n\n- Keep PRs small.\n- Legacy rule.\n",
		AfterMemory:   "## Rules\n\n- Keep PRs small.\n- Use dark mode.\n- Extra temp note.\n",
	}
	later := []store.AgentMemoryRevision{
		{
			ID:            "amrev_3",
			Revision:      3,
			BeforeSummary: "Summary v2",
			AfterSummary:  "Summary v3",
			BeforeMemory:  target.AfterMemory,
			AfterMemory:   "## Rules\n\n- Keep PRs small.\n- Extra temp note.\n- Deploy only on Tuesdays.\n",
		},
	}
	gotMemory, gotSummary, conflicts := computeConflictAwareUndo(
		later[0].AfterMemory,
		later[0].AfterSummary,
		target,
		later,
	)
	// "- Extra temp note." was untouched by later revisions -> removed.
	if strings.Contains(gotMemory, "- Extra temp note.") {
		t.Fatalf("expected untouched line from target revision to be removed, got:\n%s", gotMemory)
	}
	// "- Legacy rule." was removed by target and untouched later -> restored.
	if !strings.Contains(gotMemory, "- Legacy rule.") {
		t.Fatalf("expected removed line from target revision to be restored, got:\n%s", gotMemory)
	}
	// "- Deploy only on Tuesdays." added by later revision -> preserved.
	if !strings.Contains(gotMemory, "- Deploy only on Tuesdays.") {
		t.Fatalf("expected newer revision line to be preserved, got:\n%s", gotMemory)
	}
	// Summary was changed in later revision -> preserved.
	if gotSummary != "Summary v3" {
		t.Fatalf("summary = %q, want Summary v3", gotSummary)
	}
	// "- Use dark mode." was touched in later revision -> reported in skipped conflicts.
	if len(conflicts) != 1 || conflicts[0] != "- Use dark mode." {
		t.Fatalf("conflicts = %v, want [- Use dark mode.]", conflicts)
	}
}

func TestFormatWorkItemJournalLineAndRenderMonthlyJournals(t *testing.T) {
	when := time.Date(2026, 12, 4, 15, 30, 0, 0, time.UTC)
	line := FormatWorkItemJournalLine(WorkItemJournalParams{
		Number:           42,
		Title:            "Fix login\n  timeout\tbug",
		Resolution:       "completed",
		ExternalLinkRef:  "PR #251",
		ActorDisplayName: "Alice",
	}, when)
	want := "- 2026-12-04 [workitem #42] Fix login timeout bug (completed) · PR #251 · by Alice"
	if line != want {
		t.Fatalf("line = %q, want %q", line, want)
	}
	months, byMonth := RenderMonthlyJournals([]store.AgentMemoryJournalEntry{
		{MonthKey: "2026-12", EntryLine: line},
		{MonthKey: "2026-12", EntryLine: "- 2026-12-05 [workitem #43] Audit CI (completed)"},
		{MonthKey: "2026-11", EntryLine: "- 2026-11-30 [workitem #41] Prep release (completed)"},
	})
	if len(months) != 2 || months[0].Month != "2026-12" || months[0].EntryCount != 2 || months[1].Month != "2026-11" {
		t.Fatalf("months = %+v", months)
	}
	if !strings.HasPrefix(byMonth["2026-12"], "# Work Journal 2026-12\n\n- 2026-12-04") {
		t.Fatalf("unexpected markdown:\n%s", byMonth["2026-12"])
	}
}

func TestMemoryHistoryCursorRoundTrip(t *testing.T) {
	ts := time.Date(2026, 12, 4, 10, 0, 0, 123456000, time.UTC)
	encoded := encodeMemoryHistoryCursor(ts, "amrev_123")
	decoded, hasCursor, err := decodeMemoryHistoryCursor(encoded)
	if err != nil || !hasCursor || decoded.ID != "amrev_123" || !decoded.CreatedAt.Equal(ts) {
		t.Fatalf("decoded=%+v hasCursor=%v err=%v", decoded, hasCursor, err)
	}
	if _, _, err := decodeMemoryHistoryCursor("not-valid-base64!!!"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected invalid base64 cursor to return ErrInvalid, got %v", err)
	}
	for _, badJSON := range []string{
		`{"created_at":"2026-12-04T10:00:00Z","id":"amrev_\u0000bad"}`,
		"{\"created_at\":\"2026-12-04T10:00:00Z\",\"id\":\"amrev_\x00bad\"}",
		"{\"created_at\":\"2026-12-04T10:00:00Z\",\"id\":\"amrev_\xffbad\"}",
	} {
		raw := base64.RawURLEncoding.EncodeToString([]byte(badJSON))
		if _, _, err := decodeMemoryHistoryCursor(raw); !errors.Is(err, ErrInvalid) {
			t.Fatalf("expected NUL cursor %q to return ErrInvalid, got %v", badJSON, err)
		}
	}
}
