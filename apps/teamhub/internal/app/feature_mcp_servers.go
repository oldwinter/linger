package app

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const listMCPServersAction = "list_mcp_servers"

type agentMCPServerMutationService interface {
	LookupAgentServerNameForWrite(ctx context.Context, accountID, tenantID, agentActorID, mcpServerID string) (string, error)
	UpdateAgentServer(ctx context.Context, accountID, tenantID, agentActorID, mcpServerID string, req httpapi.AgentMcpServerUpdateRequest) (httpapi.AgentMcpServer, error)
}

func (a *App) mcpServerMutator() agentMCPServerMutationService {
	if a.agentMCPServerMutator != nil {
		return a.agentMCPServerMutator
	}
	if a.mcpServers != nil {
		return a.mcpServers
	}
	return nil
}

func (a *App) registerMCPServers(cfg config.Config) error {
	box, err := secretBox(cfg.ExternalApps.SecretEncryptionKey)
	if err != nil {
		return err
	}
	var revoker mcpserver.RelayRevoker
	if mgmt, ok := a.agentManagement.(roomagent.LocalMCPRelayManagement); ok {
		revoker = mgmt
	}
	a.mcpServers = mcpserver.New(a.pool, box, revoker, a.logger)
	return nil
}

func (a *App) listAgentMcpServers(c *gin.Context) {
	list, err := a.mcpServers.ListAgentServers(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"))
	if a.writeMCPServerError(c, "list Agent MCP servers", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, list)
}

func (a *App) createAgentMcpServer(c *gin.Context) {
	var request httpapi.AgentMcpServerCreateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "MCP server request is invalid")
		return
	}
	if a.cfg.Enterprise.Mode && a.enterprise != nil {
		if err := a.enterprise.EnforceMCPPolicy(c.Request.Context(), c.Param("tenantId"), request.Name, enterpriseActorFromContext(c)); err != nil {
			a.writeEnterpriseError(c, "enforce enterprise MCP policy", err)
			return
		}
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreMCPEdit, c.Param("agentId"), "Before adding MCP server")
	created, err := a.mcpServers.CreateAgentServer(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"), request)
	if a.writeMCPServerError(c, "create Agent MCP server", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, created)
}

func (a *App) resolveAgentMcpServerPolicyName(
	c *gin.Context,
	mutator agentMCPServerMutationService,
	request httpapi.AgentMcpServerUpdateRequest,
) (string, bool) {
	if request.Name != nil {
		trimmed := strings.TrimSpace(*request.Name)
		if trimmed == "" {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "MCP server name cannot be empty")
			return "", false
		}
		return trimmed, true
	}
	if mutator == nil {
		a.internalError(c, "lookup Agent MCP server", errors.New("MCP server service is not configured"))
		return "", false
	}
	name, err := mutator.LookupAgentServerNameForWrite(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("mcpServerId"),
	)
	if a.writeMCPServerError(c, "lookup Agent MCP server", err) {
		return "", false
	}
	return name, true
}

func (a *App) updateAgentMcpServer(c *gin.Context) {
	var request httpapi.AgentMcpServerUpdateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "MCP server update request is invalid")
		return
	}
	mutator := a.mcpServerMutator()
	if a.cfg.Enterprise.Mode && a.enterprise != nil {
		serverName, ok := a.resolveAgentMcpServerPolicyName(c, mutator, request)
		if !ok {
			return
		}
		if err := a.enterprise.EnforceMCPPolicy(c.Request.Context(), c.Param("tenantId"), serverName, enterpriseActorFromContext(c)); err != nil {
			a.writeEnterpriseError(c, "enforce enterprise MCP policy", err)
			return
		}
	}
	if mutator == nil {
		a.internalError(c, "update Agent MCP server", errors.New("MCP server service is not configured"))
		return
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreMCPEdit, c.Param("agentId"), "Before updating MCP server")
	updated, err := mutator.UpdateAgentServer(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"), c.Param("mcpServerId"), request)
	if a.writeMCPServerError(c, "update Agent MCP server", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, updated)
}

