package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	getLookAroundConfigAction        = "get_look_around_config"
	updateLookAroundConfigAction     = "update_look_around_config"
	triggerLookAroundRunAction       = "trigger_look_around_run"
	listLookAroundSuggestionsAction  = "list_look_around_suggestions"
	createLookAroundSuggestionAction = "create_look_around_suggestion"
)

func (a *App) registerLookAround(cfg config.Config, deps Deps) {
	runner := deps.LookAroundRunner
	var prober lookaround.SweepProber
	if runner == nil && cfg.NodeServicesURL != "" && cfg.NodeServicesInternalToken != "" {
		liveRunner := lookaround.NewLiveRunner(
			a.pool,
			cfg.NodeServicesURL,
			cfg.NodeServicesInternalToken,
			nil,
			a.logger,
		)
		runner = liveRunner.Run
		prober = liveRunner.Probe
	}
	a.lookAround = lookaround.New(a.pool, a.workItems, runner, a.logger)
	if prober != nil {
		a.lookAround.SetProber(prober)
	}
}

func (a *App) addLookAroundJobs(features *featureSet) {
	if a.lookAround == nil {
		return
	}
	lookaround.AddJobWorkers(features.workers, features.queues, a.lookAround)
	features.resume = append(features.resume, a.lookAround.ResumeInterruptedRuns)
}

func (a *App) getAgentLookAroundConfig(c *gin.Context) {
	cfg, err := a.lookAround.GetConfig(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"))
	if a.writeLookAroundError(c, "get Agent Look Around config", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, cfg)
}

func (a *App) updateAgentLookAroundConfig(c *gin.Context) {
	var request httpapi.AgentLookAroundConfigUpdateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Look Around configuration update is invalid")
		return
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreLookAround, c.Param("agentId"), "Before updating Look Around config")
	cfg, err := a.lookAround.UpdateConfig(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"), request)
	if a.writeLookAroundError(c, "update Agent Look Around config", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, cfg)
}

func (a *App) triggerAgentLookAroundRun(c *gin.Context) {
	receipt, err := a.lookAround.TriggerRun(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"))
	if a.writeLookAroundError(c, "trigger Agent Look Around sweep", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, receipt)
}

func (a *App) listAgentLookAroundSuggestions(c *gin.Context) {
	list, err := a.lookAround.ListSuggestions(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Query("status"),
	)
	if a.writeLookAroundError(c, "list Agent Look Around suggestions", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, list)
}

func (a *App) promoteAgentLookAroundSuggestion(c *gin.Context) {
	result, err := a.lookAround.PromoteSuggestion(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("suggestionId"),
	)
	if a.writeLookAroundError(c, "promote Agent Look Around suggestion", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) dismissAgentLookAroundSuggestion(c *gin.Context) {
	result, err := a.lookAround.DismissSuggestion(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("suggestionId"),
	)
	if a.writeLookAroundError(c, "dismiss Agent Look Around suggestion", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) snoozeAgentLookAroundSuggestion(c *gin.Context) {
	var request httpapi.AgentLookAroundSuggestionSnoozeRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeJSON(c, &request); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Snooze request is invalid")
			return
		}
	}
	result, err := a.lookAround.SnoozeSuggestion(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("suggestionId"),
		request,
	)
	if a.writeLookAroundError(c, "snooze Agent Look Around suggestion", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) getAgentCliLookAroundConfig(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, getLookAroundConfigAction)
	if a.writeAgentAuthError(c, "authorize get Look Around config", err) {
		return
	}
	cfg, err := a.lookAround.GetConfigForAgent(c.Request.Context(), auth, c.Query("agent_id"))
	if a.writeAgentLookAroundError(c, "get Agent CLI Look Around config", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, cfg)
}

func (a *App) updateAgentCliLookAroundConfig(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, updateLookAroundConfigAction)
	if a.writeAgentAuthError(c, "authorize update Look Around config", err) {
		return
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Updating Look Around configuration is forbidden in an external non-Owner context")
		return
	}
	var request api.AgentLookAroundConfigUpdateRequest
	if decodeJSON(c, &request) != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Look Around configuration update is invalid")
		return
	}
	cfg, err := a.lookAround.UpdateConfigForAgent(c.Request.Context(), auth, c.Query("agent_id"), request)
	if a.writeAgentLookAroundError(c, "update Agent CLI Look Around config", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, cfg)
}

func (a *App) triggerAgentCliLookAroundRun(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, triggerLookAroundRunAction)
	if a.writeAgentAuthError(c, "authorize trigger Look Around sweep", err) {
		return
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Triggering Look Around sweeps is forbidden in an external non-Owner context")
		return
	}
	if !a.rejectEmptyAgentBodyExecutionClaims(c) {
		return
	}
	receipt, err := a.lookAround.TriggerRunForAgent(c.Request.Context(), auth, c.Query("agent_id"))
	if a.writeAgentLookAroundError(c, "trigger Agent CLI Look Around sweep", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, receipt)
}

func (a *App) listAgentCliLookAroundSuggestions(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, listLookAroundSuggestionsAction)
	if a.writeAgentAuthError(c, "authorize list Look Around suggestions", err) {
		return
	}
	list, err := a.lookAround.ListSuggestionsForAgent(c.Request.Context(), auth, c.Query("agent_id"), c.Query("status"))
	if a.writeAgentLookAroundError(c, "list Agent CLI Look Around suggestions", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, list)
}

func (a *App) createAgentCliLookAroundSuggestion(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, createLookAroundSuggestionAction)
	if a.writeAgentAuthError(c, "authorize create Look Around suggestion", err) {
		return
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Creating Look Around suggestions is forbidden in an external non-Owner context")
		return
	}
	var request api.AgentLookAroundSuggestionCreateRequest
	if decodeJSON(c, &request) != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Look Around suggestion payload is invalid")
		return
	}
	result, err := a.lookAround.CreateSuggestionForAgent(c.Request.Context(), auth, request)
	if a.writeAgentLookAroundError(c, "create Agent CLI Look Around suggestion", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) writeLookAroundError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, lookaround.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, lookaround.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Agent's sponsor can manage its Look Around configuration or suggestions")
	case errors.Is(err, lookaround.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Agent or Look Around suggestion was not found")
	case errors.Is(err, lookaround.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", err.Error())
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) writeAgentLookAroundError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, lookaround.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, err.Error())
	case errors.Is(err, lookaround.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Agent is not authorized for this Look Around action")
	case errors.Is(err, lookaround.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Look Around resource was not found")
	case errors.Is(err, lookaround.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeVersionConflict, err.Error())
	default:
		a.logger.Error("look_around.agent_cli_failed", "action", action, "request_id", c.GetString("request_id"), "error", err)
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Look Around operation failed")
	}
	return true
}
