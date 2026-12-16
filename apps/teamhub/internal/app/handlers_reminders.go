package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) listTenantRoutines(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	params := contractParams[httpapi.ListTenantRoutinesParams](c)
	filter := reminder.TenantListFilter{
		RoomID:  params.RoomId,
		Enabled: params.Enabled,
		Limit:   50,
	}
	if params.Cursor != nil {
		filter.Cursor = *params.Cursor
	}
	if params.Limit != nil {
		filter.Limit = int32(*params.Limit)
	}
	page, err := a.reminders.ListForTenantHuman(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, filter)
	if a.writeReminderError(c, "list tenant Routines", err) {
		return
	}
	viewerActorID, err := a.reminders.HumanActorIDForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.writeReminderError(c, "resolve Routine viewer", err) {
		return
	}
	items := make([]httpapi.Routine, 0, len(page.Items))
	for _, item := range page.Items {
		items = append(items, reminderModelForViewer(item, viewerActorID))
	}
	c.JSON(http.StatusOK, httpapi.RoutinePage{Items: items, Page: pageMeta(page.HasMore, page.NextCursor)})
}

func (a *App) listRoomRoutines(c *gin.Context) {
	params := contractParams[httpapi.ListRoomRoutinesParams](c)
	authority, err := a.reminders.HumanRoomAuthority(c, currentPrincipal(c).Session.AccountID, c.Param("roomId"))
	if a.writeReminderError(c, "authorize Reminder list", err) {
		return
	}
	cursor, limit := "", int32(50)
	if params.Cursor != nil {
		cursor = *params.Cursor
	}
	if params.Limit != nil {
		limit = int32(*params.Limit)
	}
	page, err := a.reminders.List(c, authority, cursor, limit)
	if a.writeReminderError(c, "list Reminders", err) {
		return
	}
	items := make([]httpapi.Routine, 0, len(page.Items))
	for _, item := range page.Items {
		items = append(items, reminderModelForViewer(item, authority.ActorID))
	}
	c.JSON(http.StatusOK, httpapi.RoutinePage{Items: items, Page: pageMeta(page.HasMore, page.NextCursor)})
}

func (a *App) createRoomRoutine(c *gin.Context) {
	var request httpapi.RoutineCreateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Reminder input is invalid")
		return
	}
	input, err := reminderCreateInput(request)
	if a.writeReminderError(c, "create Reminder", err) {
		return
	}
	if err := a.verifyHumanEventRuleWebhooks(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("roomId"), "", input.Cadence); err != nil {
		a.writeReminderError(c, "create Reminder", err)
		return
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	result, err := a.reminders.Create(c, caller, c.Param("roomId"), "", nil, input)
	if a.writeReminderError(c, "create Reminder", err) {
		return
	}
	a.finishPublicRoutineMutation(c, result, true, true)
}

func (a *App) updateRoutine(c *gin.Context) {
	payload, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20))
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Reminder input is invalid")
		return
	}
	var request httpapi.RoutineUpdateRequest
	if decodeStrictJSON(bytes.NewReader(payload), &request, "request body must contain one JSON object") != nil || request.ExpectedRevision < 1 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Reminder input is invalid")
		return
	}
	input, err := reminderUpdateInput(request, payload)
	if a.writeReminderError(c, "update Reminder", err) {
		return
	}
	if input.Cadence != nil {
		if err := a.verifyHumanEventRuleWebhooks(c.Request.Context(), currentPrincipal(c).Session.AccountID, "", c.Param("routineId"), *input.Cadence); err != nil {
			a.writeReminderError(c, "update Reminder", err)
			return
		}
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	a.captureVaultPreMutationByRoutineID(c, c.Param("routineId"), vaultmirror.TriggerPreRoutinesEdit, "")
	result, err := a.reminders.Update(c, caller, c.Param("routineId"), "", nil, input)
	if a.writeReminderError(c, "update Reminder", err) {
		return
	}
	a.finishPublicRoutineMutation(c, result, input.Cadence != nil, true)
}

func (a *App) deleteRoutine(c *gin.Context) {
	params := contractParams[httpapi.DeleteRoutineParams](c)
	if params.ExpectedRevision < 1 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Reminder input is invalid")
		return
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	a.captureVaultPreMutationByRoutineID(c, c.Param("routineId"), vaultmirror.TriggerPreRoutinesEdit, "")
	deleted, err := a.reminders.Delete(c, caller, c.Param("routineId"), "", nil, params.ExpectedRevision)
	if a.writeReminderError(c, "delete Reminder", err) {
		return
	}
	a.scheduleVaultMirrorSyncForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, deleted.Value.TenantID)
	c.Status(http.StatusNoContent)
}

