package reminder

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func lockMetaContextsAndActiveLocalRunTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	routineRunID, runSessionID, messageID pgtype.Text,
) ([]store.LockAgentExecutionContextsForUpdateRow, store.GetRoutineRunActiveLocalRunRow, bool, error) {
	contextKeys, err := queries.ListMetaContextKeysForRoutineCancel(ctx, store.ListMetaContextKeysForRoutineCancelParams{
		TenantID:     tenantID,
		RunSessionID: runSessionID,
		MessageID:    messageID,
		RoutineRunID: routineRunID,
	})
	if err != nil {
		return nil, store.GetRoutineRunActiveLocalRunRow{}, false, err
	}
	var lockedContexts []store.LockAgentExecutionContextsForUpdateRow
	if len(contextKeys) > 0 {
		lockedContexts, err = queries.LockAgentExecutionContextsForUpdate(ctx, contextKeys)
		if err != nil {
			return nil, store.GetRoutineRunActiveLocalRunRow{}, false, err
		}
	}
	localRun, found, localErr := getRoutineRunActiveLocalRunTx(ctx, queries, tenantID, routineRunID, runSessionID, messageID)
	if localErr != nil {
		return nil, store.GetRoutineRunActiveLocalRunRow{}, false, localErr
	}
	return lockedContexts, localRun, found, nil
}

func getRoutineRunActiveLocalRunTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	routineRunID, runSessionID, messageID pgtype.Text,
) (store.GetRoutineRunActiveLocalRunRow, bool, error) {
	localRun, err := queries.GetRoutineRunActiveLocalRun(ctx, store.GetRoutineRunActiveLocalRunParams{
		TenantID:     tenantID,
		RunSessionID: runSessionID,
		MessageID:    messageID,
		RoutineRunID: routineRunID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.GetRoutineRunActiveLocalRunRow{}, false, nil
	}
	if err != nil {
		return store.GetRoutineRunActiveLocalRunRow{}, false, err
	}
	return localRun, true, nil
}

func recordRoutineRunMessageTx(
	ctx context.Context,
	queries *store.Queries,
	routineRunID, tenantID, messageID string,
	foldKey pgtype.Text,
) error {
	return queries.InsertRoutineRunMessage(ctx, store.InsertRoutineRunMessageParams{
		RoutineRunID: routineRunID,
		TenantID:     tenantID,
		MessageID:    messageID,
		FoldKey:      foldKey,
	})
}

func lockRoutineLocalRunTx(
	ctx context.Context,
	queries *store.Queries,
	localRun store.GetRoutineRunActiveLocalRunRow,
) (store.LockRoutineLocalRunForUpdateRow, bool, error) {
	lockedLocal, err := queries.LockRoutineLocalRunForUpdate(ctx, store.LockRoutineLocalRunForUpdateParams{
		RunID:      localRun.RunID,
		ContextKey: localRun.ContextKey,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.LockRoutineLocalRunForUpdateRow{}, false, nil
	}
	if err != nil {
		return store.LockRoutineLocalRunForUpdateRow{}, false, err
	}
	return lockedLocal, true, nil
}

func lockRoutineRunRowTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	runID string,
) (store.RoutineRun, bool, error) {
	params := store.LockRoutineRunForUpdateParams{
		ID:        runID,
		RoutineID: record.ID,
		TenantID:  record.TenantID,
		RoomID:    record.RoomID,
	}
	lockedRun, err := queries.LockRoutineRunForUpdate(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		return store.RoutineRun{}, false, nil
	}
	if err != nil {
		return store.RoutineRun{}, false, err
	}
	return lockedRun, true, nil
}

func recordReminderFireOutcomeTx(
	ctx context.Context,
	queries *store.Queries,
	routineID, status string,
	at time.Time,
	detail string,
) error {
	params := store.RecordRoomReminderFireOutcomeParams{
		ID:             routineID,
		LastFireStatus: status,
		LastFireAt:     requiredTimestamptz(at),
		LastFireDetail: detail,
	}
	return queries.RecordRoomReminderFireOutcome(ctx, params)
}

func authorityForReminderRecord(record store.RoomReminder) Authority {
	return Authority{
		TenantID: record.TenantID,
		RoomID:   record.RoomID,
		ActorID:  record.CreatedByActorID,
	}
}
