package retention

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSweepDrainsBoundedBatchesAcrossAllRules(t *testing.T) {
	var callsA, callsB int
	rules := []Rule{
		{
			Table: "table_a",
			Delete: func(_ *store.Queries, _ context.Context, limit int32) (int64, error) {
				if limit != BatchSize {
					t.Errorf("limit = %d, want %d", limit, BatchSize)
				}
				callsA++
				if callsA < 3 {
					return int64(limit), nil
				}
				return 12, nil
			},
		},
		{
			Table: "table_b",
			Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
				callsB++
				return 0, nil
			},
		},
	}
	if err := Sweep(t.Context(), nil, rules); err != nil {
		t.Fatalf("Sweep = %v", err)
	}
	if callsA != 3 || callsB != 1 {
		t.Fatalf("calls = (%d, %d), want (3, 1)", callsA, callsB)
	}
}

func TestSweepSurfacesContextCancellationInsteadOfSilentNil(t *testing.T) {
	// Pre-cancelled context must fail with context.Canceled, never nil.
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	var called atomic.Bool
	rules := []Rule{{
		Table: "never_runs",
		Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
			called.Store(true)
			return 0, nil
		},
	}}
	if err := Sweep(canceledCtx, nil, rules); !errors.Is(err, context.Canceled) {
		t.Fatalf("Sweep(canceledCtx) = %v, want context.Canceled", err)
	}
	if called.Load() {
		t.Fatal("rule ran on already-cancelled context")
	}

	// Context cancelled cleanly between batches must stop and surface context.Canceled.
	midCtx, midCancel := context.WithCancel(t.Context())
	var secondRuleCalled atomic.Bool
	midRules := []Rule{
		{
			Table: "first",
			Delete: func(_ *store.Queries, _ context.Context, limit int32) (int64, error) {
				midCancel()
				return int64(limit), nil
			},
		},
		{
			Table: "second",
			Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
				secondRuleCalled.Store(true)
				return 0, nil
			},
		},
	}
	if err := Sweep(midCtx, nil, midRules); !errors.Is(err, context.Canceled) {
		t.Fatalf("Sweep(midCancel) = %v, want context.Canceled", err)
	}
	if secondRuleCalled.Load() {
		t.Fatal("second rule must not run after parent context cancellation")
	}
}

func TestSweepIsolatesNilDeletePanicNegativeCountAndBatchTimeout(t *testing.T) {
	var ranHealthy atomic.Bool
	rules := []Rule{
		{Table: "nil_rule", Delete: nil},
		{
			Table: "panic_rule",
			Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
				panic("unexpected driver panic")
			},
		},
		{
			Table: "negative_rule",
			Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
				return -5, nil
			},
		},
		{
			Table: "hung_rule",
			Delete: func(_ *store.Queries, ctx context.Context, _ int32) (int64, error) {
				<-ctx.Done()
				return 0, ctx.Err()
			},
		},
		{
			Table: "healthy_rule",
			Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
				ranHealthy.Store(true)
				return 3, nil
			},
		},
	}

	err := sweepWithConfig(t.Context(), nil, rules, BatchSize, 10, 25*time.Millisecond)
	if err == nil {
		t.Fatal("expected joined error from failing rules")
	}
	for _, want := range []string{"nil_rule", "panic_rule", "negative_rule", "hung_rule"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err.Error(), want)
		}
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("expected DeadlineExceeded from hung_rule, got %v", err)
	}
	if !ranHealthy.Load() {
		t.Fatal("healthy_rule was starved by earlier failing/hung rules")
	}
}

func TestSweepMaxBatchesPreventsRunawayRuleStarvation(t *testing.T) {
	var runawayCalls, followerCalls int
	rules := []Rule{
		{
			Table: "runaway",
			Delete: func(_ *store.Queries, _ context.Context, limit int32) (int64, error) {
				runawayCalls++
				return int64(limit), nil
			},
		},
		{
			Table: "follower",
			Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
				followerCalls++
				return 1, nil
			},
		},
	}
	if err := sweepWithConfig(t.Context(), nil, rules, 10, 5, time.Second); err != nil {
		t.Fatalf("sweepWithConfig = %v", err)
	}
	if runawayCalls != 5 {
		t.Fatalf("runawayCalls = %d, want cap 5", runawayCalls)
	}
	if followerCalls != 1 {
		t.Fatalf("followerCalls = %d, want 1", followerCalls)
	}
}

func TestSweepGuardsNilAndInvalidConfigAndClonesRules(t *testing.T) {
	//nolint:staticcheck // intentionally verifying nil-context guard
	if err := Sweep(nil, nil, nil); err == nil {
		t.Fatal("expected error for nil context")
	}
	var nilSweeper *Sweeper
	if err := nilSweeper.Sweep(t.Context()); err == nil {
		t.Fatal("expected error for nil sweeper")
	}
	if err := sweepWithConfig(t.Context(), nil, nil, 0, 1, time.Second); err == nil {
		t.Fatal("expected error for zero batch size")
	}
	if err := sweepWithConfig(t.Context(), nil, nil, 10, 0, time.Second); err == nil {
		t.Fatal("expected error for zero max batches")
	}

	// NewSweeper clones rules so mutating caller slice concurrently is race-free.
	var originalCalls atomic.Int32
	callerRules := []Rule{{
		Table: "orig",
		Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
			originalCalls.Add(1)
			return 0, nil
		},
	}}
	sweeper := NewSweeper(nil, callerRules)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for range 20 {
			callerRules[0] = Rule{Table: "mutated"}
		}
	}()
	go func() {
		defer wg.Done()
		for range 20 {
			if err := sweeper.Sweep(t.Context()); err != nil {
				t.Errorf("concurrent Sweep = %v", err)
			}
		}
	}()
	wg.Wait()
	if originalCalls.Load() != 20 {
		t.Fatalf("originalCalls = %d, want 20", originalCalls.Load())
	}
}
