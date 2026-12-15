package service

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
)

type countingUsageRepo struct {
	*MemoryRepository
	dailyCalls   atomic.Int64
	monthlyCalls atomic.Int64
	delay        time.Duration
	dailyTotals  InferenceUsageTotals
	monthTotals  InferenceUsageTotals
}

func (r *countingUsageRepo) GetInferenceUsageDailyForAccount(ctx context.Context, orgID, accountID string, day time.Time) (InferenceUsageTotals, error) {
	r.dailyCalls.Add(1)
	if r.delay > 0 {
		select {
		case <-time.After(r.delay):
		case <-ctx.Done():
			return InferenceUsageTotals{}, ctx.Err()
		}
	}
	return r.dailyTotals, nil
}

func (r *countingUsageRepo) GetInferenceUsageRangeForAccount(ctx context.Context, orgID, accountID string, from, to time.Time) (InferenceUsageTotals, error) {
	r.monthlyCalls.Add(1)
	if r.delay > 0 {
		select {
		case <-time.After(r.delay):
		case <-ctx.Done():
			return InferenceUsageTotals{}, ctx.Err()
		}
	}
	return r.monthTotals, nil
}

func TestPersistedQuotaStoreSingleflightStampedeAndRolloverPrune(t *testing.T) {
	t.Parallel()

	var clockMu sync.Mutex
	curTime := time.Date(2026, 12, 15, 23, 59, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}

	repo := &countingUsageRepo{
		MemoryRepository: NewMemoryRepository(),
		delay:            25 * time.Millisecond,
		dailyTotals:      InferenceUsageTotals{RequestCount: 2, TotalTokens: 100},
		monthTotals:      InferenceUsageTotals{RequestCount: 10, TotalTokens: 500},
	}

	store := newPersistedQuotaStore(repo, "org_stampede", nowFn)
	quota := inferencepool.EffectiveQuota{
		DailyRequestLimit: 100,
		DailyTokenLimit:   10000,
		MonthlyTokenLimit: 50000,
	}

	const concurrency = 32
	runWave := func(accountID string) {
		t.Helper()
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				res, err := store.CheckAndReserve(context.Background(), accountID, quota, 0)
				if err != nil {
					t.Errorf("CheckAndReserve(%s): %v", accountID, err)
					return
				}
				_ = store.CommitUsage(context.Background(), res, inferencepool.TokenUsage{TotalTokens: 10})
			}()
		}
		close(start)
		wg.Wait()
	}

	// Wave 1 (cold start): 32 concurrent callers coalesce to 1 daily + 1 monthly DB query.
	runWave("acc_hot")
	if gotDaily, gotMonthly := repo.dailyCalls.Load(), repo.monthlyCalls.Load(); gotDaily != 1 || gotMonthly != 1 {
		t.Fatalf("cold stampede DB calls: daily=%d monthly=%d, want 1 and 1", gotDaily, gotMonthly)
	}

	// Also hydrate a second account with zero monthly base so day-rollover pruning can be verified.
	repo.monthTotals = InferenceUsageTotals{}
	if _, err := store.CheckAndReserve(context.Background(), "acc_ephemeral", quota, 0); err != nil {
		t.Fatalf("CheckAndReserve ephemeral: %v", err)
	}
	dailyBeforeDay2 := repo.dailyCalls.Load()
	monthlyBeforeDay2 := repo.monthlyCalls.Load()

	// Wave 2 (midnight UTC day rollover within same month):
	// 32 concurrent callers coalesce to 1 daily query and 0 redundant monthly queries.
	clockMu.Lock()
	curTime = time.Date(2026, 12, 16, 0, 1, 0, 0, time.UTC)
	clockMu.Unlock()

	runWave("acc_hot")
	if gotDaily := repo.dailyCalls.Load() - dailyBeforeDay2; gotDaily != 1 {
		t.Fatalf("midnight rollover daily DB calls=%d, want 1", gotDaily)
	}
	if gotMonthly := repo.monthlyCalls.Load() - monthlyBeforeDay2; gotMonthly != 0 {
		t.Fatalf("midnight same-month rollover monthly DB calls=%d, want 0", gotMonthly)
	}

	store.mu.Lock()
	_, ephemeralStillPresent := store.entries["acc_ephemeral"]
	store.mu.Unlock()
	if ephemeralStillPresent {
		t.Fatal("expected acc_ephemeral with zero monthly baseline to be pruned on day rollover")
	}

	// Wave 3 (month rollover): all previous-month entries are pruned and only the active account remains.
	clockMu.Lock()
	curTime = time.Date(2027, 1, 1, 0, 1, 0, 0, time.UTC)
	clockMu.Unlock()

	if _, err := store.CheckAndReserve(context.Background(), "acc_jan", quota, 0); err != nil {
		t.Fatalf("CheckAndReserve jan: %v", err)
	}
	store.mu.Lock()
	entryCount := len(store.entries)
	_, hasJan := store.entries["acc_jan"]
	store.mu.Unlock()
	if entryCount != 1 || !hasJan {
		t.Fatalf("expected only acc_jan after month rollover prune, got count=%d", entryCount)
	}
}