func (a *App) deleteAgentMcpServer(c *gin.Context) {
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreMCPEdit, c.Param("agentId"), "Before removing MCP server")
	err := a.mcpServers.DeleteAgentServer(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"), c.Param("mcpServerId"))
	if a.writeMCPServerError(c, "delete Agent MCP server", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	c.Status(http.StatusNoContent)
}

func (a *App) updateAgentMcpSettings(c *gin.Context) {
	var request httpapi.AgentMcpSettingsUpdateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "MCP settings request is invalid")
		return
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreMCPEdit, c.Param("agentId"), "Before updating MCP inheritance")
	updated, err := a.mcpServers.SetAgentInheritShared(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("agentId"), request.InheritSharedMcps)
	if a.writeMCPServerError(c, "update Agent MCP settings", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, updated)
}

func (a *App) listTenantSharedMcpServers(c *gin.Context) {
	list, err := a.mcpServers.ListTenantSharedServers(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"))
	if a.writeMCPServerError(c, "list Tenant shared MCP servers", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, list)
}

func (a *App) createTenantSharedMcpServer(c *gin.Context) {
	if !a.requireEnterpriseOrgAdmin(c, "shared_mcp_write_denied", "only organization administrators can manage shared MCP servers") {
		return
	}
	var request httpapi.AgentMcpServerCreateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Shared MCP server request is invalid")
		return
	}
	if a.cfg.Enterprise.Mode && a.enterprise != nil {
		if err := a.enterprise.EnforceMCPPolicy(c.Request.Context(), c.Param("tenantId"), request.Name, enterpriseActorFromContext(c)); err != nil {
			a.writeEnterpriseError(c, "enforce enterprise shared MCP policy", err)
			return
		}
	}
	created, err := a.mcpServers.CreateTenantSharedServer(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), request)
	if a.writeMCPServerError(c, "create Tenant shared MCP server", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, created)
}

func (a *App) deleteTenantSharedMcpServer(c *gin.Context) {
	if !a.requireEnterpriseOrgAdmin(c, "shared_mcp_delete_denied", "only organization administrators can manage shared MCP servers") {
		return
	}
	err := a.mcpServers.DeleteTenantSharedServer(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), c.Param("mcpServerId"))
	if a.writeMCPServerError(c, "delete Tenant shared MCP server", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) resolveAgentMcpServerCredentials(c *gin.Context) {
	if !a.authenticateMcpAgentService(c) {
		return
	}
	resolved, err := a.mcpServers.ResolveInternalCredentials(c.Request.Context(), c.Param("agentId"))
	switch {
	case err == nil:
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, resolved)
	case errors.Is(err, mcpserver.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "not_found", "Agent was not found")
	case errors.Is(err, mcpserver.ErrStorageMissing):
		a.writeError(c, http.StatusServiceUnavailable, "secret_storage_unavailable", "Secret encryption key is not configured")
	default:
		a.internalError(c, "resolve Agent MCP credentials", err)
	}
}

func (a *App) listAgentCliMcpServers(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, listMCPServersAction)
	if a.writeAgentAuthError(c, "authorize list Agent MCP servers", err) {
		return
	}
	list, err := a.mcpServers.ListForAgentCLI(c.Request.Context(), auth.TenantID, auth.AgentActorID)
	if err != nil {
		if errors.Is(err, mcpserver.ErrNotFound) {
			a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Agent was not found")
			return
		}
		a.logger.Error("mcp_server.agent_cli_list_failed", "request_id", c.GetString("request_id"), "error", err)
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "External MCP servers could not be listed")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, list)
}

func (a *App) writeMCPServerError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, mcpserver.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, mcpserver.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Agent's sponsor can manage its MCP servers")
	case errors.Is(err, mcpserver.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "External MCP server or Agent was not found")
	case errors.Is(err, mcpserver.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", err.Error())
	case errors.Is(err, mcpserver.ErrStorageMissing):
		a.writeError(c, http.StatusServiceUnavailable, "SECRET_STORAGE_UNAVAILABLE", "Secret encryption key is not configured on this deployment")
	default:
		a.internalError(c, action, err)
	}
	return true
}
