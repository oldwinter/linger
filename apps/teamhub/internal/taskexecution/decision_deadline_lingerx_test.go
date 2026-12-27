package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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

	t.Run("zero baseBudget anchors 24h ceiling to attemptCreatedAt across repeated reconcile feedback rounds", func(t *testing.T) {
		attemptStart := base
		curDeadline := attemptStart.Add(15 * time.Minute)
		wantCeiling := attemptStart.Add(MaxHumanApprovalDeadlineExtension)
		windows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-pending-legacy-spec",
				Status:    "pending",
				CreatedAt: attemptStart.Add(2 * time.Minute),
			},
		}

		// Simulate 6 reconcile rounds (+12h .. +72h) writing ShouldExtendDeadlineTo
		// back into task_attempts.deadline_at each round.
		for round := 1; round <= 6; round++ {
			now := attemptStart.Add(time.Duration(round*12) * time.Hour)
			eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, curDeadline, 0, windows, now)
			if eval.ShouldExtendDeadlineTo != nil {
				if eval.ShouldExtendDeadlineTo.After(wantCeiling) {
					t.Fatalf("round %d (+%dh): ShouldExtendDeadlineTo=%s exceeded fixed 24h ceiling %s",
						round, round*12, eval.ShouldExtendDeadlineTo, wantCeiling)
				}
				if eval.ShouldExtendDeadlineTo.After(curDeadline) {
					curDeadline = *eval.ShouldExtendDeadlineTo
				}
			}
			if round == 1 {
				if eval.TimedOut {
					t.Fatalf("round 1 (+12h): unexpected premature timeout before 24h ceiling: %+v", eval)
				}
				if !eval.HasPendingApproval {
					t.Fatal("round 1 (+12h): expected HasPendingApproval=true")
				}
			} else {
				if !eval.TimedOut {
					t.Fatalf("round %d (+%dh): expected timeout once fixed 24h ceiling reached, got %+v (curDeadline=%s)",
						round, round*12, eval, curDeadline)
				}
				if eval.ShouldExtendDeadlineTo != nil {
					t.Fatalf("round %d (+%dh): timed-out evaluation must not extend deadline, got %s",
						round, round*12, eval.ShouldExtendDeadlineTo)
				}
			}
		}
		if curDeadline.After(wantCeiling) {
			t.Fatalf("persisted curDeadline=%s drifted past fixed ceiling %s", curDeadline, wantCeiling)
		}
	})

	t.Run("exact ceiling boundary at hardWallCeiling minus 1ns and equal to hardWallCeiling without oscillation", func(t *testing.T) {
		cases := []struct {
			name        string
			baseBudget  time.Duration
			origOffset  time.Duration
			wantCeiling time.Time
		}{
			{
				name:        "zero baseBudget",
				baseBudget:  0,
				origOffset:  15 * time.Minute,
				wantCeiling: base.Add(MaxHumanApprovalDeadlineExtension),
			},
			{
				name:        "negative baseBudget",
				baseBudget:  -10 * time.Minute,
				origOffset:  15 * time.Minute,
				wantCeiling: base.Add(MaxHumanApprovalDeadlineExtension),
			},
			{
				name:        "positive baseBudget",
				baseBudget:  30 * time.Minute,
				origOffset:  30 * time.Minute,
				wantCeiling: base.Add(30*time.Minute + MaxHumanApprovalDeadlineExtension),
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				attemptStart := base
				curDeadline := attemptStart.Add(tc.origOffset)
				windows := []HumanApprovalDecisionWindow{
					{
						ID:        "dec-boundary",
						Status:    "pending",
						CreatedAt: attemptStart.Add(2 * time.Minute),
					},
				}

				beforeCeiling := tc.wantCeiling.Add(-time.Nanosecond)
				evalBefore := EvaluateHumanApprovalAttemptDeadline(attemptStart, curDeadline, tc.baseBudget, windows, beforeCeiling)
				if evalBefore.TimedOut {
					t.Fatalf("unexpected timeout at ceiling-1ns: %+v", evalBefore)
				}
				if evalBefore.ShouldExtendDeadlineTo == nil || !evalBefore.ShouldExtendDeadlineTo.Equal(tc.wantCeiling) {
					t.Fatalf("ShouldExtendDeadlineTo at ceiling-1ns = %v, want %s", evalBefore.ShouldExtendDeadlineTo, tc.wantCeiling)
				}

				// Re-evaluating at ceiling-1ns after persisting hardWallCeiling must not oscillate or extend further.
				evalStable := EvaluateHumanApprovalAttemptDeadline(attemptStart, *evalBefore.ShouldExtendDeadlineTo, tc.baseBudget, windows, beforeCeiling)
				if evalStable.TimedOut {
					t.Fatalf("unexpected timeout on repeat eval at ceiling-1ns: %+v", evalStable)
				}
				if evalStable.ShouldExtendDeadlineTo != nil {
					t.Fatalf("expected nil ShouldExtendDeadlineTo once at ceiling, got %s", evalStable.ShouldExtendDeadlineTo)
				}

				// At exact hardWallCeiling, must time out and return no extension.
				evalAt := EvaluateHumanApprovalAttemptDeadline(attemptStart, *evalBefore.ShouldExtendDeadlineTo, tc.baseBudget, windows, tc.wantCeiling)
				if !evalAt.TimedOut {
					t.Fatalf("expected timeout at exact hardWallCeiling %s: %+v", tc.wantCeiling, evalAt)
				}
				if evalAt.ShouldExtendDeadlineTo != nil {
					t.Fatalf("expected nil ShouldExtendDeadlineTo at timeout, got %s", evalAt.ShouldExtendDeadlineTo)
				}
				if !evalAt.EffectiveDeadline.Equal(tc.wantCeiling) {
					t.Fatalf("EffectiveDeadline at ceiling = %s, want %s", evalAt.EffectiveDeadline, tc.wantCeiling)
				}
			})
		}
	})

	t.Run("zero baseBudget settled approval never double-counts across repeated reconciles", func(t *testing.T) {
		attemptStart := base
		curDeadline := attemptStart.Add(1 * time.Hour)
		windows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-settled-zero-budget",
				Status:    "approved",
				CreatedAt: attemptStart.Add(5 * time.Minute),
				SettledAt: tsPtr(attemptStart.Add(15 * time.Minute)),
			},
		}
		for i := 0; i < 5; i++ {
			eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, curDeadline, 0, windows, curDeadline)
			if !eval.TimedOut {
				t.Fatalf("iteration %d: expected timeout at curDeadline without double-counting, got %+v", i, eval)
			}
			if eval.ShouldExtendDeadlineTo != nil {
				t.Fatalf("iteration %d: unexpected extension %s on settled zero-budget attempt", i, eval.ShouldExtendDeadlineTo)
			}
		}
	})

	t.Run("zero attemptCreatedAt fails closed without unbounded rolling extensions", func(t *testing.T) {
		curDeadline := base.Add(30 * time.Minute)
		windows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-no-origin",
				Status:    "pending",
				CreatedAt: base.Add(5 * time.Minute),
			},
		}

		for _, budget := range []time.Duration{0, 30 * time.Minute} {
			before := EvaluateHumanApprovalAttemptDeadline(time.Time{}, curDeadline, budget, windows, base.Add(20*time.Minute))
			if before.TimedOut || before.ShouldExtendDeadlineTo != nil {
				t.Fatalf("budget=%s before deadline: got %+v, want TimedOut=false and nil extension", budget, before)
			}
			atDeadline := EvaluateHumanApprovalAttemptDeadline(time.Time{}, curDeadline, budget, windows, curDeadline)
			if !atDeadline.TimedOut || atDeadline.ShouldExtendDeadlineTo != nil {
				t.Fatalf("budget=%s at deadline: got %+v, want fail-closed TimedOut=true and nil extension", budget, atDeadline)
			}
		}
	})

	t.Run("multi-cycle pause and resume preserves monotonic cumulative ceiling for positive and zero baseBudget", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			baseBudget  time.Duration
			wantCeiling time.Time
		}{
			{
				name:        "positive baseBudget 1h",
				baseBudget:  1 * time.Hour,
				wantCeiling: base.Add(25 * time.Hour),
			},
			{
				name:        "zero baseBudget",
				baseBudget:  0,
				wantCeiling: base.Add(24 * time.Hour),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				attemptStart := base
				curDeadline := attemptStart.Add(1 * time.Hour)

				// Cycle 1: pending decision opened at +10m, reconciled at +1h and +10h, settled at +14h10m (14h wait).
				cycle1Pending := []HumanApprovalDecisionWindow{
					{
						ID:        "dec-cycle-1",
						Status:    "pending",
						CreatedAt: attemptStart.Add(10 * time.Minute),
					},
				}
				for _, probe := range []time.Time{attemptStart.Add(1 * time.Hour), attemptStart.Add(10 * time.Hour)} {
					eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, curDeadline, tc.baseBudget, cycle1Pending, probe)
					if eval.TimedOut {
						t.Fatalf("cycle 1 probe %s timed out prematurely: %+v", probe.Sub(attemptStart), eval)
					}
					if eval.ShouldExtendDeadlineTo != nil {
						if eval.ShouldExtendDeadlineTo.After(tc.wantCeiling) {
							t.Fatalf("cycle 1 extension %s exceeded ceiling %s", eval.ShouldExtendDeadlineTo, tc.wantCeiling)
						}
						if eval.ShouldExtendDeadlineTo.After(curDeadline) {
							curDeadline = *eval.ShouldExtendDeadlineTo
						}
					}
				}

				// Cycle 1 settles at +14h10m; Cycle 2 opens at +14h20m and stays pending through the cumulative ceiling.
				cycle2Windows := []HumanApprovalDecisionWindow{
					{
						ID:        "dec-cycle-1",
						Status:    "approved",
						CreatedAt: attemptStart.Add(10 * time.Minute),
						SettledAt: tsPtr(attemptStart.Add(14*time.Hour + 10*time.Minute)),
					},
					{
						ID:        "dec-cycle-2",
						Status:    "pending",
						CreatedAt: attemptStart.Add(14*time.Hour + 20*time.Minute),
					},
				}

				// Reconcile at +20h and at ceiling-1s: stays alive and never exceeds wantCeiling.
				for _, probe := range []time.Time{attemptStart.Add(20 * time.Hour), tc.wantCeiling.Add(-time.Second)} {
					eval := EvaluateHumanApprovalAttemptDeadline(attemptStart, curDeadline, tc.baseBudget, cycle2Windows, probe)
					if eval.TimedOut {
						t.Fatalf("cycle 2 probe %s timed out before ceiling %s: %+v", probe.Sub(attemptStart), tc.wantCeiling.Sub(attemptStart), eval)
					}
					if eval.ShouldExtendDeadlineTo != nil {
						if eval.ShouldExtendDeadlineTo.After(tc.wantCeiling) {
							t.Fatalf("cycle 2 extension %s exceeded ceiling %s", eval.ShouldExtendDeadlineTo, tc.wantCeiling)
						}
						if eval.ShouldExtendDeadlineTo.After(curDeadline) {
							curDeadline = *eval.ShouldExtendDeadlineTo
						}
					}
				}

				// At cumulative ceiling, must time out and stop extending.
				evalCeiling := EvaluateHumanApprovalAttemptDeadline(attemptStart, curDeadline, tc.baseBudget, cycle2Windows, tc.wantCeiling)
				if !evalCeiling.TimedOut {
					t.Fatalf("expected timeout at cumulative ceiling %s: %+v", tc.wantCeiling.Sub(attemptStart), evalCeiling)
				}
				if evalCeiling.ShouldExtendDeadlineTo != nil {
					t.Fatalf("expected no extension at cumulative ceiling, got %s", evalCeiling.ShouldExtendDeadlineTo)
				}
			})
		}
	})

	t.Run("attemptBaseBudgetFromSpec parses valid specs and returns zero for empty or invalid specs", func(t *testing.T) {
		validSpec, err := json.Marshal(RunSpecV1{
			SchemaVersion:      1,
			ResultAgentActorID: "actor-1",
			AttemptPolicy:      AttemptPolicyV1{PolicyVersion: 1, TimeoutSeconds: 900},
		})
		if err != nil {
			t.Fatalf("marshal valid spec: %v", err)
		}
		if got := attemptBaseBudgetFromSpec(validSpec); got != 15*time.Minute {
			t.Fatalf("valid spec budget = %s, want 15m", got)
		}
		for _, raw := range [][]byte{nil, []byte(""), []byte("{}"), []byte("{bad-json"), []byte(`{"attempt_policy":{"timeout_seconds":0}}`), []byte(`{"attempt_policy":{"timeout_seconds":-5}}`)} {
			if got := attemptBaseBudgetFromSpec(raw); got != 0 {
				t.Fatalf("invalid/legacy spec %q budget = %s, want 0", string(raw), got)
			}
		}
	})

	t.Run("pre-inflated zero-budget deadline clamps overshoot while pending and after settlement", func(t *testing.T) {
		attemptStart := base
		inflatedDeadline := attemptStart.Add(30*time.Hour + 5*time.Minute)
		wantCeiling := attemptStart.Add(MaxHumanApprovalDeadlineExtension)

		// Still pending at +24h despite stored +30h05m deadline: must time out immediately.
		pendingWindows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-inflated-pending",
				Status:    "pending",
				CreatedAt: attemptStart.Add(5 * time.Minute),
			},
		}
		evalPending := EvaluateHumanApprovalAttemptDeadline(attemptStart, inflatedDeadline, 0, pendingWindows, wantCeiling)
		if !evalPending.TimedOut {
			t.Fatalf("expected timeout at +24h ceiling for pre-inflated pending attempt: %+v", evalPending)
		}
		if evalPending.ShouldExtendDeadlineTo != nil {
			t.Fatalf("expected nil extension at timeout, got %s", evalPending.ShouldExtendDeadlineTo)
		}
		if !evalPending.EffectiveDeadline.Equal(wantCeiling) {
			t.Fatalf("EffectiveDeadline = %s, want %s", evalPending.EffectiveDeadline, wantCeiling)
		}

		// After the decision settles at +18h05m, the inflated +30h05m stored deadline
		// must still be clamped to +24h and time out at +24h.
		settledWindows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-inflated-settled",
				Status:    "approved",
				CreatedAt: attemptStart.Add(5 * time.Minute),
				SettledAt: tsPtr(attemptStart.Add(18*time.Hour + 5*time.Minute)),
			},
		}
		evalBefore := EvaluateHumanApprovalAttemptDeadline(attemptStart, inflatedDeadline, 0, settledWindows, wantCeiling.Add(-time.Second))
		if evalBefore.TimedOut {
			t.Fatalf("unexpected timeout at ceiling-1s after settlement: %+v", evalBefore)
		}
		if !evalBefore.EffectiveDeadline.Equal(wantCeiling) {
			t.Fatalf("EffectiveDeadline before ceiling = %s, want clamped %s", evalBefore.EffectiveDeadline, wantCeiling)
		}
		evalAt := EvaluateHumanApprovalAttemptDeadline(attemptStart, inflatedDeadline, 0, settledWindows, wantCeiling)
		if !evalAt.TimedOut {
			t.Fatalf("expected timeout at +24h ceiling after settlement of pre-inflated attempt: %+v", evalAt)
		}
		if evalAt.ShouldExtendDeadlineTo != nil {
			t.Fatalf("expected nil extension at post-settlement timeout, got %s", evalAt.ShouldExtendDeadlineTo)
		}
	})

	t.Run("positive-budget post-settlement overshoot is clamped to authoritative base plus settled wait", func(t *testing.T) {
		attemptStart := base
		baseBudget := 1 * time.Hour
		inflatedDeadline := attemptStart.Add(30 * time.Hour)
		settledWindows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-pos-settled",
				Status:    "approved",
				CreatedAt: attemptStart.Add(5 * time.Minute),
				SettledAt: tsPtr(attemptStart.Add(1*time.Hour + 5*time.Minute)), // 1h wait -> authoritative +2h
			},
		}
		wantDeadline := attemptStart.Add(2 * time.Hour)
		evalBefore := EvaluateHumanApprovalAttemptDeadline(attemptStart, inflatedDeadline, baseBudget, settledWindows, wantDeadline.Add(-time.Minute))
		if evalBefore.TimedOut {
			t.Fatalf("unexpected timeout before authoritative +2h deadline: %+v", evalBefore)
		}
		if !evalBefore.EffectiveDeadline.Equal(wantDeadline) {
			t.Fatalf("EffectiveDeadline = %s, want clamped %s", evalBefore.EffectiveDeadline, wantDeadline)
		}
		evalAt := EvaluateHumanApprovalAttemptDeadline(attemptStart, inflatedDeadline, baseBudget, settledWindows, wantDeadline)
		if !evalAt.TimedOut || evalAt.ShouldExtendDeadlineTo != nil {
			t.Fatalf("expected clamped timeout at +2h with nil extension, got %+v", evalAt)
		}
	})

	t.Run("positive-budget attempt preserves independent budget-parked credit separately from approval pause", func(t *testing.T) {
		attemptStart := base
		baseBudget := 24 * time.Hour
		parkedCredit := 2 * time.Hour
		// ClearTaskBudgetPause extended deadline_at from +24h to +26h.
		curDeadline := attemptStart.Add(26 * time.Hour)
		// Pending approval opened at +25h55m, leaving 5m of active budget.
		pendingWindows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-after-budget-park",
				Status:    "pending",
				CreatedAt: attemptStart.Add(25*time.Hour + 55*time.Minute),
			},
		}
		evalAt26h := EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
			attemptStart, curDeadline, baseBudget, parkedCredit, pendingWindows, attemptStart.Add(26*time.Hour),
		)
		if evalAt26h.TimedOut {
			t.Fatalf("parked 24h attempt must stay alive at +26h with 5m active budget left: %+v", evalAt26h)
		}
		wantPendingDeadline := attemptStart.Add(26*time.Hour + 5*time.Minute)
		if !evalAt26h.EffectiveDeadline.Equal(wantPendingDeadline) {
			t.Fatalf("EffectiveDeadline at +26h = %s, want %s", evalAt26h.EffectiveDeadline, wantPendingDeadline)
		}
		if evalAt26h.ShouldExtendDeadlineTo == nil || !evalAt26h.ShouldExtendDeadlineTo.Equal(wantPendingDeadline) {
			t.Fatalf("ShouldExtendDeadlineTo at +26h = %v, want %s", evalAt26h.ShouldExtendDeadlineTo, wantPendingDeadline)
		}

		// Once settled after 20m wait ([+25h55m, +26h15m]), active deadline is +26h20m.
		settledWindows := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-after-budget-park",
				Status:    "approved",
				CreatedAt: attemptStart.Add(25*time.Hour + 55*time.Minute),
				SettledAt: tsPtr(attemptStart.Add(26*time.Hour + 15*time.Minute)),
			},
		}
		evalAlive := EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
			attemptStart, curDeadline, baseBudget, parkedCredit, settledWindows, attemptStart.Add(26*time.Hour+19*time.Minute),
		)
		if evalAlive.TimedOut {
			t.Fatalf("expected 1m active budget left at +26h19m: %+v", evalAlive)
		}
		evalExpired := EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
			attemptStart, curDeadline, baseBudget, parkedCredit, settledWindows, attemptStart.Add(26*time.Hour+20*time.Minute),
		)
		if !evalExpired.TimedOut {
			t.Fatalf("expected timeout at +26h20m once remaining 5m active budget exhausted: %+v", evalExpired)
		}

		// Orphaned approval on the parked attempt still hits the immutable ceiling
		// (attemptStart + 24h base + 2h parked + 24h approval cap = +50h).
		wantCeiling := attemptStart.Add(baseBudget + parkedCredit + MaxHumanApprovalDeadlineExtension)
		evalBeforeCap := EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
			attemptStart, curDeadline, baseBudget, parkedCredit, pendingWindows, wantCeiling.Add(-time.Nanosecond),
		)
		if evalBeforeCap.TimedOut {
			t.Fatalf("unexpected timeout at ceiling-1ns: %+v", evalBeforeCap)
		}
		evalAtCap := EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
			attemptStart, wantCeiling, baseBudget, parkedCredit, pendingWindows, wantCeiling,
		)
		if !evalAtCap.TimedOut || evalAtCap.ShouldExtendDeadlineTo != nil {
			t.Fatalf("expected timeout at immutable +50h ceiling, got %+v", evalAtCap)
		}
	})

	t.Run("connection_auth credits authorizing duration through finished_at while regular approvals stop at decided_at", func(t *testing.T) {
		attemptStart := base
		baseBudget := 24 * time.Hour
		origDeadline := attemptStart.Add(baseBudget)

		// connection_auth opened at +23h55m (5m active budget left), entered authorizing
		// at +23h56m (decided_at set), and finished OAuth at +24h04m (finished_at set).
		connAuthPending := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-conn-auth-1",
				Kind:      "connection_auth",
				Status:    "authorizing",
				CreatedAt: attemptStart.Add(23*time.Hour + 55*time.Minute),
				DecidedAt: tsPtr(attemptStart.Add(23*time.Hour + 56*time.Minute)),
			},
		}
		evalPending := EvaluateHumanApprovalAttemptDeadline(attemptStart, origDeadline, baseBudget, connAuthPending, attemptStart.Add(24*time.Hour))
		if evalPending.TimedOut {
			t.Fatalf("authorizing connection_auth timed out prematurely at +24h: %+v", evalPending)
		}
		wantPending := attemptStart.Add(24*time.Hour + 5*time.Minute)
		if evalPending.ShouldExtendDeadlineTo == nil || !evalPending.ShouldExtendDeadlineTo.Equal(wantPending) {
			t.Fatalf("pending extension = %v, want %s", evalPending.ShouldExtendDeadlineTo, wantPending)
		}

		// Once OAuth finishes at +24h04m, total human wait is 9m -> deadline is +24h09m (preserving 5m active budget).
		connAuthSettled := []HumanApprovalDecisionWindow{
			{
				ID:         "dec-conn-auth-1",
				Kind:       "connection_auth",
				Status:     "succeeded",
				CreatedAt:  attemptStart.Add(23*time.Hour + 55*time.Minute),
				DecidedAt:  tsPtr(attemptStart.Add(23*time.Hour + 56*time.Minute)),
				FinishedAt: tsPtr(attemptStart.Add(24*time.Hour + 4*time.Minute)),
			},
		}
		evalSettled := EvaluateHumanApprovalAttemptDeadline(attemptStart, wantPending, baseBudget, connAuthSettled, attemptStart.Add(24*time.Hour+4*time.Minute))
		if evalSettled.TimedOut {
			t.Fatalf("settled connection_auth prematurely timed out at +24h04m: %+v", evalSettled)
		}
		wantSettled := attemptStart.Add(24*time.Hour + 9*time.Minute)
		if !evalSettled.EffectiveDeadline.Equal(wantSettled) {
			t.Fatalf("EffectiveDeadline = %s, want %s", evalSettled.EffectiveDeadline, wantSettled)
		}
		if evalSettled.ShouldExtendDeadlineTo == nil || !evalSettled.ShouldExtendDeadlineTo.Equal(wantSettled) {
			t.Fatalf("ShouldExtendDeadlineTo = %v, want %s", evalSettled.ShouldExtendDeadlineTo, wantSettled)
		}
		evalBeforeEnd := EvaluateHumanApprovalAttemptDeadline(attemptStart, wantSettled, baseBudget, connAuthSettled, wantSettled.Add(-time.Second))
		if evalBeforeEnd.TimedOut {
			t.Fatalf("connection_auth timed out 1s before +24h09m: %+v", evalBeforeEnd)
		}
		evalAtEnd := EvaluateHumanApprovalAttemptDeadline(attemptStart, wantSettled, baseBudget, connAuthSettled, wantSettled)
		if !evalAtEnd.TimedOut {
			t.Fatalf("connection_auth did not time out at +24h09m: %+v", evalAtEnd)
		}

		// Regular connector_write with the exact same timestamps credits ONLY decided_at (1m -> +24h01m),
		// never post-approval tool execution duration.
		regularSettled := []HumanApprovalDecisionWindow{
			{
				ID:         "dec-write-1",
				Kind:       "connector_write",
				Status:     "succeeded",
				CreatedAt:  attemptStart.Add(23*time.Hour + 55*time.Minute),
				DecidedAt:  tsPtr(attemptStart.Add(23*time.Hour + 56*time.Minute)),
				FinishedAt: tsPtr(attemptStart.Add(24*time.Hour + 4*time.Minute)),
			},
		}
		evalRegular := EvaluateHumanApprovalAttemptDeadline(attemptStart, wantPending, baseBudget, regularSettled, attemptStart.Add(24*time.Hour+4*time.Minute))
		wantRegular := attemptStart.Add(24*time.Hour + 1*time.Minute)
		if !evalRegular.EffectiveDeadline.Equal(wantRegular) || !evalRegular.TimedOut {
			t.Fatalf("regular connector_write got EffectiveDeadline=%s TimedOut=%v, want %s TimedOut=true",
				evalRegular.EffectiveDeadline, evalRegular.TimedOut, wantRegular)
		}
	})

	t.Run("expired authorizing connection_auth before expiry job stamps finished_at credits through expires_at", func(t *testing.T) {
		attemptStart := base
		baseBudget := 24 * time.Hour
		expiresAt := attemptStart.Add(24*time.Hour + 26*time.Minute)
		connAuthAuthorizing := []HumanApprovalDecisionWindow{
			{
				ID:        "dec-conn-auth-delayed-expiry",
				Kind:      "connection_auth",
				Status:    "authorizing",
				CreatedAt: attemptStart.Add(23*time.Hour + 55*time.Minute),
				DecidedAt: tsPtr(attemptStart.Add(23*time.Hour + 56*time.Minute)),
				ExpiresAt: tsPtr(expiresAt),
			},
		}

		// Strictly before expires_at (+24h10m): remains actively pending and extends smoothly.
		evalWhileAuthorizing := EvaluateHumanApprovalAttemptDeadline(
			attemptStart,
			attemptStart.Add(24*time.Hour+5*time.Minute),
			baseBudget,
			connAuthAuthorizing,
			attemptStart.Add(24*time.Hour+10*time.Minute),
		)
		if evalWhileAuthorizing.TimedOut || !evalWhileAuthorizing.HasPendingApproval {
			t.Fatalf("while authorizing at +24h10m got %+v, want TimedOut=false HasPendingApproval=true", evalWhileAuthorizing)
		}
		wantPending := attemptStart.Add(24*time.Hour + 15*time.Minute)
		if !evalWhileAuthorizing.EffectiveDeadline.Equal(wantPending) {
			t.Fatalf("while authorizing EffectiveDeadline = %s, want %s", evalWhileAuthorizing.EffectiveDeadline, wantPending)
		}

		// At expires_at (+24h26m) and +24h27m BEFORE scheduled expiry job stamps finished_at:
		// must credit full 31m through expires_at (+24h31m, 5 active minutes left), NOT fall back to decided_at (+23h56m -> +24h01m).
		wantExpiredDeadline := attemptStart.Add(24*time.Hour + 31*time.Minute)
		for _, now := range []time.Time{expiresAt, attemptStart.Add(24*time.Hour + 27*time.Minute)} {
			eval := EvaluateHumanApprovalAttemptDeadline(
				attemptStart,
				wantPending,
				baseBudget,
				connAuthAuthorizing,
				now,
			)
			if eval.TimedOut {
				t.Fatalf("delayed-expiry connection_auth at %s prematurely timed out: %+v", now, eval)
			}
			if eval.HasPendingApproval {
				t.Fatalf("delayed-expiry connection_auth at %s should not be pending past expires_at: %+v", now, eval)
			}
			if !eval.EffectiveDeadline.Equal(wantExpiredDeadline) {
				t.Fatalf("at %s EffectiveDeadline = %s, want %s", now, eval.EffectiveDeadline, wantExpiredDeadline)
			}
			if eval.ShouldExtendDeadlineTo == nil || !eval.ShouldExtendDeadlineTo.Equal(wantExpiredDeadline) {
				t.Fatalf("at %s ShouldExtendDeadlineTo = %v, want %s", now, eval.ShouldExtendDeadlineTo, wantExpiredDeadline)
			}
		}

		// Still alive 1s before +24h31m, times out at +24h31m.
		if evalBefore := EvaluateHumanApprovalAttemptDeadline(attemptStart, wantExpiredDeadline, baseBudget, connAuthAuthorizing, wantExpiredDeadline.Add(-time.Second)); evalBefore.TimedOut {
			t.Fatalf("timed out 1s before +24h31m: %+v", evalBefore)
		}
		if evalAt := EvaluateHumanApprovalAttemptDeadline(attemptStart, wantExpiredDeadline, baseBudget, connAuthAuthorizing, wantExpiredDeadline); !evalAt.TimedOut {
			t.Fatalf("expected timeout at +24h31m: %+v", evalAt)
		}
	})
}

