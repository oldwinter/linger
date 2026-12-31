package service

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool/quotamath"
)

const quotaStoreUnavailableRetryAfter = 5 * time.Second

type persistedQuotaEntry struct {
	dayKey         string
	monthKey       string
	baseDailyReq   int64
	baseMonthlyReq int64
	baseDailyTok   int64
	baseMonthlyTok int64
}

// persistedQuotaStore synchronizes in-memory atomic reservations with
// persisted enterprise_inference_usage_daily counters per UTC day and month.
type persistedQuotaStore struct {
	repo         Repository
	orgID        string
	now          func() time.Time
	mem          *inferencepool.MemoryQuotaStore
	hydrateGroup singleflight.Group

	mu             sync.Mutex
	entries        map[string]persistedQuotaEntry
	lastPruneDay   string
	lastPruneMonth string
}

func newPersistedQuotaStore(repo Repository, orgID string, nowFn func() time.Time) *persistedQuotaStore {
	return &persistedQuotaStore{
		repo:    repo,
		orgID:   orgID,
		now:     nowFn,
		mem:     inferencepool.NewMemoryQuotaStore(nowFn),
		entries: make(map[string]persistedQuotaEntry),
	}
}

func (q *persistedQuotaStore) pruneStaleLocked(dayKey, monthKey string) {
	for id, entry := range q.entries {
		if entry.monthKey != monthKey {
			delete(q.entries, id)
			continue
		}
		if entry.dayKey != dayKey {
			if entry.baseMonthlyReq == 0 && entry.baseMonthlyTok == 0 {
				delete(q.entries, id)
				continue
			}
			entry.dayKey = ""
			entry.baseDailyReq = 0
			entry.baseDailyTok = 0
			q.entries[id] = entry
		}
	}
	q.lastPruneDay = dayKey
	q.lastPruneMonth = monthKey
}

func (q *persistedQuotaStore) CheckAndReserve(ctx context.Context, accountID string, quota inferencepool.EffectiveQuota, estimatedTokens int64) (inferencepool.QuotaReservation, error) {
	now := q.now().UTC()
	dayKey := now.Format("2006-01-02")
	monthKey := now.Format("2006-01")

	q.mu.Lock()
	if q.lastPruneDay != dayKey || q.lastPruneMonth != monthKey {
		q.pruneStaleLocked(dayKey, monthKey)
	}
	cur := q.entries[accountID]
	needsHydrate := q.repo != nil && (cur.dayKey != dayKey || cur.monthKey != monthKey)
	q.mu.Unlock()

	if needsHydrate {
		if err := ctx.Err(); err != nil {
			return inferencepool.QuotaReservation{}, err
		}
		flightKey := accountID + "\x00" + dayKey + "\x00" + monthKey
		ch := q.hydrateGroup.DoChan(flightKey, func() (any, error) {
			// Detach from the first caller's cancellation so one aborted request
			// does not abort hydration for other coalesced callers.
			fetchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), defaultQuotaHydrateTimeout)
			defer cancel()

			q.mu.Lock()
			existing := q.entries[accountID]
			needDay := existing.dayKey != dayKey
			needMonth := existing.monthKey != monthKey
			q.mu.Unlock()
			if !needDay && !needMonth {
				return nil, nil
			}

			var (
				dailyTotals   InferenceUsageTotals
				monthlyTotals InferenceUsageTotals
				dErr, mErr    error
			)
			if needDay {
				dailyTotals, dErr = q.repo.GetInferenceUsageDailyForAccount(fetchCtx, q.orgID, accountID, now)
			}
			if dErr == nil && needMonth {
				monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
				monthlyTotals, mErr = q.repo.GetInferenceUsageRangeForAccount(fetchCtx, q.orgID, accountID, monthStart, now)
			}
			if dErr != nil || mErr != nil {
				return nil, errors.Join(dErr, mErr)
			}

			q.mu.Lock()
			if q.lastPruneDay > dayKey || q.lastPruneMonth > monthKey {
				// The UTC day or month rolled forward while hydration was in flight;
				// do not clobber newer-window entries so this stale request fails closed.
				q.mu.Unlock()
				return nil, nil
			}
			if q.lastPruneDay != dayKey || q.lastPruneMonth != monthKey {
				q.pruneStaleLocked(dayKey, monthKey)
			}
			updated := q.entries[accountID]
			snap := q.mem.GetUsage(fetchCtx, accountID)
			if needDay && updated.dayKey != dayKey {
				updated.baseDailyReq = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(dailyTotals.RequestCount),
					quotamath.ClampNonNegative(snap.DailyRequests),
				)
				updated.baseDailyTok = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(dailyTotals.TotalTokens),
					quotamath.ClampNonNegative(snap.DailyTokens),
				)
				updated.dayKey = dayKey
			}
			if needMonth && updated.monthKey != monthKey {
				updated.baseMonthlyReq = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(monthlyTotals.RequestCount),
					quotamath.ClampNonNegative(snap.MonthlyRequests),
				)
				updated.baseMonthlyTok = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(monthlyTotals.TotalTokens),
					quotamath.ClampNonNegative(snap.MonthlyTokens),
				)
				updated.monthKey = monthKey
			}
			q.entries[accountID] = updated
			q.mu.Unlock()
			return nil, nil
		})
		select {
		case res := <-ch:
			if res.Err != nil {
				return inferencepool.QuotaReservation{}, quotaStoreUnavailableError(res.Err)
			}
		case <-ctx.Done():
			return inferencepool.QuotaReservation{}, ctx.Err()
		}
		if err := ctx.Err(); err != nil {
			return inferencepool.QuotaReservation{}, err
		}

		// Verify under lock that active day and month baselines are populated so
		// a hydration miss or concurrent rollover prune never falls back to zero.
		q.mu.Lock()
		cur = q.entries[accountID]
		hydrated := cur.dayKey == dayKey && cur.monthKey == monthKey
		q.mu.Unlock()
		if !hydrated {
			return inferencepool.QuotaReservation{}, quotaStoreUnavailableError(nil)
		}
	}

	var baseReq, baseMonReq, baseTok, baseMonTok int64
	if cur.dayKey == dayKey {
		baseReq = cur.baseDailyReq
		baseTok = cur.baseDailyTok
	}
	if cur.monthKey == monthKey {
		baseMonReq = cur.baseMonthlyReq
		baseMonTok = cur.baseMonthlyTok
	}

	adjResult := quotamath.AdjustQuotaForPersistedUsage(
		quotamath.Effective{
			DailyRequestLimit:   quota.DailyRequestLimit,
			MonthlyRequestLimit: quota.MonthlyRequestLimit,
			DailyTokenLimit:     quota.DailyTokenLimit,
			MonthlyTokenLimit:   quota.MonthlyTokenLimit,
			MaxConcurrency:      quota.MaxConcurrency,
			PriorityTier:        int(quota.PriorityTier),
		},
		quotamath.Counters{
			DailyRequests:   baseReq,
			MonthlyRequests: baseMonReq,
			DailyTokens:     baseTok,
			MonthlyTokens:   baseMonTok,
		},
	)
	if adjResult.Exhausted {
		return inferencepool.QuotaReservation{}, persistedQuotaExceededError(adjResult.ExhaustedScope)
	}

	adj := quota
	adj.DailyRequestLimit = adjResult.Remaining.DailyRequestLimit
	adj.MonthlyRequestLimit = adjResult.Remaining.MonthlyRequestLimit
	adj.DailyTokenLimit = adjResult.Remaining.DailyTokenLimit
	adj.MonthlyTokenLimit = adjResult.Remaining.MonthlyTokenLimit

	return q.mem.CheckAndReserve(ctx, accountID, adj, estimatedTokens)
}

