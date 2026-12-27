package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// MaxHumanApprovalDeadlineExtension caps the cumulative human confirmation wait
// duration credited to a single running Delegated Task Attempt deadline_at
// (zero SQL migrations; reuses existing task_attempts.deadline_at).
const MaxHumanApprovalDeadlineExtension = 24 * time.Hour

// pendingApprovalMinDeadlineAhead prevents ScheduleTaskExecutionReconcile from
// hot-looping when a pending approval was created seconds before deadline_at.
const pendingApprovalMinDeadlineAhead = 15 * time.Second

// HumanApprovalDecisionWindow represents one persisted human-approval decision
// row attached to a Delegated Task (`decisions.alter_ego_task_id = task_id`).
type HumanApprovalDecisionWindow struct {
	ID        string
	Status    string
	CreatedAt time.Time
	SettledAt *time.Time
	ExpiresAt *time.Time
}

// AttemptDeadlineEvaluation reports the durable, pause-aware timeout decision
// for a running Attempt after crediting settled/expired and in-flight pending
// human-approval waits up to the cumulative 24h ceiling.
type AttemptDeadlineEvaluation struct {
	TimedOut               bool
	HasPendingApproval     bool
	EffectiveDeadline      time.Time
	CreditedWaitDuration   time.Duration
	ShouldExtendDeadlineTo *time.Time
}

type timeInterval struct {
	start time.Time
	end   time.Time
}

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

func isDecisionPendingAt(d HumanApprovalDecisionWindow, now time.Time) bool {
	if d.Status != "pending" && d.Status != "authorizing" {
		return false
	}
	if d.ExpiresAt != nil && !d.ExpiresAt.IsZero() && !d.ExpiresAt.After(now) {
		return false
	}
	return true
}

func mergeIntervalsDuration(intervals []timeInterval, capDuration time.Duration) time.Duration {
	if len(intervals) == 0 {
		return 0
	}
	valid := make([]timeInterval, 0, len(intervals))
	for _, iv := range intervals {
		if iv.end.After(iv.start) {
			valid = append(valid, iv)
		}
	}
	if len(valid) == 0 {
		return 0
	}
	sort.Slice(valid, func(i, j int) bool {
		if valid[i].start.Equal(valid[j].start) {
			return valid[i].end.Before(valid[j].end)
		}
		return valid[i].start.Before(valid[j].start)
	})
	mergedStart := valid[0].start
	mergedEnd := valid[0].end
	var total time.Duration
	for _, iv := range valid[1:] {
		if !iv.start.After(mergedEnd) {
			if iv.end.After(mergedEnd) {
				mergedEnd = iv.end
			}
			continue
		}
		total += mergedEnd.Sub(mergedStart)
		mergedStart = iv.start
		mergedEnd = iv.end
	}
	total += mergedEnd.Sub(mergedStart)
	if capDuration > 0 && total > capDuration {
		return capDuration
	}
	return total
}

