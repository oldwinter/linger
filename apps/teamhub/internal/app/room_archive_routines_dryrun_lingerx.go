package app

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const maxDryRunRoutineSummaryItems = 10

type roomRoutinesSummaryReader interface {
	List(ctx context.Context, authority reminder.Authority, cursor string, limit int32) (reminder.Page, error)
}

func (a *App) roomRoutinesDryRunReader() roomRoutinesSummaryReader {
	if reader, ok := a.agentRoomLifecycle.(roomRoutinesSummaryReader); ok && reader != nil {
		return reader
	}
	if a.reminders != nil {
		return a.reminders
	}
	return nil
}

func (a *App) listRoomRoutinesForDryRun(ctx context.Context, tenantID, roomID string) ([]reminder.Reminder, error) {
	reader := a.roomRoutinesDryRunReader()
	if reader == nil {
		return nil, nil
	}
	page, err := reader.List(ctx, reminder.Authority{
		TenantID: tenantID,
		RoomID:   roomID,
	}, "", 100)
	if err != nil {
		return nil, err
	}
	return page.Items, nil
}

func isOneTimeReminder(r reminder.Reminder) bool {
	return r.Cadence.Kind == "once" || r.Cadence.Kind == "once_wait"
}

func isExpiredOneTimeReminder(r reminder.Reminder, now time.Time) bool {
	if !isOneTimeReminder(r) {
		return false
	}
	if r.NextRunAt != nil {
		return !r.NextRunAt.After(now)
	}
	if r.Cadence.RunAt != nil {
		return !r.Cadence.RunAt.After(now)
	}
	return !r.Enabled
}

func appendRoomRoutineDryRunChanges(
	changes []teamhubagentapi.AgentDryRunDiffChange,
	routines []reminder.Reminder,
	actionKind string,
	pauseIDs []string,
	keepPaused bool,
	now time.Time,
) []teamhubagentapi.AgentDryRunDiffChange {
	if len(routines) == 0 {
		return changes
	}
	pauseSet := make(map[string]struct{}, len(pauseIDs))
	for _, id := range pauseIDs {
		pauseSet[id] = struct{}{}
	}
	var activeCount, pausedCount, oneTimeCount, afterActive, afterPaused int
	for _, r := range routines {
		if isOneTimeReminder(r) {
			oneTimeCount++
		}
		if r.Enabled {
			activeCount++
		} else {
			pausedCount++
		}
		switch actionKind {
		case "delete":
			// All routines stop permanently on Room delete.
		case "archive":
			afterPaused++
		case "unarchive":
			if !r.Enabled {
				afterPaused++
			} else if isExpiredOneTimeReminder(r, now) {
				afterPaused++
			} else if keepPaused {
				afterPaused++
			} else if _, selected := pauseSet[r.ID]; selected {
				afterPaused++
			} else {
				afterActive++
			}
		}
	}
	changes = append(changes,
		dryRunDiffChange("active_routine_count", strconv.Itoa(activeCount), strconv.Itoa(afterActive)),
		dryRunDiffChange("paused_routine_count", strconv.Itoa(pausedCount), strconv.Itoa(afterPaused)),
		dryRunDiffChange("one_time_routine_count", strconv.Itoa(oneTimeCount), strconv.Itoa(oneTimeCount)),
	)
	limit := min(len(routines), maxDryRunRoutineSummaryItems)
	for i := 0; i < limit; i++ {
		r := routines[i]
		name := strings.TrimSpace(r.Name)
		if name == "" {
			name = r.ID
		}
		statusBefore := "paused"
		if r.Enabled {
			statusBefore = "active"
		}
		statusAfter := "unchanged"
		switch actionKind {
		case "delete":
			statusAfter = "permanently_stopped"
		case "archive":
			if r.Enabled {
				statusAfter = "paused_while_archived"
			} else {
				statusAfter = "remains_paused"
			}
		case "unarchive":
			if !r.Enabled {
				statusAfter = "remains_paused"
			} else if isExpiredOneTimeReminder(r, now) {
				statusAfter = "expired_skipped"
			} else if keepPaused {
				statusAfter = "kept_paused"
			} else if _, selected := pauseSet[r.ID]; selected {
				statusAfter = "kept_paused"
			} else {
				statusAfter = "resumed"
			}
		}
		changes = append(changes, dryRunDiffChange(
			fmt.Sprintf("associated_routine_%d", i+1),
			fmt.Sprintf("%s (%s, %s)", name, r.ID, statusBefore),
			statusAfter,
		))
	}
	return changes
}
