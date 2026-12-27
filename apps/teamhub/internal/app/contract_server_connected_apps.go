package app

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const agentConnectedAppsRequestMaxBytes = 1 << 20

func (a *App) listAgentConnectedApps(c *gin.Context) {
	startedAt := time.Now()
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var request teamhubagentapi.AgentListConnectedAppsRequest
	if !a.decodeConnectedAppsRequest(c, &request) {
		return
	}
	result, err := a.agentConnectedApps.List(c.Request.Context(), token)
	if a.writeAgentConnectedAppsErrorWithDuration(c, "list_connected_apps", err, time.Since(startedAt)) {
		return
	}
	c.JSON(http.StatusOK, agentListConnectedAppsResponse(result))
}

func agentListConnectedAppsResponse(result []agentconnectedapps.ConnectedApp) teamhubagentapi.AgentListConnectedAppsResponse {
	connections := make([]teamhubagentapi.AgentConnectedApp, len(result))
	for index, connection := range result {
		connections[index] = agentConnectedAppToContract(connection)
	}
	return teamhubagentapi.AgentListConnectedAppsResponse{Connections: connections}
}

func (a *App) searchAgentConnectedAppTools(c *gin.Context) {
	startedAt := time.Now()
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var request teamhubagentapi.AgentSearchAppToolsRequest
	if !a.decodeConnectedAppsRequest(c, &request) {
		return
	}
	input := agentconnectedapps.SearchInput{Query: request.Query}
	if request.ConnectionId != nil {
		input.ConnectionID = *request.ConnectionId
	}
	if request.AppKey != nil {
		input.AppKey = *request.AppKey
	}
	if request.Limit != nil {
		input.Limit = int(*request.Limit)
	}
	if err := agentconnectedapps.ValidateSearchInput(input); err != nil {
		a.writeAgentConnectedAppsErrorWithDuration(c, "search_app_tools", err, time.Since(startedAt))
		return
	}
	trimmedAppKey := strings.TrimSpace(input.AppKey)
	if a.searchAppRequiresProviderKey(c, token, trimmedAppKey, startedAt) {
		return
	}
	searchCtx := agentauth.WithConnectedAppKey(c.Request.Context(), trimmedAppKey)
	result, err := a.agentConnectedApps.Search(searchCtx, token, input)
	if a.askForProviderKeyWithDiagnostics(c, token, trimmedAppKey, "search_app_tools", startedAt, err) ||
		a.writeAgentConnectedAppsErrorWithDuration(c, "search_app_tools", err, time.Since(startedAt)) {
		return
	}
	c.JSON(http.StatusOK, agentSearchAppToolsResponse(result))
}

// searchAppRequiresProviderKey distinguishes non-Google/non-Feishu app keys
// (and unscoped/inactive Google services) when Composio is unconfigured so
// direct tool-search calls prompt for a Composio API key instead of returning
// a misleading 409 app_not_connected error.
func (a *App) searchAppRequiresProviderKey(c *gin.Context, token, appKey string, startedAt time.Time) bool {
	if appKey == "" || appKey == externalsource.FeishuMailAppKey {
		return false
	}
	if a.externalSources == nil || a.externalSources.ProviderConfigured() {
		return false
	}
	if isDirectGoogleAppKey(appKey) {
		directActive, err := a.directGoogleActiveForToken(c.Request.Context(), token, appKey)
		if a.writeConnectedAppsPreAuthError(c, "search_app_tools", err, time.Since(startedAt)) {
			return true
		}
		if directActive {
			return false
		}
	}
	a.requestProviderKeyWithDiagnostics(c, token, appKey, "search_app_tools", startedAt)
	return true
}

func (a *App) writeConnectedAppsPreAuthError(c *gin.Context, operation string, err error, duration time.Duration) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, agentauth.ErrInvalid),
		errors.Is(err, agentauth.ErrCredentialInvalid),
		errors.Is(err, agentauth.ErrForbidden):
		return a.writeAgentAuthError(c, operation, err)
	case databaseFailureCode(err) != "":
		a.logConnectedAppsUnavailableWarn(
			c, operation, http.StatusServiceUnavailable,
			teamhubagentapi.AgentApiErrorCodeDependencyUnavailable,
			"direct_google_preauth", err, 0, 0, duration,
		)
		return a.writeAgentAuthError(c, operation, err)
	default:
		if isConnectedAppsTimeoutError(err) {
			a.logConnectedAppsUnavailableWarn(
				c, operation, http.StatusInternalServerError,
				teamhubagentapi.AgentApiErrorCodeInternalError,
				"direct_google_preauth", err, 0, 0, duration,
			)
		}
		return a.writeAgentAuthError(c, operation, err)
	}
}