// EvaluateHumanApprovalAttemptDeadline durably determines whether a running
// Attempt has timed out after crediting human-approval wait windows belonging
// to that Attempt (decisions created at or after attemptCreatedAt).
//
// Invariants:
//   - The hard 24h ceiling is anchored strictly to the immutable attempt origin
//     (attemptCreatedAt + baseBudget when baseBudget > 0, otherwise
//     attemptCreatedAt), never to the mutable currentDeadline, so repeated
//     reconciles cannot slide the ceiling forward.
//   - Without an immutable attemptCreatedAt timestamp, evaluation fails closed
//     against currentDeadline without crediting extensions.
//   - Settled and expired approvals credit their merged wait duration up to
//     the cumulative 24h cap (hardWallCeiling = baseDeadline + 24h), even if a
//     crash dropped the post-commit hook.
//   - Pending approvals pause the timeout across the original deadline_at while
//     strictly honoring the cumulative 24h hard wall-clock ceiling so orphaned
//     waits cannot hang indefinitely.
//   - Older-generation or pre-attempt decisions (created before
//     attemptCreatedAt) never extend a newer Attempt.
func EvaluateHumanApprovalAttemptDeadline(
	attemptCreatedAt, currentDeadline time.Time,
	baseBudget time.Duration,
	decisions []HumanApprovalDecisionWindow,
	now time.Time,
) AttemptDeadlineEvaluation {
	if currentDeadline.IsZero() {
		return AttemptDeadlineEvaluation{TimedOut: false}
	}
	nowUTC := now.UTC()
	curDeadlineUTC := currentDeadline.UTC()
	attemptStartUTC := attemptCreatedAt.UTC()
	if attemptStartUTC.IsZero() {
		return AttemptDeadlineEvaluation{
			TimedOut:          !nowUTC.Before(curDeadlineUTC),
			EffectiveDeadline: curDeadlineUTC,
		}
	}

	hasBaseBudget := baseBudget > 0
	baseDeadline := attemptStartUTC
	if hasBaseBudget {
		baseDeadline = attemptStartUTC.Add(baseBudget)
	}
	hardWallCeiling := baseDeadline.Add(MaxHumanApprovalDeadlineExtension)

	var settledIntervals []timeInterval
	var allIntervals []timeInterval
	hasPending := false

	for _, d := range decisions {
		if d.CreatedAt.IsZero() {
			continue
		}
		createdUTC := d.CreatedAt.UTC()
		// Scope strictly to decisions belonging to this Attempt (created at or
		// after the Attempt began). Decisions from older attempts/generations
		// must never extend a newer Attempt.
		if createdUTC.Before(attemptStartUTC) {
			continue
		}
		if createdUTC.After(nowUTC) {
			continue
		}
		if isDecisionPendingAt(d, nowUTC) {
			hasPending = true
			allIntervals = append(allIntervals, timeInterval{start: createdUTC, end: nowUTC})
			continue
		}
		var endUTC time.Time
		switch {
		case d.SettledAt != nil && !d.SettledAt.IsZero():
			endUTC = d.SettledAt.UTC()
		case d.ExpiresAt != nil && !d.ExpiresAt.IsZero() && !d.ExpiresAt.After(nowUTC):
			endUTC = d.ExpiresAt.UTC()
		default:
			continue
		}
		if endUTC.After(nowUTC) {
			endUTC = nowUTC
		}
		if endUTC.After(createdUTC) {
			iv := timeInterval{start: createdUTC, end: endUTC}
			settledIntervals = append(settledIntervals, iv)
			allIntervals = append(allIntervals, iv)
		}
	}

	settledWait := mergeIntervalsDuration(settledIntervals, MaxHumanApprovalDeadlineExtension)
	totalWait := mergeIntervalsDuration(allIntervals, MaxHumanApprovalDeadlineExtension)

	durableSettledDeadline := baseDeadline.Add(settledWait)
	if durableSettledDeadline.After(hardWallCeiling) {
		durableSettledDeadline = hardWallCeiling
	}

	effectiveDeadline := curDeadlineUTC
	if durableSettledDeadline.After(effectiveDeadline) {
		effectiveDeadline = durableSettledDeadline
	}

	var shouldExtendTo *time.Time
	if durableSettledDeadline.After(curDeadlineUTC) {
		target := durableSettledDeadline
		shouldExtendTo = &target
	}

	if hasPending {
		if hasBaseBudget {
			pendingDeadline := baseDeadline.Add(totalWait)
			if pendingDeadline.After(hardWallCeiling) {
				pendingDeadline = hardWallCeiling
			}
			if pendingDeadline.After(effectiveDeadline) {
				effectiveDeadline = pendingDeadline
			}
			if !nowUTC.Before(effectiveDeadline) || !nowUTC.Before(hardWallCeiling) {
				if effectiveDeadline.After(hardWallCeiling) {
					effectiveDeadline = hardWallCeiling
				}
				return AttemptDeadlineEvaluation{
					TimedOut:               true,
					HasPendingApproval:     true,
					EffectiveDeadline:      effectiveDeadline,
					CreditedWaitDuration:   totalWait,
					ShouldExtendDeadlineTo: nil,
				}
			}
		} else if !nowUTC.Before(hardWallCeiling) {
			return AttemptDeadlineEvaluation{
				TimedOut:               true,
				HasPendingApproval:     true,
				EffectiveDeadline:      hardWallCeiling,
				CreditedWaitDuration:   totalWait,
				ShouldExtendDeadlineTo: nil,
			}
		}
		// While an approval is pending and the original persisted deadline has
		// been reached, advance persisted deadline_at to effectiveDeadline (with
		// a small anti-hot-loop floor, still capped at hardWallCeiling) so
		// ScheduleTaskExecutionReconcile does not spin on a stale past timestamp.
		if !nowUTC.Before(curDeadlineUTC) {
			bump := effectiveDeadline
			minBump := nowUTC.Add(pendingApprovalMinDeadlineAhead)
			if bump.Before(minBump) {
				bump = minBump
			}
			if bump.After(hardWallCeiling) {
				bump = hardWallCeiling
			}
			if bump.After(effectiveDeadline) {
				effectiveDeadline = bump
			}
			if bump.After(curDeadlineUTC) {
				shouldExtendTo = &bump
			}
		}
		return AttemptDeadlineEvaluation{
			TimedOut:               false,
			HasPendingApproval:     true,
			EffectiveDeadline:      effectiveDeadline,
			CreditedWaitDuration:   totalWait,
			ShouldExtendDeadlineTo: shouldExtendTo,
		}
	}

	timedOut := !nowUTC.Before(effectiveDeadline)
	if timedOut {
		shouldExtendTo = nil
	}
	return AttemptDeadlineEvaluation{
		TimedOut:               timedOut,
		HasPendingApproval:     false,
		EffectiveDeadline:      effectiveDeadline,
		CreditedWaitDuration:   settledWait,
		ShouldExtendDeadlineTo: shouldExtendTo,
	}
}