func (a *App) runRoutine(c *gin.Context) {
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	result, err := a.reminders.RunNow(c, caller, c.Param("routineId"), "", nil)
	if a.writeReminderError(c, "run Routine", err) {
		return
	}
	viewerActorID, _ := a.reminders.HumanActorIDForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, result.Value.TenantID)
	writeReminderResultForViewer(c, result, viewerActorID)
}

func (a *App) listRoutineRuns(c *gin.Context) {
	params := contractParams[httpapi.ListRoutineRunsParams](c)
	cursor, limit := "", int32(25)
	if params.Cursor != nil {
		cursor = *params.Cursor
	}
	if params.Limit != nil {
		limit = int32(*params.Limit)
	}
	page, err := a.reminders.ListRunsForHuman(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("routineId"), cursor, limit)
	if a.writeReminderError(c, "list Routine runs", err) {
		return
	}
	items := make([]httpapi.RoutineRun, 0, len(page.Items))
	for _, item := range page.Items {
		items = append(items, publicRoutineRunModel(item))
	}
	c.JSON(http.StatusOK, httpapi.RoutineRunPage{
		Items: items,
		Page:  pageMeta(page.HasMore, page.NextCursor),
	})
}

func (a *App) cancelRoutineRun(c *gin.Context) {
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	result, err := a.reminders.CancelRun(c.Request.Context(), caller, c.Param("routineId"), c.Param("runId"), "", nil)
	if a.writeReminderError(c, "cancel Routine run", err) {
		return
	}
	if result.Status == 0 {
		result.Status = http.StatusOK
	}
	c.JSON(result.Status, publicRoutineRunModel(result.Run))
}

func (a *App) applyRoutineEventUpgrade(c *gin.Context) {
	var request httpapi.RoutineEventUpgradeActionRequest
	if decodeJSON(c, &request) != nil || request.ExpectedRevision < 1 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Event upgrade request is invalid")
		return
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	a.captureVaultPreMutationByRoutineID(c, c.Param("routineId"), vaultmirror.TriggerPreRoutinesEdit, "")
	result, err := a.reminders.ApplyEventUpgrade(c.Request.Context(), caller, c.Param("routineId"), request.ExpectedRevision)
	if a.writeReminderError(c, "apply Routine event upgrade", err) {
		return
	}
	a.scheduleVaultMirrorSyncForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, result.Value.TenantID)
	viewerActorID, _ := a.reminders.HumanActorIDForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, result.Value.TenantID)
	writeReminderResultForViewer(c, result, viewerActorID)
}

func (a *App) dismissRoutineEventUpgrade(c *gin.Context) {
	var request httpapi.RoutineEventUpgradeActionRequest
	if decodeJSON(c, &request) != nil || request.ExpectedRevision < 1 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Event upgrade dismiss request is invalid")
		return
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	result, err := a.reminders.DismissEventUpgrade(c.Request.Context(), caller, c.Param("routineId"), request.ExpectedRevision)
	if a.writeReminderError(c, "dismiss Routine event upgrade", err) {
		return
	}
	viewerActorID, _ := a.reminders.HumanActorIDForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, result.Value.TenantID)
	writeReminderResultForViewer(c, result, viewerActorID)
}

func (a *App) rollbackRoutineEventUpgrade(c *gin.Context) {
	var request httpapi.RoutineEventUpgradeActionRequest
	if decodeJSON(c, &request) != nil || request.ExpectedRevision < 1 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Event upgrade rollback request is invalid")
		return
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	a.captureVaultPreMutationByRoutineID(c, c.Param("routineId"), vaultmirror.TriggerPreRoutinesEdit, "")
	result, err := a.reminders.RollbackEventUpgrade(c.Request.Context(), caller, c.Param("routineId"), request.ExpectedRevision)
	if a.writeReminderError(c, "rollback Routine event upgrade", err) {
		return
	}
	a.scheduleVaultMirrorSyncForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, result.Value.TenantID)
	viewerActorID, _ := a.reminders.HumanActorIDForTenant(c.Request.Context(), currentPrincipal(c).Session.AccountID, result.Value.TenantID)
	writeReminderResultForViewer(c, result, viewerActorID)
}

