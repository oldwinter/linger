package reminder

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const archivedAgentRoutineSkippedDetail = "Agent was archived when due"

// PauseTemplateRoutinesInTx stops copies as soon as Agent deletion is reserved,
// including copies authored by a Human and copies with no mention.
// Update paused copies too: their revision fences concurrent enable requests
// that read the registration's old active state before deletion commits.
func PauseTemplateRoutinesInTx(ctx context.Context, queries *store.Queries, agentID, humanID string) error {
	records, err := queries.PauseAgentTemplateOriginRoutines(ctx, optionalText(&agentID))
	if err != nil {
		return err
	}
	for _, record := range records {
		authority := Authority{TenantID: record.TenantID, RoomID: record.RoomID, ActorID: humanID}
		if _, err := appendChanged(ctx, queries, authority, record.ID, "updated", record.Revision); err != nil {
			return err
		}
	}
	return nil
}

// PauseAgentDirectAndTemplateRoutinesInTx pauses enabled Direct Room and
// template-origin Routines owned by an Agent when it is archived, leaving
// shared-room Routines of other members untouched.
func PauseAgentDirectAndTemplateRoutinesInTx(ctx context.Context, queries *store.Queries, tenantID, agentID, humanID string) ([]string, error) {
	records, err := queries.PauseAgentDirectAndTemplateRoutines(ctx, store.PauseAgentDirectAndTemplateRoutinesParams{
		TenantID: tenantID, AgentActorID: agentID,
	})
	if err != nil {
		return nil, err
	}
	pausedIDs := make([]string, 0, len(records))
	for _, record := range records {
		pausedIDs = append(pausedIDs, record.ID)
		authority := Authority{TenantID: record.TenantID, RoomID: record.RoomID, ActorID: humanID}
		if _, err := appendChanged(ctx, queries, authority, record.ID, "updated", record.Revision); err != nil {
			return nil, err
		}
	}
	return pausedIDs, nil
}

// PauseAgentDirectRoomRoutinesInTx pauses enabled Direct Room Routines when a
// Helper switches away from ongoing_help and requests routine pause.
func PauseAgentDirectRoomRoutinesInTx(ctx context.Context, queries *store.Queries, tenantID, agentID, humanID string) ([]string, error) {
	records, err := queries.PauseAgentDirectRoomRoutines(ctx, store.PauseAgentDirectRoomRoutinesParams{
		TenantID: tenantID, AgentActorID: agentID,
	})
	if err != nil {
		return nil, err
	}
	pausedIDs := make([]string, 0, len(records))
	for _, record := range records {
		pausedIDs = append(pausedIDs, record.ID)
		authority := Authority{TenantID: record.TenantID, RoomID: record.RoomID, ActorID: humanID}
		if _, err := appendChanged(ctx, queries, authority, record.ID, "updated", record.Revision); err != nil {
			return nil, err
		}
	}
	return pausedIDs, nil
}

// AdvancePastDueForRestoredAgentTx advances any still-enabled Routines
// referencing a restored Agent past now without backfilling missed runs, while
// leaving paused Routines disabled.
func AdvancePastDueForRestoredAgentTx(ctx context.Context, tx pgx.Tx, queries *store.Queries, tenantID, agentID string, now time.Time) error {
	now = now.UTC()
	records, err := queries.ListEnabledRoutinesTargetingAgentForRestore(ctx, store.ListEnabledRoutinesTargetingAgentForRestoreParams{
		TenantID: tenantID, AgentActorID: agentID,
	})
	if err != nil {
		return err
	}
	for _, record := range records {
		if !record.NextRunAt.Valid || record.NextRunAt.Time.After(now) {
			continue
		}
		if err := advancePastDueReminderInTx(ctx, tx, queries, record, now, archivedAgentRoutineSkippedDetail); err != nil {
			return err
		}
	}
	return nil
}
