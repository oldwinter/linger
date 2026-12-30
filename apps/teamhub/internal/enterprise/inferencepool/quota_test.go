package inferencepool

import (
	"context"
	"errors"
	"math"
	"net/http"
	"testing"
	"time"
)

func TestMemoryQuotaStoreOverflowProtection(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("daily_token_int64_overflow_denied_without_wraparound", func(t *testing.T) {
		t.Parallel()
		store := NewMemoryQuotaStore(func() time.Time { return fixedNow })
		quota := EffectiveQuota{
			DailyTokenLimit: math.MaxInt64,
			MaxConcurrency:  2,
			PriorityTier:    PriorityNormal,
		}

		// Seed daily tokens to MaxInt64 - 10 via an allowed reservation.
		res, err := store.CheckAndReserve(context.Background(), "acct-overflow-day", quota, math.MaxInt64-10)
		if err != nil {
			t.Fatalf("seed CheckAndReserve failed: %v", err)
		}
		if res.ReservedTokens != math.MaxInt64-10 {
			t.Fatalf("ReservedTokens=%d, want %d", res.ReservedTokens, int64(math.MaxInt64-10))
		}

		// Adding 100 would wrap int64 negative under naive dailyTok+estimatedTokens;
		// overflow-safe subtraction must return 429 QUOTA_EXCEEDED for daily_tokens.
		_, err = store.CheckAndReserve(context.Background(), "acct-overflow-day", quota, 100)
		var poolErr *PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests || poolErr.LimitScope != "daily_tokens" {
			t.Fatalf("expected 429 daily_tokens QUOTA_EXCEEDED on int64 overflow, got %v", err)
		}

		// Denied call must leave counters completely unchanged.
		snap := store.GetUsage(context.Background(), "acct-overflow-day")
		if snap.DailyRequests != 1 || snap.DailyTokens != math.MaxInt64-10 {
			t.Fatalf("denied overflow call mutated counters: %+v", snap)
		}

		// Exact remaining budget (10 tokens) must still be permitted.
		resExact, err := store.CheckAndReserve(context.Background(), "acct-overflow-day", quota, 10)
		if err != nil {
			t.Fatalf("exact remaining budget should be allowed: %v", err)
		}
		if snap := store.GetUsage(context.Background(), "acct-overflow-day"); snap.DailyTokens != math.MaxInt64 || snap.DailyRequests != 2 {
			t.Fatalf("unexpected exact-boundary usage: %+v", snap)
		}

		// Releasing the second reservation restores exact previous counters.
		if err := store.ReleaseReservation(context.Background(), resExact); err != nil {
			t.Fatalf("ReleaseReservation: %v", err)
		}
		if snap := store.GetUsage(context.Background(), "acct-overflow-day"); snap.DailyTokens != math.MaxInt64-10 || snap.DailyRequests != 1 {
			t.Fatalf("ReleaseReservation did not restore counters: %+v", snap)
		}
	})

	t.Run("monthly_token_int64_overflow_denied_without_wraparound", func(t *testing.T) {
		t.Parallel()
		store := NewMemoryQuotaStore(func() time.Time { return fixedNow })
		quota := EffectiveQuota{
			MonthlyTokenLimit: math.MaxInt64,
			MaxConcurrency:    2,
			PriorityTier:      PriorityNormal,
		}

		if _, err := store.CheckAndReserve(context.Background(), "acct-overflow-month", quota, math.MaxInt64-1); err != nil {
			t.Fatalf("seed monthly CheckAndReserve failed: %v", err)
		}
		_, err := store.CheckAndReserve(context.Background(), "acct-overflow-month", quota, 2)
		var poolErr *PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != ErrCodeQuotaExceeded || poolErr.LimitScope != "monthly_tokens" {
			t.Fatalf("expected monthly_tokens QUOTA_EXCEEDED on int64 overflow, got %v", err)
		}
	})

	t.Run("commit_usage_near_max_int64_saturates_without_resetting_to_zero", func(t *testing.T) {
		t.Parallel()
		store := NewMemoryQuotaStore(func() time.Time { return fixedNow })
		unlimited := EffectiveQuota{MaxConcurrency: 2, PriorityTier: PriorityNormal}

		res1, err := store.CheckAndReserve(context.Background(), "acct-commit-sat", unlimited, math.MaxInt64-5)
		if err != nil {
			t.Fatalf("first reserve failed: %v", err)
		}
		if err := store.CommitUsage(context.Background(), res1, TokenUsage{TotalTokens: math.MaxInt64 - 5}); err != nil {
			t.Fatalf("first commit failed: %v", err)
		}

		res2, err := store.CheckAndReserve(context.Background(), "acct-commit-sat", unlimited, 0)
		if err != nil {
			t.Fatalf("second reserve failed: %v", err)
		}
		if err := store.CommitUsage(context.Background(), res2, TokenUsage{TotalTokens: 100}); err != nil {
			t.Fatalf("second commit failed: %v", err)
		}
		snap := store.GetUsage(context.Background(), "acct-commit-sat")
		if snap.DailyTokens != math.MaxInt64 || snap.MonthlyTokens != math.MaxInt64 {
			t.Fatalf("expected saturation at MaxInt64, got %+v", snap)
		}
	})

	t.Run("token_usage_effective_total_overflow_saturates", func(t *testing.T) {
		t.Parallel()
		u := TokenUsage{PromptTokens: math.MaxInt64 - 10, CompletionTokens: 100}
		if got := u.EffectiveTotal(); got != math.MaxInt64 {
			t.Fatalf("EffectiveTotal overflow=%d, want MaxInt64", got)
		}
	})

	t.Run("commit_and_release_conservation_with_estimated_tokens", func(t *testing.T) {
		t.Parallel()
		store := NewMemoryQuotaStore(func() time.Time { return fixedNow })
		quota := EffectiveQuota{
			DailyRequestLimit:   10,
			MonthlyRequestLimit: 100,
			DailyTokenLimit:     1000,
			MonthlyTokenLimit:   5000,
			MaxConcurrency:      2,
			PriorityTier:        PriorityNormal,
		}

		// Reserve 200, commit actual 120 (refund 80).
		res1, err := store.CheckAndReserve(context.Background(), "acct-cons", quota, 200)
		if err != nil {
			t.Fatalf("reserve 1: %v", err)
		}
		if err := store.CommitUsage(context.Background(), res1, TokenUsage{PromptTokens: 70, CompletionTokens: 50}); err != nil {
			t.Fatalf("commit 1: %v", err)
		}
		snap := store.GetUsage(context.Background(), "acct-cons")
		if snap.DailyRequests != 1 || snap.MonthlyRequests != 1 || snap.DailyTokens != 120 || snap.MonthlyTokens != 120 {
			t.Fatalf("after commit 1: %+v", snap)
		}

		// Reserve 300, release before dispatch -> exact rollback to 120 tokens, 1 req.
		res2, err := store.CheckAndReserve(context.Background(), "acct-cons", quota, 300)
		if err != nil {
			t.Fatalf("reserve 2: %v", err)
		}
		if err := store.ReleaseReservation(context.Background(), res2); err != nil {
			t.Fatalf("release 2: %v", err)
		}
		snap = store.GetUsage(context.Background(), "acct-cons")
		if snap.DailyRequests != 1 || snap.MonthlyRequests != 1 || snap.DailyTokens != 120 || snap.MonthlyTokens != 120 {
			t.Fatalf("after release 2: %+v", snap)
		}
	})

	t.Run("proxy_usage_extraction_overflow_saturates_without_wraparound", func(t *testing.T) {
		t.Parallel()
		jsonBody := []byte(`{"usage":{"prompt_tokens":9223372036854775797,"completion_tokens":100,"total_tokens":0}}`)
		gotJSON := extractUsageFromJSON(jsonBody)
		if gotJSON.TotalTokens != math.MaxInt64 {
			t.Fatalf("extractUsageFromJSON overflow TotalTokens=%d, want MaxInt64", gotJSON.TotalTokens)
		}
		if gotJSON.EffectiveTotal() != math.MaxInt64 {
			t.Fatalf("extractUsageFromJSON overflow EffectiveTotal=%d, want MaxInt64", gotJSON.EffectiveTotal())
		}

		sseLine := []byte(`data: {"choices":[],"usage":{"prompt_tokens":9223372036854775797,"completion_tokens":100,"total_tokens":0}}`)
		gotSSE, ok := parseSSEUsageLine(sseLine)
		if !ok || gotSSE.TotalTokens != math.MaxInt64 || gotSSE.EffectiveTotal() != math.MaxInt64 {
			t.Fatalf("parseSSEUsageLine overflow=(%+v, %v), want TotalTokens=MaxInt64 ok=true", gotSSE, ok)
		}

		normalSSE := []byte(`data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":30}}`)
		gotNormal, ok := parseSSEUsageLine(normalSSE)
		if !ok || gotNormal.TotalTokens != 42 {
			t.Fatalf("parseSSEUsageLine normal=(%+v, %v), want TotalTokens=42 ok=true", gotNormal, ok)
		}
	})
}
