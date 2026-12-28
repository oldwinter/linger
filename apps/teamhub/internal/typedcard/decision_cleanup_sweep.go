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

const sweepPendingSkillPublishFirstPageSQL = `SELECT id, tenant_id, status, view, request, answer, finished_at,
       coalesce(result->>'staged_cleanup_last_tried_at', '') AS last_tried_at
FROM decisions
WHERE kind = $1
  AND status IN ('failed', 'denied', 'expired')
  AND finished_at IS NOT NULL
  AND coalesce(result->>'staged_cleanup_completed_at', '') = ''
  AND coalesce(result->>'staged_cleanup_last_tried_at', '') < $2
  AND CASE
        WHEN jsonb_typeof(request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
ORDER BY coalesce(result->>'staged_cleanup_last_tried_at', '') ASC, finished_at ASC, id ASC
LIMIT $3`

const sweepPendingSkillPublishNextPageSQL = `SELECT id, tenant_id, status, view, request, answer, finished_at,
       coalesce(result->>'staged_cleanup_last_tried_at', '') AS last_tried_at
FROM decisions
WHERE kind = $1
  AND status IN ('failed', 'denied', 'expired')
  AND finished_at IS NOT NULL
  AND coalesce(result->>'staged_cleanup_completed_at', '') = ''
  AND coalesce(result->>'staged_cleanup_last_tried_at', '') < $2
  AND CASE
        WHEN jsonb_typeof(request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
  AND (coalesce(result->>'staged_cleanup_last_tried_at', ''), finished_at, id) > ($3, $4, $5)
ORDER BY coalesce(result->>'staged_cleanup_last_tried_at', '') ASC, finished_at ASC, id ASC
LIMIT $6`

const sweepStalledExecutingSkillPublishFirstPageSQL = `SELECT d.id, d.created_at,
       coalesce(d.result->>'staged_cleanup_last_tried_at', '') AS last_tried_at
FROM decisions d
WHERE d.kind = $1
  AND d.status = 'executing'
  AND coalesce(d.result->>'staged_cleanup_last_tried_at', '') < $2
  AND CASE
        WHEN jsonb_typeof(d.request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(d.request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
  AND NOT EXISTS (
        SELECT 1
        FROM river_job rj
        WHERE rj.kind = 'decision.run'
          AND rj.args->>'decision_id' = d.id
          AND rj.finalized_at IS NULL
      )
ORDER BY coalesce(d.result->>'staged_cleanup_last_tried_at', '') ASC, d.created_at ASC, d.id ASC
LIMIT $3`

const sweepStalledExecutingSkillPublishNextPageSQL = `SELECT d.id, d.created_at,
       coalesce(d.result->>'staged_cleanup_last_tried_at', '') AS last_tried_at
FROM decisions d
WHERE d.kind = $1
  AND d.status = 'executing'
  AND coalesce(d.result->>'staged_cleanup_last_tried_at', '') < $2
  AND CASE
        WHEN jsonb_typeof(d.request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(d.request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
  AND NOT EXISTS (
        SELECT 1
        FROM river_job rj
        WHERE rj.kind = 'decision.run'
          AND rj.args->>'decision_id' = d.id
          AND rj.finalized_at IS NULL
      )
  AND (coalesce(d.result->>'staged_cleanup_last_tried_at', ''), d.created_at, d.id) > ($3, $4, $5)
ORDER BY coalesce(d.result->>'staged_cleanup_last_tried_at', '') ASC, d.created_at ASC, d.id ASC
LIMIT $6`

const sweepReconciledNoticePendingSQL = `SELECT id
FROM decisions
WHERE kind = $1
  AND status = 'succeeded'
  AND coalesce(result->>'reconciled_from_failed', '') = 'true'
  AND coalesce(result->>'reconciled_notice_delivered_at', '') = ''
ORDER BY finished_at ASC NULLS LAST, id ASC
LIMIT $2`

// SkillPublishCleanupSweepStats summarizes one sweep pass over uncompleted
// terminal non-succeeded and stalled executing Skill publish decisions.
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
	ID          string
	TenantID    string
	Status      string
	View        json.RawMessage
	Request     json.RawMessage
	Answer      json.RawMessage
	FinishedAt  time.Time
	LastTriedAt string
}

type skillPublishStalledCandidate struct {
	ID          string
	CreatedAt   time.Time
	LastTriedAt string
}

func (s *Service) nextSweepTimestamp(ctx context.Context) (string, error) {
	var stamp string
	if err := s.pool.QueryRow(ctx, `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`).Scan(&stamp); err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lastSweepStamp != "" && stamp <= s.lastSweepStamp {
		if prev, err := time.Parse("2006-01-02T15:04:05.000000Z", s.lastSweepStamp); err == nil {
			stamp = prev.Add(time.Microsecond).UTC().Format("2006-01-02T15:04:05.000000Z")
		}
	}
	s.lastSweepStamp = stamp
	return stamp, nil
}

