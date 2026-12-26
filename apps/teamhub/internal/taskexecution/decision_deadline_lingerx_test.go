package taskexecution

import (
	"context"
	"testing"
	"time"
)

func TestHumanApprovalDecisionDeadlineExtension(t *testing.T) {
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	tsPtr := func(at time.Time) *time.Time { return &at }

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

	t.Run("expired approval credits its full wait duration", func(t *testing.T) {
		attemptStart := base
		baseBudget := 30 * time.Minute
		origDeadline := attemptStart.Add(baseBudget)
		// Approval opened at +5m and expired at +15m (10m wait).
		windows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-expired-1",
				Status:    "expired",
				CreatedAt: attemptStart.Add(5 * time.Minute),
				SettledAt: tsPtr(attemptStart.Add(15 * time.Minute)),
				ExpiresAt: tsPtr(attemptStart.Add(15 * time.Minute)),
			},
		}
		// At +35m (past original 30m deadline, within 40m effective deadline),
		// reconciler MUST NOT time out and MUST bump deadline_at to +40m.
		eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, origDeadline, baseBudget, windows, attemptStart.Add(35*time.Minute))
		if eval.TimedOut {
			t.Fatalf("attempt wrongly timed out at +35m after 10m expired approval: %+v", eval)
		}
		wantDeadline := attemptStart.Add(40 * time.Minute)
		if !eval.EffectiveDeadline.Equal(wantDeadline) {
			t.Fatalf("EffectiveDeadline = %s, want %s", eval.EffectiveDeadline, wantDeadline)
		}
		if eval.ShouldExtendDeadlineTo == nil || !eval.ShouldExtendDeadlineTo.Equal(wantDeadline) {
			t.Fatalf("ShouldExtendDeadlineTo = %v, want %s", eval.ShouldExtendDeadlineTo, wantDeadline)
		}
		// At +40m, active budget is genuinely exhausted -> times out.
		evalLate := EvaluateHumanApprovalAttemptDeadline(attemptStart, origDeadline, baseBudget, windows, attemptStart.Add(40*time.Minute))
		if !evalLate.TimedOut {
			t.Fatalf("expected timeout once effective deadline (+40m) reached: %+v", evalLate)
		}
	})

	t.Run("pending approval crossing original deadline_at is NOT killed while 24h ceiling still times out", func(t *testing.T) {
		attemptStart := base
		baseBudget := 10 * time.Minute
		origDeadline := attemptStart.Add(baseBudget)
		// Approval opened at +2m (8m active budget remaining) and is still pending at +15m.
		windows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-pending-1",
				Status:    "pending",
				CreatedAt: attemptStart.Add(2 * time.Minute),
			},
		}
		eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, origDeadline, baseBudget, windows, attemptStart.Add(15*time.Minute))
		if eval.TimedOut {
			t.Fatalf("pending approval crossing original deadline_at must NOT time out: %+v", eval)
		}
		if !eval.HasPendingApproval {
			t.Fatal("expected HasPendingApproval=true")
		}
		if eval.ShouldExtendDeadlineTo == nil || !eval.ShouldExtendDeadlineTo.After(attemptStart.Add(15*time.Minute)) {
			t.Fatalf("expected persisted deadline bump past now to avoid hot-looping, got %v", eval.ShouldExtendDeadlineTo)
		}
		// Hard 24h cumulative wall-clock ceiling (baseDeadline + 24h = +24h10m) MUST still time out!
		evalCeiling := EvaluateHumanApprovalAttemptDeadline(attemptStart, origDeadline, baseBudget, windows, origDeadline.Add(MaxHumanApprovalDeadlineExtension))
		if !evalCeiling.TimedOut {
			t.Fatalf("expected timeout at 24h cumulative wall-clock ceiling: %+v", evalCeiling)
		}
	})

	t.Run("crash-dropped post-commit hook is still honored durably by reconciler", func(t *testing.T) {
		attemptStart := base
		baseBudget := 20 * time.Minute
		// Persisted deadline_at was NEVER updated because post-commit hook crashed.
		staleDeadline := attemptStart.Add(baseBudget)
		windows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-settled-lost-hook",
				Status:    "approved",
				CreatedAt: attemptStart.Add(4 * time.Minute),
				SettledAt: tsPtr(attemptStart.Add(19 * time.Minute)), // 15m human wait
			},
		}
		// At +30m (past stale 20m deadline, inside durable 35m deadline), reconciler honors credit.
		eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, staleDeadline, baseBudget, windows, attemptStart.Add(30*time.Minute))
		if eval.TimedOut {
			t.Fatalf("reconciler must durably honor settled wait even when hook dropped: %+v", eval)
		}
		wantDeadline := attemptStart.Add(35 * time.Minute)
		if eval.ShouldExtendDeadlineTo == nil || !eval.ShouldExtendDeadlineTo.Equal(wantDeadline) {
			t.Fatalf("ShouldExtendDeadlineTo = %v, want %s", eval.ShouldExtendDeadlineTo, wantDeadline)
		}
	})

	t.Run("two 20h approvals cap at +24h cumulative and older-generation decisions do not extend newer attempt", func(t *testing.T) {
		attemptStart := base
		baseBudget := 1 * time.Hour
		origDeadline := attemptStart.Add(baseBudget)
		windows := []HumanApprovalDecisionWindow{
			// Older generation / previous attempt decision created BEFORE attemptStart -> must be ignored!
			{
				ID:        "dec-old-gen",
				Status:    "approved",
				CreatedAt: attemptStart.Add(-2 * time.Hour),
				SettledAt: tsPtr(attemptStart.Add(-30 * time.Minute)),
			},
			// Two sequential 20h approvals during this attempt -> 40h raw, must cap at +24h cumulative!
			{
				ID:        "dec-long-1",
				Status:    "approved",
				CreatedAt: attemptStart.Add(10 * time.Minute),
				SettledAt: tsPtr(attemptStart.Add(20*time.Hour + 10*time.Minute)),
			},
			{
				ID:        "dec-long-2",
				Status:    "approved",
				CreatedAt: attemptStart.Add(20*time.Hour + 20*time.Minute),
				SettledAt: tsPtr(attemptStart.Add(40*time.Hour + 20*time.Minute)),
			},
		}
		// Evaluate at +40h30m: capped ceiling is baseDeadline + 24h = +25h -> must cap and time out.
		eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, origDeadline, baseBudget, windows, attemptStart.Add(40*time.Hour+30*time.Minute))
		if eval.CreditedWaitDuration != MaxHumanApprovalDeadlineExtension {
			t.Fatalf("CreditedWaitDuration = %s, want %s", eval.CreditedWaitDuration, MaxHumanApprovalDeadlineExtension)
		}
		wantCap := origDeadline.Add(MaxHumanApprovalDeadlineExtension)
		if !eval.EffectiveDeadline.Equal(wantCap) {
			t.Fatalf("EffectiveDeadline = %s, want cumulative cap %s", eval.EffectiveDeadline, wantCap)
		}
		if !eval.TimedOut {
			t.Fatal("expected timeout past cumulative 24h cap")
		}

		// Verify a purely older-generation decision grants 0 credit to a new attempt.
		oldOnly := EvaluateHumanApprovalAttemptDeadline(attemptStart, origDeadline, baseBudget, windows[:1], attemptStart.Add(65*time.Minute))
		if oldOnly.CreditedWaitDuration != 0 {
			t.Fatalf("older-generation decision credited %s, want 0", oldOnly.CreditedWaitDuration)
		}
		if !oldOnly.TimedOut {
			t.Fatal("older-generation decision must not prevent timeout on newer attempt")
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
