package service

import (
	"context"
	"errors"
	"math"
	"net/http"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
)

func TestPersistedQuotaStoreOverflowAndExhaustionGuards(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 30, 14, 0, 0, 0, time.UTC)
	nowFn := func() time.Time { return fixedNow }

	cases := []struct {
		name         string
		dailyTotals  InferenceUsageTotals
		monthTotals  InferenceUsageTotals
		quota        inferencepool.EffectiveQuota
		wantExceeded bool
		wantScope    string
	}{
		{
			name:        "base_equals_daily_request_limit_exhausts",
			dailyTotals: InferenceUsageTotals{RequestCount: 10, TotalTokens: 100},
			monthTotals: InferenceUsageTotals{RequestCount: 10, TotalTokens: 100},
			quota: inferencepool.EffectiveQuota{
				DailyRequestLimit: 10,
				DailyTokenLimit:   1000,
				MonthlyTokenLimit: 10000,
			},
			wantExceeded: true,
			wantScope:    "daily_requests",
		},
		{
			name:        "base_exceeds_daily_token_limit_exhausts",
			dailyTotals: InferenceUsageTotals{RequestCount: 2, TotalTokens: 1500},
			monthTotals: InferenceUsageTotals{RequestCount: 2, TotalTokens: 1500},
			quota: inferencepool.EffectiveQuota{
				DailyRequestLimit: 10,
				DailyTokenLimit:   1000,
				MonthlyTokenLimit: 10000,
			},
			wantExceeded: true,
			wantScope:    "daily_tokens",
		},
		{
			name:        "base_max_int64_monthly_tokens_exhausts_without_wrap",
			dailyTotals: InferenceUsageTotals{RequestCount: 1, TotalTokens: 50},
			monthTotals: InferenceUsageTotals{RequestCount: 10, TotalTokens: math.MaxInt64},
			quota: inferencepool.EffectiveQuota{
				DailyRequestLimit: 10,
				DailyTokenLimit:   1000,
				MonthlyTokenLimit: math.MaxInt64,
			},
			wantExceeded: true,
			wantScope:    "monthly_tokens",
		},
		{
			name:        "precedence_daily_requests_before_daily_and_monthly_tokens",
			dailyTotals: InferenceUsageTotals{RequestCount: math.MaxInt64, TotalTokens: math.MaxInt64},
			monthTotals: InferenceUsageTotals{RequestCount: math.MaxInt64, TotalTokens: math.MaxInt64},
			quota: inferencepool.EffectiveQuota{
				DailyRequestLimit: 100,
				DailyTokenLimit:   100,
				MonthlyTokenLimit: 100,
			},
			wantExceeded: true,
			wantScope:    "daily_requests",
		},
		{
			name:        "negative_persisted_base_clamps_without_overflow_or_inflation",
			dailyTotals: InferenceUsageTotals{RequestCount: math.MinInt64, TotalTokens: -500},
			monthTotals: InferenceUsageTotals{RequestCount: math.MinInt64, TotalTokens: math.MinInt64},
			quota: inferencepool.EffectiveQuota{
				DailyRequestLimit: math.MaxInt64,
				DailyTokenLimit:   math.MaxInt64,
				MonthlyTokenLimit: math.MaxInt64,
			},
			wantExceeded: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			repo := &countingUsageRepo{
				MemoryRepository: NewMemoryRepository(),
				dailyTotals:      tc.dailyTotals,
				monthTotals:      tc.monthTotals,
			}
			store := newPersistedQuotaStore(repo, "org_guard", nowFn)
			_, err := store.CheckAndReserve(context.Background(), "acct_guard", tc.quota, 10)
			if tc.wantExceeded {
				var poolErr *inferencepool.PoolError
				if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests || poolErr.LimitScope != tc.wantScope {
					t.Fatalf("got err=%v, want 429 QUOTA_EXCEEDED scope=%q", err, tc.wantScope)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}

	t.Run("negative_cached_base_entry_does_not_inflate_limit", func(t *testing.T) {
		t.Parallel()
		store := newPersistedQuotaStore(nil, "org_neg", nowFn)
		dayKey := fixedNow.Format("2006-01-02")
		monthKey := fixedNow.Format("2006-01")
		store.mu.Lock()
		store.entries["acct_neg"] = persistedQuotaEntry{
			dayKey:         dayKey,
			monthKey:       monthKey,
			baseDailyReq:   -50,
			baseDailyTok:   math.MinInt64,
			baseMonthlyTok: -100,
		}
		store.lastPruneDay = dayKey
		store.lastPruneMonth = monthKey
		store.mu.Unlock()

		quota := inferencepool.EffectiveQuota{
			DailyRequestLimit: 1,
			DailyTokenLimit:   100,
			MonthlyTokenLimit: 200,
		}
		if _, err := store.CheckAndReserve(context.Background(), "acct_neg", quota, 100); err != nil {
			t.Fatalf("first reserve should succeed at exact limit 100: %v", err)
		}
		// Second request must be denied (proving negative base did not inflate limit above 1).
		_, err := store.CheckAndReserve(context.Background(), "acct_neg", quota, 1)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.LimitScope != "daily_requests" {
			t.Fatalf("expected daily_requests QUOTA_EXCEEDED after 1 request, got %v", err)
		}
	})

	t.Run("persisted_monthly_requests_equal_or_above_limit_exhausts_monthly_requests", func(t *testing.T) {
		t.Parallel()
		for _, persistedMonReq := range []int64{25, 40, math.MaxInt64} {
			repo := &countingUsageRepo{
				MemoryRepository: NewMemoryRepository(),
				dailyTotals:      InferenceUsageTotals{RequestCount: 0, TotalTokens: 0},
				monthTotals:      InferenceUsageTotals{RequestCount: persistedMonReq, TotalTokens: 0},
			}
			store := newPersistedQuotaStore(repo, "org_mon_req", nowFn)
			quota := inferencepool.EffectiveQuota{
				DailyRequestLimit:   100,
				MonthlyRequestLimit: 25,
				DailyTokenLimit:     10000,
				MonthlyTokenLimit:   100000,
			}
			_, err := store.CheckAndReserve(context.Background(), "acct_mon_req", quota, 0)
			var poolErr *inferencepool.PoolError
			if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests || poolErr.LimitScope != "monthly_requests" {
				t.Fatalf("persistedMonReq=%d: got err=%v, want 429 monthly_requests QUOTA_EXCEEDED", persistedMonReq, err)
			}
		}
	})

	t.Run("persisted_monthly_requests_remaining_budget_enforced_accurately", func(t *testing.T) {
		t.Parallel()
		repo := &countingUsageRepo{
			MemoryRepository: NewMemoryRepository(),
			dailyTotals:      InferenceUsageTotals{RequestCount: 0, TotalTokens: 0},
			monthTotals:      InferenceUsageTotals{RequestCount: 24, TotalTokens: 0},
		}
		store := newPersistedQuotaStore(repo, "org_mon_rem", nowFn)
		quota := inferencepool.EffectiveQuota{
			DailyRequestLimit:   100,
			MonthlyRequestLimit: 25,
		}
		if _, err := store.CheckAndReserve(context.Background(), "acct_mon_rem", quota, 0); err != nil {
			t.Fatalf("expected 25th monthly request to succeed: %v", err)
		}
		_, err := store.CheckAndReserve(context.Background(), "acct_mon_rem", quota, 0)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.LimitScope != "monthly_requests" {
			t.Fatalf("expected 26th monthly request to fail with monthly_requests, got %v", err)
		}
	})

	t.Run("unexpected_scope_fails_closed_without_conflating_monthly_requests", func(t *testing.T) {
		t.Parallel()
		err := persistedQuotaExceededError(999)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.LimitScope != "unknown" {
			t.Fatalf("unexpected scope error=%v, want LimitScope=\"unknown\"", err)
		}
	})
}
