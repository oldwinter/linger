package app

import (
	"errors"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// resumeRoomRun manually resumes an interrupted Room Run without duplicating
// chat messages, resetting the automatic crash-loop breaker for this manual
// trigger and ensuring idempotency per request_id.
func (a *App) resumeRoomRun(c *gin.Context) {
	roomID := c.Param("roomId")
	runID := c.Param("runId")
	row, err := a.collaboration.RoomRun(c.Request.Context(), currentPrincipal(c).Session.AccountID, roomID, runID)
	if a.notFoundOrError(c, "authorize Room execution control", err) {
		return
	}
	var request httpapi.RoomRunResumeRequest
	if decodeJSON(c, &request) != nil || !validResumeRequestID(request.RequestId) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Resume request ID is required")
		return
	}
	if a.restartResume == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RESTART_RESUME_UNAVAILABLE", "Restart-resume recovery is unavailable")
		return
	}
	result, err := a.restartResume.ManualResumeRun(c.Request.Context(), row.TenantID, roomID, runID, request.RequestId)
	switch {
	case errors.Is(err, restartresume.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Resume request is invalid")
		return
	case errors.Is(err, restartresume.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "resource was not found")
		return
	case errors.Is(err, restartresume.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", "The Run cannot be resumed right now")
		return
	case err != nil:
		a.internalError(c, "resume interrupted Room Run", err)
		return
	}
	resp := httpapi.RoomRunResumeResult{
		SourceRunId: result.SourceRunID,
		Status:      httpapi.RoomRunResumeResultStatus(result.Status),
	}
	if result.ResumedRunID != "" {
		resumedID := result.ResumedRunID
		resp.ResumedRunId = &resumedID
	}
	if result.AgentActorID != "" {
		actorID := result.AgentActorID
		resp.AgentActorId = &actorID
	}
	if result.RecoveryOrigin != "" {
		origin := httpapi.RoomRunRecoveryOrigin(result.RecoveryOrigin)
		resp.RecoveryOrigin = &origin
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) getRestartResumeSettings(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	if a.restartResume == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RESTART_RESUME_UNAVAILABLE", "Restart-resume recovery is unavailable")
		return
	}
	settings, err := a.restartResume.GetSettings(c.Request.Context(), tenantID)
	if err != nil {
		a.internalError(c, "read restart-resume settings", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, restartResumeSettingsModel(settings))
}

func (a *App) updateRestartResumeSettings(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	if a.cfg.Enterprise.Mode {
		p := currentPrincipal(c)
		switch p.OrgRole {
		case ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin:
		default:
			a.recordEnterpriseAccessDenied(c, p, "member_admin_route_denied")
			a.writeError(c, http.StatusForbidden, "FORBIDDEN", "your organization role does not permit modifying organization-shared settings")
			return
		}
	}
	if a.restartResume == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RESTART_RESUME_UNAVAILABLE", "Restart-resume recovery is unavailable")
		return
	}
	var body httpapi.RestartResumeSettingsUpdateRequest
	if decodeJSON(c, &body) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Restart-resume settings request is invalid")
		return
	}
	updated, err := a.restartResume.UpdateSettings(c.Request.Context(), tenantID, restartresume.SettingsUpdate{
		Enabled:                body.Enabled,
		StalenessWindowMinutes: body.StalenessWindowMinutes,
		MaxAutoAttempts:        body.MaxAutoAttempts,
		MaxConcurrentResumes:   body.MaxConcurrentResumes,
		ResumeAfterManualQuit:  body.ResumeAfterManualQuit,
	})
	if errors.Is(err, restartresume.ErrInvalid) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Restart-resume settings are out of range")
		return
	}
	if err != nil {
		a.internalError(c, "update restart-resume settings", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, restartResumeSettingsModel(updated))
}

func (a *App) reportRestartResumeShutdownHint(c *gin.Context) {
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	if a.restartResume == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RESTART_RESUME_UNAVAILABLE", "Restart-resume recovery is unavailable")
		return
	}
	var body httpapi.RestartResumeShutdownHintRequest
	if decodeJSON(c, &body) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Shutdown hint request is invalid")
		return
	}
	hint, err := a.restartResume.RecordShutdownHint(c.Request.Context(), tenantID, humanActorID, stringValue(body.ComputerId), string(body.Cause))
	if errors.Is(err, restartresume.ErrInvalid) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Shutdown hint request is invalid")
		return
	}
	if errors.Is(err, restartresume.ErrNotFound) {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "resource was not found")
		return
	}
	if err != nil {
		a.internalError(c, "record restart-resume shutdown hint", err)
		return
	}
	c.JSON(http.StatusOK, httpapi.RestartResumeShutdownHintResult{
		HintId:     hint.ID,
		Cause:      httpapi.RestartResumeShutdownHintCause(hint.Cause),
		ReportedAt: hint.ReportedAt,
		ExpiresAt:  hint.ExpiresAt,
	})
}

func validResumeRequestID(id string) bool {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" || len(id) > 256 || !utf8.ValidString(id) {
		return false
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func restartResumeSettingsModel(settings restartresume.Settings) httpapi.RestartResumeSettings {
	return httpapi.RestartResumeSettings{
		Enabled:                settings.Enabled,
		StalenessWindowMinutes: settings.StalenessWindowMinutes,
		MaxAutoAttempts:        settings.MaxAutoAttempts,
		MaxConcurrentResumes:   settings.MaxConcurrentResumes,
		ResumeAfterManualQuit:  settings.ResumeAfterManualQuit,
		UpdatedAt:              settings.UpdatedAt,
	}
}
