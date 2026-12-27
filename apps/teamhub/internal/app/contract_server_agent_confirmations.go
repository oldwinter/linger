package app

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func (a *App) getAgentConfirmationStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "confirmation_status_get")
	if !ok {
		return
	}

	requestID := strings.TrimSpace(c.Param("requestId"))
	if !cliOperationIDPattern.MatchString(requestID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Confirmation request_id format is invalid")
		return
	}
	if auth.Principal == nil ||
		strings.TrimSpace(auth.TenantID) == "" ||
		strings.TrimSpace(auth.AgentActorID) == "" {
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Confirmation request was not found")
		return
	}

	record, err := a.lookupAgentConfirmationStatus(c.Request.Context(), typedcard.AgentConfirmationLookup{
		TenantID:       auth.TenantID,
		AgentActorID:   auth.AgentActorID,
		SponsorActorID: auth.SponsorActorID,
		AlterEgoTaskID: auth.ParticipantTaskID,
		DecisionID:     requestID,
	})
	if err != nil {
		if errors.Is(err, typedcard.ErrNotFound) || errors.Is(err, typedcard.ErrForbidden) {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Confirmation request was not found")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Confirmation status lookup is temporarily unavailable")
		return
	}

	action := truncateRunesStr(SanitizeAgentSensitiveText(strings.TrimSpace(record.Action)), 128)
	if action == "" {
		action = "confirmation"
	}
	status := teamhubagentapi.AgentConfirmationStatus(strings.TrimSpace(record.Status))
	if !status.Valid() {
		status = teamhubagentapi.AgentConfirmationStatusExpired
	}

	resp := teamhubagentapi.AgentConfirmationStatusResponse{
		RequestId: requestID,
		Action:    action,
		Status:    status,
		CreatedAt: record.CreatedAt.UTC(),
	}
	if record.DecidedAt != nil && !record.DecidedAt.IsZero() {
		ts := record.DecidedAt.UTC()
		resp.DecidedAt = &ts
	}
	if record.ExpiresAt != nil && !record.ExpiresAt.IsZero() {
		ts := record.ExpiresAt.UTC()
		resp.ExpiresAt = &ts
	}
	if execRaw := strings.TrimSpace(record.ExecutionStatus); execRaw != "" {
		execStatus := teamhubagentapi.AgentConfirmationExecutionStatus(execRaw)
		if execStatus.Valid() {
			resp.ExecutionStatus = &execStatus
		}
	}
	if summary := truncateRunesStr(SanitizeAgentSensitiveText(strings.TrimSpace(record.Summary)), 512); summary != "" {
		resp.Summary = &summary
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) lookupAgentConfirmationStatus(
	ctx context.Context,
	lookup typedcard.AgentConfirmationLookup,
) (typedcard.AgentConfirmationStatus, error) {
	if a.agentConfirmationStatusLookup != nil {
		return a.agentConfirmationStatusLookup(ctx, lookup)
	}
	if a.typedCards == nil {
		return typedcard.AgentConfirmationStatus{}, errors.New("typed card service is unavailable")
	}
	return a.typedCards.GetAgentConfirmationStatus(ctx, lookup)
}
