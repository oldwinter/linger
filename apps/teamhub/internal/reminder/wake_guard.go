package reminder

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type wakeLocks struct {
	items    store.LockDeliveryTrackingItemsParams
	routines []string
}

func dueWakeRoutines(pending []store.ProactivePendingWake, now time.Time) []string {
	var ids []string
	for _, item := range pending {
		if item.FiredRoutineID.Valid && isWakeDue(item, now) {
			ids = append(ids, item.FiredRoutineID.String)
		}
	}
	slices.Sort(ids)
	return slices.Compact(ids)
}

// Acquire Routine rows before the queue lock, in the same order as deletion
// and cancellation. The caller revalidates the set under the queue lock.
func lockWakeRoutines(ctx context.Context, q *store.Queries, roomID string, ids []string) (map[string]store.RoomReminder, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if err := lockExecutionRoom(ctx, q, roomID); err != nil {
		return nil, err
	}
	tenant, err := q.GetRoomTenantID(ctx, roomID)
	if err != nil {
		return nil, err
	}
	records := make(map[string]store.RoomReminder, len(ids))
	for _, id := range ids {
		r, err := q.LockRoomReminder(ctx, store.LockRoomReminderParams{ID: id, TenantID: tenant, RoomID: roomID})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		records[id] = r
	}
	return records, nil
}

func suspendedForAccess(r store.RoomReminder) bool {
	return !r.Enabled && r.LastFireStatus.String == RunStatusSkippedInactive &&
		(r.LastFireDetail == roomReadOnly || r.LastFireDetail == permissionRevoked)
}

func admitRoutineWake(ctx context.Context, q *store.Queries, r store.RoomReminder, w store.ProactivePendingWake, blocked map[string]string) (bool, error) {
	if suspendedForAccess(r) {
		blocked[r.ID] = r.LastFireDetail
	}
	if blocked[r.ID] != "" {
		return false, nil
	}
	auth := r
	if w.RoutineRunID.Valid {
		run, err := q.GetRoutineRun(ctx, store.GetRoutineRunParams{ID: w.RoutineRunID.String, RoutineID: r.ID, RoomID: r.RoomID, TenantID: r.TenantID})
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && run.Status != RunStatusRunning) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		// Check the route pinned when this run was queued, even after edits.
		if IsExternalResultsToMode(run.ResultsToMode.String) {
			auth.ResultsToMode = run.ResultsToMode.String
			auth.ResultsToTarget = run.ResultsToTarget
			auth.ResultsToOwnerActorID = run.ResultsToOwnerActorID
			auth.ResultsToBindingSnapshot = run.ResultsToBindingSnapshot
		}
	}
	reason, err := executionBlock(ctx, q, auth, w.AuthorActorID, w.AgentActorID)
	if err != nil {
		return false, err
	}
	if reason == "" {
		ok, err := CheckPendingWakeAuthorized(ctx, q, w)
		if err != nil || ok {
			return ok, err
		}
		reason = permissionRevoked
	}
	blocked[r.ID] = reason
	return false, nil
}

// Retire the old delivery envelopes before a manual action can overwrite
// the suspension reason. The caller holds the Routine lock throughout.
func retireUndispatchedTx(ctx context.Context, q *store.Queries, r store.RoomReminder, now time.Time) error {
	if err := cancelRoutineWakesTx(ctx, q, []string{r.ID}); err != nil {
		return err
	}
	reason := "superseded by manual resume"
	if suspendedForAccess(r) {
		reason = r.LastFireDetail
	}
	return skipUndispatchedTx(ctx, q, r, reason, now)
}

func skipUndispatchedTx(ctx context.Context, q *store.Queries, r store.RoomReminder, reason string, now time.Time) error {
	return q.SkipUndispatchedRoutineRuns(ctx, store.SkipUndispatchedRoutineRunsParams{
		TenantID: r.TenantID, RoomID: r.RoomID, RoutineID: r.ID, Summary: reason, FinishedAt: requiredTimestamptz(now),
	})
}

// The live queue may already exclude some or all sibling Runs.
func suspendWakesTx(ctx context.Context, q *store.Queries, r store.RoomReminder, reason string, now time.Time) error {
	if err := skipUndispatchedTx(ctx, q, r, reason, now); err != nil {
		return err
	}
	if suspendedForAccess(r) {
		return nil
	}
	if r.Enabled && r.NextRunAt.Valid {
		return pauseScheduledTx(ctx, q, r, now, RunStatusSkippedInactive, reason)
	}
	if r.Enabled {
		// Listener Routines have no scheduled occurrence to finish.
		value := reminderFromRecord(r)
		value.Enabled = false
		params := reminderUpdateParams(r, value, r.EventOwnerActorID.String, nil, false)
		params.CadenceKind = r.CadenceKind
		params.EventRules = r.EventRules
		if _, err := q.UpdateRoomReminder(ctx, params); err != nil {
			return err
		}
	}
	return q.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
		ID: r.ID, LastFireStatus: RunStatusSkippedInactive, LastFireAt: requiredTimestamptz(now), LastFireDetail: reason,
	})
}

// A Room archive can remove the transport envelope before its job runs.
// Require a matching, still-undispatched Run before settling its siblings.
func suspendUnavailableWake(ctx context.Context, pool *pgxpool.Pool, args deliverArgs, now time.Time) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	run, err := q.GetRoutineRunByID(ctx, store.GetRoutineRunByIDParams{ID: args.RoutineRunID, TenantID: args.TenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if run.Status != RunStatusRunning || run.MessageID.Valid {
		return nil
	}
	records, err := lockWakeRoutines(ctx, q, run.RoomID, []string{run.RoutineID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	r, ok := records[run.RoutineID]
	if !ok || r.TenantID != run.TenantID {
		return nil
	}
	if err := q.LockRoomPendingWakes(ctx, r.RoomID); err != nil {
		return err
	}
	current, err := q.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{ID: run.ID, RoutineID: r.ID, RoomID: r.RoomID, TenantID: r.TenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if current.Status != RunStatusRunning || current.MessageID.Valid {
		return nil
	}
	var actors []string
	wake, err := q.GetUndeliveredWakeForRoutineRun(ctx, store.GetUndeliveredWakeForRoutineRunParams{
		TenantID: r.TenantID, RoomID: r.RoomID, RoutineID: r.ID, RoutineRunID: run.ID,
	})
	if err == nil {
		if wake.ID != args.WakeID {
			return nil
		}
		actors = []string{wake.AuthorActorID, wake.AgentActorID}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	reason := r.LastFireDetail
	if !suspendedForAccess(r) {
		reason, err = executionBlock(ctx, q, r, actors...)
		if err != nil || reason == "" {
			return err
		}
	}
	if err := suspendWakesTx(ctx, q, r, reason, now); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
