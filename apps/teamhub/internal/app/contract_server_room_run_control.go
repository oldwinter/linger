package app

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getTenantRoomActivity(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	activity, err := a.collaboration.TenantRoomActivity(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.notFoundOrError(c, "load Room activity", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, activity)
}

func (a *App) dismissTenantFailedRoomRuns(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if c.Request.Body == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "run_ids must contain 1 to 200 valid Run IDs")
		return
	}
	rawBody, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20))
	if err != nil || !utf8.Valid(rawBody) || jsonContainsNUL(rawBody) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid JSON request body")
		return
	}
	var request httpapi.DismissTenantFailedRoomRunsRequest
	if err := decodeStrictJSON(bytes.NewReader(rawBody), &request, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid failed Run dismissal request")
		return
	}
	dismissedCount, err := a.collaboration.DismissTenantFailedRoomRuns(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
		request.RunIds,
	)
	if errors.Is(err, collaboration.ErrInvalidDismissFailedRuns) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "run_ids must contain 1 to 200 valid Run IDs")
		return
	}
	if a.notFoundOrError(c, "dismiss failed Room Runs", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.DismissTenantFailedRoomRunsResponse{
		DismissedCount: dismissedCount,
	})
}

func (a *App) getTenantUsageSummary(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	params := contractParams[httpapi.GetTenantUsageSummaryParams](c)
	rangeVal := httpapi.TenantUsageSummaryRange7d
	if params.Range != nil && strings.TrimSpace(string(*params.Range)) != "" {
		switch *params.Range {
		case httpapi.TenantUsageSummaryRange7d, httpapi.TenantUsageSummaryRange30d, httpapi.TenantUsageSummaryRange90d:
			rangeVal = *params.Range
		default:
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "range must be 7d, 30d, or 90d")
			return
		}
	}
	summary, err := a.collaboration.TenantUsageSummary(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
		rangeVal,
		stringValue(params.AgentActorId),
		stringValue(params.RoomId),
	)
	if a.notFoundOrError(c, "load Tenant usage summary", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, summary)
}

// listRoomBackgroundTasks lists the background Tasks this Room's Meta
// delegated that are still running, for the indicator above the composer.
func (a *App) listRoomBackgroundTasks(c *gin.Context) {
	items, err := a.collaboration.RoomBackgroundTasks(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("roomId"))
	if a.notFoundOrError(c, "authorize Room execution control", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.RoomBackgroundTaskList{Items: items})
}

// cancelRoomBackgroundTask stops one Task running for the Room on a Human
// member's request; the Task stays resumable by its Meta.
func (a *App) cancelRoomBackgroundTask(c *gin.Context) {
	taskID := c.Param("taskId")
	status, err := a.taskDelegation.CancelFromRoom(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("roomId"), taskID)
	switch {
	case errors.Is(err, taskdelegation.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Room was not found")
		return
	case errors.Is(err, taskdelegation.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", "The Task changed at the same time; retry")
		return
	case a.notFoundOrError(c, "cancel Room background Task", err):
		return
	}
	c.JSON(http.StatusOK, httpapi.RoomBackgroundTaskCancelResult{TaskId: taskID, Status: httpapi.RoomBackgroundTaskCancelResultStatus(status)})
}

func (a *App) cancelRoomRun(c *gin.Context) {
	roomID := c.Param("roomId")
	runID := c.Param("runId")
	row, err := a.collaboration.RoomRunForControl(c.Request.Context(), currentPrincipal(c).Session.AccountID, roomID, runID)
	if a.notFoundOrError(c, "authorize Room execution control", err) {
		return
	}
	var request httpapi.RoomRunCancelRequest
	if err := c.ShouldBindJSON(&request); err != nil || strings.TrimSpace(request.RequestId) == "" || len(request.RequestId) > 256 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "A request ID is required")
		return
	}
	if row.Status != "queued" && row.Status != "running" {
		c.JSON(http.StatusOK, httpapi.RoomRunCancelResult{RunId: runID, Status: "already_terminal", AgentActorId: row.AgentActorID, MessageIds: row.MessageIds})
		return
	}
	gateway, ok := a.agentManagement.(roomagent.RunManagement)
	if !ok {
		a.writeError(c, http.StatusServiceUnavailable, "RUN_CANCEL_UNAVAILABLE", "Cancellation is not confirmed; check the execution status")
		return
	}
	result, err := gateway.CancelRun(c.Request.Context(), roomagent.RunCancelCommand{RequestID: request.RequestId, RunID: runID, AgentID: row.AgentManagementID, RoomID: row.ContextRoomID.String})
	if err != nil || (result.Status != "cancel_requested" && result.Status != "canceled" && result.Status != "already_terminal") {
		a.writeError(c, http.StatusServiceUnavailable, "RUN_CANCEL_UNCONFIRMED", "Cancellation is not confirmed; check the execution status")
		return
	}
	c.JSON(http.StatusOK, httpapi.RoomRunCancelResult{RunId: runID, Status: httpapi.RoomRunCancelResultStatus(result.Status), AgentActorId: row.AgentActorID, MessageIds: row.MessageIds})
}

