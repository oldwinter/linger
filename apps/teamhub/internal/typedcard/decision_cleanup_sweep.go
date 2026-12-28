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

const sweepPendingNoticesFirstPageSQL = `SELECT d.id,
       d.alter_ego_task_id IS NOT NULL AS is_delegated,
       (r.id IS NOT NULL AND r.deletion_started_at IS NULL AND r.deleted_at IS NULL)::boolean AS room_live,
       d.finished_at,
       coalesce(d.result->>'notice_catchup_last_tried_at', '') AS last_tried_at
FROM decisions d
LEFT JOIN rooms r ON r.id = d.room_id
WHERE d.kind = $1
  AND d.status IN ('failed', 'succeeded')
  AND d.finished_at IS NOT NULL
  AND coalesce(d.result->>'notice_catchup_last_tried_at', '') < $2
  AND CASE
        WHEN jsonb_typeof(d.request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(d.request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
  AND (
        (
          $3::boolean
          AND d.alter_ego_task_id IS NOT NULL
          AND (
                (d.status = 'succeeded' AND coalesce(d.result->>'delegated_notified_status', '') <> 'succeeded')
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'pending'
                 AND coalesce(d.result->>'delegated_notified_status', '') NOT IN ('failed_pending_confirmation', 'failed', 'succeeded')
                 AND coalesce(d.result->>'delegated_notified_at', '') = '')
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'confirmed'
                 AND coalesce(d.result->>'delegated_notified_status', '') NOT IN ('failed', 'succeeded')
                 AND (
                       coalesce(d.result->>'delegated_notified_at', '') = ''
                    OR coalesce(d.result->>'delegated_notified_status', '') = 'failed_pending_confirmation'
                     ))
              )
        )
     OR (
          d.alter_ego_task_id IS NULL
          AND coalesce(d.result->>'room_notification_skipped_reason', '') = ''
          AND (
                (d.status = 'succeeded'
                 AND coalesce(d.result->>'room_notified_status', '') <> 'succeeded')
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'pending'
                 AND coalesce(d.result->>'room_notified_status', '') NOT IN ('failed_pending_confirmation', 'failed', 'succeeded'))
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'confirmed'
                 AND coalesce(d.result->>'room_notified_status', '') NOT IN ('failed', 'succeeded'))
              )
        )
      )
ORDER BY coalesce(d.result->>'notice_catchup_last_tried_at', '') ASC, d.finished_at ASC, d.id ASC
LIMIT $4`

const sweepPendingNoticesNextPageSQL = `SELECT d.id,
       d.alter_ego_task_id IS NOT NULL AS is_delegated,
       (r.id IS NOT NULL AND r.deletion_started_at IS NULL AND r.deleted_at IS NULL)::boolean AS room_live,
       d.finished_at,
       coalesce(d.result->>'notice_catchup_last_tried_at', '') AS last_tried_at
FROM decisions d
LEFT JOIN rooms r ON r.id = d.room_id
WHERE d.kind = $1
  AND d.status IN ('failed', 'succeeded')
  AND d.finished_at IS NOT NULL
  AND coalesce(d.result->>'notice_catchup_last_tried_at', '') < $2
  AND CASE
        WHEN jsonb_typeof(d.request->'skill_publish'->'staged_files') = 'array'
          THEN jsonb_array_length(d.request->'skill_publish'->'staged_files') > 0
        ELSE false
      END
  AND (
        (
          $3::boolean
          AND d.alter_ego_task_id IS NOT NULL
          AND (
                (d.status = 'succeeded' AND coalesce(d.result->>'delegated_notified_status', '') <> 'succeeded')
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'pending'
                 AND coalesce(d.result->>'delegated_notified_status', '') NOT IN ('failed_pending_confirmation', 'failed', 'succeeded')
                 AND coalesce(d.result->>'delegated_notified_at', '') = '')
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'confirmed'
                 AND coalesce(d.result->>'delegated_notified_status', '') NOT IN ('failed', 'succeeded')
                 AND (
                       coalesce(d.result->>'delegated_notified_at', '') = ''
                    OR coalesce(d.result->>'delegated_notified_status', '') = 'failed_pending_confirmation'
                     ))
              )
        )
     OR (
          d.alter_ego_task_id IS NULL
          AND coalesce(d.result->>'room_notification_skipped_reason', '') = ''
          AND (
                (d.status = 'succeeded'
                 AND coalesce(d.result->>'room_notified_status', '') <> 'succeeded')
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'pending'
                 AND coalesce(d.result->>'room_notified_status', '') NOT IN ('failed_pending_confirmation', 'failed', 'succeeded'))
             OR (d.status = 'failed' AND coalesce(d.result->>'fence_status', '') = 'confirmed'
                 AND coalesce(d.result->>'room_notified_status', '') NOT IN ('failed', 'succeeded'))
              )
        )
      )
  AND (coalesce(d.result->>'notice_catchup_last_tried_at', ''), d.finished_at, d.id) > ($4, $5, $6)
ORDER BY coalesce(d.result->>'notice_catchup_last_tried_at', '') ASC, d.finished_at ASC, d.id ASC
LIMIT $7`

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

