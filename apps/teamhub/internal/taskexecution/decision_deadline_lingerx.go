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
	ID         string
	Kind       string
	Status     string
	CreatedAt  time.Time
	SettledAt  *time.Time
	DecidedAt  *time.Time
	FinishedAt *time.Time
	ExpiresAt  *time.Time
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

// decisionSettledAt returns the timestamp at which human wait ended for a
// settled decision. connection_auth cards remain human-blocking throughout
// OAuth authorization until finished_at (or until expires_at if authorization
// expired before the scheduled expiry job stamped finished_at), whereas
// regular approval cards end human wait at decided_at so post-approval tool
// execution is never credited.
func decisionSettledAt(d HumanApprovalDecisionWindow) (time.Time, bool) {
	if d.Kind == "connection_auth" {
		if d.FinishedAt != nil && !d.FinishedAt.IsZero() {
			return d.FinishedAt.UTC(), true
		}
		if d.Status == "pending" || d.Status == "authorizing" {
			return time.Time{}, false
		}
		if d.SettledAt != nil && !d.SettledAt.IsZero() {
			return d.SettledAt.UTC(), true
		}
		if d.Status == "expired" {
			return time.Time{}, false
		}
		if d.DecidedAt != nil && !d.DecidedAt.IsZero() {
			return d.DecidedAt.UTC(), true
		}
		return time.Time{}, false
	}
	if d.Status == "pending" {
		return time.Time{}, false
	}
	if d.DecidedAt != nil && !d.DecidedAt.IsZero() {
		return d.DecidedAt.UTC(), true
	}
	if d.SettledAt != nil && !d.SettledAt.IsZero() {
		return d.SettledAt.UTC(), true
	}
	if d.FinishedAt != nil && !d.FinishedAt.IsZero() {
		return d.FinishedAt.UTC(), true
	}
	return time.Time{}, false
}

func hasFutureDecisionTimestamp(windows []HumanApprovalDecisionWindow, attemptStart, now time.Time) bool {
	if now.IsZero() {
		return false
	}
	nowUTC := now.UTC()
	startUTC := attemptStart.UTC()
	for _, d := range windows {
		if d.CreatedAt.IsZero() {
			continue
		}
		createdUTC := d.CreatedAt.UTC()
		if !startUTC.IsZero() && createdUTC.Before(startUTC) {
			continue
		}
		if createdUTC.After(nowUTC) {
			return true
		}
		if d.DecidedAt != nil && !d.DecidedAt.IsZero() && d.DecidedAt.UTC().After(nowUTC) {
			return true
		}
		if d.FinishedAt != nil && !d.FinishedAt.IsZero() && d.FinishedAt.UTC().After(nowUTC) {
			return true
		}
		if d.SettledAt != nil && !d.SettledAt.IsZero() && d.SettledAt.UTC().After(nowUTC) {
			return true
		}
	}
	return false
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
func EvaluateHumanApprovalAttemptDeadline(
	attemptCreatedAt, currentDeadline time.Time,
	baseBudget time.Duration,
	decisions []HumanApprovalDecisionWindow,
	now time.Time,
) AttemptDeadlineEvaluation {
	return EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
		attemptCreatedAt,
		currentDeadline,
		baseBudget,
		0,
		decisions,
		now,
	)
}

