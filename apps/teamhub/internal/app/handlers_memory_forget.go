package app

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) forgetTenantMemory(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	var request httpapi.ForgetMemoryRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid memory forget request")
		return
	}
	result, err := a.agentRuntimeState.ForgetTenantMemory(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		request,
	)
	if a.writeTenantAgentMemoryError(c, "forget memory", err) {
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) forgetAgentMemory(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "forget_memory")
	if !ok {
		return
	}
	var request api.ForgetMemoryRequest
	if !a.decodeAgentFacadeJSON(c, &request, false) {
		return
	}
	ownerActorID := strings.TrimSpace(auth.UserArtifactOwnerActorID)
	if ownerActorID == "" {
		ownerActorID = strings.TrimSpace(auth.SponsorActorID)
	}
	if ownerActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Memory forget requires an owner-bound Another Me context")
		return
	}
	scope := httpapi.MemoryForgetScopeAll
	if request.Scope != nil {
		scope = httpapi.MemoryForgetScope(*request.Scope)
	}
	targetAgentID := ""
	if request.AgentId != nil {
		targetAgentID = strings.TrimSpace(*request.AgentId)
	}
	reason := ""
	if request.Reason != nil {
		reason = strings.TrimSpace(*request.Reason)
	}
	result, err := a.agentRuntimeState.ForgetMemory(c.Request.Context(), agentruntimestate.ForgetMemoryInput{
		TenantID:            auth.TenantID,
		OwnerActorID:        ownerActorID,
		CallerActorID:       auth.AgentActorID,
		DefaultAgentActorID: auth.AgentActorID,
		Fact:                request.Fact,
		Scope:               scope,
		TargetAgentID:       targetAgentID,
		Reason:              reason,
	})
	switch {
	case err == nil:
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, result)
	case errors.Is(err, agentruntimestate.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Memory forget request is invalid")
	case errors.Is(err, agentruntimestate.ErrMemoryForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Only the Agent Sponsor can modify this Agent's memory")
	case errors.Is(err, agentruntimestate.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Target Agent memory was not found")
	case errors.Is(err, agentruntimestate.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeVersionConflict, "Agent memory changed concurrently; retry")
	default:
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Memory forget could not be completed")
	}
}
