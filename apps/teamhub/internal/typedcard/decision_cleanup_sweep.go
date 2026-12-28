package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	skillPublishCleanupSweepBatchSize  = 200
	skillPublishCleanupSweepMaxBatches = 50
)

const sweepPendingSkillPublishFirstPageSQL = `SELECT id, tenant_id, status, view, request, answer, finished_at
FROM decisions
WHERE kind = $1
  AND status IN ('failed', 'denied', 'expired')
  AND finished_at IS NOT NULL
  AND coalesce(result->>'staged_cleanup_completed_at', '') = ''
  AND CASE
        WHEN jsonb_typeof(request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
ORDER BY finished_at ASC, id ASC
LIMIT $2`

const sweepPendingSkillPublishNextPageSQL = `SELECT id, tenant_id, status, view, request, answer, finished_at
FROM decisions
WHERE kind = $1
  AND status IN ('failed', 'denied', 'expired')
  AND finished_at IS NOT NULL
  AND coalesce(result->>'staged_cleanup_completed_at', '') = ''
  AND CASE
        WHEN jsonb_typeof(request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
  AND (finished_at, id) > ($2, $3)
ORDER BY finished_at ASC, id ASC
LIMIT $4`

// SkillPublishCleanupSweepStats summarizes one sweep pass over uncompleted
// terminal non-succeeded Skill publish decisions.
type SkillPublishCleanupSweepStats struct {
	Cleaned    int
	Reconciled int
	Skipped    int
	Deferred   int
}

func (st *SkillPublishCleanupSweepStats) record(outcome DecisionCleanupOutcome, err error) {
	if err != nil {
		st.Deferred++
		return
	}
	switch outcome {
	case DecisionCleanupOutcomeCleaned:
		st.Cleaned++
	case DecisionCleanupOutcomeReconciled:
		st.Reconciled++
	default:
		st.Skipped++
	}
}

func isTerminalCleanupStatus(status string) bool {
	return status == "failed" || status == "denied" || status == "expired"
}

func shouldRunDecisionCleanup(kind, status string, view, request, answer []byte) bool {
	switch status {
	case "failed":
		return VerifyApprovedDecisionPayloadLock(kind, view, request, answer) == nil
	case "denied", "expired":
		return VerifyDecisionPayloadLock(kind, view, request, answer) == nil
	default:
		return false
	}
}

type skillPublishSweepCandidate struct {
	ID         string
	TenantID   string
	Status     string
	View       json.RawMessage
	Request    json.RawMessage
	Answer     json.RawMessage
	FinishedAt time.Time
}

func (s *Service) fetchSkillPublishSweepPage(
	ctx context.Context,
	hasCursor bool,
	cursorFinishedAt time.Time,
	cursorID string,
	batchSize int,
) ([]skillPublishSweepCandidate, error) {
	var (
		rows pgx.Rows
		err  error
	)
	if !hasCursor {
		rows, err = s.pool.Query(ctx, sweepPendingSkillPublishFirstPageSQL, DecisionKindAgentChange, batchSize)
	} else {
		rows, err = s.pool.Query(ctx, sweepPendingSkillPublishNextPageSQL, DecisionKindAgentChange, cursorFinishedAt, cursorID, batchSize)
	}
	if err != nil {
		return nil, err
	}
	candidates := make([]skillPublishSweepCandidate, 0, min(batchSize, 32))
	for rows.Next() {
		var item skillPublishSweepCandidate
		if scanErr := rows.Scan(&item.ID, &item.TenantID, &item.Status, &item.View, &item.Request, &item.Answer, &item.FinishedAt); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		candidates = append(candidates, item)
	}
	rowsErr := rows.Err()
	rows.Close()
	if rowsErr != nil {
		return nil, rowsErr
	}
	return candidates, nil
}

// SweepPendingSkillPublishCleanups retries in-process deferred cleanups and
// scans all uncompleted terminal non-succeeded Skill publish decisions
// (failed, denied, or expired) regardless of age using oldest-first keyset
// pagination over (finished_at, id). Completed rows carry a persistent marker
// in decisions.result and reconciled rows transition to succeeded so
// consecutive sweeps skip finished work without starving aged or deferred rows.
func (s *Service) SweepPendingSkillPublishCleanups(ctx context.Context) (SkillPublishCleanupSweepStats, error) {
	if s == nil {
		return SkillPublishCleanupSweepStats{}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}

	s.mu.RLock()
	hasAgentChangeHook := s.cleanups[DecisionKindAgentChange] != nil
	pending := make([]pendingDecisionCleanup, 0, len(s.pendingCleanups))
	for _, entry := range s.pendingCleanups {
		pending = append(pending, entry)
	}
	s.mu.RUnlock()

	attempted := make(map[string]struct{}, len(pending))
	var (
		stats SkillPublishCleanupSweepStats
		errs  error
	)
	for _, entry := range pending {
		if ctx.Err() != nil {
			return stats, errors.Join(errs, ctx.Err())
		}
		attempted[entry.decisionID] = struct{}{}
		outcome, err := s.runDecisionCleanup(ctx, entry.kind, entry.tenantID, entry.decisionID, entry.status, entry.request)
		stats.record(outcome, err)
		if err != nil {
			errs = errors.Join(errs, err)
		}
	}

	if s.pool == nil || !hasAgentChangeHook {
		return stats, errs
	}

	var (
		hasCursor        bool
		cursorFinishedAt time.Time
		cursorID         string
	)
	for range skillPublishCleanupSweepMaxBatches {
		if ctx.Err() != nil {
			return stats, errors.Join(errs, ctx.Err())
		}
		candidates, err := s.fetchSkillPublishSweepPage(ctx, hasCursor, cursorFinishedAt, cursorID, skillPublishCleanupSweepBatchSize)
		if err != nil {
			return stats, errors.Join(errs, err)
		}
		if len(candidates) == 0 {
			break
		}
		last := candidates[len(candidates)-1]
		hasCursor = true
		cursorFinishedAt = last.FinishedAt
		cursorID = last.ID

		for _, item := range candidates {
			if ctx.Err() != nil {
				return stats, errors.Join(errs, ctx.Err())
			}
			if _, done := attempted[item.ID]; done {
				continue
			}
			attempted[item.ID] = struct{}{}
			if !shouldRunDecisionCleanup(DecisionKindAgentChange, item.Status, item.View, item.Request, item.Answer) {
				stats.Skipped++
				continue
			}
			outcome, err := s.runDecisionCleanup(ctx, DecisionKindAgentChange, item.TenantID, item.ID, item.Status, item.Request)
			stats.record(outcome, err)
			if err != nil {
				errs = errors.Join(errs, err)
			}
		}
		if len(candidates) < skillPublishCleanupSweepBatchSize {
			break
		}
	}
	return stats, errs
}
