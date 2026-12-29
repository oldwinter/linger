package workitem

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestDeliverablesNormalizationAndCodec(t *testing.T) {
	t.Parallel()

	encoded, err := EncodeDeliverables([]Deliverable{
		{Kind: " pr ", Label: " PR #850 ", Ref: " https://github.com/oldwinter/linger/pull/850 ", Summary: " Rollout PR "},
		{Kind: "report", Label: "Audit", Ref: "docs/audit.md"},
	})
	if err != nil {
		t.Fatalf("EncodeDeliverables failed: %v", err)
	}
	decoded := DecodeDeliverables(encoded)
	if len(decoded) != 2 || decoded[0].Kind != "pr" || decoded[0].Label != "PR #850" || decoded[1].Kind != "report" {
		t.Fatalf("unexpected decoded deliverables: %+v", decoded)
	}

	if _, err := NormalizeDeliverables([]Deliverable{{Kind: "invalid", Label: "Bad"}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for invalid kind, got %v", err)
	}
	if _, err := NormalizeDeliverables([]Deliverable{{Kind: "pr", Label: "   "}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for blank label, got %v", err)
	}
	tooMany := make([]Deliverable, maxDeliverablesCount+1)
	for i := range tooMany {
		tooMany[i] = Deliverable{Kind: "file", Label: "f"}
	}
	if _, err := NormalizeDeliverables(tooMany); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for >%d deliverables, got %v", maxDeliverablesCount, err)
	}
}

func TestNormalizeTransitionForceValidation(t *testing.T) {
	t.Parallel()

	if _, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "resolved",
		Force:           true,
		ForceReason:     "   ",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("force=true with blank reason should fail with ErrInvalid, got %v", err)
	}

	if _, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "in_progress",
		Force:           true,
		ForceReason:     "not resolving",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("force=true on non-resolved state should fail with ErrInvalid, got %v", err)
	}

	if _, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "resolved",
		Force:           false,
		ForceReason:     "unexpected reason",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("force_reason without force=true should fail with ErrInvalid, got %v", err)
	}

	if _, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "resolved",
		Force:           true,
		ForceReason:     strings.Repeat("x", maxForceCloseReasonRunes+1),
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized force_reason should fail with ErrInvalid, got %v", err)
	}

	ok, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 2,
		State:           "resolved",
		Force:           true,
		ForceReason:     "  Superseded by PR #851  ",
	})
	if err != nil || !ok.Force || ok.ForceReason != "Superseded by PR #851" {
		t.Fatalf("unexpected valid force transition result: %+v err=%v", ok, err)
	}
}

func TestOpenWorkErrorBehavior(t *testing.T) {
	t.Parallel()

	err := &OpenWorkError{
		WorkItemID:          "wi_parent",
		BlockingDecisionIDs: []string{"dec_1"},
		BlockingChildren:    []BlockingChildItem{{ID: "wi_child", Number: 7, Title: "Subtask", State: "in_progress"}},
		ActiveTaskStatus:    "running",
	}
	if !errors.Is(err, ErrConflict) {
		t.Fatal("OpenWorkError must wrap ErrConflict")
	}
	if !err.HasBlockers() {
		t.Fatal("expected HasBlockers() == true")
	}
	if ids := err.BlockingChildIDs(); len(ids) != 1 || ids[0] != "wi_child" {
		t.Fatalf("unexpected BlockingChildIDs: %+v", ids)
	}
	msg := err.Error()
	for _, want := range []string{"1 open decision(s)", "1 unresolved child item(s)", "active task execution (running)"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("OpenWorkError.Error() = %q, missing %q", msg, want)
		}
	}

	hiddenOnly := &OpenWorkError{
		WorkItemID:               "wi_parent_hidden",
		HiddenBlockingChildCount: 2,
	}
	if !hiddenOnly.HasBlockers() {
		t.Fatal("hidden-only OpenWorkError must report HasBlockers() == true")
	}
	if ids := hiddenOnly.BlockingChildIDs(); len(ids) != 0 {
		t.Fatalf("hidden-only BlockingChildIDs() = %+v, want empty", ids)
	}
	if got := hiddenOnly.Error(); !strings.Contains(got, "2 unresolved child item(s)") {
		t.Fatalf("hidden-only Error() = %q, want 2 unresolved child item(s)", got)
	}

	mixed := &OpenWorkError{
		WorkItemID:               "wi_parent_mixed",
		BlockingChildren:         []BlockingChildItem{{ID: "wi_vis", Number: 4, Title: "Visible", State: "open"}},
		HiddenBlockingChildCount: 1,
	}
	if ids := mixed.BlockingChildIDs(); len(ids) != 1 || ids[0] != "wi_vis" {
		t.Fatalf("mixed BlockingChildIDs() = %+v, want [wi_vis]", ids)
	}
	if got := mixed.Error(); !strings.Contains(got, "2 unresolved child item(s)") {
		t.Fatalf("mixed Error() = %q, want 2 unresolved child item(s)", got)
	}
}

