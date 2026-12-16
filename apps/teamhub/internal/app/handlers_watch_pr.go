package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) upsertRoomWatchPrRoutine(c *gin.Context) {
	var request httpapi.RoutineWatchPrRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Watch-PR input is invalid")
		return
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	var effortOverride *string
	if request.ReasoningEffortOverride != nil {
		effort := string(*request.ReasoningEffortOverride)
		effortOverride = &effort
	}
	result, err := a.reminders.UpsertWatchPR(c, caller, c.Param("roomId"), "", nil, reminder.WatchPRUpsertInput{
		PR:                      request.Pr,
		Name:                    valueOrEmpty(request.Name),
		Instruction:             valueOrEmpty(request.Instruction),
		MentionActorID:          request.MentionActorId,
		ModelOverride:           request.ModelOverride,
		ReasoningEffortOverride: effortOverride,
		ForDuration:             valueOrEmpty(request.ForDuration),
		By:                      request.By,
		Timezone:                valueOrEmpty(request.Timezone),
		MaxAttempts:             request.MaxAttempts,
		WorkItemID:              valueOrEmpty(request.WorkItemId),
		TaskID:                  valueOrEmpty(request.TaskId),
		HeadSHA:                 valueOrEmpty(request.HeadSha),
		QuietWhenUnchanged:      request.QuietWhenUnchanged,
		FailLoudOnMissingSource: request.FailLoudOnMissingSource,
	})
	if a.writeReminderError(c, "upsert watch-pr Routine", err) {
		return
	}
	a.finishPublicRoutineMutation(c, result, true, false)
}

func (a *App) stopRoomWatchPrRoutine(c *gin.Context) {
	var request httpapi.RoutineWatchPrStopRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Watch-PR stop input is invalid")
		return
	}
	caller := reminder.HumanCaller(currentPrincipal(c).Session.AccountID)
	stopped, err := a.reminders.StopWatchPR(c, caller, c.Param("roomId"), "", nil, reminder.WatchPRStopInput{
		PR:             request.Pr,
		MentionActorID: request.MentionActorId,
	})
	if a.writeReminderError(c, "stop watch-pr Routine", err) {
		return
	}
	resp := httpapi.RoutineWatchPrStopResponse{
		Stopped:   stopped.Stopped,
		PrSubject: stopped.PRSubject,
	}
	if stopped.RoutineID != "" {
		id := stopped.RoutineID
		resp.RoutineId = &id
	}
	if stopped.Routine != nil {
		model := reminderModel(*stopped.Routine)
		resp.Routine = &model
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) upsertAgentWatchPrRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentWatchPrRoutineRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "watch_pr_routine")
	if !ok {
		return
	}
	var effortOverride *string
	if request.ReasoningEffortOverride != nil {
		effort := string(*request.ReasoningEffortOverride)
		effortOverride = &effort
	}
	targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId)
	if crossAgent {
		result, err := a.reminders.UpsertWatchPRForTargetAgent(
			c.Request.Context(),
			authority,
			targetAgentID,
			agentauth.IdempotencyKey("watch_pr_routine", request.InvocationId),
			hashRoutineBody(raw),
			reminder.WatchPRUpsertInput{
				PR:                      request.Pr,
				Name:                    valueOrEmpty(request.Name),
				Instruction:             valueOrEmpty(request.Instruction),
				MentionActorID:          request.MentionActorId,
				ModelOverride:           request.ModelOverride,
				ReasoningEffortOverride: effortOverride,
				ForDuration:             valueOrEmpty(request.ForDuration),
				By:                      request.By,
				Timezone:                valueOrEmpty(request.Timezone),
				MaxAttempts:             request.MaxAttempts,
				WorkItemID:              valueOrEmpty(request.WorkItemId),
				TaskID:                  valueOrEmpty(request.TaskId),
				HeadSHA:                 valueOrEmpty(request.HeadSha),
				QuietWhenUnchanged:      request.QuietWhenUnchanged,
				FailLoudOnMissingSource: request.FailLoudOnMissingSource,
			},
		)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		a.finishAgentRoutineWithAutoProvisioning(c, authority, result)
		return
	}
	room, ok := a.resolveAgentRoutineRoom(c, authority)
	if !ok {
		return
	}
	mention := request.MentionActorId
	if mention == nil || *mention == "self" {
		actorID := room.ActorID
		mention = &actorID
	}
	result, err := a.reminders.UpsertWatchPR(
		c.Request.Context(),
		reminder.AgentCaller(room),
		room.RoomID,
		agentauth.IdempotencyKey("watch_pr_routine", request.InvocationId),
		hashRoutineBody(raw),
		reminder.WatchPRUpsertInput{
			PR:                      request.Pr,
			Name:                    valueOrEmpty(request.Name),
			Instruction:             valueOrEmpty(request.Instruction),
			MentionActorID:          mention,
			ModelOverride:           request.ModelOverride,
			ReasoningEffortOverride: effortOverride,
			ForDuration:             valueOrEmpty(request.ForDuration),
			By:                      request.By,
			Timezone:                valueOrEmpty(request.Timezone),
			MaxAttempts:             request.MaxAttempts,
			WorkItemID:              valueOrEmpty(request.WorkItemId),
			TaskID:                  valueOrEmpty(request.TaskId),
			HeadSHA:                 valueOrEmpty(request.HeadSha),
			QuietWhenUnchanged:      request.QuietWhenUnchanged,
			FailLoudOnMissingSource: request.FailLoudOnMissingSource,
		},
	)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	a.finishAgentRoutineWithAutoProvisioning(c, authority, result)
}

