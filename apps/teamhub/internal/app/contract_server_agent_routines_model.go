package app

import (
	"crypto/sha256"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func reminderSchedule(schedule teamhubagentapi.AgentRoutineScheduleInput) reminder.Schedule {
	parsed := reminder.Schedule{Kind: string(schedule.Kind)}
	if schedule.Time != nil {
		parsed.Time = *schedule.Time
	}
	if schedule.Timezone != nil {
		parsed.Timezone = *schedule.Timezone
	}
	if schedule.Weekdays != nil {
		parsed.Weekdays = make([]string, 0, len(*schedule.Weekdays))
		for _, day := range *schedule.Weekdays {
			parsed.Weekdays = append(parsed.Weekdays, string(day))
		}
	}
	if schedule.IntervalMinutes != nil {
		minutes := *schedule.IntervalMinutes
		parsed.IntervalMinutes = &minutes
	}
	if schedule.IntervalHours != nil {
		hours := *schedule.IntervalHours
		parsed.IntervalHours = &hours
	}
	parsed.RunAt = schedule.RunAt
	if schedule.CronExpression != nil {
		parsed.CronExpression = *schedule.CronExpression
	}
	if schedule.Rrule != nil {
		parsed.RRule = *schedule.Rrule
	}
	if schedule.WaitEventSource != nil {
		parsed.WaitEventSource = string(*schedule.WaitEventSource)
	}
	if schedule.WaitEventKey != nil {
		parsed.WaitEventKey = *schedule.WaitEventKey
	}
	if schedule.WaitEventKinds != nil {
		parsed.WaitEventKinds = append([]string(nil), (*schedule.WaitEventKinds)...)
	}
	if schedule.EventRules != nil {
		parsed.EventRules = agentEventRulesFromAPI(*schedule.EventRules)
	}
	return parsed
}

func agentEventRulesFromAPI(items []teamhubagentapi.RoutineEventRule) []reminder.EventRule {
	out := make([]reminder.EventRule, 0, len(items))
	for _, item := range items {
		rule := reminder.EventRule{
			Source: string(item.Source),
			Event:  item.Event,
		}
		if item.In != nil {
			rule.In = append([]string(nil), (*item.In)...)
		}
		if item.Subject != nil {
			rule.Subject = *item.Subject
		}
		if item.Contains != nil {
			rule.Contains = *item.Contains
		}
		if item.From != nil {
			rule.From = append([]string(nil), (*item.From)...)
		}
		if item.Except != nil {
			rule.Except = append([]string(nil), (*item.Except)...)
		}
		if item.Label != nil {
			rule.Label = *item.Label
		}
		if item.Project != nil {
			rule.Project = *item.Project
		}
		if item.On != nil {
			rule.On = string(*item.On)
		}
		if item.WebhookId != nil {
			rule.WebhookID = *item.WebhookId
		}
		out = append(out, rule)
	}
	return out
}

func agentEventRulesToAPI(items []reminder.EventRule, encodeWebhook func(realID string) string) []teamhubagentapi.RoutineEventRule {
	out := make([]teamhubagentapi.RoutineEventRule, 0, len(items))
	for _, item := range items {
		model := teamhubagentapi.RoutineEventRule{
			Source: teamhubagentapi.RoutineEventRuleSource(item.Source),
			Event:  item.Event,
		}
		if len(item.In) > 0 {
			in := redactEventRuleStringSlice(item.In, item.WebhookID)
			model.In = &in
		}
		if item.Subject != "" {
			s := reminder.RedactEventRuleText(item.Subject, item.WebhookID)
			model.Subject = &s
		}
		if item.Contains != "" {
			c := reminder.RedactEventRuleText(item.Contains, item.WebhookID)
			model.Contains = &c
		}
		if len(item.From) > 0 {
			from := redactEventRuleStringSlice(item.From, item.WebhookID)
			model.From = &from
		}
		if len(item.Except) > 0 {
			except := redactEventRuleStringSlice(item.Except, item.WebhookID)
			model.Except = &except
		}
		if item.Label != "" {
			l := reminder.RedactEventRuleText(item.Label, item.WebhookID)
			model.Label = &l
		}
		if item.Project != "" {
			p := reminder.RedactEventRuleText(item.Project, item.WebhookID)
			model.Project = &p
		}
		if item.On != "" {
			on := teamhubagentapi.RoutineEventRuleOn(item.On)
			model.On = &on
		}
		if item.WebhookID != "" {
			var exposed string
			if encodeWebhook != nil {
				exposed = encodeWebhook(item.WebhookID)
			} else {
				exposed = "[redacted]"
			}
			model.WebhookId = &exposed
		}
		out = append(out, model)
	}
	return out
}

func agentRoutineModel(value reminder.Reminder) teamhubagentapi.AgentRoutine {
	return agentRoutineModelWithWebhookEncoder(value, nil)
}

func agentRoutineModelWithWebhookEncoder(value reminder.Reminder, encodeWebhook func(realID string) string) teamhubagentapi.AgentRoutine {
	model := teamhubagentapi.AgentRoutine{
		Id: value.ID, Name: value.Name, Instruction: reminder.StripWatchPRState(value.Instruction), Enabled: value.Enabled,
		Revision: value.Revision, RoomId: optionalNonEmptyString(value.RoomID),
		CreatedByActorId: optionalNonEmptyString(value.CreatedByActorID),
	}
	if value.Listener != nil {
		model.Listener = &teamhubagentapi.AgentRoutineListener{App: teamhubagentapi.AgentRoutineListenerApp(value.Listener.App)}
	} else {
		model.Schedule = agentRoutineScheduleWithWebhookEncoder(value.Cadence, encodeWebhook)
	}
	model.MentionActorId = value.MentionActorID
	model.ModelOverride = value.ModelOverride
	if value.ReasoningEffortOverride != nil {
		effort := teamhubagentapi.RoutineReasoningEffort(*value.ReasoningEffortOverride)
		model.ReasoningEffortOverride = &effort
	}
	model.WorkItemId = value.WorkItemID
	model.MissedRunGraceMinutes = value.MissedRunGraceMinutes
	if value.RunsInMode != "" {
		runsIn := teamhubagentapi.RoutineRunsInMode(value.RunsInMode)
		model.RunsInMode = &runsIn
	}
	if value.ResultsToMode != "" {
		resultsTo := teamhubagentapi.RoutineResultsToMode(value.ResultsToMode)
		model.ResultsToMode = &resultsTo
	}
	model.ResultsToTarget = sanitizedResultsToTargetPtr(value.ResultsToTarget)
	model.PrecheckCommand = value.PrecheckCommand
	quiet := value.QuietWhenUnchanged
	model.QuietWhenUnchanged = &quiet
	failLoud := value.FailLoudOnMissingSource
	model.FailLoudOnMissingSource = &failLoud
	if value.LastQuietRunAt != nil {
		quietAt := value.LastQuietRunAt.UTC()
		model.LastQuietRunAt = &quietAt
	}
	if value.EventUpgradeRollbackAvailable {
		avail := true
		model.EventUpgradeRollbackAvailable = &avail
	}
	if value.EventUpgradeSuggestion != nil {
		model.EventUpgradeSuggestion = agentEventUpgradeSuggestionModel(value.EventUpgradeSuggestion)
	}
	if value.LastFireStatus != nil {
		status := teamhubagentapi.AgentRoutineLastFireStatus(*value.LastFireStatus)
		model.LastFireStatus = &status
	}
	if value.LastFireAt != nil {
		firedAt := value.LastFireAt.UTC()
		model.LastFireAt = &firedAt
	}
	if value.LastFireDetail != "" {
		if detail := agentruntimestate.TruncateRoutineRunText(
			agentruntimestate.RedactRoutineRunText(value.LastFireDetail),
			agentruntimestate.MaxRoutineRunTextRunes,
		); detail != "" {
			model.LastFireDetail = &detail
		}
	}
	model.TrackingItemId = value.TrackingItemID
	model.WatchPr = agentWatchPrStateModel(value.WatchPR)
	if value.NextRunAt != nil {
		next := value.NextRunAt.UTC()
		model.NextRunAt = &next
	}
	return model
}

func agentRoutineScheduleWithWebhookEncoder(cadence reminder.Cadence, encodeWebhook func(realID string) string) *teamhubagentapi.AgentRoutineSchedule {
	schedule := reminder.ScheduleFromCadence(cadence)
	model := &teamhubagentapi.AgentRoutineSchedule{
		Kind: teamhubagentapi.AgentRoutineScheduleKind(schedule.Kind), IntervalMinutes: schedule.IntervalMinutes, RunAt: schedule.RunAt,
	}
	if schedule.Time != "" {
		model.Time = &schedule.Time
	}
	if schedule.Timezone != "" {
		model.Timezone = &schedule.Timezone
	}
	if len(schedule.Weekdays) > 0 {
		days := make([]teamhubagentapi.AgentRoutineWeekday, 0, len(schedule.Weekdays))
		for _, day := range schedule.Weekdays {
			days = append(days, teamhubagentapi.AgentRoutineWeekday(day))
		}
		model.Weekdays = &days
	}
	if schedule.CronExpression != "" {
		expr := schedule.CronExpression
		model.CronExpression = &expr
	}
	if schedule.RRule != "" {
		expr := schedule.RRule
		model.Rrule = &expr
	}
	if schedule.WaitEventSource != "" {
		source := teamhubagentapi.AgentRoutineScheduleWaitEventSource(schedule.WaitEventSource)
		model.WaitEventSource = &source
	}
	if schedule.WaitEventKey != "" {
		key := schedule.WaitEventKey
		model.WaitEventKey = &key
	}
	if len(schedule.WaitEventKinds) > 0 {
		kinds := append([]string(nil), schedule.WaitEventKinds...)
		model.WaitEventKinds = &kinds
	}
	if len(schedule.EventRules) > 0 {
		rules := agentEventRulesToAPI(schedule.EventRules, encodeWebhook)
		model.EventRules = &rules
	}
	return model
}

func hashRoutineBody(raw []byte) []byte {
	sum := sha256.Sum256(raw)
	return sum[:]
}