type fakeWaitingWatchdogStore struct {
	now          time.Time
	candidates   []WaitingWatchdogCandidate
	notifyResult map[string]bool
	notifyErr    map[string]error
	seenCutoff   time.Time
	notifiedIDs  []string
}

func (f *fakeWaitingWatchdogStore) DatabaseNow(context.Context) (time.Time, error) {
	return f.now, nil
}

func (f *fakeWaitingWatchdogStore) ListStrandedWaitingWorkItems(_ context.Context, _, cutoff time.Time, _ int32) ([]WaitingWatchdogCandidate, error) {
	f.seenCutoff = cutoff
	return f.candidates, nil
}

func (f *fakeWaitingWatchdogStore) NotifyStrandedWaitingWorkItem(_ context.Context, c WaitingWatchdogCandidate, _, _ time.Time, _ time.Duration) (bool, error) {
	if err := f.notifyErr[c.WorkItemID]; err != nil {
		return false, err
	}
	if f.notifyResult[c.WorkItemID] {
		f.notifiedIDs = append(f.notifiedIDs, c.WorkItemID)
		return true, nil
	}
	return false, nil
}

func TestWaitingWatchdogSweepAndFormatting(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	st := &fakeWaitingWatchdogStore{
		now: now,
		candidates: []WaitingWatchdogCandidate{
			{WorkItemID: "wi_stranded", TenantID: "t1", Number: 10, Title: "Wait on review", WaitReason: "PR review"},
			{WorkItemID: "wi_raced", TenantID: "t1", Number: 11, Title: "Already updated"},
			{WorkItemID: "wi_err", TenantID: "t1", Number: 12, Title: "DB blip"},
		},
		notifyResult: map[string]bool{"wi_stranded": true, "wi_raced": false},
		notifyErr:    map[string]error{"wi_err": errors.New("boom")},
	}
	dog := NewWaitingWatchdogWithStore(st, WaitingWatchdogOptions{})
	stats, err := dog.Sweep(context.Background())
	if err == nil {
		t.Fatal("expected aggregated error from failed candidate")
	}
	if !st.seenCutoff.Equal(now.Add(-72 * time.Hour)) {
		t.Fatalf("cutoff = %s, want %s", st.seenCutoff, now.Add(-72*time.Hour))
	}
	if stats.Scanned != 3 || stats.Notified != 1 || stats.Skipped != 1 || stats.Failed != 1 {
		t.Fatalf("unexpected sweep stats: %+v", stats)
	}
	if len(st.notifiedIDs) != 1 || st.notifiedIDs[0] != "wi_stranded" {
		t.Fatalf("unexpected notified IDs: %+v", st.notifiedIDs)
	}

	withReason := FormatWaitingWatchdogNote("CI artifact", 72*time.Hour)
	if withReason != `Waited 72 hours on "CI artifact" with no active wake trigger.` {
		t.Fatalf("unexpected note with reason: %q", withReason)
	}
	withoutReason := FormatWaitingWatchdogNote("   ", 72*time.Hour)
	if withoutReason != "Waited 72 hours with no active wake trigger." {
		t.Fatalf("unexpected note without reason: %q", withoutReason)
	}
}
