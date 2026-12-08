package retention

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

// Regression commits: 35804b6c8
func TestPropertySweepWithConfigValidationAndBatchCap(t *testing.T) {
	t.Parallel()

	t.Run("rejects nil context, non-positive batchSize or maxBatches, and canceled context without running rules", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			called := 0
			rules := []Rule{{
				Table: "guard_table",
				Delete: func(_ *store.Queries, _ context.Context, _ int32) (int64, error) {
					called++
					return 0, nil
				},
			}}

			invalidKind := rapid.IntRange(0, 3).Draw(t, "invalidKind")
			ctx := context.Background()
			batchSize := int32(rapid.IntRange(1, 5000).Draw(t, "validBatch"))
			maxBatches := rapid.IntRange(1, 100).Draw(t, "validMaxBatches")

			switch invalidKind {
			case 0:
				ctx = nil
			case 1:
				batchSize = rapid.SampledFrom([]int32{math.MinInt32, -100, -1, 0}).Draw(t, "badBatch")
			case 2:
				maxBatches = rapid.SampledFrom([]int{math.MinInt, -50, -1, 0}).Draw(t, "badMaxBatches")
			case 3:
				canceled, cancel := context.WithCancel(context.Background())
				cancel()
				ctx = canceled
			}

			err := sweepWithConfig(ctx, nil, rules, batchSize, maxBatches, time.Second)
			if err == nil {
				t.Fatalf("sweepWithConfig(kind=%d, batch=%d, max=%d) = nil, want error", invalidKind, batchSize, maxBatches)
			}
			if invalidKind == 3 && !errors.Is(err, context.Canceled) {
				t.Fatalf("canceled context err = %v, want context.Canceled", err)
			}
			if called != 0 {
				t.Fatalf("invalid config executed delete handler %d times, want 0", called)
			}
		})
	})

	t.Run("caps every rule at maxBatches and isolates failures across rules", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			batchSize := int32(rapid.IntRange(1, 500).Draw(t, "batchSize"))
			maxBatches := rapid.IntRange(1, 20).Draw(t, "maxBatches")
			numRules := rapid.IntRange(1, 10).Draw(t, "numRules")

			type ruleSpec struct {
				table       string
				kind        int // 0=runaway, 1=finite, 2=error, 3=panic, 4=negative, 5=nilDelete
				fullBatches int
				shortCount  int64
				negDeleted  int64
				sentinelErr error
			}

			specs := make([]ruleSpec, numRules)
			calls := make([]int, numRules)
			rules := make([]Rule, numRules)

			for i := range numRules {
				kind := rapid.IntRange(0, 5).Draw(t, "ruleKind")
				spec := ruleSpec{
					table:       fmt.Sprintf("tbl_%d", i),
					kind:        kind,
					fullBatches: rapid.IntRange(0, maxBatches+5).Draw(t, "fullBatches"),
					shortCount:  rapid.Int64Range(0, int64(batchSize)-1).Draw(t, "shortCount"),
					negDeleted:  -int64(rapid.IntRange(1, 50).Draw(t, "negDeleted")),
				}
				if kind == 2 {
					spec.sentinelErr = fmt.Errorf("err_%d", i)
				}
				specs[i] = spec

				if kind == 5 {
					rules[i] = Rule{Table: spec.table, Delete: nil}
					continue
				}
				idx := i
				rules[i] = Rule{
					Table: spec.table,
					Delete: func(_ *store.Queries, _ context.Context, limit int32) (int64, error) {
						if limit != batchSize {
							t.Fatalf("rule %s received limit=%d, want %d", spec.table, limit, batchSize)
						}
						calls[idx]++
						switch spec.kind {
						case 0:
							return int64(limit), nil
						case 1:
							if calls[idx] <= spec.fullBatches {
								return int64(limit), nil
							}
							return spec.shortCount, nil
						case 2:
							return 0, spec.sentinelErr
						case 3:
							panic("boom_" + spec.table)
						case 4:
							return spec.negDeleted, nil
						default:
							return 0, nil
						}
					},
				}
			}

			err := sweepWithConfig(context.Background(), nil, rules, batchSize, maxBatches, time.Second)

			expectFailure := false
			for i, spec := range specs {
				if calls[i] > maxBatches {
					t.Fatalf("rule %s exceeded maxBatches: calls=%d > maxBatches=%d", spec.table, calls[i], maxBatches)
				}
				switch spec.kind {
				case 0:
					if calls[i] != maxBatches {
						t.Fatalf("runaway rule %s calls=%d, want exact cap %d", spec.table, calls[i], maxBatches)
					}
				case 1:
					wantCalls := min(spec.fullBatches+1, maxBatches)
					if calls[i] != wantCalls {
						t.Fatalf("finite rule %s calls=%d, want %d (fullBatches=%d maxBatches=%d)",
							spec.table, calls[i], wantCalls, spec.fullBatches, maxBatches)
					}
				case 2:
					expectFailure = true
					if calls[i] != 1 {
						t.Fatalf("error rule %s calls=%d, want 1", spec.table, calls[i])
					}
					if !errors.Is(err, spec.sentinelErr) {
						t.Fatalf("joined err %v missing sentinel %v", err, spec.sentinelErr)
					}
				case 3, 4:
					expectFailure = true
					if calls[i] != 1 {
						t.Fatalf("failing rule %s (kind=%d) calls=%d, want 1", spec.table, spec.kind, calls[i])
					}
					if err == nil || !strings.Contains(err.Error(), spec.table) {
						t.Fatalf("joined err %v missing table %s", err, spec.table)
					}
				case 5:
					expectFailure = true
					if calls[i] != 0 {
						t.Fatalf("nil-delete rule %s calls=%d, want 0", spec.table, calls[i])
					}
					if err == nil || !strings.Contains(err.Error(), spec.table) {
						t.Fatalf("joined err %v missing nil-delete table %s", err, spec.table)
					}
				}
			}
			if !expectFailure && err != nil {
				t.Fatalf("healthy rules returned unexpected error: %v", err)
			}
			if expectFailure && err == nil {
				t.Fatal("failing rules returned nil error")
			}
		})
	})
}
