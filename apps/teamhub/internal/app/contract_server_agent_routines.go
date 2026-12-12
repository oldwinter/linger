package app

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const agentRoutineRequestMaxBytes = 256 << 10

func (a *App) createAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentCreateRoutineRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "create_routine")
	if !ok {
		return
	}
	schedule, err := reminder.ParseSchedule(reminderSchedule(request.Schedule))
	if a.writeAgentRoutineError(c, err) {
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.CreateForTargetAgent(c.Request.Context(), authority, targetAgentID, agentauth.IdempotencyKey("create_routine", request.InvocationId), hashRoutineBody(raw), reminder.CreateInput{
			Name: request.Name, Instruction: request.Instruction, MentionActorID: request.MentionActorId, Cadence: schedule,
			ModelOverride: request.ModelOverride, PrecheckCommand: request.PrecheckCommand,
			TrackingItemID: valueOrEmpty(request.TrackingItemId), TrackingPurpose: valueOrEmpty(request.TrackingPurpose),
		})
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutine(c, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	mention := request.MentionActorId
	if mention != nil && *mention == "self" {
		actorID := room.ActorID
		mention = &actorID
	}
	result, err := a.reminders.Create(c.Request.Context(), reminder.AgentCaller(room), room.RoomID, agentauth.IdempotencyKey("create_routine", request.InvocationId), hashRoutineBody(raw), reminder.CreateInput{
		Name: request.Name, Instruction: request.Instruction, MentionActorID: mention, Cadence: schedule,
		ModelOverride: request.ModelOverride, PrecheckCommand: request.PrecheckCommand,
		TrackingItemID: valueOrEmpty(request.TrackingItemId), TrackingPurpose: valueOrEmpty(request.TrackingPurpose),
	})
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutine(c, result)
}

func (a *App) listAgentRoutines(c *gin.Context) {
	_, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineCommandRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "list_routines")
	if !ok {
		return
	}
	var (
		page reminder.Page
		err  error
	)
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		page, err = a.reminders.ListForTargetAgent(c.Request.Context(), authority, targetAgentID, "", reminderMaxList)
	} else {
		room, roomOK := a.resolveAgentRoutineRoom(c, authority)
		if !roomOK {
			return
		}
		page, err = a.reminders.List(c.Request.Context(), room, "", reminderMaxList)
	}
	if a.writeAgentRoutineError(c, err) {
		return
	}
	routines := make([]teamhubagentapi.AgentRoutine, 0, len(page.Items))
	for _, item := range page.Items {
		routines = append(routines, agentRoutineModel(item))
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentListRoutinesResponse{
		Routines: routines,
	})
}

func (a *App) pauseAgentRoutine(c *gin.Context) {
	a.setAgentRoutineEnabled(c, "pause_routine", false)
}

func (a *App) enableAgentRoutine(c *gin.Context) {
	a.setAgentRoutineEnabled(c, "enable_routine", true)
}

func (a *App) setAgentRoutineEnabled(c *gin.Context, tool string, enabled bool) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineIdRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, tool)
	if !ok {
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.UpdateForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey(tool, request.InvocationId), hashRoutineBody(raw), reminder.UpdateInput{Enabled: &enabled})
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutine(c, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	result, err := a.reminders.Update(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey(tool, request.InvocationId), hashRoutineBody(raw), reminder.UpdateInput{Enabled: &enabled})
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutine(c, result)
}

func (a *App) updateAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentUpdateRoutineRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "update_routine")
	if !ok {
		return
	}
	if request.ExpectedRevision < 1 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine input is invalid")
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		input, err := agentRoutineUpdateInput(request, targetAgentID, raw)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		result, err := a.reminders.UpdateForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey("update_routine", request.InvocationId), hashRoutineBody(raw), input)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutine(c, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	input, err := agentRoutineUpdateInput(request, room.ActorID, raw)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	result, err := a.reminders.Update(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey("update_routine", request.InvocationId), hashRoutineBody(raw), input)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutine(c, result)
}

// agentRoutineUpdateInput changes only the fields the request carries. The raw
// body distinguishes an absent mention from an explicit null that clears it.
func agentRoutineUpdateInput(request teamhubagentapi.AgentUpdateRoutineRequest, roomActorID string, raw []byte) (reminder.UpdateInput, error) {
	input := reminder.UpdateInput{
		ExpectedRevision: request.ExpectedRevision, Name: request.Name,
		Instruction: request.Instruction, Enabled: request.Enabled,
	}
	if request.Schedule != nil {
		cadence, err := reminder.ParseSchedule(reminderSchedule(*request.Schedule))
		if err != nil {
			return reminder.UpdateInput{}, err
		}
		input.Cadence = &cadence
	}
	if mention, ok := mentionPatch(raw); ok {
		if mention != nil && *mention == "self" {
			mention = &roomActorID
		}
		input.MentionActorID = &mention
	}
	if modelOverride, ok, err := nullableStringPatch(raw, "model_override"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrModelOverrideInvalid
	} else if ok {
		input.ModelOverride = &modelOverride
	}
	if precheck, ok, err := nullableStringPatch(raw, "precheck_command"); err != nil {
		return reminder.UpdateInput{}, reminder.ErrPrecheckInvalid
	} else if ok {
		input.PrecheckCommand = &precheck
	}
	return input, nil
}

