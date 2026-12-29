package reminder

import (
	"context"
	"encoding/json"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// A tracking purpose can opt in with a structured read-only condition, e.g.
// {"stop_when":"precheck_passed","source_ref":"reports/release.json"}.
// Plain purposes remain descriptive. Only the precheck's structured success
// flag can match, never its output or the text of an Agent response.
type trackingGoal struct {
	StopWhen  string `json:"stop_when"`
	SourceRef string `json:"source_ref"`
}

func parseTrackingGoal(purpose string) (trackingGoal, bool) {
	var goal trackingGoal
	if json.Unmarshal([]byte(purpose), &goal) != nil || goal.StopWhen != "precheck_passed" {
		return trackingGoal{}, false
	}
	goal.SourceRef = strings.TrimSpace(goal.SourceRef)
	return goal, true
}

func validateTrackingGoal(purpose string, command *string, cadence, resultsTo string) error {
	goal, ok := parseTrackingGoal(purpose)
	if !ok {
		return nil
	}
	if command == nil || strings.TrimSpace(*command) == "" || cadence == "once" || cadence == "once_wait" || cadence == "event_listener" || IsExternalResultsToMode(resultsTo) {
		return ErrInvalid
	}
	// Bound the encoded form too. JSON escaping can expand a short reference
	// beyond the 500-rune limit shared by fire details and Run summaries.
	encoded, err := json.Marshal(goal.SourceRef)
	if err != nil || utf8.RuneCount(encoded) > maxRunSummaryRunes-140 {
		return ErrInvalid
	}
	if goal.SourceRef == "" || hasInvalidRoutineText(goal.SourceRef) || utf8.RuneCountInString(goal.SourceRef) > 180 ||
		strings.ContainsAny(goal.SourceRef, "\r\n?#@") || SanitizeRunText(goal.SourceRef, 180) != goal.SourceRef {
		return ErrInvalid
	}
	return nil
}

type trackingReceipt struct {
	GoalMet   bool      `json:"goal_met"`
	SourceRef string    `json:"source_ref"`
	MatchedAt time.Time `json:"matched_at"`
	Summary   string    `json:"summary"`
}

// Use the locked occurrence as the compare-and-set guard. A disabled Routine
// has no next_run_at, so old River jobs cannot schedule a follow-up.
func pauseScheduledTx(ctx context.Context, q *store.Queries, r store.RoomReminder, now time.Time, status, detail string) error {
	if _, err := q.FinishRoomReminderSchedule(ctx, store.FinishRoomReminderScheduleParams{
		ID: r.ID, ExpectedNextRunAt: r.NextRunAt,
	}); err != nil {
		return err
	}
	return q.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
		ID: r.ID, LastFireStatus: status, LastFireAt: requiredTimestamptz(now), LastFireDetail: detail,
	})
}

func completeTrackingGoalTx(ctx context.Context, q *store.Queries, r store.RoomReminder, goal trackingGoal, now time.Time) error {
	evidence, err := json.Marshal(trackingReceipt{GoalMet: true, SourceRef: goal.SourceRef, MatchedAt: now.UTC(), Summary: "Read-only precheck matched"})
	if err != nil {
		return err
	}
	detail := SanitizeTriggerPayloadSummary(string(evidence))
	if !json.Valid([]byte(detail)) {
		return ErrInvalid
	}
	if err := pauseScheduledTx(ctx, q, r, now, "fired", detail); err != nil {
		return err
	}
	_, err = recordRoutineRunTx(ctx, q, routineRunInsert{
		Record: r, TriggerKind: scheduledTriggerKind(r), Status: RunStatusSucceeded,
		StartedAt: now, FinishedAt: &now, Summary: detail,
	})
	return err
}