func attemptBaseBudgetFromSpec(specRaw []byte) time.Duration {
	if len(specRaw) == 0 {
		return 0
	}
	var spec RunSpecV1
	if json.Unmarshal(specRaw, &spec) != nil || spec.AttemptPolicy.TimeoutSeconds < 1 {
		return 0
	}
	return time.Duration(spec.AttemptPolicy.TimeoutSeconds) * time.Second
}

type decisionWindowQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

type attemptDeadlineTx interface {
	decisionWindowQuerier
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

func listTaskApprovalDecisionWindows(
	ctx context.Context,
	db decisionWindowQuerier,
	tenantID, taskID string,
	since time.Time,
) ([]HumanApprovalDecisionWindow, error) {
	rows, err := db.Query(ctx, `
SELECT id, status, created_at, COALESCE(decided_at, finished_at), expires_at
FROM decisions
WHERE tenant_id = $1::text
  AND alter_ego_task_id = $2::text
  AND created_at >= $3::timestamptz
ORDER BY created_at ASC, id ASC`,
		tenantID, taskID, since.UTC(),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []HumanApprovalDecisionWindow
	for rows.Next() {
		var (
			id, status           string
			createdAt            pgtype.Timestamptz
			settledAt, expiresAt pgtype.Timestamptz
		)
		if scanErr := rows.Scan(&id, &status, &createdAt, &settledAt, &expiresAt); scanErr != nil {
			return nil, scanErr
		}
		if !createdAt.Valid {
			continue
		}
		item := HumanApprovalDecisionWindow{
			ID:        id,
			Status:    status,
			CreatedAt: createdAt.Time.UTC(),
		}
		if settledAt.Valid {
			ts := settledAt.Time.UTC()
			item.SettledAt = &ts
		}
		if expiresAt.Valid {
			ts := expiresAt.Time.UTC()
			item.ExpiresAt = &ts
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// reconcileAttemptHumanApprovalDeadlineTx checks persisted human-approval
// decision rows for the running Attempt before declaring attempt_timeout.
// When a pending approval pauses the deadline or a crash-dropped post-commit
// hook left settled/expired approval credit unapplied, it durably bumps
// task_attempts.deadline_at (strictly capped at baseDeadline + 24h) inside tx.
func reconcileAttemptHumanApprovalDeadlineTx(
	ctx context.Context,
	tx attemptDeadlineTx,
	snapshot store.LockTaskExecutionSnapshotRow,
	current store.TaskAttempt,
	now time.Time,
) (bool, error) {
	if !current.DeadlineAt.Valid {
		return false, nil
	}
	if now.UTC().Before(current.DeadlineAt.Time.UTC()) {
		return false, nil
	}
	if !current.CreatedAt.Valid || current.CreatedAt.Time.IsZero() {
		return true, nil
	}
	since := current.CreatedAt.Time
	windows, err := listTaskApprovalDecisionWindows(ctx, tx, snapshot.TenantID, snapshot.TaskID, since)
	if err != nil {
		return false, err
	}
	baseBudget := attemptBaseBudgetFromSpec(snapshot.Spec)
	eval := EvaluateHumanApprovalAttemptDeadline(
		current.CreatedAt.Time,
		current.DeadlineAt.Time,
		baseBudget,
		windows,
		now,
	)
	if !eval.TimedOut && eval.ShouldExtendDeadlineTo != nil && eval.ShouldExtendDeadlineTo.After(current.DeadlineAt.Time.UTC()) {
		if _, execErr := tx.Exec(ctx, `
UPDATE task_attempts
SET deadline_at = GREATEST(deadline_at, $1::timestamptz),
    updated_at = clock_timestamp()
WHERE id = $2::text
  AND task_id = $3::text
  AND tenant_id = $4::text
  AND generation = $5::bigint
  AND status = 'running'
  AND deadline_at IS NOT NULL`,
			eval.ShouldExtendDeadlineTo.UTC(),
			current.ID,
			current.TaskID,
			current.TenantID,
			current.Generation,
		); execErr != nil {
			return false, execErr
		}
	}
	return eval.TimedOut, nil
}

// ExtendRunningAttemptDeadlineForHumanDecision extends the current generation's
// running Attempt deadline_at for a Delegated Task using persisted decision
// timestamps, strictly scoped to the matching running Attempt (never allowing
// older-generation decisions to extend a newer Attempt) and strictly capped at
// the cumulative 24h ceiling (baseDeadline + MaxHumanApprovalDeadlineExtension).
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
	var decisionCreatedAt, decisionSettledAt pgtype.Timestamptz
	err := s.pool.QueryRow(ctx, `
SELECT created_at, COALESCE(decided_at, finished_at, clock_timestamp())
FROM decisions
WHERE id = $1::text
  AND tenant_id = $2::text
  AND alter_ego_task_id = $3::text`,
		decisionID, tenantID, taskID,
	).Scan(&decisionCreatedAt, &decisionSettledAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if !decisionCreatedAt.Valid || !decisionSettledAt.Valid {
		return 0, nil
	}

	var (
		attemptID        string
		generation       int64
		attemptCreatedAt pgtype.Timestamptz
		currentDeadline  pgtype.Timestamptz
		specRaw          []byte
		dbNow            pgtype.Timestamptz
	)
	err = s.pool.QueryRow(ctx, `
SELECT a.id, a.generation, a.created_at, a.deadline_at, g.spec, clock_timestamp()
FROM work_items w
JOIN task_attempts a
  ON a.task_id = w.id
 AND a.tenant_id = w.tenant_id
 AND a.generation = w.task_execution_generation
 AND a.status = 'running'
JOIN task_execution_generations g
  ON g.task_id = w.id
 AND g.tenant_id = w.tenant_id
 AND g.generation = w.task_execution_generation
WHERE w.id = $1::text
  AND w.tenant_id = $2::text
  AND a.deadline_at IS NOT NULL
ORDER BY a.attempt_number DESC
LIMIT 1`,
		taskID, tenantID,
	).Scan(&attemptID, &generation, &attemptCreatedAt, &currentDeadline, &specRaw, &dbNow)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if !attemptCreatedAt.Valid || !currentDeadline.Valid {
		return 0, nil
	}
	// Do not let a decision from an older Attempt or older Generation extend a
	// newer Attempt that started after the decision was created.
	if decisionCreatedAt.Time.UTC().Before(attemptCreatedAt.Time.UTC()) {
		return 0, nil
	}

	windows, err := listTaskApprovalDecisionWindows(ctx, s.pool, tenantID, taskID, attemptCreatedAt.Time)
	if err != nil {
		return 0, err
	}
	nowUTC := dbNow.Time.UTC()
	if nowUTC.IsZero() {
		nowUTC = time.Now().UTC()
	}
	baseBudget := attemptBaseBudgetFromSpec(specRaw)
	eval := EvaluateHumanApprovalAttemptDeadline(
		attemptCreatedAt.Time,
		currentDeadline.Time,
		baseBudget,
		windows,
		nowUTC,
	)
	if eval.TimedOut || eval.ShouldExtendDeadlineTo == nil || !eval.ShouldExtendDeadlineTo.After(currentDeadline.Time.UTC()) {
		return 0, nil
	}
	tag, err := s.pool.Exec(ctx, `
UPDATE task_attempts
SET deadline_at = GREATEST(deadline_at, $1::timestamptz),
    updated_at = clock_timestamp()
WHERE id = $2::text
  AND task_id = $3::text
  AND tenant_id = $4::text
  AND generation = $5::bigint
  AND status = 'running'
  AND deadline_at IS NOT NULL`,
		eval.ShouldExtendDeadlineTo.UTC(),
		attemptID,
		taskID,
		tenantID,
		generation,
	)
	if err != nil {
		return 0, err
	}
	if tag.RowsAffected() == 0 {
		return 0, nil
	}
	return eval.ShouldExtendDeadlineTo.Sub(currentDeadline.Time.UTC()), nil
}
