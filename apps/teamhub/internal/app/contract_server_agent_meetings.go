package app

import (
	"context"
	"errors"
	"net/http"
	"regexp"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	teamhubapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var (
	agentMeetingCursorPattern    = regexp.MustCompile(`^[0-9]{1,9}$`)
	agentMeetingCaptureIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
)

func (a *App) authorizeAgentMeetingsAccess(c *gin.Context, tool string) (agentauth.Authorization, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return agentauth.Authorization{}, false
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, tool)
	if err == nil && (auth.Principal == nil || auth.TenantID == "" || auth.UserArtifactOwnerActorID == "") {
		err = agentauth.ErrForbidden
	}
	if a.writeAgentAuthError(c, "authorize meetings command", err) {
		return agentauth.Authorization{}, false
	}
	return auth, true
}

func (a *App) authorizeAgentMeetings(c *gin.Context, tool string) (agentauth.Authorization, bool) {
	auth, ok := a.authorizeAgentMeetingsAccess(c, tool)
	if !ok {
		return agentauth.Authorization{}, false
	}
	if a.memory == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Personal Memory is not configured")
		return agentauth.Authorization{}, false
	}
	return auth, true
}

// listAgentMeetings lists the Agent owner's personal meetings and summary statuses.
func (a *App) listAgentMeetings(c *gin.Context) {
	auth, ok := a.authorizeAgentMeetings(c, "list_meetings")
	if !ok {
		return
	}
	var input teamhubapi.AgentMeetingListRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10), &input, "request body must contain one object"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Meeting list input is invalid")
		return
	}
	if input.Cursor != nil && !agentMeetingCursorPattern.MatchString(*input.Cursor) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Meeting list cursor is invalid")
		return
	}
	if input.Limit != nil && (*input.Limit < 1 || *input.Limit > 100) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Meeting list limit must be between 1 and 100")
		return
	}
	kind := "meeting"
	page, err := a.memory.ListPersonalMemoryEntries(c.Request.Context(), auth.TenantID, auth.UserArtifactOwnerActorID, &kind, input.Cursor, input.Limit)
	if errors.Is(err, memoryclient.ErrMemoryEntryNotFound) {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, teamhubapi.AgentMeetingListResponse{Items: []teamhubapi.AgentMeetingSummary{}})
		return
	}
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Meeting list could not complete")
		return
	}
	items := make([]teamhubapi.AgentMeetingSummary, 0, len(page.Items))
	for _, entry := range page.Items {
		if entry.Meeting == nil {
			continue
		}
		status := teamhubapi.MeetingSummaryStatusPending
		if entry.Meeting.SummaryReady {
			status = teamhubapi.MeetingSummaryStatusReady
		} else if entry.Meeting.SummaryStatus != nil {
			status = teamhubapi.MeetingSummaryStatus(*entry.Meeting.SummaryStatus)
		}
		canRegenerate := entry.Meeting.CanRegenerate != nil && *entry.Meeting.CanRegenerate
		items = append(items, teamhubapi.AgentMeetingSummary{
			CaptureId:     entry.Meeting.CaptureId,
			Title:         entry.Title,
			Date:          entry.Date,
			StartedAt:     entry.Meeting.StartedAt,
			SummaryReady:  entry.Meeting.SummaryReady,
			SummaryStatus: status,
			CanRegenerate: canRegenerate,
		})
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubapi.AgentMeetingListResponse{
		Items:      items,
		NextCursor: page.NextCursor,
	})
}

// regenerateAgentMeetingSummary queues regeneration of one unavailable meeting
// summary for the Agent's owner.
func (a *App) regenerateAgentMeetingSummary(c *gin.Context) {
	auth, ok := a.authorizeAgentMeetingsAccess(c, "regenerate_meeting_summary")
	if !ok {
		return
	}
	var input teamhubapi.AgentMeetingRegenerateRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10), &input, "request body must contain one object"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Meeting regenerate input is invalid")
		return
	}
	if !agentMeetingCaptureIDPattern.MatchString(input.CaptureId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Meeting capture_id is invalid")
		return
	}
	var memoFused bool
	if a.meetingWorkspace != nil {
		var prepErr error
		memoFused, prepErr = a.meetingWorkspace.PrepareAgentSummaryRegenerate(
			c.Request.Context(),
			auth.TenantID,
			auth.UserArtifactOwnerActorID,
			input.CaptureId,
		)
		switch {
		case errors.Is(prepErr, meetingworkspace.ErrInvalidInput):
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Meeting capture_id is invalid")
			return
		case errors.Is(prepErr, meetingworkspace.ErrNotFound):
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubapi.AgentApiErrorCodeNotFound, "Meeting was not found")
			return
		case errors.Is(prepErr, meetingworkspace.ErrMeetingNotEligible):
			a.writeAgentAPIError(c, http.StatusConflict, teamhubapi.AgentApiErrorCodeConflict, "Meeting summary cannot be regenerated for this recording")
			return
		case prepErr != nil:
			if code := databaseFailureCode(prepErr); code != "" {
				a.log().Warn("database unavailable", "action", "validate agent meeting summary regeneration", "code", code, "request_id", c.GetString("request_id"))
				a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Database is temporarily unavailable")
				return
			}
			a.log().Error("validate agent meeting summary regeneration", "request_id", c.GetString("request_id"), "error", safeErrorLogValue(prepErr))
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Meeting summary regeneration could not complete")
			return
		}
	}
	if a.memory == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Personal Memory is not configured")
		return
	}
	result, err := a.memory.RegenerateMeetingSummary(c.Request.Context(), auth.TenantID, auth.UserArtifactOwnerActorID, input.CaptureId)
	if err != nil {
		switch {
		case errors.Is(err, memoryclient.ErrInvalidMeetingRequest):
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Meeting capture_id is invalid")
		case errors.Is(err, memoryclient.ErrMemoryEntryNotFound):
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubapi.AgentApiErrorCodeNotFound, "Meeting was not found")
		case errors.Is(err, memoryclient.ErrMeetingRegenerationUnavailable):
			a.writeAgentAPIError(c, http.StatusConflict, teamhubapi.AgentApiErrorCodeConflict, "Meeting summary cannot be regenerated for this recording")
		default:
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Meeting summary regeneration could not complete")
		}
		return
	}
	if a.meetingWorkspace != nil && result.SummaryStatus == nodeservicesinternal.MeetingSummaryStatusPending {
		confirmCtx, cancel := context.WithTimeout(context.WithoutCancel(c.Request.Context()), meetingSummaryConfirmTimeout)
		defer cancel()
		if _, confirmErr := a.meetingWorkspace.ConfirmAgentSummaryConfig(
			confirmCtx,
			auth.TenantID,
			auth.UserArtifactOwnerActorID,
			input.CaptureId,
			memoFused,
			result.AcceptedAt,
		); confirmErr != nil {
			if code := databaseFailureCode(confirmErr); code != "" {
				a.log().Warn("database unavailable", "action", "confirm agent meeting summary config", "code", code, "request_id", c.GetString("request_id"))
				a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Database is temporarily unavailable")
				return
			}
			a.log().Error("confirm agent meeting summary config", "request_id", c.GetString("request_id"), "error", safeErrorLogValue(confirmErr))
			a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubapi.AgentApiErrorCodeInternalError, "Meeting summary regeneration could not complete")
			return
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubapi.MeetingSummaryRegenerateResult{
		CaptureId:     result.CaptureId,
		SummaryStatus: teamhubapi.MeetingSummaryStatus(result.SummaryStatus),
	})
}