func quotaStoreUnavailableError(cause error) error {
	wrapped := ErrQuotaStoreUnavailable
	if cause != nil {
		wrapped = fmt.Errorf("%w: %w", ErrQuotaStoreUnavailable, cause)
	}
	return &inferencepool.PoolError{
		Code:       inferencepool.ErrCodeQuotaStoreUnavailable,
		Message:    "inference quota store is temporarily unavailable",
		HTTPStatus: http.StatusServiceUnavailable,
		RetryAfter: quotaStoreUnavailableRetryAfter,
		Err:        wrapped,
	}
}

func persistedQuotaExceededError(scope int) error {
	var (
		msg        string
		limitScope string
		retryAfter time.Duration
	)
	switch scope {
	case quotamath.LimitScopeDailyRequests:
		msg, limitScope, retryAfter = "daily request quota exceeded", "daily_requests", time.Hour
	case quotamath.LimitScopeDailyTokens:
		msg, limitScope, retryAfter = "daily token quota exceeded", "daily_tokens", time.Hour
	case quotamath.LimitScopeMonthlyTokens:
		msg, limitScope, retryAfter = "monthly token quota exceeded", "monthly_tokens", 24*time.Hour
	case quotamath.LimitScopeMonthlyRequests:
		msg, limitScope, retryAfter = "monthly request quota exceeded", "monthly_requests", 24*time.Hour
	default:
		msg, limitScope, retryAfter = fmt.Sprintf("quota exceeded for unexpected scope %d", scope), "unknown", time.Hour
	}
	return &inferencepool.PoolError{
		Code:       inferencepool.ErrCodeQuotaExceeded,
		Message:    msg,
		HTTPStatus: http.StatusTooManyRequests,
		RetryAfter: retryAfter,
		LimitScope: limitScope,
		Err:        inferencepool.ErrQuotaExceeded,
	}
}

func (q *persistedQuotaStore) CommitUsage(ctx context.Context, res inferencepool.QuotaReservation, usage inferencepool.TokenUsage) error {
	return q.mem.CommitUsage(ctx, res, usage)
}

func (q *persistedQuotaStore) ReleaseReservation(ctx context.Context, res inferencepool.QuotaReservation) error {
	return q.mem.ReleaseReservation(ctx, res)
}

func (q *persistedQuotaStore) GetUsage(ctx context.Context, accountID string) inferencepool.UsageSnapshot {
	return q.mem.GetUsage(ctx, accountID)
}
