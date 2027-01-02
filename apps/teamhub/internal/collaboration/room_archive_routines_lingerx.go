package collaboration

import (
	"context"
	"errors"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrInvalidPauseRoutineIDs reports malformed, over-cap, conflicting, or out-of-room routine IDs.
var ErrInvalidPauseRoutineIDs = errors.New("pause_routine_ids contains invalid or out-of-room routine IDs")

// ErrPauseRoutinesOnArchive rejects restore-only routine pause options while archiving.
var ErrPauseRoutinesOnArchive = errors.New("pause_routine_ids is only valid when restoring an archived Room")

// MaxPauseRoutineIDs caps how many Routine IDs a single restore call may pause.
const MaxPauseRoutineIDs = 200

// SetRoomArchiveOptions configures archiving or restoring a Room.
type SetRoomArchiveOptions struct {
	Archived             bool
	KeepChildSideChats   bool
	ExpectedStateVersion string
	PauseRoutineIDs      []string
	KeepRoutinesPaused   bool
}

// NormalizePauseRoutineIDs validates and deduplicates Routine IDs for restore.
func NormalizePauseRoutineIDs(ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if len(ids) > MaxPauseRoutineIDs {
		return nil, ErrInvalidPauseRoutineIDs
	}
	out := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if !isValidRoutineSelectionID(id) {
			return nil, ErrInvalidPauseRoutineIDs
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out, nil
}

func validateArchiveOptions(opts SetRoomArchiveOptions) (SetRoomArchiveOptions, error) {
	if opts.Archived && (len(opts.PauseRoutineIDs) > 0 || opts.KeepRoutinesPaused) {
		return opts, ErrPauseRoutinesOnArchive
	}
	if opts.KeepRoutinesPaused && len(opts.PauseRoutineIDs) > 0 {
		return opts, ErrInvalidPauseRoutineIDs
	}
	pauseIDs, err := NormalizePauseRoutineIDs(opts.PauseRoutineIDs)
	if err != nil {
		return opts, err
	}
	opts.PauseRoutineIDs = pauseIDs
	return opts, nil
}

func isValidRoutineSelectionID(id string) bool {
	if len(id) == 0 || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func verifyRoomPauseRoutineIDsTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, roomID string,
	pauseIDs []string,
) error {
	if len(pauseIDs) == 0 {
		return nil
	}
	matched, err := queries.ListRoomReminderIDsBySelection(ctx, store.ListRoomReminderIDsBySelectionParams{
		TenantID: tenantID,
		RoomID:   roomID,
		Ids:      pauseIDs,
	})
	if err != nil {
		return err
	}
	if len(matched) != len(pauseIDs) {
		return ErrInvalidPauseRoutineIDs
	}
	return nil
}

func pauseSelectedRoutinesForRestoreTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, roomID string,
	pauseIDs []string,
	keepAllPaused bool,
	now time.Time,
) error {
	targetIDs := pauseIDs
	if keepAllPaused {
		rows, err := queries.ListEnabledRoomRemindersForRestore(ctx, store.ListEnabledRoomRemindersForRestoreParams{
			RoomID:   roomID,
			TenantID: tenantID,
		})
		if err != nil {
			return err
		}
		targetIDs = make([]string, 0, len(rows))
		for _, row := range rows {
			// Let expired one-shot routines close with skipped_closed in AdvancePastDueForRestoredRoomTx.
			if (row.CadenceKind.String == "once" || row.CadenceKind.String == "once_wait") &&
				row.NextRunAt.Valid && !row.NextRunAt.Time.After(now) {
				continue
			}
			targetIDs = append(targetIDs, row.ID)
		}
	}
	if len(targetIDs) == 0 {
		return nil
	}
	if _, err := queries.PauseRoomRemindersForRestore(ctx, store.PauseRoomRemindersForRestoreParams{
		TenantID: tenantID,
		RoomID:   roomID,
		Ids:      targetIDs,
	}); err != nil {
		return err
	}
	return queries.PauseRoomRoutineListenersForRestore(ctx, store.PauseRoomRoutineListenersForRestoreParams{
		TenantID:   tenantID,
		RoomID:     roomID,
		RoutineIds: targetIDs,
	})
}