func reminderCreateInput(request httpapi.RoutineCreateRequest) (reminder.CreateInput, error) {
	cadence, err := reminderCadence(request.Cadence)
	if err != nil {
		return reminder.CreateInput{}, err
	}
	input := reminder.CreateInput{
		Name:                    request.Name,
		Instruction:             request.Instruction,
		Cadence:                 cadence,
		ModelOverride:           request.ModelOverride,
		WorkItemID:              request.WorkItemId,
		MissedRunGraceMinutes:   request.MissedRunGraceMinutes,
		PrecheckCommand:         request.PrecheckCommand,
		QuietWhenUnchanged:      request.QuietWhenUnchanged,
		FailLoudOnMissingSource: request.FailLoudOnMissingSource,
		Enabled:                 request.Enabled,
	}
	if request.ReasoningEffortOverride != nil {
		effort := string(*request.ReasoningEffortOverride)
		input.ReasoningEffortOverride = &effort
	}
	if request.RunsInMode != nil {
		mode := string(*request.RunsInMode)
		input.RunsInMode = &mode
	}
	if request.ResultsToMode != nil {
		mode := string(*request.ResultsToMode)
		input.ResultsToMode = &mode
	}
	if request.ResultsToTarget != nil {
		target := *request.ResultsToTarget
		input.ResultsToTarget = &target
	}
	if request.MentionActorId != nil {
		mention := *request.MentionActorId
		input.MentionActorID = &mention
	}
	return input, nil
}

func reminderUpdateInput(request httpapi.RoutineUpdateRequest, payload []byte) (reminder.UpdateInput, error) {
	input := reminder.UpdateInput{ExpectedRevision: request.ExpectedRevision}
	if request.Name != nil {
		input.Name = request.Name
	}
	if request.Instruction != nil {
		input.Instruction = request.Instruction
	}
	if request.Cadence != nil {
		cadence, err := reminderCadence(*request.Cadence)
		if err != nil {
			return reminder.UpdateInput{}, err
		}
		input.Cadence = &cadence
	}
	if request.Enabled != nil {
		input.Enabled = request.Enabled
	}
	if request.QuietWhenUnchanged != nil {
		input.QuietWhenUnchanged = request.QuietWhenUnchanged
	}
	if request.FailLoudOnMissingSource != nil {
		input.FailLoudOnMissingSource = request.FailLoudOnMissingSource
	}
	if mention, ok := mentionPatch(payload); ok {
		input.MentionActorID = &mention
	}
	if modelOverride, ok, err := nullableStringPatch(payload, "model_override"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrModelOverrideInvalid
	} else if ok {
		input.ModelOverride = &modelOverride
	}
	if effortOverride, ok, err := nullableStringPatch(payload, "reasoning_effort_override"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrReasoningEffortInvalid
	} else if ok {
		input.ReasoningEffortOverride = &effortOverride
	}
	if workItemID, ok, err := nullableStringPatch(payload, "work_item_id"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrWorkItemNotFound
	} else if ok {
		input.WorkItemID = &workItemID
	}
	if graceMinutes, ok, err := nullableIntPatch(payload, "missed_run_grace_minutes"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrMissedRunGraceInvalid
	} else if ok {
		input.MissedRunGraceMinutes = &graceMinutes
	}
	if request.RunsInMode != nil {
		mode := string(*request.RunsInMode)
		input.RunsInMode = &mode
	}
	if request.ResultsToMode != nil {
		mode := string(*request.ResultsToMode)
		input.ResultsToMode = &mode
	}
	if resultsToTarget, ok, err := nullableStringPatch(payload, "results_to_target"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrExternalDeliveryInvalid
	} else if ok {
		input.ResultsToTarget = &resultsToTarget
	}
	if precheck, ok, err := nullableStringPatch(payload, "precheck_command"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrPrecheckInvalid
	} else if ok {
		input.PrecheckCommand = &precheck
	}
	return input, nil
}

func nullableIntPatch(payload []byte, field string) (*int, bool, error) {
	var body map[string]json.RawMessage
	if err := json.Unmarshal(payload, &body); err != nil {
		return nil, false, err
	}
	raw, found := body[field]
	if !found {
		return nil, false, nil
	}
	if string(bytes.TrimSpace(raw)) == "null" {
		return nil, true, nil
	}
	var value int
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, false, err
	}
	return &value, true, nil
}

func mentionPatch(payload []byte) (*string, bool) {
	var body map[string]json.RawMessage
	if json.Unmarshal(payload, &body) != nil {
		return nil, false
	}
	raw, found := body["mention_actor_id"]
	if !found {
		return nil, false
	}
	if string(raw) == "null" {
		var empty *string
		return empty, true
	}
	var mention string
	if json.Unmarshal(raw, &mention) != nil || mention == "" {
		return nil, false
	}
	return &mention, true
}

