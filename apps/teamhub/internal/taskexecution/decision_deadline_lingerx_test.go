package taskexecution

import (
	"context"
	"testing"
	"time"
)

func TestHumanApprovalDecisionDeadlineExtension(t *testing.T) {
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)

	t.Run("extends deadline by exact human wait duration", func(t *testing.T) {
		wait := ClampHumanApprovalWaitDuration(base, base.Add(18*time.Minute), 0)
		if wait != 18*time.Minute {
			t.Fatalf("wait = %s, want 18m", wait)
		}
		deadline := base.Add(30 * time.Minute)
		extended, ok := ExtendAttemptDeadlineForWait(deadline, wait, 0)
		if !ok {
			t.Fatal("expected deadline extension")
		}
		want := base.Add(48 * time.Minute)
		if !extended.Equal(want) {
			t.Fatalf("extended = %s, want %s", extended, want)
		}
	})

	t.Run("caps extension at 24h ceiling", func(t *testing.T) {
		wait := ClampHumanApprovalWaitDuration(base, base.Add(40*time.Hour), 0)
		if wait != MaxHumanApprovalDeadlineExtension {
			t.Fatalf("wait = %s, want %s", wait, MaxHumanApprovalDeadlineExtension)
		}
		deadline := base.Add(1 * time.Hour)
		extended, ok := ExtendAttemptDeadlineForWait(deadline, 40*time.Hour, 0)
		if !ok {
			t.Fatal("expected capped deadline extension")
		}
		want := deadline.Add(MaxHumanApprovalDeadlineExtension)
		if !extended.Equal(want) {
			t.Fatalf("extended = %s, want %s", extended, want)
		}
	})

	t.Run("ignores non-positive waits and zero deadlines", func(t *testing.T) {
		if wait := ClampHumanApprovalWaitDuration(base, base, 0); wait != 0 {
			t.Fatalf("zero wait = %s, want 0", wait)
		}
		if wait := ClampHumanApprovalWaitDuration(base, base.Add(-5*time.Minute), 0); wait != 0 {
			t.Fatalf("negative wait = %s, want 0", wait)
		}
		if _, ok := ExtendAttemptDeadlineForWait(time.Time{}, 10*time.Minute, 0); ok {
			t.Fatal("zero deadline should not extend")
		}
		if _, ok := ExtendAttemptDeadlineForWait(base, 0, 0); ok {
			t.Fatal("zero wait should not extend")
		}
	})

	t.Run("nil service or empty identifiers safely no-op", func(t *testing.T) {
		var nilSvc *Service
		if d, err := nilSvc.ExtendRunningAttemptDeadlineForHumanDecision(context.Background(), "t1", "task1", "dec1"); err != nil || d != 0 {
			t.Fatalf("nil service got (%s, %v), want (0, nil)", d, err)
		}
		svc := New(nil)
		if d, err := svc.ExtendRunningAttemptDeadlineForHumanDecision(context.Background(), "", "task1", "dec1"); err != nil || d != 0 {
			t.Fatalf("empty tenant got (%s, %v), want (0, nil)", d, err)
		}
	})
}