func (a *App) runAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineIdRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "run_routine")
	if !ok {
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.RunNowForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey("run_routine", request.InvocationId), hashRoutineBody(raw))
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutine(c, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	result, err := a.reminders.RunNow(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey("run_routine", request.InvocationId), hashRoutineBody(raw))
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutine(c, result)
}

func (a *App) deleteAgentRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentRoutineIdRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "delete_routine")
	if !ok {
		return
	}
	if targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId); crossAgent {
		result, err := a.reminders.DeleteForTargetAgent(c.Request.Context(), authority, targetAgentID, request.RoutineId, agentauth.IdempotencyKey("delete_routine", request.InvocationId), hashRoutineBody(raw), 0)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		c.JSON(http.StatusOK, teamhubagentapi.AgentDeleteRoutineResponse{
			Deleted: true, RoutineId: result.Value.ID,
		})
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	result, err := a.reminders.Delete(c.Request.Context(), reminder.AgentCaller(room), request.RoutineId, agentauth.IdempotencyKey("delete_routine", request.InvocationId), hashRoutineBody(raw), 0)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentDeleteRoutineResponse{
		Deleted: true, RoutineId: result.Value.ID,
	})
}

const reminderMaxList int32 = 50

func (a *App) authorizeAgentRoutineContext(
	c *gin.Context,
	tool string,
) (agentauth.Authorization, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return agentauth.Authorization{}, false
	}
	authority, err := a.agentAuth.Authorize(c.Request.Context(), token, tool)
	if a.writeAgentRoutineError(c, err) {
		return agentauth.Authorization{}, false
	}
	if authority.RoomID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Routines are only available in the current room")
		return agentauth.Authorization{}, false
	}
	return authority, true
}

func (a *App) resolveAgentRoutineRoom(
	c *gin.Context,
	authority agentauth.Authorization,
) (reminder.Authority, bool) {
	room, err := a.reminders.AgentRoomAuthority(c.Request.Context(), authority.AgentActorID, authority.AgentID, authority.RoomID)
	if a.writeAgentRoutineError(c, err) {
		return reminder.Authority{}, false
	}
	room.Principal = authority.Principal
	return room, true
}

func crossAgentRoutineTarget(authority agentauth.Authorization, target *string) (string, bool) {
	targetAgentID := strings.TrimSpace(valueOrEmpty(target))
	if targetAgentID == "" || targetAgentID == "self" || targetAgentID == authority.AgentActorID {
		return "", false
	}
	return targetAgentID, true
}

func (a *App) finishAgentRoutine(c *gin.Context, result reminder.Result) {
	c.JSON(http.StatusOK, teamhubagentapi.AgentRoutineResponse{
		Routine: agentRoutineModel(result.Value),
	})
}