func reminderCadence(value httpapi.RoutineCadence) (reminder.Cadence, error) {
	if !reminder.IsCanonicalScheduleKind(string(value.Kind)) {
		return reminder.Cadence{}, reminder.ErrInvalid
	}
	cadence := reminder.Cadence{
		Kind: string(value.Kind), Timezone: value.Timezone, Hour: value.Hour,
		Minute: value.Minute, RunAt: value.RunAt,
	}
	if value.CronExpression != nil {
		cadence.CronExpression = *value.CronExpression
	}
	if value.Rrule != nil {
		cadence.RRule = *value.Rrule
	}
	if value.WaitEventSource != nil {
		cadence.WaitEventSource = string(*value.WaitEventSource)
	}
	if value.WaitEventKey != nil {
		cadence.WaitEventKey = *value.WaitEventKey
	}
	if value.WaitEventKinds != nil {
		cadence.WaitEventKinds = append([]string(nil), (*value.WaitEventKinds)...)
	}
	if value.EventRules != nil {
		cadence.EventRules = publicEventRulesFromAPI(*value.EventRules)
	}
	if value.Weekdays != nil {
		cadence.Weekdays = make([]string, 0, len(*value.Weekdays))
		for _, day := range *value.Weekdays {
			cadence.Weekdays = append(cadence.Weekdays, string(day))
		}
	}
	switch value.Kind {
	case httpapi.RoutineCadenceKindEveryNHours:
		if value.IntervalMinutes != nil {
			return reminder.Cadence{}, reminder.ErrInvalid
		}
		if value.IntervalHours == nil || *value.IntervalHours < 1 || *value.IntervalHours > 168 {
			return reminder.Cadence{}, reminder.ErrIntervalInvalid
		}
		minutes := *value.IntervalHours * 60
		cadence.Kind = "every_n_minutes"
		cadence.IntervalMinutes = &minutes
	case httpapi.RoutineCadenceKindEveryNMinutes:
		if value.IntervalHours != nil {
			return reminder.Cadence{}, reminder.ErrInvalid
		}
		cadence.IntervalMinutes = value.IntervalMinutes
	default:
		if value.IntervalHours != nil || value.IntervalMinutes != nil {
			return reminder.Cadence{}, reminder.ErrInvalid
		}
	}
	return cadence, nil
}

func effectiveEventListenerOwnerID(value reminder.Reminder) string {
	if owner := strings.TrimSpace(value.EventOwnerActorID); owner != "" {
		return owner
	}
	return strings.TrimSpace(value.CreatedByActorID)
}

func canViewEventRuleWebhookID(value reminder.Reminder, viewerActorID string) bool {
	viewer := strings.TrimSpace(viewerActorID)
	owner := effectiveEventListenerOwnerID(value)
	return viewer != "" && owner != "" && viewer == owner
}

func reminderModel(value reminder.Reminder) httpapi.Routine {
	return reminderModelForViewer(value, "")
}