func (s *Service) markSweepLastTriedBatch(ctx context.Context, decisionIDs []string, stamp string, statuses []string) error {
	if len(decisionIDs) == 0 || s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || jsonb_build_object('staged_cleanup_last_tried_at', to_jsonb($2::text))
WHERE id = ANY($1::text[])
  AND status = ANY($3::text[])
  AND coalesce(result->>'staged_cleanup_completed_at', '') = ''`, decisionIDs, stamp, statuses)
	return err
}

func (s *Service) fetchSkillPublishSweepPage(
	ctx context.Context,
	sweepStamp string,
	hasCursor bool,
	cursorLastTried string,
	cursorFinishedAt time.Time,
	cursorID string,
	batchSize int,
) ([]skillPublishSweepCandidate, error) {
	var (
		rows pgx.Rows
		err  error
	)
	if !hasCursor {
		rows, err = s.pool.Query(ctx, sweepPendingSkillPublishFirstPageSQL, DecisionKindAgentChange, sweepStamp, batchSize)
	} else {
		rows, err = s.pool.Query(ctx, sweepPendingSkillPublishNextPageSQL, DecisionKindAgentChange, sweepStamp, cursorLastTried, cursorFinishedAt, cursorID, batchSize)
	}
	if err != nil {
		return nil, err
	}
	candidates := make([]skillPublishSweepCandidate, 0, min(batchSize, 32))
	for rows.Next() {
		var item skillPublishSweepCandidate
		if scanErr := rows.Scan(&item.ID, &item.TenantID, &item.Status, &item.View, &item.Request, &item.Answer, &item.FinishedAt, &item.LastTriedAt); scanErr != nil {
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

func (s *Service) fetchStalledExecutingSkillPublishPage(
	ctx context.Context,
	sweepStamp string,
	hasCursor bool,
	cursorLastTried string,
	cursorCreatedAt time.Time,
	cursorID string,
	batchSize int,
) ([]skillPublishStalledCandidate, error) {
	var (
		rows pgx.Rows
		err  error
	)
	if !hasCursor {
		rows, err = s.pool.Query(ctx, sweepStalledExecutingSkillPublishFirstPageSQL, DecisionKindAgentChange, sweepStamp, batchSize)
	} else {
		rows, err = s.pool.Query(ctx, sweepStalledExecutingSkillPublishNextPageSQL, DecisionKindAgentChange, sweepStamp, cursorLastTried, cursorCreatedAt, cursorID, batchSize)
	}
	if err != nil {
		return nil, err
	}
	candidates := make([]skillPublishStalledCandidate, 0, min(batchSize, 16))
	for rows.Next() {
		var item skillPublishStalledCandidate
		if scanErr := rows.Scan(&item.ID, &item.CreatedAt, &item.LastTriedAt); scanErr != nil {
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

func (s *Service) handOffAndDeliverReconciledNotice(ctx context.Context, decisionID string) error {
	notice, err := s.HandOffDecision(ctx, decisionID)
	if err != nil {
		return err
	}
	if notice.AlterEgoTaskID != "" && notice.Text != "" {
		if err := s.deliverDecisionNotice(ctx, notice); err != nil {
			return err
		}
		return nil
	}
	return s.MarkReconciledNoticeDelivered(ctx, decisionID)
}

func (s *Service) sweepPendingReconciledNotices(ctx context.Context) error {
	if s.pool == nil {
		return nil
	}
	rows, err := s.pool.Query(ctx, sweepReconciledNoticePendingSQL, DecisionKindAgentChange, skillPublishCleanupSweepBatchSize)
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			rows.Close()
			return scanErr
		}
		ids = append(ids, id)
	}
	rowsErr := rows.Err()
	rows.Close()
	if rowsErr != nil {
		return rowsErr
	}
	var errs error
	for _, id := range ids {
		if ctx.Err() != nil {
			return errors.Join(errs, ctx.Err())
		}
		if err := s.handOffAndDeliverReconciledNotice(ctx, id); err != nil {
			errs = errors.Join(errs, err)
		}
	}
	return errs
}

func (s *Service) sweepStalledExecutingSkillPublishes(ctx context.Context, sweepStamp string, attempted map[string]struct{}, stats *SkillPublishCleanupSweepStats) error {
	if s.pool == nil {
		return nil
	}
	if exec, ok := s.decisionExecutor(DecisionKindAgentChange); !ok || exec.Run == nil {
		return nil
	}
	var (
		hasCursor       bool
		cursorLastTried string
		cursorCreatedAt time.Time
		cursorID        string
		errs            error
	)
	for range skillPublishCleanupSweepMaxBatches {
		if ctx.Err() != nil {
			return errors.Join(errs, ctx.Err())
		}
		candidates, err := s.fetchStalledExecutingSkillPublishPage(ctx, sweepStamp, hasCursor, cursorLastTried, cursorCreatedAt, cursorID, skillPublishCleanupSweepBatchSize)
		if err != nil {
			return errors.Join(errs, err)
		}
		if len(candidates) == 0 {
			break
		}
		last := candidates[len(candidates)-1]
		hasCursor = true
		cursorLastTried = last.LastTriedAt
		cursorCreatedAt = last.CreatedAt
		cursorID = last.ID

		stillExecutingIDs := make([]string, 0)
		for _, item := range candidates {
			if ctx.Err() != nil {
				return errors.Join(errs, ctx.Err())
			}
			if _, done := attempted[item.ID]; done || s.isDecisionRunActive(item.ID) {
				continue
			}
			attempted[item.ID] = struct{}{}
			notice, cleanupOutcome, finalStatus, runErr := s.runDecisionWithOutcome(ctx, item.ID)
			if notice.AlterEgoTaskID != "" && notice.Text != "" {
				if deliverErr := s.deliverDecisionNotice(ctx, notice); deliverErr != nil {
					errs = errors.Join(errs, deliverErr)
				}
			}
			if runErr != nil {
				stats.Deferred++
				errs = errors.Join(errs, runErr)
				stillExecutingIDs = append(stillExecutingIDs, item.ID)
				continue
			}
			switch {
			case finalStatus == "succeeded" || cleanupOutcome == DecisionCleanupOutcomeReconciled:
				stats.Reconciled++
			case cleanupOutcome == DecisionCleanupOutcomeCleaned:
				stats.Cleaned++
			default:
				stats.Skipped++
			}
		}
		if len(stillExecutingIDs) > 0 {
			if markErr := s.markSweepLastTriedBatch(ctx, stillExecutingIDs, sweepStamp, []string{"executing", "failed", "denied", "expired"}); markErr != nil {
				errs = errors.Join(errs, markErr)
			}
		}
		if len(candidates) < skillPublishCleanupSweepBatchSize {
			break
		}
	}
	return errs
}

// SweepPendingSkillPublishCleanups retries in-process deferred cleanups,
// recovers stalled executing Skill publish decisions that have no active River
// decision.run job, delivers any pending post-reconciliation correction notices,
// and scans all uncompleted terminal non-succeeded Skill publish decisions
// (failed, denied, or expired) regardless of age using oldest-tried-first
// persistent round-robin keyset pagination over
// (staged_cleanup_last_tried_at, finished_at, id).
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
			continue
		}
		if outcome == DecisionCleanupOutcomeReconciled {
			if notifyErr := s.handOffAndDeliverReconciledNotice(ctx, entry.decisionID); notifyErr != nil {
				errs = errors.Join(errs, notifyErr)
			}
		}
	}

	if s.pool == nil || !hasAgentChangeHook {
		return stats, errs
	}

	sweepStamp, err := s.nextSweepTimestamp(ctx)
	if err != nil {
		return stats, errors.Join(errs, err)
	}

	// Recover stalled executing Skill publish decisions whose River job was
	// discarded (for example after 5/5 SQLSTATE 55P03 lock-timeout exhaustion)
	// before scanning terminal failed/denied/expired decisions.
	if stallErr := s.sweepStalledExecutingSkillPublishes(ctx, sweepStamp, attempted, &stats); stallErr != nil {
		errs = errors.Join(errs, stallErr)
	}

	var (
		hasCursor        bool
		cursorLastTried  string
		cursorFinishedAt time.Time
		cursorID         string
	)
	terminalStatuses := []string{"failed", "denied", "expired"}
	for range skillPublishCleanupSweepMaxBatches {
		if ctx.Err() != nil {
			return stats, errors.Join(errs, ctx.Err())
		}
		candidates, err := s.fetchSkillPublishSweepPage(ctx, sweepStamp, hasCursor, cursorLastTried, cursorFinishedAt, cursorID, skillPublishCleanupSweepBatchSize)
		if err != nil {
			return stats, errors.Join(errs, err)
		}
		if len(candidates) == 0 {
			break
		}
		last := candidates[len(candidates)-1]
		hasCursor = true
		cursorLastTried = last.LastTriedAt
		cursorFinishedAt = last.FinishedAt
		cursorID = last.ID

		markTriedIDs := make([]string, 0, len(candidates))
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
				markTriedIDs = append(markTriedIDs, item.ID)
				continue
			}
			outcome, err := s.runDecisionCleanup(ctx, DecisionKindAgentChange, item.TenantID, item.ID, item.Status, item.Request)
			stats.record(outcome, err)
			if err != nil {
				errs = errors.Join(errs, err)
				markTriedIDs = append(markTriedIDs, item.ID)
				continue
			}
			if outcome == DecisionCleanupOutcomeSkipped || outcome == DecisionCleanupOutcomeCleaned {
				markTriedIDs = append(markTriedIDs, item.ID)
			} else if outcome == DecisionCleanupOutcomeReconciled {
				if notifyErr := s.handOffAndDeliverReconciledNotice(ctx, item.ID); notifyErr != nil {
					errs = errors.Join(errs, notifyErr)
				}
			}
		}
		if len(markTriedIDs) > 0 {
			if markErr := s.markSweepLastTriedBatch(ctx, markTriedIDs, sweepStamp, terminalStatuses); markErr != nil {
				errs = errors.Join(errs, markErr)
			}
		}
		if len(candidates) < skillPublishCleanupSweepBatchSize {
			break
		}
	}

	if noticeErr := s.sweepPendingReconciledNotices(ctx); noticeErr != nil {
		errs = errors.Join(errs, noticeErr)
	}
	return stats, errs
}
