package reminder

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const archivedRoutineSkippedDetail = "Room was archived when due"

// AdvancePastDueForRestoredRoomTx prepares a Room's enabled Routines and
// listeners before the Room leaves the archived state. Past-due recurring
// Routines advance cleanly to their next future occurrence without replaying
// missed slots, expired one-shot and once_wait Routines close out without
// firing, and future Routines ensure their scheduled River job exists.
func AdvancePastDueForRestoredRoomTx(ctx context.Context, tx pgx.Tx, tenantID, roomID string, now time.Time) error {
	now = now.UTC()
	queries := store.New(tx)
	records, err := queries.ListEnabledRoomRemindersForRestore(ctx, store.ListEnabledRoomRemindersForRestoreParams{
		RoomID:   roomID,
		TenantID: tenantID,
	})
	if err != nil {
		return err
	}
	for _, record := range records {
		if !record.NextRunAt.Valid {
			continue
		}
		if record.NextRunAt.Time.After(now) {
			if err := enqueueFireTx(ctx, tx, record.ID, record.NextRunAt.Time); err != nil {
				return err
			}
			continue
		}
		if err := advancePastDueReminderInTx(ctx, tx, queries, record, now, archivedRoutineSkippedDetail); err != nil {
			return err
		}
	}
	return queries.ResumeArchivedRoomRoutineListeners(ctx, store.ResumeArchivedRoomRoutineListenersParams{
		RoomID:   roomID,
		TenantID: tenantID,
	})
}

func advancePastDueReminderInTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	record store.RoomReminder,
	now time.Time,
	skippedDetail string,
) error {
	if record.CadenceKind.String == "once" || record.CadenceKind.String == "once_wait" {
		if _, err := queries.FinishRoomReminderSchedule(ctx, store.FinishRoomReminderScheduleParams{
			ID:                record.ID,
			ExpectedNextRunAt: record.NextRunAt,
		}); err != nil {
			return err
		}
		return queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID:             record.ID,
			LastFireStatus: "skipped_closed",
			LastFireAt:     requiredTimestamptz(now),
			LastFireDetail: skippedDetail,
		})
	}
	if record.CadenceKind.String == "rrule" {
		_, err := advanceRRuleScheduleTx(ctx, tx, queries, record, record.NextRunAt.Time, now, skippedDetail)
		return err
	}
	next, err := nextOccurrenceAt(cadenceFromRecord(record), record.NextRunAt.Time, now)
	if err != nil {
		return err
	}
	if _, err := queries.AdvanceRoomReminderSchedule(ctx, store.AdvanceRoomReminderScheduleParams{
		NextRunAt:         requiredTimestamptz(next),
		ID:                record.ID,
		ExpectedNextRunAt: record.NextRunAt,
	}); err != nil {
		return err
	}
	return enqueueFireTx(ctx, tx, record.ID, next)
}
