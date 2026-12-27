package reminder

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/antigravityaccounts"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

func TestAntigravityQuotaGuardHonestTelemetryAndFailOpen(t *testing.T) {
	now := time.Date(2026, 12, 27, 3, 0, 0, 0, time.UTC)
	resetsAt := now.Add(2 * time.Hour)
	selected := true

	makeRoutine := func(id string, modelOverride *string) Reminder {
		return Reminder{
			ID:            id,
			TenantID:      "ten_1",
			RoomID:        "room_1",
			ModelOverride: modelOverride,
		}
	}

	t.Run("antigravity >=90% blocks and computes deterministic reset defer", func(t *testing.T) {
		var calls atomic.Int32
		guard := NewAntigravityQuotaGuard(AntigravityQuotaGuardConfig{
			ThresholdPercent: 90,
			AntigravityAccountsCaller: func(_ context.Context, req antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
				calls.Add(1)
				if req.ComputerID != "comp_1" {
					t.Fatalf("computer_id = %q, want comp_1", req.ComputerID)
				}
				return antigravityaccounts.Snapshot{
					CurrentAccount: antigravityaccounts.CurrentAccount{Present: true, AccountID: "acct_1"},
					Accounts: []antigravityaccounts.Account{
						{
							ID:         "acct_1",
							IsActive:   true,
							IsSelected: &selected,
							QuotaBuckets: []antigravityaccounts.QuotaBucket{
								{ID: "b1", Bucket: "gemini", Window: "5h", UsedPercent: 92, ResetsAt: &resetsAt},
								{ID: "b2", Bucket: "3p", Window: "weekly", UsedPercent: 30, ResetsAt: &resetsAt},
							},
						},
					},
				}, nil
			},
			resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
				return quotaGuardTarget{
					tenantID:         "ten_1",
					ownerActorID:     "actor_owner",
					computerID:       "comp_1",
					localRuntimeType: "antigravity",
					effectiveModel:   "gemini-2.5-pro",
				}, true, nil
			},
		})

		decision, err := guard(context.Background(), makeRoutine("routine_high", nil))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if calls.Load() != 1 {
			t.Fatalf("rpc calls = %d, want 1", calls.Load())
		}
		if !decision.Available || !decision.Blocked {
			t.Fatalf("decision = %+v, want Available=true Blocked=true", decision)
		}
		if decision.UsedPercent != 92 || decision.Bucket != "gemini" {
			t.Fatalf("unexpected decision fields: %+v", decision)
		}
		if !strings.HasPrefix(decision.Detail, QuotaGuardDetailPrefix) {
			t.Fatalf("detail %q must start with %q", decision.Detail, QuotaGuardDetailPrefix)
		}
		deferUntil := QuotaGuardDeferUntil("routine_high", decision, now)
		if deferUntil == nil {
			t.Fatal("expected non-nil deferUntil")
		}
		want := taskexecution.DeterministicQuotaResumeAt("routine_high", resetsAt, now)
		if !deferUntil.Equal(want) {
			t.Fatalf("deferUntil = %s, want %s", deferUntil, want)
		}
		jitter := deferUntil.Sub(resetsAt)
		if jitter < 30*time.Second || jitter > 45*time.Second {
			t.Fatalf("jitter = %s, want within [30s, 45s]", jitter)
		}
	})

	t.Run("antigravity <90% passes", func(t *testing.T) {
		guard := NewAntigravityQuotaGuard(AntigravityQuotaGuardConfig{
			ThresholdPercent: 90,
			AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
				return antigravityaccounts.Snapshot{
					CurrentAccount: antigravityaccounts.CurrentAccount{Present: true, AccountID: "acct_1"},
					Accounts: []antigravityaccounts.Account{
						{
							ID:       "acct_1",
							IsActive: true,
							QuotaBuckets: []antigravityaccounts.QuotaBucket{
								{ID: "b1", Bucket: "gemini", Window: "5h", UsedPercent: 89, ResetsAt: &resetsAt},
							},
						},
					},
				}, nil
			},
			resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
				return quotaGuardTarget{
					tenantID:         "ten_1",
					ownerActorID:     "actor_owner",
					computerID:       "comp_1",
					localRuntimeType: "antigravity",
					effectiveModel:   "gemini-2.5-pro",
				}, true, nil
			},
		})
		decision, err := guard(context.Background(), makeRoutine("routine_ok", nil))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !decision.Available || decision.Blocked {
			t.Fatalf("decision = %+v, want Available=true Blocked=false", decision)
		}
	})

	t.Run("3p model selects 3p bucket instead of unrelated gemini bucket", func(t *testing.T) {
		guard := NewAntigravityQuotaGuard(AntigravityQuotaGuardConfig{
			ThresholdPercent: 90,
			AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
				return antigravityaccounts.Snapshot{
					CurrentAccount: antigravityaccounts.CurrentAccount{Present: true, AccountID: "acct_1"},
					Accounts: []antigravityaccounts.Account{
						{
							ID:       "acct_1",
							IsActive: true,
							QuotaBuckets: []antigravityaccounts.QuotaBucket{
								{ID: "b1", Bucket: "gemini", Window: "5h", UsedPercent: 98, ResetsAt: &resetsAt},
								{ID: "b2", Bucket: "3p", Window: "weekly", UsedPercent: 40, ResetsAt: &resetsAt},
							},
						},
					},
				}, nil
			},
			resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
				return quotaGuardTarget{
					tenantID:         "ten_1",
					ownerActorID:     "actor_owner",
					computerID:       "comp_1",
					localRuntimeType: "antigravity",
					effectiveModel:   "claude-sonnet-4-5",
				}, true, nil
			},
		})
		decision, err := guard(context.Background(), makeRoutine("routine_3p", nil))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !decision.Available || decision.Blocked || decision.Bucket != "3p" || decision.UsedPercent != 40 {
			t.Fatalf("decision = %+v, want 3p bucket at 40%% unblocked", decision)
		}
	})

	t.Run("non-antigravity runtimes fail open with zero RPC calls", func(t *testing.T) {
		runtimes := []string{"pi", "", "byok", "claude", "codex", "gemini", "cursor", "opencode", "hermes", "dsh"}
		for _, rt := range runtimes {
			var calls atomic.Int32
			guard := NewAntigravityQuotaGuard(AntigravityQuotaGuardConfig{
				AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
					calls.Add(1)
					return antigravityaccounts.Snapshot{}, nil
				},
				resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
					return quotaGuardTarget{
						tenantID:         "ten_1",
						ownerActorID:     "actor_owner",
						computerID:       "comp_1",
						localRuntimeType: rt,
					}, true, nil
				},
			})
			decision, err := guard(context.Background(), makeRoutine("rt_"+rt, nil))
			if err != nil {
				t.Fatalf("runtime %q: unexpected error %v", rt, err)
			}
			if decision.Available || decision.Blocked {
				t.Fatalf("runtime %q: got %+v, want Available=false Blocked=false", rt, decision)
			}
			if calls.Load() != 0 {
				t.Fatalf("runtime %q: rpc calls = %d, want 0", rt, calls.Load())
			}
		}
	})

	t.Run("offline host, airplane mode, nil caller, RPC error, and incomplete snapshot all fail open", func(t *testing.T) {
		cases := []struct {
			name string
			cfg  AntigravityQuotaGuardConfig
		}{
			{
				name: "offline host (target unavailable)",
				cfg: AntigravityQuotaGuardConfig{
					AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
						t.Fatal("RPC must not be called when host is offline")
						return antigravityaccounts.Snapshot{}, nil
					},
					resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
						return quotaGuardTarget{}, false, nil
					},
				},
			},
			{
				name: "airplane mode active",
				cfg: AntigravityQuotaGuardConfig{
					IsAirGapped: func(context.Context) bool { return true },
					AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
						t.Fatal("RPC must not be called in Airplane Mode")
						return antigravityaccounts.Snapshot{}, nil
					},
					resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
						return quotaGuardTarget{tenantID: "ten_1", ownerActorID: "o1", computerID: "c1", localRuntimeType: "antigravity"}, true, nil
					},
				},
			},
			{
				name: "nil caller",
				cfg: AntigravityQuotaGuardConfig{
					AntigravityAccountsCaller: nil,
					resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
						return quotaGuardTarget{tenantID: "ten_1", ownerActorID: "o1", computerID: "c1", localRuntimeType: "antigravity"}, true, nil
					},
				},
			},
			{
				name: "RPC error",
				cfg: AntigravityQuotaGuardConfig{
					AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
						return antigravityaccounts.Snapshot{}, errors.New("rpc timeout")
					},
					resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
						return quotaGuardTarget{tenantID: "ten_1", ownerActorID: "o1", computerID: "c1", localRuntimeType: "antigravity"}, true, nil
					},
				},
			},
			{
				name: "incomplete snapshot without quota buckets",
				cfg: AntigravityQuotaGuardConfig{
					AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
						return antigravityaccounts.Snapshot{
							CurrentAccount: antigravityaccounts.CurrentAccount{Present: true, AccountID: "acct_1"},
							Accounts:       []antigravityaccounts.Account{{ID: "acct_1", IsActive: true}},
						}, nil
					},
					resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
						return quotaGuardTarget{tenantID: "ten_1", ownerActorID: "o1", computerID: "c1", localRuntimeType: "antigravity"}, true, nil
					},
				},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				guard := NewAntigravityQuotaGuard(tc.cfg)
				decision, err := guard(context.Background(), makeRoutine("r_failopen", nil))
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				if decision.Available || decision.Blocked {
					t.Fatalf("got %+v, want Available=false Blocked=false", decision)
				}
			})
		}
	})

	t.Run("missing or >7d ResetsAt falls back to normal next cycle", func(t *testing.T) {
		if got := QuotaGuardDeferUntil("r1", QuotaGuardDecision{Available: true, Blocked: true}, now); got != nil {
			t.Fatalf("missing ResetsAt got %s, want nil", got)
		}
		far := now.Add(8 * 24 * time.Hour)
		if got := QuotaGuardDeferUntil("r1", QuotaGuardDecision{Available: true, Blocked: true, ResetsAt: &far}, now); got != nil {
			t.Fatalf(">7d ResetsAt got %s, want nil", got)
		}
		past := now.Add(-1 * time.Minute)
		if got := QuotaGuardDeferUntil("r1", QuotaGuardDecision{Available: true, Blocked: true, ResetsAt: &past}, now); got != nil {
			t.Fatalf("past ResetsAt got %s, want nil", got)
		}
	})

	t.Run("cross-family isolation fails open when target bucket family is missing from snapshot", func(t *testing.T) {
		// Healthy 3p (Claude/GPT) routine MUST NOT be blocked by Gemini 95% usage
		// when the snapshot is missing the 3p bucket!
		guard := NewAntigravityQuotaGuard(AntigravityQuotaGuardConfig{
			ThresholdPercent: 90,
			AntigravityAccountsCaller: func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
				return antigravityaccounts.Snapshot{
					CurrentAccount: antigravityaccounts.CurrentAccount{Present: true, AccountID: "acct_1"},
					Accounts: []antigravityaccounts.Account{
						{
							ID:       "acct_1",
							IsActive: true,
							QuotaBuckets: []antigravityaccounts.QuotaBucket{
								{ID: "b1", Bucket: "gemini", Window: "5h", UsedPercent: 95, ResetsAt: &resetsAt},
							},
						},
					},
				}, nil
			},
			resolveTarget: func(_ context.Context, _ Reminder) (quotaGuardTarget, bool, error) {
				return quotaGuardTarget{
					tenantID:         "ten_1",
					ownerActorID:     "actor_owner",
					computerID:       "comp_1",
					localRuntimeType: "antigravity",
					effectiveModel:   "claude-sonnet-4-5",
				}, true, nil
			},
		})
		decision, err := guard(context.Background(), makeRoutine("routine_3p_missing", nil))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if decision.Available || decision.Blocked {
			t.Fatalf("missing 3p bucket must fail open, got %+v", decision)
		}
	})

	t.Run("bucket classification matches Local Daemon AntigravityModelBucket 1:1", func(t *testing.T) {
		cases := []struct {
			model string
			want  string
		}{
			{model: "gemini-2.5-pro", want: "gemini"},
			{model: "google/gemini-2.5-flash", want: "gemini"},
			{model: "gemma-3-27b", want: "gemini"},
			{model: "tab_flash", want: "gemini"},
			{model: "claude-sonnet-4-5", want: "3p"},
			{model: "anthropic/claude-opus-4", want: "3p"},
			{model: "openai/gpt-5", want: "3p"},
			{model: "o1", want: "3p"},
			{model: "o3-mini", want: "3p"},
			{model: "o4-mini", want: "3p"},
			{model: "deepseek-r1", want: ""},
			{model: "antigravity-default", want: ""},
			{model: "default", want: ""},
			{model: "", want: ""},
		}
		for _, tc := range cases {
			if got := preferredQuotaBucketFamily(tc.model); got != tc.want {
				t.Fatalf("preferredQuotaBucketFamily(%q) = %q, want %q", tc.model, got, tc.want)
			}
		}
	})

	t.Run("one-shot, once_wait, and COUNT=1 RRULE with stale/missing ResetsAt defer safely instead of being consumed", func(t *testing.T) {
		staleReset := now.Add(-35 * time.Second)
		blockedStale := QuotaGuardDecision{
			Available:        true,
			Blocked:          true,
			UsedPercent:      93,
			ThresholdPercent: 90,
			ResetsAt:         &staleReset,
		}
		for _, kind := range []string{"once", "once_wait", "rrule"} {
			plan := PlanQuotaGuardScheduleAction(QuotaGuardSchedulePlanInput{
				RoutineID:                 "rt_stale_" + kind,
				CadenceKind:               kind,
				Decision:                  blockedStale,
				OriginalRunAt:             &now,
				Now:                       now,
				ConsecutiveQuotaGuardRuns: 0,
			})
			if plan.Exhausted || plan.DeferUntil == nil {
				t.Fatalf("kind=%s stale ResetsAt must defer instead of consuming: %+v", kind, plan)
			}
			delta := plan.DeferUntil.Sub(now)
			if delta < QuotaGuardFallbackRetryDelay+30*time.Second || delta > QuotaGuardFallbackRetryDelay+45*time.Second {
				t.Fatalf("kind=%s fallback retry delta = %s, want within [15m30s, 15m45s]", kind, delta)
			}
			if !strings.HasPrefix(plan.Detail, QuotaGuardDetailPrefix) {
				t.Fatalf("kind=%s detail %q missing prefix", kind, plan.Detail)
			}
		}

		// Exhausted retries or >7d reset reports honest non-deferred copy (never claiming deferred).
		exhausted := PlanQuotaGuardScheduleAction(QuotaGuardSchedulePlanInput{
			RoutineID:                 "rt_exhausted",
			CadenceKind:               "once",
			Decision:                  QuotaGuardDecision{Available: true, Blocked: true, UsedPercent: 95, ThresholdPercent: 90},
			OriginalRunAt:             &now,
			Now:                       now,
			ConsecutiveQuotaGuardRuns: MaxQuotaGuardFallbackRetries,
		})
		if !exhausted.Exhausted || exhausted.DeferUntil != nil {
			t.Fatalf("expected exhausted non-deferred plan, got %+v", exhausted)
		}
		if !strings.Contains(exhausted.Detail, "skipped without auto-rescheduling") || strings.Contains(strings.ToLower(exhausted.Detail), "deferred") {
			t.Fatalf("exhausted detail %q must honestly say skipped without auto-rescheduling", exhausted.Detail)
		}

		far := now.Add(8 * 24 * time.Hour)
		farPlan := PlanQuotaGuardScheduleAction(QuotaGuardSchedulePlanInput{
			RoutineID:   "rt_far",
			CadenceKind: "once",
			Decision:    QuotaGuardDecision{Available: true, Blocked: true, UsedPercent: 95, ThresholdPercent: 90, ResetsAt: &far},
			Now:         now,
		})
		if !farPlan.Exhausted || farPlan.DeferUntil != nil {
			t.Fatalf("expected >7d reset on once to stop deferring, got %+v", farPlan)
		}
		if !strings.Contains(farPlan.Detail, "skipped without auto-rescheduling") {
			t.Fatalf(">7d detail %q must honestly say skipped without auto-rescheduling", farPlan.Detail)
		}
	})
}