// redeliverRoomRunUnconfirmedInputs resends a finished Run's follow-ups whose
// delivery ended unconfirmed to the same Agent, without a new Message.
func (a *App) redeliverRoomRunUnconfirmedInputs(c *gin.Context) {
	roomID := c.Param("roomId")
	runID := c.Param("runId")
	row, err := a.collaboration.RoomRunForControl(c.Request.Context(), currentPrincipal(c).Session.AccountID, roomID, runID)
	if a.notFoundOrError(c, "authorize Room execution control", err) {
		return
	}
	result := httpapi.RoomRunRedeliverResult{RunId: runID, Status: httpapi.NothingToRedeliver}
	if row.Status == "queued" || row.Status == "running" {
		c.JSON(http.StatusOK, result)
		return
	}
	count, err := a.agentRuntimeState.RedeliverUnconfirmedRunInputs(c.Request.Context(), runID)
	if errors.Is(err, agentruntimestate.ErrNotFound) {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "resource was not found")
		return
	}
	if err != nil {
		a.internalError(c, "redeliver unconfirmed Run inputs", err)
		return
	}
	if count > 0 {
		result.Status = httpapi.Redelivered
		result.RedeliveredCount = count
	}
	c.JSON(http.StatusOK, result)
}

// listRoomQueuedMessages lists unclaimed queued Human conversation Messages in
// the Room or Thread, oldest first, for the composer queue bar.
func (a *App) listRoomQueuedMessages(c *gin.Context) {
	items, err := a.collaboration.RoomQueuedMessages(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("roomId"))
	if a.notFoundOrError(c, "load Room queued Messages", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.RoomQueuedMessageList{Items: items})
}

// steerRoomQueuedMessage promotes an unclaimed queued Human conversation
// Message into steering on active running Agent Runs for the Room or Thread.
func (a *App) steerRoomQueuedMessage(c *gin.Context) {
	roomID := c.Param("roomId")
	messageID := c.Param("messageId")
	authority, err := a.collaboration.RoomQueuedMessageAuthority(c.Request.Context(), currentPrincipal(c).Session.AccountID, roomID, messageID)
	if a.notFoundOrError(c, "authorize Room queued Message steer", err) {
		return
	}
	if !authority.Allowed {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the message author or a room owner can steer a queued message")
		return
	}
	outcome, err := a.agentRuntimeState.PromoteQueuedRoomMessageToSteer(c.Request.Context(), authority.TenantID, authority.RoomID, authority.CallerActorID, authority.MessageID)
	if errors.Is(err, agentruntimestate.ErrSteerForbidden) {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only a room owner, the agent sponsor, or the active run's author can steer a running run")
		return
	}
	if err != nil {
		a.internalError(c, "promote queued Room Message to steer", err)
		return
	}
	c.JSON(http.StatusOK, httpapi.RoomQueuedMessageSteerResult{
		MessageId:    messageID,
		Status:       httpapi.RoomQueuedMessageSteerResultStatus(outcome.Status),
		SteeredCount: outcome.SteeredCount,
	})
}

// cancelRoomQueuedMessage withdraws an unclaimed queued Human conversation
// Message before an Agent claims it.
func (a *App) cancelRoomQueuedMessage(c *gin.Context) {
	roomID := c.Param("roomId")
	messageID := c.Param("messageId")
	authority, err := a.collaboration.RoomQueuedMessageAuthority(c.Request.Context(), currentPrincipal(c).Session.AccountID, roomID, messageID)
	if a.notFoundOrError(c, "authorize Room queued Message cancel", err) {
		return
	}
	if !authority.Allowed {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the message author or a room owner can cancel a queued message")
		return
	}
	outcome, err := a.agentRuntimeState.CancelQueuedRoomMessage(c.Request.Context(), authority.TenantID, authority.RoomID, authority.MessageID)
	if err != nil {
		a.internalError(c, "cancel queued Room Message", err)
		return
	}
	c.JSON(http.StatusOK, httpapi.RoomQueuedMessageCancelResult{
		MessageId:     messageID,
		Status:        httpapi.RoomQueuedMessageCancelResultStatus(outcome.Status),
		CanceledCount: outcome.CanceledCount,
	})
}