func agentSearchAppToolsResponse(result []agentconnectedapps.AppTool) teamhubagentapi.AgentSearchAppToolsResponse {
	tools := make([]teamhubagentapi.AgentConnectedAppTool, len(result))
	for index, tool := range result {
		connections := make([]teamhubagentapi.AgentConnectedApp, len(tool.AvailableConnections))
		for connectionIndex, connection := range tool.AvailableConnections {
			connections[connectionIndex] = agentConnectedAppToContract(connection)
		}
		tools[index] = teamhubagentapi.AgentConnectedAppTool{
			ToolSlug: tool.ToolSlug, ToolVersion: tool.ToolVersion, Name: tool.Name,
			Description: tool.Description, AppKey: tool.AppKey,
			InputSchema: tool.InputSchema, AvailableConnections: connections,
			// Discovery returns full inputs; actual outputs arrive only on execution.
			OutputSchema: map[string]any{},
		}
	}
	return teamhubagentapi.AgentSearchAppToolsResponse{Tools: tools}
}

func (a *App) executeAgentConnectedAppTool(c *gin.Context) {
	startedAt := time.Now()
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var request teamhubagentapi.AgentExecuteAppToolRequest
	if !a.decodeConnectedAppsRequest(c, &request) {
		return
	}
	input := agentconnectedapps.ExecuteInput{
		ConnectionID: request.ConnectionId, ToolSlug: request.ToolSlug,
		ToolVersion: request.ToolVersion, Arguments: request.Arguments,
	}
	if a.lookupConnectorWriteDecisionReplay(c, token, input) {
		return
	}
	result, err := a.agentConnectedApps.Execute(connectorCallContext(c), token, input)
	if a.askForProviderKeyWithDiagnostics(c, token, "", "execute_app_tool", startedAt, err) ||
		a.writeAgentConnectedAppsErrorWithDuration(c, "execute_app_tool", err, time.Since(startedAt)) {
		return
	}
	a.writeConnectedAppResult(c, token, input, result)
}

func (a *App) decodeConnectedAppsRequest(c *gin.Context, target any) bool {
	body := http.MaxBytesReader(c.Writer, c.Request.Body, agentConnectedAppsRequestMaxBytes)
	if err := decodeStrictJSON(body, target, "request body must contain one JSON object"); err != nil {
		if a.writeAgentExecutionClaimError(c, err) {
			return false
		}
		a.writeAgentAPIError(
			c, http.StatusBadRequest,
			teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			"Connected Apps request is invalid",
		)
		return false
	}
	return true
}

func agentConnectedAppToContract(connection agentconnectedapps.ConnectedApp) teamhubagentapi.AgentConnectedApp {
	return teamhubagentapi.AgentConnectedApp{
		ConnectionId: connection.ConnectionID,
		AppKey:       connection.AppKey,
		DisplayName:  connection.DisplayName, IdentityLabel: connection.Identity,
	}
}

func (a *App) writeAgentConnectedAppsError(c *gin.Context, operation string, err error) bool {
	return a.writeAgentConnectedAppsErrorWithDuration(c, operation, err, 0)
}

func (a *App) writeAgentConnectedAppsErrorWithDuration(c *gin.Context, operation string, err error, duration time.Duration) bool {
	return a.writeAgentConnectedAppsErrorWithStage(c, operation, "", err, duration)
}

