package app

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) listTenantAgentTemplates(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	var category *httpapi.AgentTemplateCategory
	if raw := strings.TrimSpace(c.Query("category")); raw != "" {
		parsed := httpapi.AgentTemplateCategory(raw)
		if !agentregistry.ValidTemplateCategory(parsed) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "template category is invalid")
			return
		}
		category = &parsed
	}
	query := strings.TrimSpace(c.Query("q"))
	if len(query) > 120 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "template query is too long")
		return
	}
	items, err := agentregistry.ListTemplates(category, query)
	if err != nil {
		a.internalError(c, "list Agent templates", err)
		return
	}
	c.JSON(http.StatusOK, httpapi.AgentTemplateListResponse{Items: items})
}

func (a *App) listAgentTemplates(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var request api.AgentTemplateListRequest
	if !a.decodeAgentRequest(c, &request) {
		return
	}
	if _, err := a.agentAuth.Authorize(c.Request.Context(), token, "list_agent_templates"); err != nil {
		a.writeAgentAuthError(c, "list Agent templates", err)
		return
	}
	var category *httpapi.AgentTemplateCategory
	if request.Category != nil && strings.TrimSpace(string(*request.Category)) != "" {
		parsed := httpapi.AgentTemplateCategory(strings.TrimSpace(string(*request.Category)))
		if !agentregistry.ValidTemplateCategory(parsed) {
			a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Template category is invalid")
			return
		}
		category = &parsed
	}
	query := ""
	if request.Q != nil {
		query = strings.TrimSpace(*request.Q)
		if len(query) > 120 {
			a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Template query is too long")
			return
		}
	}
	items, err := agentregistry.ListTemplates(category, query)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Agent templates are temporarily unavailable")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.AgentTemplateListResponse{Items: items})
}

func (a *App) getTenantAgentMemory(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	state, err := a.agentRuntimeState.GetTenantAgentMemory(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
	)
	if a.writeTenantAgentMemoryError(c, "read Agent memory", err) {
		return
	}
	c.JSON(http.StatusOK, state)
}

func (a *App) updateTenantAgentMemory(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	var request httpapi.AgentMemoryUpdateRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Agent memory update request")
		return
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreMemoryEdit, c.Param("agentId"), "Before editing Agent memory")
	response, err := a.agentRuntimeState.UpdateTenantAgentMemory(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		request,
	)
	if a.writeTenantAgentMemoryError(c, "update Agent memory", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	c.JSON(http.StatusOK, response)
}

func (a *App) listTenantAgentMemoryHistory(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	limit := int32(30)
	if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
		parsed, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || parsed < 1 || parsed > 100 {
			a.writeError(c, http.StatusBadRequest, "INVALID_PAGE", "invalid pagination parameters")
			return
		}
		limit = int32(parsed)
	}
	cursor := strings.TrimSpace(c.Query("cursor"))
	response, err := a.agentRuntimeState.ListTenantAgentMemoryHistory(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		cursor,
		limit,
	)
	if a.writeTenantAgentMemoryError(c, "list Agent memory history", err) {
		return
	}
	c.JSON(http.StatusOK, response)
}

func (a *App) undoTenantAgentMemory(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	var request httpapi.AgentMemoryUndoRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Agent memory undo request")
		return
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreMemoryEdit, c.Param("agentId"), "Before undoing Agent memory")
	response, err := a.agentRuntimeState.UndoTenantAgentMemory(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		request,
	)
	if a.writeTenantAgentMemoryError(c, "undo Agent memory", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	c.JSON(http.StatusOK, response)
}

func (a *App) writeTenantAgentMemoryError(c *gin.Context, action string, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, agentruntimestate.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Agent memory request")
	case errors.Is(err, agentruntimestate.ErrMemoryForbidden):
		a.writeError(c, http.StatusForbidden, "AGENT_SPONSOR_REQUIRED", "only the Agent Sponsor can view or edit this Agent's memory")
	case errors.Is(err, agentruntimestate.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "AGENT_MEMORY_NOT_FOUND", "Agent memory or revision was not found")
	case errors.Is(err, agentruntimestate.ErrMemoryLocked):
		a.writeError(c, http.StatusConflict, "MEMORY_SOURCE_LOCKED", "Undo the saved decision before changing its source lines.")
	case errors.Is(err, agentruntimestate.ErrConflict):
		a.writeError(c, http.StatusConflict, "MEMORY_REVISION_CONFLICT", "Agent memory changed concurrently; reload and retry")
	default:
		a.internalError(c, action, err)
	}
	return true
}
