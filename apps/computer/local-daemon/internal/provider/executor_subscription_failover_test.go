package provider

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type fakeFailoverRuntime struct {
	onStart func(ctx context.Context, prompt string, spec native.RunSpec) (*native.Run, error)
}

func (f fakeFailoverRuntime) Start(ctx context.Context, prompt string, spec native.RunSpec) (*native.Run, error) {
	return f.onStart(ctx, prompt, spec)
}

func TestExecutorSubscriptionPoolFailoverAndExhaustion(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	root := t.TempDir()
	homeA := filepath.Join(root, "claude-primary")
	homeB := filepath.Join(root, "claude-backup")

	pool, err := NewSubscriptionPool(filepath.Join(root, SubscriptionAccountsFilename), clock)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}
	p1, err := pool.Add(AddSubscriptionProfileInput{Runtime: "claude", Label: "Primary", HomeDir: homeA, Priority: 1})
	if err != nil {
		t.Fatalf("add p1: %v", err)
	}
	p2, err := pool.Add(AddSubscriptionProfileInput{Runtime: "claude", Label: "Backup", HomeDir: homeB, Priority: 2})
	if err != nil {
		t.Fatalf("add p2: %v", err)
	}

	var mu sync.Mutex
	var seenConfigDirs []string

	executor := Executor{
		SubscriptionPool: pool,
		Now:              clock,
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			configDir := profile.Env["CLAUDE_CONFIG_DIR"]
			mu.Lock()
			seenConfigDirs = append(seenConfigDirs, configDir)
			mu.Unlock()
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if configDir == homeA {
						outcome <- native.Outcome{
							Status: "failed",
							Error:  "You've hit your 5-hour limit · resets at 7pm UTC",
						}
					} else {
						outcome <- native.Outcome{
							Status: "completed",
							Output: "succeeded on backup account",
							Usage: map[string]native.TokenCount{
								"claude-sonnet": {Input: 500, Output: 120},
							},
						}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	exec, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "claude",
		ExecutablePath:   "/usr/bin/fake-claude",
		WorkingDirectory: root,
		Prompt:           "hello",
		TaskID:           "op_failover_1",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("executor.Start: %v", err)
	}
	result := <-exec.Result
	if result.Status != "completed" || result.Output != "succeeded on backup account" {
		t.Fatalf("unexpected failover result: %+v", result)
	}
	if result.SubscriptionProfileID != p2.ID {
		t.Fatalf("SubscriptionProfileID = %q, want %q", result.SubscriptionProfileID, p2.ID)
	}
	mu.Lock()
	dirs := append([]string(nil), seenConfigDirs...)
	mu.Unlock()
	if len(dirs) != 2 || dirs[0] != homeA || dirs[1] != homeB {
		t.Fatalf("seenConfigDirs = %v, want [%s %s]", dirs, homeA, homeB)
	}
	gotP1, _ := pool.Get(p1.ID)
	if gotP1.Status != SubscriptionProfileStatusRateLimited {
		t.Fatalf("p1 status = %s, want rate_limited", gotP1.Status)
	}
	gotP2, _ := pool.Get(p2.ID)
	if gotP2.Usage.Requests != 1 || gotP2.Usage.InputTokens != 500 {
		t.Fatalf("p2 usage = %+v, want requests=1 input=500", gotP2.Usage)
	}

	// Now exhaust p2 with an earlier reset time and verify the pool returns earliest reset.
	executorAllLimited := Executor{
		SubscriptionPool: pool,
		Now:              clock,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					outcome <- native.Outcome{
						Status: "failed",
						Error:  "Usage limit reached, resets at 5pm UTC",
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	exec2, err := executorAllLimited.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "claude",
		ExecutablePath:   "/usr/bin/fake-claude",
		WorkingDirectory: root,
		Prompt:           "second turn",
		TaskID:           "op_failover_2",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("executorAllLimited.Start: %v", err)
	}
	res2 := <-exec2.Result
	if res2.Status != "failed" || res2.FailureCode != "rate_limited" || res2.QuotaLimit == nil {
		t.Fatalf("expected rate_limited with QuotaLimit, got %+v", res2)
	}
	wantReset := time.Date(2026, 12, 4, 17, 0, 0, 0, time.UTC)
	if !res2.QuotaLimit.ResetsAt.Equal(wantReset) || res2.QuotaLimit.FallbackAvailable {
		t.Fatalf("unexpected QuotaLimit: %+v", res2.QuotaLimit)
	}

	// Next call while all profiles are cooling down short-circuits without spawning backend.
	spawned := false
	executorShortCircuit := Executor{
		SubscriptionPool: pool,
		Now:              clock,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			spawned = true
			return nil, nil
		},
	}
	exec3, err := executorShortCircuit.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "claude",
		ExecutablePath:   "/usr/bin/fake-claude",
		WorkingDirectory: root,
		Prompt:           "third turn",
		TaskID:           "op_failover_3",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("executorShortCircuit.Start: %v", err)
	}
	res3 := <-exec3.Result
	if spawned {
		t.Fatalf("expected short-circuit without spawning backend when all profiles are rate-limited")
	}
	if res3.FailureCode != "rate_limited" || res3.QuotaLimit == nil || !res3.QuotaLimit.ResetsAt.Equal(wantReset) {
		t.Fatalf("unexpected short-circuit result: %+v", res3)
	}
}

func TestExecutorSingleAccountQuotaClassification(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	root := t.TempDir()
	executor := Executor{
		Now: func() time.Time { return now },
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					outcome <- native.Outcome{
						Status: "failed",
						Error:  "Codex usage resets at 2026-12-04T20:00:00Z",
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}
	exec, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		ExecutablePath:   "/usr/bin/fake-codex",
		WorkingDirectory: root,
		Prompt:           "work",
		TaskID:           "op_single_quota",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	res := <-exec.Result
	if res.FailureCode != "rate_limited" || res.QuotaLimit == nil {
		t.Fatalf("expected QuotaLimit on single-account codex limit, got %+v", res)
	}
	want := time.Date(2026, 12, 4, 20, 0, 0, 0, time.UTC)
	if !res.QuotaLimit.ResetsAt.Equal(want) {
		t.Fatalf("ResetsAt = %s, want %s", res.QuotaLimit.ResetsAt, want)
	}
}