type fakeBudgetFact struct {
	reason    string
	createdAt time.Time
}

type fakeBudgetFactRows struct {
	pgx.Rows
	facts  []fakeBudgetFact
	idx    int
	closed bool
}

func (r *fakeBudgetFactRows) Close()     { r.closed = true }
func (r *fakeBudgetFactRows) Err() error { return nil }
func (r *fakeBudgetFactRows) Next() bool {
	if r.closed || r.idx >= len(r.facts) {
		return false
	}
	r.idx++
	return true
}
func (r *fakeBudgetFactRows) Scan(dest ...any) error {
	if r.idx == 0 || r.idx > len(r.facts) {
		return errors.New("scan out of bounds")
	}
	f := r.facts[r.idx-1]
	*(dest[0].(*pgtype.Text)) = pgtype.Text{String: f.reason, Valid: f.reason != ""}
	*(dest[1].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: f.createdAt, Valid: !f.createdAt.IsZero()}
	return nil
}

type fakeDecisionRows struct {
	pgx.Rows
	windows []HumanApprovalDecisionWindow
	idx     int
	closed  bool
}

func (r *fakeDecisionRows) Close()     { r.closed = true }
func (r *fakeDecisionRows) Err() error { return nil }
func (r *fakeDecisionRows) Next() bool {
	if r.closed || r.idx >= len(r.windows) {
		return false
	}
	r.idx++
	return true
}
func (r *fakeDecisionRows) Scan(dest ...any) error {
	if r.idx == 0 || r.idx > len(r.windows) {
		return errors.New("scan out of bounds")
	}
	w := r.windows[r.idx-1]
	*(dest[0].(*string)) = w.ID
	*(dest[1].(*string)) = w.Kind
	*(dest[2].(*string)) = w.Status
	*(dest[3].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: w.CreatedAt, Valid: !w.CreatedAt.IsZero()}
	decided := w.DecidedAt
	finished := w.FinishedAt
	if decided == nil && finished == nil && w.SettledAt != nil && !w.SettledAt.IsZero() {
		if w.Kind == "connection_auth" {
			finished = w.SettledAt
		} else {
			decided = w.SettledAt
		}
	}
	if decided != nil && !decided.IsZero() {
		*(dest[4].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: *decided, Valid: true}
	} else {
		*(dest[4].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
	}
	if finished != nil && !finished.IsZero() {
		*(dest[5].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: *finished, Valid: true}
	} else {
		*(dest[5].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
	}
	if w.ExpiresAt != nil && !w.ExpiresAt.IsZero() {
		*(dest[6].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: *w.ExpiresAt, Valid: true}
	} else {
		*(dest[6].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
	}
	return nil
}

type fakeAttemptDeadlineTx struct {
	windows         []HumanApprovalDecisionWindow
	budgetFacts     []fakeBudgetFact
	deadlineAt      time.Time
	queryCount      int
	updateCount     int
	appliedCount    int
	lastWrittenAt   time.Time
	casExpectedSet  bool
	lastCASExpected time.Time
}

func (f *fakeAttemptDeadlineTx) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	f.queryCount++
	if strings.Contains(sql, "task_execution_facts") {
		since := args[3].(time.Time)
		filtered := make([]fakeBudgetFact, 0, len(f.budgetFacts))
		for _, fact := range f.budgetFacts {
			if !fact.createdAt.Before(since) {
				filtered = append(filtered, fact)
			}
		}
		return &fakeBudgetFactRows{facts: filtered}, nil
	}
	since := args[2].(time.Time)
	filtered := make([]HumanApprovalDecisionWindow, 0, len(f.windows))
	for _, w := range f.windows {
		if !w.CreatedAt.Before(since) {
			filtered = append(filtered, w)
		}
	}
	return &fakeDecisionRows{windows: filtered}, nil
}

func (f *fakeAttemptDeadlineTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	f.updateCount++
	next := args[0].(time.Time)
	f.lastWrittenAt = next
	if strings.Contains(sql, "LEAST(deadline_at") {
		if strings.Contains(sql, "AND deadline_at = $6") {
			expected := args[5].(time.Time)
			f.casExpectedSet = true
			f.lastCASExpected = expected
			if !f.deadlineAt.Equal(expected) {
				return pgconn.NewCommandTag("UPDATE 0"), nil
			}
		}
		if next.Before(f.deadlineAt) {
			f.deadlineAt = next
		}
		f.appliedCount++
		return pgconn.NewCommandTag("UPDATE 1"), nil
	}
	if next.After(f.deadlineAt) {
		f.deadlineAt = next
	}
	f.appliedCount++
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

func TestReconcileAttemptHumanApprovalDeadlineTxFeedbackLoop(t *testing.T) {
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	tsPtr := func(at time.Time) *time.Time { return &at }

	t.Run("legacy empty spec persists deadline bumps without sliding past 24h ceiling", func(t *testing.T) {
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(15 * time.Minute),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-tx-pending",
					Status:    "pending",
					CreatedAt: base.Add(2 * time.Minute),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     []byte(`{}`),
		}
		wantCeiling := base.Add(MaxHumanApprovalDeadlineExtension)

		for round := 1; round <= 6; round++ {
			attempt := store.TaskAttempt{
				ID:         "att-1",
				TaskID:     "task-1",
				TenantID:   "tenant-1",
				Generation: 1,
				Status:     "running",
				CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
				DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
			}
			now := base.Add(time.Duration(round*12) * time.Hour)
			timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, now)
			if err != nil {
				t.Fatalf("round %d: unexpected error: %v", round, err)
			}
			if tx.deadlineAt.After(wantCeiling) {
				t.Fatalf("round %d: persisted deadline_at=%s exceeded ceiling %s", round, tx.deadlineAt, wantCeiling)
			}
			if round == 1 && timedOut {
				t.Fatal("round 1 (+12h): expected pending approval to pause before 24h ceiling")
			}
			if round >= 2 && !timedOut {
				t.Fatalf("round %d (+%dh): expected timeout once 24h ceiling reached", round, round*12)
			}
		}
		if tx.updateCount != 1 {
			t.Fatalf("updateCount = %d, want 1 (no UPDATE once timed out at ceiling)", tx.updateCount)
		}
	})

	t.Run("pre-inflated legacy deadline past 24h is not skipped by early return and expires at +24h", func(t *testing.T) {
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(30*time.Hour + 5*time.Minute),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-pre-inflated",
					Status:    "pending",
					CreatedAt: base.Add(5 * time.Minute),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     []byte(`{}`),
		}
		attempt := store.TaskAttempt{
			ID:         "att-inflated",
			TaskID:     "task-1",
			TenantID:   "tenant-1",
			Generation: 1,
			Status:     "running",
			CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
			DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
		}

		// At +24h (< stored +30h05m), reconciler MUST NOT early-return and MUST expire immediately.
		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, base.Add(24*time.Hour))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !timedOut {
			t.Fatal("expected pre-inflated legacy deadline (+30h05m) to time out at +24h ceiling")
		}
		if tx.updateCount != 0 {
			t.Fatalf("updateCount = %d, want 0 when expiring immediately", tx.updateCount)
		}

		// If reconciled at +20h before +24h, reconciler clamps stored deadline down to +24h.
		txClamp := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(30*time.Hour + 5*time.Minute),
			windows:    tx.windows,
		}
		attemptClamp := attempt
		attemptClamp.DeadlineAt = pgtype.Timestamptz{Time: txClamp.deadlineAt, Valid: true}
		timedOutBefore, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), txClamp, snapshot, attemptClamp, base.Add(20*time.Hour))
		if err != nil {
			t.Fatalf("unexpected error at +20h: %v", err)
		}
		if timedOutBefore {
			t.Fatal("unexpected timeout at +20h before +24h ceiling")
		}
		wantCeiling := base.Add(24 * time.Hour)
		if !txClamp.deadlineAt.Equal(wantCeiling) {
			t.Fatalf("clamped deadline_at = %s, want %s", txClamp.deadlineAt, wantCeiling)
		}

		// After the pending decision settles, a pre-inflated +30h05m stored deadline still expires at +24h.
		txSettled := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(30*time.Hour + 5*time.Minute),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-pre-inflated-settled",
					Status:    "approved",
					CreatedAt: base.Add(5 * time.Minute),
					SettledAt: tsPtr(base.Add(18*time.Hour + 5*time.Minute)),
				},
			},
		}
		attemptSettled := attempt
		attemptSettled.DeadlineAt = pgtype.Timestamptz{Time: txSettled.deadlineAt, Valid: true}
		timedOutSettled, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), txSettled, snapshot, attemptSettled, base.Add(24*time.Hour))
		if err != nil {
			t.Fatalf("unexpected error after settlement: %v", err)
		}
		if !timedOutSettled {
			t.Fatal("expected post-settlement pre-inflated legacy attempt to time out at +24h")
		}
	})

	t.Run("positive-budget reconciler preserves independent budget-parked credit and enforces hard ceiling", func(t *testing.T) {
		spec24h, err := json.Marshal(RunSpecV1{
			SchemaVersion:      1,
			ResultAgentActorID: "actor-1",
			AttemptPolicy:      AttemptPolicyV1{PolicyVersion: 1, TimeoutSeconds: 24 * 60 * 60},
		})
		if err != nil {
			t.Fatalf("marshal 24h spec: %v", err)
		}
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(26 * time.Hour),
			budgetFacts: []fakeBudgetFact{
				{reason: "budget_exhausted", createdAt: base.Add(1 * time.Hour)},
				{reason: "budget_resumed", createdAt: base.Add(3 * time.Hour)},
				// An unclosed later budget_exhausted must not be pre-counted.
				{reason: "budget_exhausted", createdAt: base.Add(26 * time.Hour)},
			},
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-parked-pending",
					Status:    "pending",
					CreatedAt: base.Add(25*time.Hour + 55*time.Minute),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     spec24h,
		}
		attempt := store.TaskAttempt{
			ID:         "att-parked",
			TaskID:     "task-1",
			TenantID:   "tenant-1",
			Generation: 1,
			Status:     "running",
			CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
			DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
		}

		// At +26h, 5m of active budget remains because the 2h budget park is preserved separately.
		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, base.Add(26*time.Hour))
		if err != nil {
			t.Fatalf("unexpected error at +26h: %v", err)
		}
		if timedOut {
			t.Fatal("parked 24h attempt must not time out at +26h while pending approval leaves 5m active budget")
		}
		wantExtended := base.Add(26*time.Hour + 5*time.Minute)
		if !tx.deadlineAt.Equal(wantExtended) {
			t.Fatalf("extended deadline_at = %s, want %s", tx.deadlineAt, wantExtended)
		}

		// At immutable ceiling (+24h base + 2h parked + 24h approval cap = +50h), must time out.
		attempt.DeadlineAt = pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true}
		timedOutCap, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, base.Add(50*time.Hour))
		if err != nil {
			t.Fatalf("unexpected error at +50h: %v", err)
		}
		if !timedOutCap {
			t.Fatal("expected parked attempt to time out at immutable +50h hard ceiling")
		}
	})

	t.Run("unextended positive-budget fast path returns early without querying", func(t *testing.T) {
		spec1h, err := json.Marshal(RunSpecV1{
			SchemaVersion:      1,
			ResultAgentActorID: "actor-1",
			AttemptPolicy:      AttemptPolicyV1{PolicyVersion: 1, TimeoutSeconds: 3600},
		})
		if err != nil {
			t.Fatalf("marshal 1h spec: %v", err)
		}
		tx := &fakeAttemptDeadlineTx{deadlineAt: base.Add(1 * time.Hour)}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     spec1h,
		}
		attempt := store.TaskAttempt{
			ID:         "att-fast-path",
			TaskID:     "task-1",
			TenantID:   "tenant-1",
			Generation: 1,
			Status:     "running",
			CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
			DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
		}
		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, base.Add(30*time.Minute))
		if err != nil || timedOut {
			t.Fatalf("got (%v, %v), want (false, nil)", timedOut, err)
		}
		if tx.queryCount != 0 || tx.updateCount != 0 {
			t.Fatalf("expected fast path with 0 queries and 0 updates, got queries=%d updates=%d", tx.queryCount, tx.updateCount)
		}
	})

	t.Run("missing attempt created_at fails closed without querying or updating", func(t *testing.T) {
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(15 * time.Minute),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-should-not-extend",
					Status:    "pending",
					CreatedAt: base.Add(2 * time.Minute),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     []byte(`{}`),
		}
		attempt := store.TaskAttempt{
			ID:         "att-no-created",
			TaskID:     "task-1",
			TenantID:   "tenant-1",
			Generation: 1,
			Status:     "running",
			CreatedAt:  pgtype.Timestamptz{Valid: false},
			DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
		}
		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, base.Add(20*time.Minute))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !timedOut {
			t.Fatal("expected fail-closed timeout when attempt CreatedAt is invalid")
		}
		if tx.queryCount != 0 || tx.updateCount != 0 {
			t.Fatalf("expected 0 queries and 0 updates on invalid CreatedAt, got queries=%d updates=%d", tx.queryCount, tx.updateCount)
		}
	})

	t.Run("backward DB clock step never erases committed budget-parked credit or settled approval extension", func(t *testing.T) {
		spec24h, err := json.Marshal(RunSpecV1{
			SchemaVersion:      1,
			ResultAgentActorID: "actor-1",
			AttemptPolicy:      AttemptPolicyV1{PolicyVersion: 1, TimeoutSeconds: 24 * 60 * 60},
		})
		if err != nil {
			t.Fatalf("marshal 24h spec: %v", err)
		}
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(26 * time.Hour),
			budgetFacts: []fakeBudgetFact{
				{reason: "budget_exhausted", createdAt: base.Add(1 * time.Hour)},
				{reason: "budget_resumed", createdAt: base.Add(3 * time.Hour)},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     spec24h,
		}
		attempt := store.TaskAttempt{
			ID:         "att-clock-rollback",
			TaskID:     "task-1",
			TenantID:   "tenant-1",
			Generation: 1,
			Status:     "running",
			CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
			DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
		}

		// Backward DB clock step momentarily places now (+2h59m) before committed budget_resumed (+3h).
		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, base.Add(2*time.Hour+59*time.Minute))
		if err != nil {
			t.Fatalf("unexpected error on backward clock step: %v", err)
		}
		if timedOut {
			t.Fatal("unexpected timeout during backward DB clock step")
		}
		if tx.updateCount != 0 {
			t.Fatalf("updateCount = %d, want 0 (must not destructively shorten +26h deadline)", tx.updateCount)
		}
		wantParkedDeadline := base.Add(26 * time.Hour)
		if !tx.deadlineAt.Equal(wantParkedDeadline) {
			t.Fatalf("deadline_at = %s, want preserved %s", tx.deadlineAt, wantParkedDeadline)
		}

		// Backward DB clock step right after a settled approval also skips destructive LEAST shortening.
		txDecision := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(24*time.Hour + 30*time.Minute),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-clock-skew",
					Kind:      "connector_write",
					Status:    "approved",
					CreatedAt: base.Add(1*time.Hour + 31*time.Minute),
					DecidedAt: tsPtr(base.Add(2*time.Hour + 1*time.Minute)),
				},
			},
		}
		attemptDecision := attempt
		attemptDecision.DeadlineAt = pgtype.Timestamptz{Time: txDecision.deadlineAt, Valid: true}
		timedOutDec, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), txDecision, snapshot, attemptDecision, base.Add(2*time.Hour))
		if err != nil || timedOutDec {
			t.Fatalf("decision clock skew got (%v, %v), want (false, nil)", timedOutDec, err)
		}
		if txDecision.updateCount != 0 || !txDecision.deadlineAt.Equal(base.Add(24*time.Hour+30*time.Minute)) {
			t.Fatalf("decision clock skew mutated deadline: updates=%d deadline=%s", txDecision.updateCount, txDecision.deadlineAt)
		}
	})

	t.Run("reconcile preserves its own bounded 15s pending floor across consecutive ticks and clamps only after settlement", func(t *testing.T) {
		spec1h, err := json.Marshal(RunSpecV1{
			SchemaVersion:      1,
			ResultAgentActorID: "actor-1",
			AttemptPolicy:      AttemptPolicyV1{PolicyVersion: 1, TimeoutSeconds: 3600},
		})
		if err != nil {
			t.Fatalf("marshal 1h spec: %v", err)
		}
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(1 * time.Hour),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-near-deadline",
					Kind:      "connector_write",
					Status:    "pending",
					CreatedAt: base.Add(59*time.Minute + 59*time.Second),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     spec1h,
		}
		makeAttempt := func() store.TaskAttempt {
			return store.TaskAttempt{
				ID:         "att-floor",
				TaskID:     "task-1",
				TenantID:   "tenant-1",
				Generation: 1,
				Status:     "running",
				CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
				DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
			}
		}

		// Tick 1 at +1h: bumps deadline_at to +1h00m15s (bounded 15s floor).
		timedOut1, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, makeAttempt(), base.Add(1*time.Hour))
		if err != nil || timedOut1 {
			t.Fatalf("tick 1 got (%v, %v), want (false, nil)", timedOut1, err)
		}
		wantFloor := base.Add(1*time.Hour + 15*time.Second)
		if !tx.deadlineAt.Equal(wantFloor) || tx.updateCount != 1 {
			t.Fatalf("tick 1 deadline=%s updates=%d, want %s updates=1", tx.deadlineAt, tx.updateCount, wantFloor)
		}

		// Tick 2 at +1h00m01s and Tick 3 at +1h00m14s: must NOT shrink back to +1h00m02s or oscillate.
		for _, offset := range []time.Duration{1*time.Hour + 1*time.Second, 1*time.Hour + 14*time.Second} {
			timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, makeAttempt(), base.Add(offset))
			if err != nil || timedOut {
				t.Fatalf("tick +%s got (%v, %v), want (false, nil)", offset, timedOut, err)
			}
			if !tx.deadlineAt.Equal(wantFloor) || tx.updateCount != 1 {
				t.Fatalf("tick +%s shrunk or rewrote bounded floor: deadline=%s updates=%d, want %s updates=1",
					offset, tx.deadlineAt, tx.updateCount, wantFloor)
			}
		}

		// Once settled at +1h00m05s (6s wait -> authoritative +1h00m06s), reconcile clamps leftover floor cleanly.
		tx.windows[0].Status = "approved"
		tx.windows[0].DecidedAt = tsPtr(base.Add(1*time.Hour + 5*time.Second))
		timedOutSettled, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, makeAttempt(), base.Add(1*time.Hour+5*time.Second))
		if err != nil || timedOutSettled {
			t.Fatalf("post-settlement tick got (%v, %v), want (false, nil)", timedOutSettled, err)
		}
		wantSettled := base.Add(1*time.Hour + 6*time.Second)
		if !tx.deadlineAt.Equal(wantSettled) {
			t.Fatalf("post-settlement clamped deadline=%s, want %s", tx.deadlineAt, wantSettled)
		}
	})

	t.Run("reconcile LEAST clamp uses compare-and-set so concurrent post-commit GREATEST extension is never overwritten", func(t *testing.T) {
		// Simulate a concurrent post-commit hook advancing DB deadline_at to +32h
		// AFTER reconcile read stale +30h05m.
		concurrentExtension := base.Add(32 * time.Hour)
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: concurrentExtension,
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-cas-race",
					Kind:      "connector_write",
					Status:    "pending",
					CreatedAt: base.Add(5 * time.Minute),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     []byte(`{}`),
		}
		staleObserved := store.TaskAttempt{
			ID:         "att-cas",
			TaskID:     "task-1",
			TenantID:   "tenant-1",
			Generation: 1,
			Status:     "running",
			CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
			DeadlineAt: pgtype.Timestamptz{Time: base.Add(30*time.Hour + 5*time.Minute), Valid: true},
		}

		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, staleObserved, base.Add(20*time.Hour))
		if err != nil || timedOut {
			t.Fatalf("got (%v, %v), want (false, nil)", timedOut, err)
		}
		if tx.updateCount != 1 {
			t.Fatalf("updateCount = %d, want 1 (stale LEAST clamp must be attempted with CAS predicate)", tx.updateCount)
		}
		wantObserved := base.Add(30*time.Hour + 5*time.Minute)
		if !tx.casExpectedSet || !tx.lastCASExpected.Equal(wantObserved) {
			t.Fatalf("CAS expected deadline_at = (%v, %s), want (true, %s)", tx.casExpectedSet, tx.lastCASExpected, wantObserved)
		}
		wantClamp := base.Add(MaxHumanApprovalDeadlineExtension)
		if !tx.lastWrittenAt.Equal(wantClamp) {
			t.Fatalf("attempted clamp target = %s, want %s", tx.lastWrittenAt, wantClamp)
		}
		if tx.appliedCount != 0 {
			t.Fatalf("appliedCount = %d, want 0 when CAS predicate detects concurrent deadline_at change", tx.appliedCount)
		}
		if !tx.deadlineAt.Equal(concurrentExtension) {
			t.Fatalf("concurrent post-commit extension clobbered: got %s, want %s", tx.deadlineAt, concurrentExtension)
		}
	})

	t.Run("reconciler preserves full connection_auth authorizing duration through finished_at", func(t *testing.T) {
		spec24h, err := json.Marshal(RunSpecV1{
			SchemaVersion:      1,
			ResultAgentActorID: "actor-1",
			AttemptPolicy:      AttemptPolicyV1{PolicyVersion: 1, TimeoutSeconds: 24 * 60 * 60},
		})
		if err != nil {
			t.Fatalf("marshal 24h spec: %v", err)
		}
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(24*time.Hour + 5*time.Minute),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:         "dec-conn-auth-tx",
					Kind:       "connection_auth",
					Status:     "succeeded",
					CreatedAt:  base.Add(23*time.Hour + 55*time.Minute),
					DecidedAt:  tsPtr(base.Add(23*time.Hour + 56*time.Minute)),
					FinishedAt: tsPtr(base.Add(24*time.Hour + 4*time.Minute)),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     spec24h,
		}
		attempt := store.TaskAttempt{
			ID:         "att-conn-auth",
			TaskID:     "task-1",
			TenantID:   "tenant-1",
			Generation: 1,
			Status:     "running",
			CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
			DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
		}
		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, attempt, base.Add(24*time.Hour+4*time.Minute))
		if err != nil || timedOut {
			t.Fatalf("connection_auth reconcile got (%v, %v), want (false, nil)", timedOut, err)
		}
		wantDeadline := base.Add(24*time.Hour + 9*time.Minute)
		if !tx.deadlineAt.Equal(wantDeadline) {
			t.Fatalf("connection_auth deadline_at = %s, want %s", tx.deadlineAt, wantDeadline)
		}
	})

	t.Run("reconciler credits authorizing connection_auth through expires_at before expiry job stamps finished_at", func(t *testing.T) {
		spec24h, err := json.Marshal(RunSpecV1{
			SchemaVersion:      1,
			ResultAgentActorID: "actor-1",
			AttemptPolicy:      AttemptPolicyV1{PolicyVersion: 1, TimeoutSeconds: 24 * 60 * 60},
		})
		if err != nil {
			t.Fatalf("marshal 24h spec: %v", err)
		}
		expiresAt := base.Add(24*time.Hour + 26*time.Minute)
		tx := &fakeAttemptDeadlineTx{
			deadlineAt: base.Add(24*time.Hour + 5*time.Minute),
			windows: []HumanApprovalDecisionWindow{
				{
					ID:        "dec-conn-auth-tx-delayed-expiry",
					Kind:      "connection_auth",
					Status:    "authorizing",
					CreatedAt: base.Add(23*time.Hour + 55*time.Minute),
					DecidedAt: tsPtr(base.Add(23*time.Hour + 56*time.Minute)),
					ExpiresAt: tsPtr(expiresAt),
				},
			},
		}
		snapshot := store.LockTaskExecutionSnapshotRow{
			TenantID: "tenant-1",
			TaskID:   "task-1",
			Spec:     spec24h,
		}
		makeAttempt := func() store.TaskAttempt {
			return store.TaskAttempt{
				ID:         "att-conn-auth-delayed",
				TaskID:     "task-1",
				TenantID:   "tenant-1",
				Generation: 1,
				Status:     "running",
				CreatedAt:  pgtype.Timestamptz{Time: base, Valid: true},
				DeadlineAt: pgtype.Timestamptz{Time: tx.deadlineAt, Valid: true},
			}
		}

		// Reconcile at +24h27m (1m after expires_at, before expiry job stamps finished_at).
		timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, makeAttempt(), base.Add(24*time.Hour+27*time.Minute))
		if err != nil || timedOut {
			t.Fatalf("delayed-expiry connection_auth reconcile got (%v, %v), want (false, nil)", timedOut, err)
		}
		wantDeadline := base.Add(24*time.Hour + 31*time.Minute)
		if !tx.deadlineAt.Equal(wantDeadline) {
			t.Fatalf("delayed-expiry connection_auth deadline_at = %s, want %s", tx.deadlineAt, wantDeadline)
		}

		// Reconcile at +24h31m expires cleanly.
		timedOutEnd, err := reconcileAttemptHumanApprovalDeadlineTx(context.Background(), tx, snapshot, makeAttempt(), wantDeadline)
		if err != nil || !timedOutEnd {
			t.Fatalf("delayed-expiry connection_auth at +24h31m got (%v, %v), want (true, nil)", timedOutEnd, err)
		}
	})
}