type skillPublishNoticeCatchupCandidate struct {
	ID          string
	IsDelegated bool
	RoomLive    bool
	FinishedAt  time.Time
	LastTriedAt string
}

type noticeCatchupOutcome uint8

const (
	noticeCatchupOutcomeSkipped noticeCatchupOutcome = iota
	noticeCatchupOutcomeDelivered
	noticeCatchupOutcomeTerminalSkipped
)

func (s *Service) hasNoticeDeliverer() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	has := s.noticeDeliverer != nil
	s.mu.RUnlock()
	return has
}

func (s *Service) markNoticeCatchupLastTriedBatch(ctx context.Context, decisionIDs []string, stamp string) error {
	if len(decisionIDs) == 0 || s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || jsonb_build_object(
		'notice_catchup_first_tried_at', to_jsonb(coalesce(nullif(result->>'notice_catchup_first_tried_at', ''), nullif(result->>'notice_catchup_last_tried_at', ''), $2::text)),
		'notice_catchup_last_tried_at', to_jsonb($2::text)
	)
WHERE id = ANY($1::text[])
  AND status IN ('failed', 'succeeded')`, decisionIDs, stamp)
	return err
}

func (s *Service) markRoomNotificationSkippedBatch(ctx context.Context, decisionIDs []string, reason string) error {
	if len(decisionIDs) == 0 || s.pool == nil {
		return nil
	}
	patchJSON, err := json.Marshal(map[string]any{
		"room_notification_skipped_reason": reason,
		"room_notification_skipped_at":     time.Now().UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `UPDATE decisions d
SET result = CASE
		WHEN jsonb_typeof(d.result) = 'object' THEN d.result
		ELSE '{}'::jsonb
	END || $2::jsonb
WHERE d.id = ANY($1::text[])
  AND d.alter_ego_task_id IS NULL
  AND d.status IN ('failed', 'succeeded')
  AND NOT EXISTS (
        SELECT 1
        FROM rooms r
        WHERE r.id = d.room_id
          AND r.deletion_started_at IS NULL
          AND r.deleted_at IS NULL
      )`, decisionIDs, patchJSON)
	return err
}

func (s *Service) fetchPendingDecisionNoticesPage(
	ctx context.Context,
	sweepStamp string,
	includeDelegated bool,
	hasCursor bool,
	cursorLastTried string,
	cursorFinishedAt time.Time,
	cursorID string,
	batchSize int,
) ([]skillPublishNoticeCatchupCandidate, error) {
	var (
		rows pgx.Rows
		err  error
	)
	if !hasCursor {
		rows, err = s.pool.Query(ctx, sweepPendingNoticesFirstPageSQL, DecisionKindAgentChange, sweepStamp, includeDelegated, batchSize)
	} else {
		rows, err = s.pool.Query(ctx, sweepPendingNoticesNextPageSQL, DecisionKindAgentChange, sweepStamp, includeDelegated, cursorLastTried, cursorFinishedAt, cursorID, batchSize)
	}
	if err != nil {
		return nil, err
	}
	candidates := make([]skillPublishNoticeCatchupCandidate, 0, min(batchSize, 16))
	for rows.Next() {
		var item skillPublishNoticeCatchupCandidate
		if scanErr := rows.Scan(&item.ID, &item.IsDelegated, &item.RoomLive, &item.FinishedAt, &item.LastTriedAt); scanErr != nil {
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

func (s *Service) handOffAndDeliverDecisionNotice(ctx context.Context, decisionID string) (noticeCatchupOutcome, error) {
	notice, handOffOutcome, err := s.handOffDecisionWithOutcome(ctx, decisionID)
	if err != nil {
		return noticeCatchupOutcomeSkipped, err
	}
	if notice.AlterEgoTaskID != "" && notice.Text != "" {
		if deliverErr := s.deliverDecisionNotice(ctx, notice); deliverErr != nil {
			return noticeCatchupOutcomeSkipped, deliverErr
		}
		return noticeCatchupOutcomeDelivered, nil
	}
	switch handOffOutcome {
	case roomHandoffOutcomeDelivered, roomHandoffOutcomeAlreadyDelivered:
		if notice.Status == "succeeded" {
			if err := s.MarkReconciledNoticeDelivered(ctx, decisionID); err != nil {
				return noticeCatchupOutcomeSkipped, err
			}
		}
		return noticeCatchupOutcomeDelivered, nil
	case roomHandoffOutcomeTerminalSkipped:
		return noticeCatchupOutcomeTerminalSkipped, nil
	default:
		return noticeCatchupOutcomeSkipped, nil
	}
}

// sweepPendingDecisionNotices catches up confirmed terminal Skill publish
// decisions whose Room handoff or delegated Task notice was transiently
// interrupted or whose fence_status advanced from pending to confirmed or
// reconciled succeeded. It runs independently of staged_cleanup_completed_at,
// permanently excludes deleted/missing target Rooms without bumping card
// versions, and uses persistent round-robin keyset pagination over
// notice_catchup_last_tried_at on every transient failure or non-terminal
// deferral.
func (s *Service) sweepPendingDecisionNotices(ctx context.Context, sweepStamp string, skipIDs map[string]struct{}) error {
	if s.pool == nil {
		return nil
	}
	includeDelegated := s.hasNoticeDeliverer()
	var (
		hasCursor        bool
		cursorLastTried  string
		cursorFinishedAt time.Time
		cursorID         string
		errs             error
	)
	for range skillPublishCleanupSweepMaxBatches {
		if ctx.Err() != nil {
			return errors.Join(errs, ctx.Err())
		}
		candidates, err := s.fetchPendingDecisionNoticesPage(ctx, sweepStamp, includeDelegated, hasCursor, cursorLastTried, cursorFinishedAt, cursorID, skillPublishCleanupSweepBatchSize)
		if err != nil {
			return errors.Join(errs, err)
		}
		if len(candidates) == 0 {
			break
		}
		last := candidates[len(candidates)-1]
		hasCursor = true
		cursorLastTried = last.LastTriedAt
		cursorFinishedAt = last.FinishedAt
		cursorID = last.ID

		roomDeletedIDs := make([]string, 0)
		retryIDs := make([]string, 0)
		for _, item := range candidates {
			if ctx.Err() != nil {
				return errors.Join(errs, ctx.Err())
			}
			if _, skip := skipIDs[item.ID]; skip || s.isDecisionRunActive(item.ID) {
				continue
			}
			if !item.IsDelegated && !item.RoomLive {
				roomDeletedIDs = append(roomDeletedIDs, item.ID)
				continue
			}
			outcome, err := s.handOffAndDeliverDecisionNotice(ctx, item.ID)
			if err != nil {
				errs = errors.Join(errs, err)
				retryIDs = append(retryIDs, item.ID)
				continue
			}
			if outcome == noticeCatchupOutcomeDelivered {
				continue
			}
			if outcome == noticeCatchupOutcomeTerminalSkipped && !item.IsDelegated {
				continue
			}
			retryIDs = append(retryIDs, item.ID)
		}
		if len(roomDeletedIDs) > 0 {
			if skipErr := s.markRoomNotificationSkippedBatch(ctx, roomDeletedIDs, "room_deleted"); skipErr != nil {
				errs = errors.Join(errs, skipErr)
				retryIDs = append(retryIDs, roomDeletedIDs...)
			}
		}
		if len(retryIDs) > 0 {
			if markErr := s.markNoticeCatchupLastTriedBatch(ctx, retryIDs, sweepStamp); markErr != nil {
				errs = errors.Join(errs, markErr)
			}
		}
		if len(candidates) < skillPublishCleanupSweepBatchSize {
			break
		}
	}
	return errs
}

func (s *Service) sweepStalledExecutingSkillPublishes(ctx context.Context, sweepStamp string, attempted, noticeTried map[string]struct{}, stats *SkillPublishCleanupSweepStats) error {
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
		noticeRetryIDs := make([]string, 0)
		for _, item := range candidates {
			if ctx.Err() != nil {
				return errors.Join(errs, ctx.Err())
			}
			if _, done := attempted[item.ID]; done || s.isDecisionRunActive(item.ID) {
				continue
			}
			attempted[item.ID] = struct{}{}
			notice, cleanupOutcome, finalStatus, handOffErr, runErr := s.runDecisionWithOutcome(ctx, item.ID)
			if notice.AlterEgoTaskID != "" && notice.Text != "" {
				noticeTried[item.ID] = struct{}{}
				if deliverErr := s.deliverDecisionNotice(ctx, notice); deliverErr != nil {
					errs = errors.Join(errs, deliverErr)
					noticeRetryIDs = append(noticeRetryIDs, item.ID)
				}
			} else if handOffErr != nil {
				errs = errors.Join(errs, handOffErr)
				noticeTried[item.ID] = struct{}{}
				noticeRetryIDs = append(noticeRetryIDs, item.ID)
			} else if finalStatus == "succeeded" || finalStatus == "failed" {
				noticeTried[item.ID] = struct{}{}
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
		if len(noticeRetryIDs) > 0 {
			if markErr := s.markNoticeCatchupLastTriedBatch(ctx, noticeRetryIDs, sweepStamp); markErr != nil {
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
			if _, notifyErr := s.handOffAndDeliverDecisionNotice(ctx, entry.decisionID); notifyErr != nil {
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

	noticeTried := make(map[string]struct{})
	// Recover stalled executing Skill publish decisions whose River job was
	// discarded (for example after 5/5 SQLSTATE 55P03 lock-timeout exhaustion)
	// before scanning terminal failed/denied/expired decisions.
	if stallErr := s.sweepStalledExecutingSkillPublishes(ctx, sweepStamp, attempted, noticeTried, &stats); stallErr != nil {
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
		noticeRetryIDs := make([]string, 0)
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
				noticeTried[item.ID] = struct{}{}
				if _, notifyErr := s.handOffAndDeliverDecisionNotice(ctx, item.ID); notifyErr != nil {
					errs = errors.Join(errs, notifyErr)
					noticeRetryIDs = append(noticeRetryIDs, item.ID)
				}
			}
		}
		if len(markTriedIDs) > 0 {
			if markErr := s.markSweepLastTriedBatch(ctx, markTriedIDs, sweepStamp, terminalStatuses); markErr != nil {
				errs = errors.Join(errs, markErr)
			}
		}
		if len(noticeRetryIDs) > 0 {
			if markErr := s.markNoticeCatchupLastTriedBatch(ctx, noticeRetryIDs, sweepStamp); markErr != nil {
				errs = errors.Join(errs, markErr)
			}
		}
		if len(candidates) < skillPublishCleanupSweepBatchSize {
			break
		}
	}

	if noticeErr := s.sweepPendingDecisionNotices(ctx, sweepStamp, noticeTried); noticeErr != nil {
		errs = errors.Join(errs, noticeErr)
	}
	return stats, errs
}