func (a *App) stopAgentWatchPrRoutine(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentStopWatchPrRoutineRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "stop_watch_pr_routine")
	if !ok {
		return
	}
	targetAgentID, crossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId)
	if crossAgent {
		stopped, err := a.reminders.StopWatchPRForTargetAgent(
			c.Request.Context(),
			authority,
			targetAgentID,
			agentauth.IdempotencyKey("stop_watch_pr_routine", request.InvocationId),
			hashRoutineBody(raw),
			reminder.WatchPRStopInput{
				PR:             request.Pr,
				MentionActorID: request.MentionActorId,
			},
		)
		if a.writeAgentRoutineError(c, err) {
			return
		}
		writeAgentStopWatchPRResponse(c, stopped)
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
	stopped, err := a.reminders.StopWatchPR(
		c.Request.Context(),
		reminder.AgentCaller(room),
		room.RoomID,
		agentauth.IdempotencyKey("stop_watch_pr_routine", request.InvocationId),
		hashRoutineBody(raw),
		reminder.WatchPRStopInput{
			PR:             request.Pr,
			MentionActorID: mention,
		},
	)
	if a.writeAgentRoutineError(c, err) {
		return
	}
	writeAgentStopWatchPRResponse(c, stopped)
}

func writeAgentStopWatchPRResponse(c *gin.Context, stopped reminder.WatchPRStopResult) {
	resp := teamhubagentapi.AgentStopWatchPrRoutineResponse{
		Stopped:   stopped.Stopped,
		PrSubject: stopped.PRSubject,
	}
	if stopped.RoutineID != "" {
		id := stopped.RoutineID
		resp.RoutineId = &id
	}
	if stopped.Routine != nil {
		model := agentRoutineModel(*stopped.Routine)
		resp.Routine = &model
	}
	c.JSON(http.StatusOK, resp)
}

func routineWatchPrStateModel(state *reminder.WatchPRState) *httpapi.RoutineWatchPrState {
	if state == nil {
		return nil
	}
	model := &httpapi.RoutineWatchPrState{
		PrSubject:    state.PRSubject,
		Attempt:      state.Attempt,
		MaxAttempts:  state.MaxAttempts,
		AwaitingPush: state.AwaitingPush,
	}
	if state.LastHeadSHA != "" {
		sha := state.LastHeadSHA
		model.LastHeadSha = &sha
	}
	if state.PausedReason != "" {
		reason := httpapi.RoutineWatchPrStatePausedReason(state.PausedReason)
		model.PausedReason = &reason
	}
	if state.WorkItemID != "" {
		id := state.WorkItemID
		model.WorkItemId = &id
	}
	if state.TaskID != "" {
		id := state.TaskID
		model.TaskId = &id
	}
	return model
}

func agentWatchPrStateModel(state *reminder.WatchPRState) *teamhubagentapi.AgentWatchPrState {
	if state == nil {
		return nil
	}
	model := &teamhubagentapi.AgentWatchPrState{
		PrSubject:    state.PRSubject,
		Attempt:      state.Attempt,
		MaxAttempts:  state.MaxAttempts,
		AwaitingPush: state.AwaitingPush,
	}
	if state.LastHeadSHA != "" {
		sha := state.LastHeadSHA
		model.LastHeadSha = &sha
	}
	if state.PausedReason != "" {
		reason := teamhubagentapi.AgentWatchPrStatePausedReason(state.PausedReason)
		model.PausedReason = &reason
	}
	if state.WorkItemID != "" {
		id := state.WorkItemID
		model.WorkItemId = &id
	}
	if state.TaskID != "" {
		id := state.TaskID
		model.TaskId = &id
	}
	return model
}
