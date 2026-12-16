package reminder

import (
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// FromRecord projects a stored RoomReminder row into the domain Reminder value.
func FromRecord(record store.RoomReminder) Reminder {
	return reminderFromRecord(record)
}

func resolveQuietContractFlags(quiet, failLoud *bool) (bool, bool) {
	q := quiet == nil || *quiet
	f := failLoud == nil || *failLoud
	return q, f
}

func reminderFromRecord(record store.RoomReminder) Reminder {
	runsInMode := record.RunsInMode
	if runsInMode == "" {
		runsInMode = RunsInRoom
	}
	resultsToMode := record.ResultsToMode
	if resultsToMode == "" {
		resultsToMode = ResultsToRoom
	}
	value := Reminder{
		ID: record.ID, TenantID: record.TenantID, RoomID: record.RoomID, CreatedByActorID: record.CreatedByActorID,
		EventOwnerActorID:        record.EventOwnerActorID.String,
		Name:                     record.Name,
		Instruction:              record.Instruction,
		Cadence:                  cadenceFromRecord(record),
		Enabled:                  record.Enabled,
		RunsInMode:               runsInMode,
		ResultsToMode:            resultsToMode,
		ResultsToOwnerActorID:    record.ResultsToOwnerActorID.String,
		ResultsToBindingSnapshot: append([]byte(nil), record.ResultsToBindingSnapshot...),
		QuietWhenUnchanged:       record.QuietWhenUnchanged,
		FailLoudOnMissingSource:  record.FailLoudOnMissingSource,
		LastFireDetail:           record.LastFireDetail,
		Revision:                 record.Revision, CreatedAt: record.CreatedAt.Time, UpdatedAt: record.UpdatedAt.Time,
	}
	if record.ResultsToTarget.Valid {
		target := record.ResultsToTarget.String
		value.ResultsToTarget = &target
	}
	if record.MentionActorID.Valid {
		mention := record.MentionActorID.String
		value.MentionActorID = &mention
	}
	if record.ModelOverride.Valid {
		model := record.ModelOverride.String
		value.ModelOverride = &model
	}
	if record.ReasoningEffortOverride.Valid {
		effort := record.ReasoningEffortOverride.String
		value.ReasoningEffortOverride = &effort
	}
	if record.PrecheckCommand.Valid {
		cmd := record.PrecheckCommand.String
		value.PrecheckCommand = &cmd
	}
	if record.WorkItemID.Valid {
		wi := record.WorkItemID.String
		value.WorkItemID = &wi
	}
	if record.MissedRunGraceMinutes.Valid {
		grace := int(record.MissedRunGraceMinutes.Int32)
		value.MissedRunGraceMinutes = &grace
	}
	if record.LastFireStatus.Valid {
		status := record.LastFireStatus.String
		value.LastFireStatus = &status
	}
	if record.LastFireAt.Valid {
		firedAt := record.LastFireAt.Time.UTC()
		value.LastFireAt = &firedAt
	}
	if record.LastQuietRunAt.Valid {
		quietAt := record.LastQuietRunAt.Time.UTC()
		value.LastQuietRunAt = &quietAt
	}
	if record.EventUpgradeDismissedAt.Valid {
		dismissedAt := record.EventUpgradeDismissedAt.Time.UTC()
		value.EventUpgradeDismissedAt = &dismissedAt
	}
	if len(record.EventUpgradeRollbackCadence) > 0 {
		var rollback eventupgrade.RollbackRecord
		if json.Unmarshal(record.EventUpgradeRollbackCadence, &rollback) == nil && rollback.PreviousCadence.Kind != "" {
			prev := cadenceFromSnapshot(rollback.PreviousCadence)
			value.EventUpgradeRollbackAvailable = true
			value.EventUpgradePreviousCadence = &prev
		}
	}
	if record.NextRunAt.Valid {
		next := record.NextRunAt.Time.UTC()
		value.NextRunAt = &next
	}
	if len(record.Trigger) > 0 {
		value.Listener = listenerOf(record.Trigger)
	}
	if record.TrackingItemID.Valid {
		tracking := record.TrackingItemID.String
		value.TrackingItemID = &tracking
	}
	if state, ok := ParseWatchPRState(record.Instruction); ok {
		stateCopy := state
		if record.WorkItemID.Valid {
			stateCopy.WorkItemID = record.WorkItemID.String
		} else {
			stateCopy.WorkItemID = ""
		}
		value.WatchPR = &stateCopy
	}
	return value
}

func cadenceFromRecord(record store.RoomReminder) Cadence {
	cadence := Cadence{
		Kind:           record.CadenceKind.String,
		Timezone:       record.Timezone,
		Weekdays:       record.Weekdays,
		WaitEventKinds: record.WaitEventKinds,
	}
	if record.Hour.Valid {
		hour := int(record.Hour.Int32)
		cadence.Hour = &hour
	}
	if record.Minute.Valid {
		minute := int(record.Minute.Int32)
		cadence.Minute = &minute
	}
	if record.IntervalMinutes.Valid {
		minutes := int(record.IntervalMinutes.Int32)
		cadence.IntervalMinutes = &minutes
	}
	if record.RunAt.Valid {
		runAt := record.RunAt.Time.UTC()
		cadence.RunAt = &runAt
	}
	if record.CronExpression.Valid {
		cadence.CronExpression = record.CronExpression.String
	}
	if record.Rrule.Valid {
		cadence.RRule = record.Rrule.String
	}
	if record.RruleDtstart.Valid {
		dtstart := record.RruleDtstart.Time.UTC()
		cadence.RRuleDTStart = &dtstart
	}
	cadence.RRuleFireCount = int(record.RruleFireCount)
	if record.WaitEventSource.Valid {
		cadence.WaitEventSource = record.WaitEventSource.String
	}
	if record.WaitEventKey.Valid {
		cadence.WaitEventKey = record.WaitEventKey.String
	}
	if len(record.EventRules) > 0 {
		cadence.EventRules = unmarshalEventRules(record.EventRules)
	}
	return cadence
}

// routineRunFromRecord projects a stored RoutineRun row into the domain value.
func routineRunFromRecord(record store.RoutineRun) RoutineRun {
	run := RoutineRun{
		ID:                    record.ID,
		TenantID:              record.TenantID,
		RoomID:                record.RoomID,
		RoutineID:             record.RoutineID,
		TriggerKind:           record.TriggerKind,
		Status:                record.Status,
		StartedAt:             record.StartedAt.Time.UTC(),
		Summary:               record.Summary,
		ErrorMessage:          record.ErrorMessage,
		TriggerPayloadSummary: record.TriggerPayloadSummary,
		CreatedAt:             record.CreatedAt.Time.UTC(),
		UpdatedAt:             record.UpdatedAt.Time.UTC(),
	}
	if record.FinishedAt.Valid {
		finished := record.FinishedAt.Time.UTC()
		run.FinishedAt = &finished
	}
	if record.CancellationRequestedAt.Valid {
		requestedAt := record.CancellationRequestedAt.Time.UTC()
		run.CancellationRequestedAt = &requestedAt
	}
	if record.RunSessionID.Valid {
		sessionID := record.RunSessionID.String
		run.RunSessionID = &sessionID
	}
	if record.MessageID.Valid {
		msgID := record.MessageID.String
		run.MessageID = &msgID
	}
	run.FoldedEventCount = int(record.FoldedEventCount)
	if record.FoldKey.Valid {
		run.FoldKey = record.FoldKey.String
	}
	if record.ExternalDeliveryStatus.Valid {
		status := record.ExternalDeliveryStatus.String
		run.ExternalDeliveryStatus = &status
	}
	run.ExternalDeliveryDetail = record.ExternalDeliveryDetail
	return run
}

func optionalText(value *string) pgtype.Text {
	if value == nil || *value == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: *value, Valid: true}
}

func optionalInt4(value *int) pgtype.Int4 {
	if value == nil {
		return pgtype.Int4{}
	}
	return pgtype.Int4{Int32: int32(*value), Valid: true}
}

func optionalTimestamptz(value *time.Time) pgtype.Timestamptz {
	if value == nil {
		return pgtype.Timestamptz{}
	}
	return pgtype.Timestamptz{Time: value.UTC(), Valid: true}
}

func requiredTimestamptz(value time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: value.UTC(), Valid: true}
}

func routineTimezone(cadence Cadence) string {
	if cadence.Timezone == "" {
		return "UTC"
	}
	return cadence.Timezone
}

// listenerOf names the app of a listener Routine's trigger. Multi-spec
// listeners such as Outlook keep their connection provider on the first spec.
func listenerOf(trigger []byte) *Listener {
	var specs []ListenerSpec
	if json.Unmarshal(trigger, &specs) != nil || len(specs) == 0 {
		return nil
	}
	app := specs[0].Type
	if app == ListenerGCal {
		app = "google_calendar"
	}
	return &Listener{App: app}
}