// EvaluateHumanApprovalAttemptDeadlineWithBudgetPause durably determines
// whether a running Attempt has timed out after accounting for both
// independent shared-budget parking credit (completed budget_exhausted to
// budget_resumed intervals on this Attempt) and human-approval wait windows
// (decisions created at or after attemptCreatedAt).
//
// Invariants:
//   - Independent budget-park credit shifts the immutable base deadline
//     (attemptCreatedAt + baseBudget + budgetPauseCredit when baseBudget > 0,
//     otherwise attemptCreatedAt + budgetPauseCredit) without conflating
//     budget parking with approval overshoot.
//   - The hard 24h approval ceiling is anchored strictly to that immutable
//     base deadline (hardWallCeiling = baseDeadline + 24h), never to the
//     mutable currentDeadline, so repeated reconciles cannot slide it forward.
//   - Pre-existing approval overshoot stored in currentDeadline is clamped:
//     positive-budget attempts honor their authoritative base + parked +
//     approval deadline, and zero-budget attempts are bounded by
//     hardWallCeiling both while pending and after settlement.
//   - Without an immutable attemptCreatedAt timestamp, evaluation fails closed
//     against currentDeadline without crediting extensions.
//   - Older-generation or pre-attempt decisions (created before
//     attemptCreatedAt) never extend a newer Attempt.
func EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
	attemptCreatedAt, currentDeadline time.Time,
	baseBudget, budgetPauseCredit time.Duration,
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
	if budgetPauseCredit < 0 {
		budgetPauseCredit = 0
	}

	hasBaseBudget := baseBudget > 0
	baseDeadline := attemptStartUTC.Add(budgetPauseCredit)
	if hasBaseBudget {
		baseDeadline = attemptStartUTC.Add(baseBudget).Add(budgetPauseCredit)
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
		settledUTC, hasSettled := decisionSettledAt(d)
		switch {
		case hasSettled:
			endUTC = settledUTC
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

	var effectiveDeadline time.Time
	var shouldExtendTo *time.Time
	if hasBaseBudget {
		// When baseBudget is known, baseDeadline + settledWait is authoritative:
		// clamp any inflated approval overshoot in currentDeadline, while avoiding
		// sub-second bumps when no approval credit applies and currentDeadline is
		// already at or below baseDeadline.
		if settledWait == 0 && curDeadlineUTC.Before(durableSettledDeadline) {
			effectiveDeadline = curDeadlineUTC
		} else {
			effectiveDeadline = durableSettledDeadline
			if durableSettledDeadline.After(curDeadlineUTC) {
				target := durableSettledDeadline
				shouldExtendTo = &target
			}
		}
	} else {
		// Without baseBudget, preserve currentDeadline up to hardWallCeiling so
		// pre-existing approval overshoot past the immutable ceiling is clamped
		// even after pending decisions settle.
		effectiveDeadline = curDeadlineUTC
		if durableSettledDeadline.After(effectiveDeadline) {
			effectiveDeadline = durableSettledDeadline
		}
		if effectiveDeadline.After(hardWallCeiling) {
			effectiveDeadline = hardWallCeiling
		}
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
		// While an approval is pending and the persisted deadline has been
		// reached, advance persisted deadline_at to effectiveDeadline (with a
		// small anti-hot-loop floor, still capped at hardWallCeiling) so
		// ScheduleTaskExecutionReconcile does not spin on a stale past timestamp.
		// When the persisted deadline is still ahead of now, preserve an already
		// persisted bounded pending floor (within now + 15s and hardWallCeiling)
		// so back-to-back reconciles do not shrink and re-bump it.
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
		} else if curDeadlineUTC.After(effectiveDeadline) {
			maxPendingFloor := nowUTC.Add(pendingApprovalMinDeadlineAhead)
			if maxPendingFloor.After(hardWallCeiling) {
				maxPendingFloor = hardWallCeiling
			}
			if !curDeadlineUTC.After(maxPendingFloor) {
				effectiveDeadline = curDeadlineUTC
			} else if maxPendingFloor.After(effectiveDeadline) {
				effectiveDeadline = maxPendingFloor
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
SELECT id, kind, status, created_at, decided_at, finished_at, expires_at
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
			id, kind, status                 string
			createdAt                        pgtype.Timestamptz
			decidedAt, finishedAt, expiresAt pgtype.Timestamptz
		)
		if scanErr := rows.Scan(&id, &kind, &status, &createdAt, &decidedAt, &finishedAt, &expiresAt); scanErr != nil {
			return nil, scanErr
		}
		if !createdAt.Valid {
			continue
		}
		item := HumanApprovalDecisionWindow{
			ID:        id,
			Kind:      kind,
			Status:    status,
			CreatedAt: createdAt.Time.UTC(),
		}
		if decidedAt.Valid {
			ts := decidedAt.Time.UTC()
			item.DecidedAt = &ts
		}
		if finishedAt.Valid {
			ts := finishedAt.Time.UTC()
			item.FinishedAt = &ts
		}
		if expiresAt.Valid {
			ts := expiresAt.Time.UTC()
			item.ExpiresAt = &ts
		}
		if settledUTC, ok := decisionSettledAt(item); ok {
			ts := settledUTC
			item.SettledAt = &ts
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func listAttemptBudgetPauseDuration(
	ctx context.Context,
	db decisionWindowQuerier,
	tenantID, taskID string,
	generation int64,
	since, now time.Time,
) (time.Duration, bool, error) {
	rows, err := db.Query(ctx, `
SELECT reason_code, created_at
FROM task_execution_facts
WHERE tenant_id = $1::text
  AND task_id = $2::text
  AND generation = $3::bigint
  AND reason_code IN ('budget_exhausted', 'budget_resumed')
  AND created_at >= $4::timestamptz
ORDER BY execution_revision ASC`,
		tenantID, taskID, generation, since.UTC(),
	)
	if err != nil {
		return 0, false, err
	}
	defer rows.Close()
	nowUTC := now.UTC()
	var intervals []timeInterval
	var openStart time.Time
	hasFutureFact := false
	for rows.Next() {
		var (
			reason    pgtype.Text
			createdAt pgtype.Timestamptz
		)
		if scanErr := rows.Scan(&reason, &createdAt); scanErr != nil {
			return 0, false, scanErr
		}
		if !reason.Valid || !createdAt.Valid {
			continue
		}
		ts := createdAt.Time.UTC()
		if !nowUTC.IsZero() && ts.After(nowUTC) {
			hasFutureFact = true
		}
		// Include all committed budget_exhausted -> budget_resumed pairs even if
		// a backward database clock step momentarily places now before created_at:
		// ClearTaskBudgetPause already committed the matching deadline extension.
		switch reason.String {
		case "budget_exhausted":
			openStart = ts
		case "budget_resumed":
			if !openStart.IsZero() {
				if ts.After(openStart) {
					intervals = append(intervals, timeInterval{start: openStart, end: ts})
				}
				openStart = time.Time{}
			}
		}
	}
	if err := rows.Err(); err != nil {
		return 0, false, err
	}
	return mergeIntervalsDuration(intervals, 0), hasFutureFact, nil
}

// reconcileAttemptHumanApprovalDeadlineTx checks persisted human-approval
// decision rows and completed budget-park facts for the running Attempt before
// declaring attempt_timeout. When a pending approval pauses the deadline or a
// crash-dropped post-commit hook left settled/expired approval credit
// unapplied, it durably updates task_attempts.deadline_at (strictly capped at
// baseDeadline + 24h) inside tx, and clamps pre-existing approval overshoot.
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
	nowUTC := now.UTC()
	curDeadlineUTC := current.DeadlineAt.Time.UTC()
	if !current.CreatedAt.Valid || current.CreatedAt.Time.IsZero() {
		return !nowUTC.Before(curDeadlineUTC), nil
	}
	attemptStartUTC := current.CreatedAt.Time.UTC()
	baseBudget := attemptBaseBudgetFromSpec(snapshot.Spec)

	// Fast path: when deadline_at has not been extended past the unextended
	// bound (attemptStart + baseBudget for positive budgets, or attemptStart +
	// 24h for legacy zero-budget attempts), no approval overshoot or ceiling
	// expiry can exist before deadline_at.
	fastPathBound := attemptStartUTC.Add(MaxHumanApprovalDeadlineExtension)
	if baseBudget > 0 {
		fastPathBound = attemptStartUTC.Add(baseBudget)
	}
	if nowUTC.Before(curDeadlineUTC) && !curDeadlineUTC.After(fastPathBound) {
		return false, nil
	}

	parkedCredit, hasFutureBudgetFact, err := listAttemptBudgetPauseDuration(
		ctx, tx, snapshot.TenantID, snapshot.TaskID, current.Generation, attemptStartUTC, nowUTC,
	)
	if err != nil {
		return false, err
	}
	windows, err := listTaskApprovalDecisionWindows(ctx, tx, snapshot.TenantID, snapshot.TaskID, attemptStartUTC)
	if err != nil {
		return false, err
	}
	clockSkewDetected := hasFutureBudgetFact || hasFutureDecisionTimestamp(windows, attemptStartUTC, nowUTC)
	eval := EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
		attemptStartUTC,
		curDeadlineUTC,
		baseBudget,
		parkedCredit,
		windows,
		nowUTC,
	)
	if !eval.TimedOut && eval.ShouldExtendDeadlineTo != nil && eval.ShouldExtendDeadlineTo.After(curDeadlineUTC) {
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
	} else if !eval.TimedOut && !clockSkewDetected && !eval.EffectiveDeadline.IsZero() && eval.EffectiveDeadline.Before(curDeadlineUTC) {
		// Compare-and-set on the observed deadline_at so a reconcile clamp never
		// overwrites a concurrent post-commit GREATEST extension written on the pool.
		if _, execErr := tx.Exec(ctx, `
UPDATE task_attempts
SET deadline_at = LEAST(deadline_at, $1::timestamptz),
    updated_at = clock_timestamp()
WHERE id = $2::text
  AND task_id = $3::text
  AND tenant_id = $4::text
  AND generation = $5::bigint
  AND status = 'running'
  AND deadline_at = $6::timestamptz`,
			eval.EffectiveDeadline.UTC(),
			current.ID,
			current.TaskID,
			current.TenantID,
			current.Generation,
			curDeadlineUTC,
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
SELECT created_at,
       CASE WHEN kind = 'connection_auth'
         THEN COALESCE(finished_at, CASE WHEN status = 'authorizing' THEN expires_at ELSE decided_at END, clock_timestamp())
         ELSE COALESCE(decided_at, finished_at, clock_timestamp())
       END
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

	nowUTC := dbNow.Time.UTC()
	if nowUTC.IsZero() {
		nowUTC = time.Now().UTC()
	}
	parkedCredit, _, err := listAttemptBudgetPauseDuration(
		ctx, s.pool, tenantID, taskID, generation, attemptCreatedAt.Time.UTC(), nowUTC,
	)
	if err != nil {
		return 0, err
	}
	windows, err := listTaskApprovalDecisionWindows(ctx, s.pool, tenantID, taskID, attemptCreatedAt.Time)
	if err != nil {
		return 0, err
	}
	baseBudget := attemptBaseBudgetFromSpec(specRaw)
	eval := EvaluateHumanApprovalAttemptDeadlineWithBudgetPause(
		attemptCreatedAt.Time,
		currentDeadline.Time,
		baseBudget,
		parkedCredit,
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
