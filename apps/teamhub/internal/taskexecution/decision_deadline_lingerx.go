package taskexecution

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// MaxHumanApprovalDeadlineExtension caps how much human confirmation wait time
// can extend a running Delegated Task Attempt deadline_at (zero SQL migrations;
// reuses existing task_attempts.deadline_at).
const MaxHumanApprovalDeadlineExtension = 24 * time.Hour

// ClampHumanApprovalWaitDuration returns the non-negative duration between a
// decision's creation and settlement, capped at maxExtension (defaulting to 24h).
func ClampHumanApprovalWaitDuration(createdAt, settledAt time.Time, maxExtension time.Duration) time.Duration {
	if createdAt.IsZero() || settledAt.IsZero() || !settledAt.After(createdAt) {
		return 0
	}
	if maxExtension <= 0 {
		maxExtension = MaxHumanApprovalDeadlineExtension
	}
	wait := settledAt.UTC().Sub(createdAt.UTC())
	if wait > maxExtension {
		return maxExtension
	}
	return wait
}

// ExtendAttemptDeadlineForWait adds a clamped human wait duration to an
// active attempt's deadline_at without shortening it or exceeding maxExtension.
func ExtendAttemptDeadlineForWait(currentDeadline time.Time, waitDuration, maxExtension time.Duration) (time.Time, bool) {
	if currentDeadline.IsZero() || waitDuration <= 0 {
		return currentDeadline, false
	}
	if maxExtension <= 0 {
		maxExtension = MaxHumanApprovalDeadlineExtension
	}
	if waitDuration > maxExtension {
		waitDuration = maxExtension
	}
	return currentDeadline.UTC().Add(waitDuration), true
}

// ExtendRunningAttemptDeadlineForHumanDecision extends the currently running
// attempt's deadline_at for a Delegated Task by the time spent waiting on the
// settled human decision card (capped at 24h).
func (s *Service) ExtendRunningAttemptDeadlineForHumanDecision(
	ctx context.Context,
	tenantID, taskID, decisionID string,
) (time.Duration, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	tenantID = strings.TrimSpace(tenantID)
	taskID = strings.TrimSpace(taskID)
	decisionID = strings.TrimSpace(decisionID)
	if tenantID == "" || taskID == "" || decisionID == "" {
		return 0, nil
	}
	var createdAt, settledAt pgtype.Timestamptz
	err := s.pool.QueryRow(ctx, `
SELECT created_at, COALESCE(decided_at, finished_at, clock_timestamp())
FROM decisions
WHERE id = $1::text
  AND tenant_id = $2::text
  AND alter_ego_task_id = $3::text`,
		decisionID, tenantID, taskID,
	).Scan(&createdAt, &settledAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if !createdAt.Valid || !settledAt.Valid {
		return 0, nil
	}
	wait := ClampHumanApprovalWaitDuration(createdAt.Time, settledAt.Time, MaxHumanApprovalDeadlineExtension)
	if wait <= 0 {
		return 0, nil
	}
	tag, err := s.pool.Exec(ctx, `
UPDATE task_attempts
SET deadline_at = deadline_at + make_interval(secs => $1::float8),
    updated_at = clock_timestamp()
WHERE task_id = $2::text
  AND tenant_id = $3::text
  AND status = 'running'
  AND deadline_at IS NOT NULL`,
		wait.Seconds(), taskID, tenantID,
	)
	if err != nil {
		return 0, err
	}
	if tag.RowsAffected() == 0 {
		return 0, nil
	}
	return wait, nil
}