func (a *App) writeAgentRoutineError(c *gin.Context, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, reminder.ErrMentionInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine mention is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "mention_actor_id", Code: "mention_unavailable",
			Message: "Use self, or the actor id of an Agent who is still in this room.",
		}})
	case errors.Is(err, reminder.ErrAppListener):
		a.writeAgentAPIErrorWithIssues(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "This routine listens to a connected app", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "routine_id", Code: "routine_app_listener",
			Message: "An app listener can only be paused or enabled. It goes away when the Human revokes your access to that app.",
		}})
	case errors.Is(err, reminder.ErrLimitReached):
		a.writeAgentAPIErrorWithIssues(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "This room already has 100 routines", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "name", Code: "routine_limit",
			Message: "Delete a routine in this room before creating another.",
		}})
	case errors.Is(err, reminder.ErrIntervalInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine interval is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "schedule.interval_minutes", Code: "invalid_interval",
			Message: "Use a multiple of 10 minutes between 10 and 10080 (7 days).",
		}})
	case errors.Is(err, reminder.ErrCronInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine cron expression is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "schedule.cron_expression", Code: "invalid_cron",
			Message: "Use a valid 5-field cron expression (minute hour dom month dow) with a valid IANA timezone.",
		}})
	case errors.Is(err, reminder.ErrWaitEventInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine once_wait specification is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "schedule.wait_event_key", Code: "invalid_once_wait",
			Message: "Provide wait_event_source (github, linear, or webhook), wait_event_key, and a future run_at deadline.",
		}})
	case errors.Is(err, reminder.ErrWatchPRInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Watch-PR specification is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "pr", Code: "invalid_watch_pr",
			Message: "Provide a valid GitHub PR reference (owner/repo#n or URL), max_attempts 1-3, optional 7-40 hex head_sha, and a future horizon up to 7 days.",
		}})
	case errors.Is(err, reminder.ErrModelOverrideInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine model override is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "model_override", Code: "invalid_model_override",
			Message: "Use a non-empty model or tier identifier up to 128 characters without whitespace.",
		}})
	case errors.Is(err, reminder.ErrPrecheckInvalid):
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine precheck command is invalid", []teamhubagentapi.AgentApiErrorIssue{{
			Path: "precheck_command", Code: "invalid_precheck_command",
			Message: "Use a single-line precheck command up to 1000 characters.",
		}})
	case errors.Is(err, reminder.ErrInvalid), errors.Is(err, agentauth.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routine input is invalid")
	case errors.Is(err, reminder.ErrForbidden),
		errors.Is(err, agentauth.ErrReadOnlySweepForbidden),
		errors.Is(err, agentauth.ErrExternalNonOwnerForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Routine operation is forbidden for this target Agent or Context")
	case errors.Is(err, reminder.ErrNotFound), errors.Is(err, agentauth.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Routine is not available in this room")
	case errors.Is(err, reminder.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "This Routine call was already used with different input")
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
	case errors.Is(err, reminder.ErrTemplateAgentUnavailable):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeAgentConfigurationUpdating, "The Agent this Routine belongs to is not active; try again after it is back")
	case errors.Is(err, reminder.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Routine changed while it was being updated")
	case errors.Is(err, reminder.ErrRoomArchived):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Restore this Room before managing or running Routines")
	default:
		if a.logger != nil {
			a.logger.Error("Agent routine", "request_id", c.GetString("request_id"), "error_type", err.Error())
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Routine service could not complete the request")
	}
	return true
}

func decodeAgentRoutineBody[T any](c *gin.Context) ([]byte, T, bool) {
	var request T
	body := http.MaxBytesReader(c.Writer, c.Request.Body, agentRoutineRequestMaxBytes)
	raw, err := io.ReadAll(body)
	if err != nil || decodeStrictJSON(bytes.NewReader(raw), &request, "request body must contain one JSON object") != nil {
		c.JSON(http.StatusBadRequest, teamhubagentapi.AgentApiErrorEnvelope{Error: teamhubagentapi.AgentApiError{
			Code: teamhubagentapi.AgentApiErrorCodeInvalidRequest, Message: "Routine request is invalid", RequestId: requestIDOrNew(c),
		}})
		return nil, request, false
	}
	return raw, request, true
}

func requestIDOrNew(c *gin.Context) string {
	if requestID := c.GetString("request_id"); requestID != "" {
		return requestID
	}
	return idgen.New("request")
}

func reminderSchedule(schedule teamhubagentapi.AgentRoutineSchedule) reminder.Schedule {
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
	if schedule.WaitEventSource != nil {
		parsed.WaitEventSource = string(*schedule.WaitEventSource)
	}
	if schedule.WaitEventKey != nil {
		parsed.WaitEventKey = *schedule.WaitEventKey
	}
	if schedule.WaitEventKinds != nil {
		parsed.WaitEventKinds = append([]string(nil), (*schedule.WaitEventKinds)...)
	}
	return parsed
}

func agentRoutineModel(value reminder.Reminder) teamhubagentapi.AgentRoutine {
	model := teamhubagentapi.AgentRoutine{
		Id: value.ID, Name: value.Name, Instruction: reminder.StripWatchPRState(value.Instruction), Enabled: value.Enabled,
		Revision: value.Revision, RoomId: optionalNonEmptyString(value.RoomID),
	}
	if value.Listener != nil {
		model.Listener = &teamhubagentapi.AgentRoutineListener{App: teamhubagentapi.AgentRoutineListenerApp(value.Listener.App)}
	} else {
		model.Schedule = agentRoutineSchedule(value.Cadence)
	}
	model.MentionActorId = value.MentionActorID
	model.ModelOverride = value.ModelOverride
	model.PrecheckCommand = value.PrecheckCommand
	if value.LastFireStatus != nil {
		status := teamhubagentapi.AgentRoutineLastFireStatus(*value.LastFireStatus)
		model.LastFireStatus = &status
	}
	if value.LastFireAt != nil {
		firedAt := value.LastFireAt.UTC()
		model.LastFireAt = &firedAt
	}
	if value.LastFireDetail != "" {
		detail := value.LastFireDetail
		model.LastFireDetail = &detail
	}
	model.TrackingItemId = value.TrackingItemID
	model.WatchPr = agentWatchPrStateModel(value.WatchPR)
	if value.NextRunAt != nil {
		next := value.NextRunAt.UTC()
		model.NextRunAt = &next
	}
	return model
}

func agentRoutineSchedule(cadence reminder.Cadence) *teamhubagentapi.AgentRoutineSchedule {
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
	return model
}

func hashRoutineBody(raw []byte) []byte {
	sum := sha256.Sum256(raw)
	return sum[:]
}