func (a *App) writeAgentConnectedAppsErrorWithStage(c *gin.Context, operation, defaultStage string, err error, duration time.Duration) bool {
	if err == nil {
		return false
	}
	status := http.StatusInternalServerError
	code := teamhubagentapi.AgentApiErrorCodeInternalError
	message := "Connected Apps could not complete the request"
	var issues []teamhubagentapi.AgentApiErrorIssue
	stage := defaultStage
	connectionCount := 0
	appCount := 0
	switch {
	case errors.Is(err, agentconnectedapps.ErrInvalid):
		status, code, message = http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidInput, "Connected app tool input is invalid"
	case errors.Is(err, agentauth.ErrInvalid):
		status, code, message = http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Connected app tool input is invalid"
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		status, code, message = http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired"
	case errors.Is(err, agentauth.ErrForbidden):
		status, code, message = http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Connected Apps operation is not allowed"
	default:
		var domainError *agentconnectedapps.Error
		if errors.As(err, &domainError) {
			code = teamhubagentapi.AgentApiErrorCode(domainError.Code)
			message = domainError.Message
			if domainError.Stage != "" {
				stage = domainError.Stage
			}
			connectionCount = domainError.ConnectionCount
			appCount = domainError.AppCount
			for _, issue := range domainError.Issues {
				issues = append(issues, teamhubagentapi.AgentApiErrorIssue{Path: issue.Path, Code: issue.Code, Message: issue.Message})
			}
			switch domainError.Code {
			case "invalid_input", "invalid_tool_arguments":
				status = http.StatusBadRequest
			case "connection_not_found", "tool_not_found":
				status = http.StatusNotFound
			case "connection_not_active", "app_not_connected", "provider_auth_failed", "tool_execution_failed":
				status = http.StatusConflict
			case "outbound_circuit_open":
				status = http.StatusTooManyRequests
				if strings.TrimSpace(message) == "" {
					message = "Outbound requests to this connected app are temporarily paused by the circuit breaker"
				}
				c.Header("Retry-After", strconv.Itoa(retryAfterSecondsHeader(domainError.RetryAfter, true)))
				c.Header("Cache-Control", "no-store")
			case "provider_rate_limited":
				status = http.StatusTooManyRequests
				if domainError.RetryAfter > 0 {
					c.Header("Retry-After", strconv.Itoa(retryAfterSecondsHeader(domainError.RetryAfter, false)))
				}
			case "provider_unavailable":
				status = http.StatusServiceUnavailable
			default:
				status, code, message, issues = http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Connected Apps could not complete the request", nil
			}
		}
	}
	a.logConnectedAppsUnavailableWarn(c, operation, status, code, stage, err, connectionCount, appCount, duration)
	if status == http.StatusInternalServerError && a.logger != nil {
		a.logger.Error("execute Connected Apps operation",
			"request_id", c.GetString("request_id"), "operation", operation,
			"error_type", fmt.Sprintf("%T", err), "occurred_at", time.Now().UTC(),
		)
	}
	a.writeAgentAPIErrorWithIssues(c, status, code, message, issues)
	return true
}

func isConnectedAppsTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, directgoogle.ErrRPCTimeout) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func (a *App) logConnectedAppsUnavailableWarn(
	c *gin.Context,
	operation string,
	status int,
	code teamhubagentapi.AgentApiErrorCode,
	stage string,
	err error,
	connectionCount int,
	appCount int,
	duration time.Duration,
) {
	isTimeout := isConnectedAppsTimeoutError(err)
	if (status != http.StatusServiceUnavailable && !isTimeout) || a.logger == nil {
		return
	}
	logStage := stage
	if logStage == "" {
		logStage = "unknown"
	}
	errorKind := string(code)
	switch {
	case isTimeout:
		errorKind = "deadline_exceeded"
	case errors.Is(err, context.Canceled):
		errorKind = "context_canceled"
	case status == http.StatusServiceUnavailable && code == teamhubagentapi.AgentApiErrorCodeProviderUnavailable:
		errorKind = "provider_unavailable"
	}
	a.logger.Warn("connected apps operation unavailable",
		"request_id", c.GetString("request_id"),
		"operation", operation,
		"status", status,
		"error_code", string(code),
		"error_kind", errorKind,
		"stage", logStage,
		"timeout", isTimeout,
		"connection_count", connectionCount,
		"app_count", appCount,
		"duration_ms", max(int64(0), duration.Milliseconds()),
	)
}

// connectorCallContext carries the CLI's operation ID into the connected
// app call log.
func connectorCallContext(c *gin.Context) context.Context {
	return agentconnectedapps.WithOperationID(c.Request.Context(), c.GetHeader("X-TeamHub-Operation-Id"))
}

func retryAfterSecondsHeader(wait time.Duration, minimumOne bool) int {
	if wait <= 0 {
		if minimumOne {
			return 1
		}
		return 0
	}
	maxWait := time.Duration(outboundguard.MaxAllowedCooldownSeconds) * time.Second
	if wait > maxWait {
		wait = maxWait
	}
	return max(1, int(math.Ceil(wait.Seconds())))
}
