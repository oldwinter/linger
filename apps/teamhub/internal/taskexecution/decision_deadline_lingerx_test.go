package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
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
	*(dest[1].(*string)) = w.Status
	*(dest[2].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: w.CreatedAt, Valid: !w.CreatedAt.IsZero()}
	if w.SettledAt != nil && !w.SettledAt.IsZero() {
		*(dest[3].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: *w.SettledAt, Valid: true}
	} else {
		*(dest[3].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
	}
	if w.ExpiresAt != nil && !w.ExpiresAt.IsZero() {
		*(dest[4].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: *w.ExpiresAt, Valid: true}
	} else {
		*(dest[4].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
	}
	return nil
}

type fakeAttemptDeadlineTx struct {
	windows       []HumanApprovalDecisionWindow
	deadlineAt    time.Time
	queryCount    int
	updateCount   int
	lastWrittenAt time.Time
}

func (f *fakeAttemptDeadlineTx) Query(_ context.Context, _ string, args ...any) (pgx.Rows, error) {
	f.queryCount++
	since := args[2].(time.Time)
	filtered := make([]HumanApprovalDecisionWindow, 0, len(f.windows))
	for _, w := range f.windows {
		if !w.CreatedAt.Before(since) {
			filtered = append(filtered, w)
		}
	}
	return &fakeDecisionRows{windows: filtered}, nil
}

func (f *fakeAttemptDeadlineTx) Exec(_ context.Context, _ string, args ...any) (pgconn.CommandTag, error) {
	f.updateCount++
	next := args[0].(time.Time)
	f.lastWrittenAt = next
	if next.After(f.deadlineAt) {
		f.deadlineAt = next
	}
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

func TestReconcileAttemptHumanApprovalDeadlineTxFeedbackLoop(t *testing.T) {
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)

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
}
