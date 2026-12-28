package collaboration

import (
	"encoding/json"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// LingerX: Server-side tool activity aggregation for the Agent Activity
// Loading Ring. Classification delegates to agentruntimestate so both
// delegated-task redaction and room-activity polling share one authoritative
// bounded classifier ("shell" | "python").

type rankedOpenActivity struct {
	createdAtValid bool
	createdAt      time.Time
	runID          string
	ordinal        int64
	kind           httpapi.RoomRunningActivityKind
}

func isNewerOpenActivity(candidate, existing rankedOpenActivity) bool {
	if candidate.createdAtValid != existing.createdAtValid {
		return candidate.createdAtValid
	}
	if candidate.createdAtValid && !candidate.createdAt.Equal(existing.createdAt) {
		return candidate.createdAt.After(existing.createdAt)
	}
	if candidate.runID != existing.runID {
		return candidate.runID > existing.runID
	}
	return candidate.ordinal > existing.ordinal
}

// DeriveRunningRoomActivities classifies open tool activities for running Rooms
// into a strict bounded map of authorized Room ID -> ("shell" | "python").
// Only Room IDs present in workingRoomIDs are ever emitted. Concurrent open
// activities across different runs in the same Room are ranked by
// started.created_at (newest wins) with deterministic (run_id, event_ordinal)
// tie-breakers. Returns nil when no Room has an active shell or python tool.
func DeriveRunningRoomActivities(
	rows []store.ListRunningRoomOpenActivitiesForTenantAccountRow,
	workingRoomIDs []string,
) map[string]httpapi.RoomRunningActivityKind {
	if len(rows) == 0 || len(workingRoomIDs) == 0 {
		return nil
	}
	allowed := make(map[string]struct{}, len(workingRoomIDs))
	for _, roomID := range workingRoomIDs {
		if roomID != "" {
			allowed[roomID] = struct{}{}
		}
	}
	best := make(map[string]rankedOpenActivity)
	for _, row := range rows {
		if _, ok := allowed[row.RoomID]; !ok {
			continue
		}
		kind := ClassifyPresentationEventActivityKind(row.Payload)
		if kind == "" || !kind.Valid() {
			continue
		}
		candidate := rankedOpenActivity{
			createdAtValid: row.CreatedAt.Valid,
			createdAt:      row.CreatedAt.Time,
			runID:          row.RunID,
			ordinal:        row.EventOrdinal,
			kind:           kind,
		}
		if prev, exists := best[row.RoomID]; !exists || isNewerOpenActivity(candidate, prev) {
			best[row.RoomID] = candidate
		}
	}
	if len(best) == 0 {
		return nil
	}
	result := make(map[string]httpapi.RoomRunningActivityKind, len(best))
	for roomID, entry := range best {
		result[roomID] = entry.kind
	}
	return result
}

// ClassifyPresentationEventActivityKind classifies one persisted
// activity.started JSON payload into "python", "shell", or "" (generic
// thinking / non-shell tool).
func ClassifyPresentationEventActivityKind(payload json.RawMessage) httpapi.RoomRunningActivityKind {
	return agentruntimestate.ClassifyPresentationEventActivityKind(payload)
}

// ClassifyToolActivityKind classifies a tool invocation given its tool name,
// optional presentation activity kind, and optional command string into
// "python", "shell", or "" (other/thinking).
func ClassifyToolActivityKind(toolName, activityKind, command string) httpapi.RoomRunningActivityKind {
	return agentruntimestate.ClassifyToolActivityKind(toolName, activityKind, command)
}

// ClassifyToolActivityArgv classifies a tool invocation whose command is an
// argv slice, preserving literal argument boundaries.
func ClassifyToolActivityArgv(toolName, activityKind string, argv []string) httpapi.RoomRunningActivityKind {
	return agentruntimestate.ClassifyToolActivityArgv(toolName, activityKind, argv)
}

// ClassifyCommandString analyzes a shell command string and returns
// RoomRunningActivityKindPython if any command segment executes Python or a
// .py script in command position, and RoomRunningActivityKindShell otherwise.
func ClassifyCommandString(command string) httpapi.RoomRunningActivityKind {
	return agentruntimestate.ClassifyCommandString(command)
}

// ClassifyCommandArgv analyzes an already-split argv array without joining and
// re-splitting on shell separators.
func ClassifyCommandArgv(argv []string) httpapi.RoomRunningActivityKind {
	return agentruntimestate.ClassifyCommandArgv(argv)
}