func reminderModelForViewer(value reminder.Reminder, viewerActorID string) httpapi.Routine {
	model := httpapi.Routine{
		Id: value.ID, RoomId: value.RoomID,
		CreatedByActorId: value.CreatedByActorID, Name: value.Name, Instruction: reminder.StripWatchPRState(value.Instruction),
		Enabled: value.Enabled, Revision: value.Revision, CreatedAt: value.CreatedAt, UpdatedAt: value.UpdatedAt,
	}
	if value.Listener != nil {
		model.Listener = &httpapi.RoutineListener{App: httpapi.RoutineListenerApp(value.Listener.App)}
	} else {
		cadence := reminderCadenceModel(value.Cadence, canViewEventRuleWebhookID(value, viewerActorID))
		model.Cadence = &cadence
	}
	if value.MentionActorID != nil {
		mention := *value.MentionActorID
		model.MentionActorId = &mention
	}
	if value.ModelOverride != nil {
		override := *value.ModelOverride
		model.ModelOverride = &override
	}
	if value.ReasoningEffortOverride != nil {
		effort := httpapi.RoutineReasoningEffort(*value.ReasoningEffortOverride)
		model.ReasoningEffortOverride = &effort
	}
	if value.WorkItemID != nil {
		workItemID := *value.WorkItemID
		model.WorkItemId = &workItemID
	}
	if value.MissedRunGraceMinutes != nil {
		grace := *value.MissedRunGraceMinutes
		model.MissedRunGraceMinutes = &grace
	}
	if value.RunsInMode != "" {
		runsIn := httpapi.RoutineRunsInMode(value.RunsInMode)
		model.RunsInMode = &runsIn
	}
	if value.ResultsToMode != "" {
		resultsTo := httpapi.RoutineResultsToMode(value.ResultsToMode)
		model.ResultsToMode = &resultsTo
	}
	model.ResultsToTarget = sanitizedResultsToTargetPtr(value.ResultsToTarget)
	if value.PrecheckCommand != nil {
		cmd := *value.PrecheckCommand
		model.PrecheckCommand = &cmd
	}
	quiet := value.QuietWhenUnchanged
	model.QuietWhenUnchanged = &quiet
	failLoud := value.FailLoudOnMissingSource
	model.FailLoudOnMissingSource = &failLoud
	if value.LastQuietRunAt != nil {
		quietAt := value.LastQuietRunAt.UTC()
		model.LastQuietRunAt = &quietAt
	}
	if value.EventUpgradeDismissedAt != nil {
		dismissedAt := value.EventUpgradeDismissedAt.UTC()
		model.EventUpgradeDismissedAt = &dismissedAt
	}
	if value.EventUpgradeRollbackAvailable {
		avail := true
		model.EventUpgradeRollbackAvailable = &avail
	}
	if value.EventUpgradePreviousCadence != nil {
		prev := reminderCadenceModel(*value.EventUpgradePreviousCadence, canViewEventRuleWebhookID(value, viewerActorID))
		model.EventUpgradePreviousCadence = &prev
	}
	if value.EventUpgradeSuggestion != nil {
		model.EventUpgradeSuggestion = publicEventUpgradeSuggestionModel(value.EventUpgradeSuggestion)
	}
	if value.LastFireStatus != nil {
		status := httpapi.RoutineFireStatus(*value.LastFireStatus)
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
	if value.NextRunAt != nil {
		model.NextRunAt = value.NextRunAt
	}
	model.WatchPr = routineWatchPrStateModel(value.WatchPR)
	return model
}

func reminderCadenceModel(value reminder.Cadence, includeWebhookID bool) httpapi.RoutineCadence {
	model := httpapi.RoutineCadence{
		Kind: httpapi.RoutineCadenceKind(value.Kind), Timezone: value.Timezone,
		Hour: value.Hour, Minute: value.Minute, RunAt: value.RunAt,
	}
	if value.Kind == "every_n_minutes" && value.IntervalMinutes != nil {
		if *value.IntervalMinutes%60 == 0 {
			hours := *value.IntervalMinutes / 60
			model.Kind = httpapi.RoutineCadenceKindEveryNHours
			model.IntervalHours = &hours
		} else {
			minutes := *value.IntervalMinutes
			model.Kind = httpapi.RoutineCadenceKindEveryNMinutes
			model.IntervalMinutes = &minutes
		}
	}
	if len(value.Weekdays) > 0 {
		days := make([]httpapi.RoutineWeekday, 0, len(value.Weekdays))
		for _, day := range value.Weekdays {
			days = append(days, httpapi.RoutineWeekday(day))
		}
		model.Weekdays = &days
	}
	if value.CronExpression != "" {
		expr := value.CronExpression
		model.CronExpression = &expr
	}
	if value.RRule != "" {
		expr := value.RRule
		model.Rrule = &expr
	}
	if value.WaitEventSource != "" {
		source := httpapi.RoutineWaitEventSource(value.WaitEventSource)
		model.WaitEventSource = &source
	}
	if value.WaitEventKey != "" {
		key := value.WaitEventKey
		model.WaitEventKey = &key
	}
	if len(value.WaitEventKinds) > 0 {
		kinds := append([]string(nil), value.WaitEventKinds...)
		model.WaitEventKinds = &kinds
	}
	if len(value.EventRules) > 0 {
		rules := publicEventRulesToAPI(value.EventRules, includeWebhookID)
		model.EventRules = &rules
	}
	return model
}

func publicEventRulesFromAPI(items []httpapi.RoutineEventRule) []reminder.EventRule {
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

func redactEventRuleStringSlice(values []string, extraSecret string) []string {
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = reminder.RedactEventRuleText(v, extraSecret)
	}
	return out
}

func publicEventRulesToAPI(items []reminder.EventRule, includeWebhookID bool) []httpapi.RoutineEventRule {
	out := make([]httpapi.RoutineEventRule, 0, len(items))
	for _, item := range items {
		model := httpapi.RoutineEventRule{
			Source: httpapi.RoutineEventRuleSource(item.Source),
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
			on := httpapi.RoutineEventRuleOn(item.On)
			model.On = &on
		}
		if item.WebhookID != "" {
			w := "[redacted]"
			if includeWebhookID {
				w = item.WebhookID
			}
			model.WebhookId = &w
		}
		out = append(out, model)
	}
	return out
}

func (a *App) verifyHumanEventRuleWebhooks(
	ctx context.Context,
	accountID, roomID, routineID string,
	cadence reminder.Cadence,
) error {
	if cadence.Kind != "event_listener" || a.webhooks == nil {
		return nil
	}
	hasWebhook := false
	for _, r := range cadence.EventRules {
		if strings.TrimSpace(r.WebhookID) != "" {
			hasWebhook = true
			break
		}
	}
	if !hasWebhook {
		return nil
	}
	if roomID == "" && routineID != "" {
		resolvedRoomID, err := a.reminders.RoomIDForHumanRoutine(ctx, accountID, routineID)
		if err != nil {
			return err
		}
		roomID = resolvedRoomID
	}
	authority, err := a.reminders.HumanRoomAuthority(ctx, accountID, roomID)
	if err != nil {
		return err
	}
	whAuth, err := a.webhooks.HumanAuthority(ctx, accountID, authority.TenantID)
	if err != nil {
		return reminder.ErrEventRuleInvalid
	}
	for _, r := range cadence.EventRules {
		whID := strings.TrimSpace(r.WebhookID)
		if whID == "" {
			continue
		}
		if _, err := a.webhooks.Get(ctx, whAuth, whID); err != nil {
			return reminder.ErrEventRuleInvalid
		}
	}
	return nil
}

// writeReminderResultForViewer renders a replay from its stored Routine like
// the first response, applying viewer-scoped event rule redaction.
func writeReminderResultForViewer(c *gin.Context, result reminder.Result, viewerActorID string) {
	writeReminderResultForViewerWithProvisioning(c, result, viewerActorID, nil)
}

func sanitizedResultsToTargetPtr(raw *string) *string {
	if raw == nil {
		return nil
	}
	if strings.TrimSpace(*raw) == "" {
		return nil
	}
	target := reminder.SanitizeExternalDeliveryTarget(*raw)
	if target == "" {
		return nil
	}
	return &target
}

func nonEmptyTrimmedStringPtr(raw *string) (string, bool) {
	if raw == nil {
		return "", false
	}
	trimmed := strings.TrimSpace(*raw)
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

func (a *App) finishPublicRoutineMutation(c *gin.Context, result reminder.Result, shouldProvision, syncVault bool) {
	accountID := currentPrincipal(c).Session.AccountID
	viewerActorID, _ := a.reminders.HumanActorIDForTenant(c.Request.Context(), accountID, result.Value.TenantID)
	var provisioning []webhook.ProvisioningSummary
	if shouldProvision {
		explicitOwner := strings.TrimSpace(result.Value.EventOwnerActorID)
		if explicitOwner != "" && explicitOwner == strings.TrimSpace(viewerActorID) {
			provisioning = a.provisionWebhooksForRoutine(
				c.Request.Context(),
				result.Value.TenantID,
				explicitOwner,
				accountID,
				result.Value.Cadence,
			)
		}
	}
	if syncVault {
		a.scheduleVaultMirrorSyncForTenant(c.Request.Context(), accountID, result.Value.TenantID)
	}
	writeReminderResultForViewerWithProvisioning(c, result, viewerActorID, provisioning)
}

func (a *App) finishAgentRoutineWithAutoProvisioning(c *gin.Context, authority agentauth.Authorization, result reminder.Result) {
	provisioning := a.provisionWebhooksForAgentRoutine(c.Request.Context(), authority, result.Value)
	a.finishAgentRoutineForAuthWithProvisioning(c, authority, result, provisioning)
}

func writeReminderResultForViewerWithProvisioning(c *gin.Context, result reminder.Result, viewerActorID string, provisioning []webhook.ProvisioningSummary) {
	model := reminderModelForViewer(result.Value, viewerActorID)
	if summaries := publicWebhookProvisioningModels(provisioning); len(summaries) > 0 {
		model.WebhookProvisioning = &summaries
	}
	c.JSON(result.Status, model)
}

func (a *App) provisionWebhooksForRoutine(ctx context.Context, tenantID, ownerActorID, ownerAccountID string, cadence reminder.Cadence) []webhook.ProvisioningSummary {
	if a.webhooks == nil {
		return nil
	}
	return a.webhooks.ProvisionForCadence(ctx, tenantID, ownerActorID, ownerAccountID, cadence)
}

func publicWebhookProvisioningModels(items []webhook.ProvisioningSummary) []httpapi.RoutineWebhookProvisioningSummary {
	if len(items) == 0 {
		return nil
	}
	out := make([]httpapi.RoutineWebhookProvisioningSummary, 0, len(items))
	for _, item := range items {
		out = append(out, httpapi.RoutineWebhookProvisioningSummary{
			Provider: httpapi.RoutineWebhookProvisioningProvider(item.Provider),
			Target:   item.Target,
			Status:   httpapi.RoutineWebhookProvisioningStatus(item.Status),
			Hint:     item.Hint,
		})
	}
	return out
}

type sanitizedRoutineRunFields struct {
	Summary                *string
	ErrorMessage           *string
	TriggerPayloadSummary  *string
	ExternalDeliveryDetail *string
}

func sanitizeRoutineRunModelFields(run reminder.RoutineRun) sanitizedRoutineRunFields {
	var fields sanitizedRoutineRunFields
	if run.Summary != "" {
		if clamped := agentruntimestate.TruncateRoutineRunText(
			agentruntimestate.RedactRoutineRunText(run.Summary),
			agentruntimestate.MaxRoutineRunTextRunes,
		); clamped != "" {
			fields.Summary = &clamped
		}
	}
	if run.ErrorMessage != "" {
		if clamped := agentruntimestate.TruncateRoutineRunText(
			agentruntimestate.RedactRoutineRunText(run.ErrorMessage),
			agentruntimestate.MaxRoutineRunTextRunes,
		); clamped != "" {
			fields.ErrorMessage = &clamped
		}
	}
	if run.TriggerPayloadSummary != "" {
		if sanitized := reminder.SanitizeTriggerPayloadSummary(run.TriggerPayloadSummary); sanitized != "" {
			fields.TriggerPayloadSummary = &sanitized
		}
	}
	if run.ExternalDeliveryDetail != "" {
		if clamped := agentruntimestate.TruncateRoutineRunText(
			agentruntimestate.RedactRoutineRunText(run.ExternalDeliveryDetail),
			agentruntimestate.MaxRoutineRunTextRunes,
		); clamped != "" {
			fields.ExternalDeliveryDetail = &clamped
		}
	}
	return fields
}

func publicRoutineRunModel(run reminder.RoutineRun) httpapi.RoutineRun {
	model := httpapi.RoutineRun{
		Id:          run.ID,
		TenantId:    run.TenantID,
		RoomId:      run.RoomID,
		RoutineId:   run.RoutineID,
		TriggerKind: httpapi.RoutineRunTriggerKind(run.TriggerKind),
		Status:      httpapi.RoutineRunStatus(run.Status),
		StartedAt:   run.StartedAt.UTC(),
		CreatedAt:   run.CreatedAt.UTC(),
		UpdatedAt:   run.UpdatedAt.UTC(),
	}
	if run.FinishedAt != nil {
		finished := run.FinishedAt.UTC()
		model.FinishedAt = &finished
	}
	if run.CancellationRequestedAt != nil {
		requestedAt := run.CancellationRequestedAt.UTC()
		model.CancellationRequestedAt = &requestedAt
	}
	sanitized := sanitizeRoutineRunModelFields(run)
	model.Summary = sanitized.Summary
	model.ErrorMessage = sanitized.ErrorMessage
	model.TriggerPayloadSummary = sanitized.TriggerPayloadSummary
	model.RunSessionId = run.RunSessionID
	model.MessageId = run.MessageID
	model.FoldedEventCount = routineRunFoldedEventCountPtr(run)
	if statusRaw, ok := nonEmptyTrimmedStringPtr(run.ExternalDeliveryStatus); ok {
		status := httpapi.RoutineExternalDeliveryStatus(statusRaw)
		model.ExternalDeliveryStatus = &status
	}
	model.ExternalDeliveryDetail = sanitized.ExternalDeliveryDetail
	return model
}

func routineRunFoldedEventCountPtr(run reminder.RoutineRun) *int {
	if run.FoldedEventCount > 0 || run.TriggerKind == reminder.RunTriggerEventListener {
		count := run.FoldedEventCount
		return &count
	}
	return nil
}

func (a *App) writeReminderError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, reminder.ErrIntervalInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine interval must be a multiple of 10 minutes between 10 and 10080 (7 days)")
	case errors.Is(err, reminder.ErrCronInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine cron expression must be a valid 5-field cron expression")
	case errors.Is(err, reminder.ErrRRuleExhausted):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine RRULE has no remaining future occurrences")
	case errors.Is(err, reminder.ErrRRuleInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine RRULE must be a valid RFC 5545 recurrence rule with a minimum 10-minute interval")
	case errors.Is(err, reminder.ErrExternalDeliveryInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine external results_to target is invalid for the selected results_to_mode")
	case errors.Is(err, reminder.ErrExternalDeliveryForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Caller does not have verified access to the requested external results_to target")
	case errors.Is(err, reminder.ErrWaitEventInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine once_wait schedule requires a valid event source, event key, and future deadline")
	case errors.Is(err, reminder.ErrEventRuleInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine event_listener requires 1-8 valid event rules with supported sources, events, and filters")
	case errors.Is(err, reminder.ErrWatchPRInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Watch-PR requires a valid GitHub PR reference (owner/repo#n or URL), max_attempts 1-3, and a future horizon up to 7 days")
	case errors.Is(err, reminder.ErrModelOverrideInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine model override is invalid")
	case errors.Is(err, reminder.ErrReasoningEffortInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine reasoning_effort_override must be one of low, medium, high, or xhigh")
	case errors.Is(err, reminder.ErrMissedRunGraceInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine missed_run_grace_minutes must be between 1 and 10080")
	case errors.Is(err, reminder.ErrOrchestrationModeInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Routine runs_in_mode and results_to_mode combination is invalid")
	case errors.Is(err, reminder.ErrPrecheckInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Use a read-only precheck command with single-quoted arguments. Double quotes, pipes and shell expansion are not supported.")
	case errors.Is(err, reminder.ErrWorkItemNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Linked Work Item was not found")
	case errors.Is(err, reminder.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Reminder input is invalid")
	case errors.Is(err, reminder.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Reminder was not found")
	case errors.Is(err, reminder.ErrSystemManaged):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "System-managed quota_reset Routines cannot be modified or canceled")
	case errors.Is(err, reminder.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Routine's Sponsor may change its instruction, precheck command, or target Agent")
	case errors.Is(err, reminder.ErrAppListener):
		a.writeError(c, http.StatusConflict, "ROUTINE_APP_LISTENER", "This Routine listens to a connected app and can only be paused or resumed; it goes away when you revoke your AnotherMe's access to the app")
	case errors.Is(err, reminder.ErrTemplateAgentUnavailable):
		a.writeError(c, http.StatusConflict, "ROUTINE_AGENT_UNAVAILABLE", "The Agent this Routine belongs to is not active; try again after it is back")
	case errors.Is(err, reminder.ErrNoEventUpgradeAvailable):
		a.writeError(c, http.StatusConflict, "NO_EVENT_UPGRADE_AVAILABLE", "This Automation is not currently eligible for an event-trigger upgrade")
	case errors.Is(err, reminder.ErrNoEventUpgradeRollback):
		a.writeError(c, http.StatusConflict, "NO_EVENT_UPGRADE_ROLLBACK", "This Automation has no saved schedule to roll back to")
	case errors.Is(err, reminder.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", "Reminder was updated by another request")
	case errors.Is(err, reminder.ErrLimitReached):
		a.writeError(c, http.StatusConflict, "REMINDER_LIMIT_REACHED", "this Room already has the maximum number of Reminders")
	case errors.Is(err, reminder.ErrRoomArchived):
		a.writeError(c, http.StatusConflict, "ROOM_ARCHIVED", "Restore this Room before managing or running Routines.")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func publicEventUpgradeSuggestionModel(s *eventupgrade.Suggestion) *httpapi.RoutineEventUpgradeSuggestion {
	if s == nil {
		return nil
	}
	rule := httpapi.RoutineEventUpgradeRuleDescriptor{
		Source: s.RecommendedEventRule.Source,
		Event:  s.RecommendedEventRule.Event,
	}
	if len(s.RecommendedEventRule.In) > 0 {
		in := append([]string(nil), s.RecommendedEventRule.In...)
		rule.In = &in
	}
	if s.RecommendedEventRule.Subject != "" {
		subj := s.RecommendedEventRule.Subject
		rule.Subject = &subj
	}
	model := &httpapi.RoutineEventUpgradeSuggestion{
		ReasonCode:              httpapi.RoutineEventUpgradeReasonCode(s.ReasonCode),
		SourceKind:              httpapi.RoutineEventUpgradeSuggestionSourceKind(s.SourceKind),
		SourceLabel:             s.SourceLabel,
		MatchedTarget:           s.MatchedTarget,
		WaitEventSource:         httpapi.RoutineWaitEventSource(s.WaitEventSource),
		WaitEventKey:            s.WaitEventKey,
		EstimatedDailyRunsSaved: s.EstimatedDailyRunsSaved,
		RecommendedEventRule:    rule,
	}
	if len(s.WaitEventKinds) > 0 {
		kinds := append([]string(nil), s.WaitEventKinds...)
		model.WaitEventKinds = &kinds
	}
	return model
}
