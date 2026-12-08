package app

import (
	"bytes"
	"errors"
	"io"
	"maps"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/subscriptionpool"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const subscriptionAccountMaxBodyBytes = 32 << 10

func (a *App) listLocalComputerSubscriptionAccounts(c *gin.Context) {
	params := contractParams[httpapi.ListLocalComputerSubscriptionAccountsParams](c)
	computer, viewerID, ok := a.subscriptionPoolComputer(c)
	if !ok {
		return
	}
	runtimeFilter := ""
	if params.Runtime != nil {
		runtimeFilter = string(*params.Runtime)
	}
	view, err := a.subscriptionAccounts.List(c.Request.Context(), computer.ComputerID, computer.Owner.OwnerActorID == viewerID, runtimeFilter)
	if a.writePublicSubscriptionPoolError(c, "list subscription accounts", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicSubscriptionPoolView(view))
}

func (a *App) createLocalComputerSubscriptionAccount(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	var req httpapi.SubscriptionAccountCreateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Subscription account input is invalid")
		return
	}
	created, err := a.subscriptionAccounts.Create(c.Request.Context(), computer.Owner.TenantID, computer.Owner.OwnerActorID, computer.ComputerID, subscriptionpool.CreateInput{
		Runtime:   string(req.Runtime),
		Label:     req.Label,
		HomeDir:   derefString(req.HomeDir),
		ConfigRef: derefString(req.ConfigRef),
		Priority:  req.Priority,
		Enabled:   req.Enabled,
	})
	if a.writePublicSubscriptionPoolError(c, "create subscription account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, publicSubscriptionAccount(created))
}

func (a *App) updateLocalComputerSubscriptionAccount(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	var req httpapi.SubscriptionAccountUpdateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Subscription account update is invalid")
		return
	}
	updated, err := a.subscriptionAccounts.Update(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID, c.Param("accountId"), subscriptionpool.UpdateInput{
		Label:     req.Label,
		HomeDir:   req.HomeDir,
		ConfigRef: req.ConfigRef,
		Priority:  req.Priority,
		Enabled:   req.Enabled,
	})
	if a.writePublicSubscriptionPoolError(c, "update subscription account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicSubscriptionAccount(updated))
}

func (a *App) deleteLocalComputerSubscriptionAccount(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	if err := a.subscriptionAccounts.Delete(c.Request.Context(), computer.ComputerID, c.Param("accountId")); a.writePublicSubscriptionPoolError(c, "delete subscription account", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) resetLocalComputerSubscriptionAccountCooldown(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	updated, err := a.subscriptionAccounts.ResetCooldown(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID, c.Param("accountId"))
	if a.writePublicSubscriptionPoolError(c, "reset subscription account cooldown", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicSubscriptionAccount(updated))
}

func (a *App) getLocalComputerSubscriptionAccountsUsage(c *gin.Context) {
	params := contractParams[httpapi.GetLocalComputerSubscriptionAccountsUsageParams](c)
	computer, viewerID, ok := a.subscriptionPoolComputer(c)
	if !ok {
		return
	}
	runtimeFilter := ""
	if params.Runtime != nil {
		runtimeFilter = string(*params.Runtime)
	}
	view, err := a.subscriptionAccounts.Usage(c.Request.Context(), computer.ComputerID, computer.Owner.OwnerActorID == viewerID, runtimeFilter)
	if a.writePublicSubscriptionPoolError(c, "get subscription accounts usage", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicSubscriptionUsageView(view))
}

func (a *App) listLocalComputerAntigravityAccounts(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	snapshot, err := a.subscriptionAccounts.ExecuteAntigravityVault(c.Request.Context(), subscriptionpool.AntigravityVaultRequest{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
		Action:       "list",
	})
	if a.writePublicAntigravityVaultError(c, "list antigravity accounts", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityVaultView(computer.ComputerID, snapshot))
}

func (a *App) saveCurrentLocalComputerAntigravityAccount(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	var req httpapi.AntigravityNativeSaveCurrentRequest
	if !a.decodeOptionalPublicJSON(c, &req, "Antigravity account save request is invalid") {
		return
	}
	snapshot, err := a.subscriptionAccounts.ExecuteAntigravityVault(c.Request.Context(), subscriptionpool.AntigravityVaultRequest{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
		Action:       "save_current",
		DisplayName:  derefString(req.DisplayName),
	})
	if a.writePublicAntigravityVaultError(c, "save current antigravity account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityVaultView(computer.ComputerID, snapshot))
}

func (a *App) selectLocalComputerAntigravityAccount(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	var req httpapi.AntigravityNativeSelectRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Antigravity account selection request is invalid")
		return
	}
	if strings.TrimSpace(req.AccountId) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "account_id is required")
		return
	}
	snapshot, err := a.subscriptionAccounts.ExecuteAntigravityVault(c.Request.Context(), subscriptionpool.AntigravityVaultRequest{
		TenantID:         computer.Owner.TenantID,
		OwnerActorID:     computer.Owner.OwnerActorID,
		ComputerID:       computer.ComputerID,
		Action:           "select",
		AccountID:        strings.TrimSpace(req.AccountId),
		ExpectedRevision: derefString(req.ExpectedRevision),
	})
	if a.writePublicAntigravityVaultError(c, "select antigravity account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityVaultView(computer.ComputerID, snapshot))
}

func (a *App) reorderLocalComputerAntigravityAccounts(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	var req httpapi.AntigravityNativeReorderRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Antigravity account reorder request is invalid")
		return
	}
	if len(req.AccountIds) == 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "account_ids must contain at least one account ID")
		return
	}
	snapshot, err := a.subscriptionAccounts.ExecuteAntigravityVault(c.Request.Context(), subscriptionpool.AntigravityVaultRequest{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
		Action:       "reorder",
		AccountIDs:   req.AccountIds,
	})
	if a.writePublicAntigravityVaultError(c, "reorder antigravity accounts", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityVaultView(computer.ComputerID, snapshot))
}

func (a *App) resetLocalComputerAntigravityAccountCooldown(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	var req httpapi.AntigravityNativeResetCooldownRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Antigravity cooldown reset request is invalid")
		return
	}
	if strings.TrimSpace(req.AccountId) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "account_id is required")
		return
	}
	snapshot, err := a.subscriptionAccounts.ExecuteAntigravityVault(c.Request.Context(), subscriptionpool.AntigravityVaultRequest{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
		Action:       "reset_cooldown",
		AccountID:    strings.TrimSpace(req.AccountId),
	})
	if a.writePublicAntigravityVaultError(c, "reset antigravity account cooldown", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityVaultView(computer.ComputerID, snapshot))
}

func (a *App) updateLocalComputerAntigravityAccount(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	accountID := strings.TrimSpace(c.Param("accountId"))
	if accountID == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "accountId is required")
		return
	}
	var req httpapi.AntigravityNativeUpdateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Antigravity account update is invalid")
		return
	}
	if req.DisplayName == nil && req.Priority == nil && req.Enabled == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "At least one field must be specified to update an Antigravity account")
		return
	}
	snapshot, err := a.subscriptionAccounts.ExecuteAntigravityVault(c.Request.Context(), subscriptionpool.AntigravityVaultRequest{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
		Action:       "update",
		AccountID:    accountID,
		DisplayName:  derefString(req.DisplayName),
		Priority:     req.Priority,
		Enabled:      req.Enabled,
	})
	if a.writePublicAntigravityVaultError(c, "update antigravity account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityVaultView(computer.ComputerID, snapshot))
}

func (a *App) deleteLocalComputerAntigravityAccount(c *gin.Context) {
	computer, _, ok := a.ownedSubscriptionPoolComputer(c)
	if !ok {
		return
	}
	accountID := strings.TrimSpace(c.Param("accountId"))
	if accountID == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "accountId is required")
		return
	}
	snapshot, err := a.subscriptionAccounts.ExecuteAntigravityVault(c.Request.Context(), subscriptionpool.AntigravityVaultRequest{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
		Action:       "remove",
		AccountID:    accountID,
	})
	if a.writePublicAntigravityVaultError(c, "delete antigravity account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityVaultView(computer.ComputerID, snapshot))
}

func (a *App) listAgentComputerSubscriptionAccounts(c *gin.Context) {
	_, computerID, _, ok := a.agentSubscriptionAccountPlacement(c, subscriptionpool.ActionListAccounts)
	if !ok {
		return
	}
	var req api.ListAgentComputerSubscriptionAccountsJSONBody
	if !a.decodeOptionalAgentRequest(c, &req) {
		return
	}
	runtimeFilter := ""
	if req.Runtime != nil {
		runtimeFilter = string(*req.Runtime)
	}
	view, err := a.subscriptionAccounts.List(c.Request.Context(), computerID, true, runtimeFilter)
	if a.writeAgentSubscriptionPoolError(c, "list subscription accounts", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentSubscriptionPoolView(view))
}

func (a *App) addAgentComputerSubscriptionAccount(c *gin.Context) {
	auth, computerID, ownerID, ok := a.agentSubscriptionAccountPlacement(c, subscriptionpool.ActionAddAccount)
	if !ok {
		return
	}
	var req api.SubscriptionAccountCreateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	created, err := a.subscriptionAccounts.Create(c.Request.Context(), auth.TenantID, ownerID, computerID, subscriptionpool.CreateInput{
		Runtime:   string(req.Runtime),
		Label:     req.Label,
		HomeDir:   derefString(req.HomeDir),
		ConfigRef: derefString(req.ConfigRef),
		Priority:  req.Priority,
		Enabled:   req.Enabled,
	})
	if a.writeAgentSubscriptionPoolError(c, "add subscription account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, agentSubscriptionAccount(created))
}

func (a *App) updateAgentComputerSubscriptionAccount(c *gin.Context) {
	auth, computerID, _, ok := a.agentSubscriptionAccountPlacement(c, subscriptionpool.ActionUpdateAccount)
	if !ok {
		return
	}
	var req api.UpdateAgentComputerSubscriptionAccountJSONBody
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	updated, err := a.subscriptionAccounts.Update(c.Request.Context(), auth.TenantID, computerID, req.AccountId, subscriptionpool.UpdateInput{
		Label:     req.Label,
		HomeDir:   req.HomeDir,
		ConfigRef: req.ConfigRef,
		Priority:  req.Priority,
		Enabled:   req.Enabled,
	})
	if a.writeAgentSubscriptionPoolError(c, "update subscription account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentSubscriptionAccount(updated))
}

func (a *App) removeAgentComputerSubscriptionAccount(c *gin.Context) {
	_, computerID, _, ok := a.agentSubscriptionAccountPlacement(c, subscriptionpool.ActionRemoveAccount)
	if !ok {
		return
	}
	var req api.RemoveAgentComputerSubscriptionAccountJSONBody
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if err := a.subscriptionAccounts.Delete(c.Request.Context(), computerID, req.AccountId); a.writeAgentSubscriptionPoolError(c, "remove subscription account", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"account_id": strings.TrimSpace(req.AccountId), "removed": true})
}

func (a *App) resetAgentComputerSubscriptionAccountCooldown(c *gin.Context) {
	auth, computerID, _, ok := a.agentSubscriptionAccountPlacement(c, subscriptionpool.ActionResetAccountCooldown)
	if !ok {
		return
	}
	var req api.ResetAgentComputerSubscriptionAccountCooldownJSONBody
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	updated, err := a.subscriptionAccounts.ResetCooldown(c.Request.Context(), auth.TenantID, computerID, req.AccountId)
	if a.writeAgentSubscriptionPoolError(c, "reset subscription account cooldown", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentSubscriptionAccount(updated))
}

func (a *App) getAgentComputerSubscriptionAccountsUsage(c *gin.Context) {
	_, computerID, _, ok := a.agentSubscriptionAccountPlacement(c, subscriptionpool.ActionReadAccountsUsage)
	if !ok {
		return
	}
	var req api.GetAgentComputerSubscriptionAccountsUsageJSONBody
	if !a.decodeOptionalAgentRequest(c, &req) {
		return
	}
	runtimeFilter := ""
	if req.Runtime != nil {
		runtimeFilter = string(*req.Runtime)
	}
	view, err := a.subscriptionAccounts.Usage(c.Request.Context(), computerID, true, runtimeFilter)
	if a.writeAgentSubscriptionPoolError(c, "get subscription accounts usage", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentSubscriptionUsageView(view))
}

func (a *App) subscriptionPoolComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, "", false
	}
	if (a.agentRuntimeState == nil && a.localComputerGetter == nil) || a.subscriptionAccounts == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SUBSCRIPTION_ACCOUNTS_UNAVAILABLE", "Subscription account pool is unavailable")
		return agentruntimestate.LocalComputer{}, "", false
	}
	var (
		computer agentruntimestate.LocalComputer
		err      error
	)
	if a.localComputerGetter != nil {
		computer, err = a.localComputerGetter(c.Request.Context(), computerID)
	} else {
		computer, err = a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	}
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, "", false
	case err != nil:
		a.internalError(c, "read Local Computer for subscription accounts", err)
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) ownedSubscriptionPoolComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	computer, viewerID, ok := a.subscriptionPoolComputer(c)
	if !ok {
		return agentruntimestate.LocalComputer{}, "", false
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Computer's owner can manage its subscription accounts")
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) agentSubscriptionAccountPlacement(c *gin.Context, action string) (auth agentauth.Authorization, computerID, ownerID string, ok bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return auth, "", "", false
	}
	ctx := c.Request.Context()
	auth, err := a.agentAuth.Authorize(ctx, token, action)
	if a.writeAgentAuthError(c, strings.ReplaceAll(action, "_", " "), err) {
		return auth, "", "", false
	}
	if auth.Principal == nil {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Subscription accounts require an Agent identity")
		return auth, "", "", false
	}
	if a.agents == nil || a.subscriptionAccounts == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Subscription account pool is unavailable")
		return auth, "", "", false
	}
	computerID, ownerID, err = a.agents.LocalComputerPlacement(ctx, auth.TenantID, auth.AgentActorID)
	if errors.Is(err, pgx.ErrNoRows) {
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeOperationForbidden, "This Agent is not placed on a Local Computer, so it has no subscription account pool")
		return auth, "", "", false
	}
	if err != nil {
		a.logger.Error("read subscription account computer placement", "error", err)
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Subscription account pool is temporarily unavailable")
		return auth, "", "", false
	}
	return auth, computerID, ownerID, true
}

func (a *App) decodeOptionalAgentRequest(c *gin.Context, target any) bool {
	if c.Request.Body == nil {
		return true
	}
	raw, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, subscriptionAccountMaxBodyBytes))
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Agent request body is invalid")
		return false
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return true
	}
	if err := decodeStrictJSON(bytes.NewReader(raw), target, "request body must contain one JSON object"); err != nil {
		if a.writeAgentExecutionClaimError(c, err) {
			return false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Agent request is invalid")
		return false
	}
	return true
}

func (a *App) decodeOptionalPublicJSON(c *gin.Context, target any, invalidMessage string) bool {
	if c.Request.Body == nil {
		return true
	}
	raw, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, subscriptionAccountMaxBodyBytes))
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", invalidMessage)
		return false
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return true
	}
	if err := decodeStrictJSON(bytes.NewReader(raw), target, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", invalidMessage)
		return false
	}
	return true
}

func (a *App) writePublicAntigravityVaultError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var vaultErr *subscriptionpool.AntigravityVaultError
	switch {
	case errors.Is(err, subscriptionpool.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, subscriptionpool.ErrAntigravityVaultUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "ANTIGRAVITY_VAULT_UNAVAILABLE", "Native Antigravity Account Vault is unavailable")
	case errors.As(err, &vaultErr):
		status := mapAntigravityVaultErrorStatus(vaultErr.StatusCode, vaultErr.Code)
		code := strings.ToUpper(strings.TrimSpace(vaultErr.Code))
		if code == "" {
			code = "ANTIGRAVITY_VAULT_FAILED"
		}
		message := strings.TrimSpace(vaultErr.Message)
		if message == "" {
			message = "Native Antigravity account operation failed"
		}
		a.writeError(c, status, code, message)
	default:
		a.internalError(c, action, err)
	}
	return true
}

func mapAntigravityVaultErrorStatus(upstream int, code string) int {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "ANTIGRAVITY_VAULT_INVALID", "ANTIGRAVITY_CREDENTIAL_INVALID", "INVALID_REQUEST":
		return http.StatusBadRequest
	case "ANTIGRAVITY_VAULT_FORBIDDEN", "FORBIDDEN":
		return http.StatusForbidden
	case "ANTIGRAVITY_VAULT_NOT_FOUND", "LOCAL_COMPUTER_NOT_FOUND":
		return http.StatusNotFound
	case "ANTIGRAVITY_VAULT_UNSUPPORTED",
		"ANTIGRAVITY_VAULT_CONFLICT",
		"ANTIGRAVITY_VAULT_FULL",
		"ANTIGRAVITY_NOT_SIGNED_IN",
		"ANTIGRAVITY_ACCOUNT_ACTIVE",
		"ANTIGRAVITY_CREDENTIAL_MISSING",
		"ANTIGRAVITY_CAS_CONFLICT":
		return http.StatusConflict
	case "LOCAL_COMPUTER_OFFLINE",
		"ANTIGRAVITY_VAULT_UNAVAILABLE",
		"ANTIGRAVITY_VAULT_EXPIRED",
		"ANTIGRAVITY_VAULT_TIMEOUT",
		"ANTIGRAVITY_STORE_UNAVAILABLE":
		return http.StatusServiceUnavailable
	case "ANTIGRAVITY_VERIFY_FAILED", "ANTIGRAVITY_VAULT_FAILED":
		return http.StatusBadGateway
	}
	switch upstream {
	case http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusBadGateway, http.StatusServiceUnavailable:
		return upstream
	default:
		return http.StatusBadGateway
	}
}

func publicAntigravityVaultView(computerID string, snap subscriptionpool.AntigravityVaultSnapshot) httpapi.AntigravityNativeVaultView {
	accounts := make([]httpapi.AntigravityNativeAccount, 0, len(snap.Accounts))
	for _, acct := range snap.Accounts {
		var bucketCooldowns *map[string]time.Time
		if len(acct.BucketCooldowns) > 0 {
			copied := maps.Clone(acct.BucketCooldowns)
			bucketCooldowns = &copied
		}
		storageMode := httpapi.SubscriptionAccountStorageMode(acct.StorageMode)
		if storageMode == "" {
			storageMode = httpapi.SubscriptionAccountStorageMode(snap.StorageMode)
		}
		if storageMode == "" {
			storageMode = httpapi.SubscriptionAccountStorageModeFileStore
		}
		accounts = append(accounts, httpapi.AntigravityNativeAccount{
			Id:              acct.ID,
			Email:           optionalNonEmptyPtr(acct.Email),
			DisplayName:     acct.DisplayName,
			Subject:         optionalNonEmptyPtr(acct.Subject),
			AuthMethod:      optionalNonEmptyPtr(acct.AuthMethod),
			AccountKeyHash:  acct.AccountKeyHash,
			IsActive:        acct.IsActive,
			StorageMode:     storageMode,
			Priority:        acct.Priority,
			Enabled:         acct.Enabled,
			Status:          httpapi.SubscriptionAccountStatus(acct.Status),
			CooldownUntil:   acct.CooldownUntil,
			BucketCooldowns: bucketCooldowns,
			LastError:       optionalNonEmptyPtr(acct.LastError),
			Usage: httpapi.SubscriptionAccountUsage{
				InputTokens:     acct.Usage.InputTokens,
				OutputTokens:    acct.Usage.OutputTokens,
				CacheReadTokens: acct.Usage.CacheReadTokens,
				Requests:        acct.Usage.Requests,
				WindowResetAt:   acct.Usage.WindowResetAt,
				UpdatedAt:       acct.Usage.UpdatedAt,
			},
			CreatedAt: acct.CreatedAt,
			UpdatedAt: acct.UpdatedAt,
		})
	}
	topStorageMode := httpapi.SubscriptionAccountStorageMode(snap.StorageMode)
	if topStorageMode == "" {
		topStorageMode = httpapi.SubscriptionAccountStorageModeFileStore
	}
	curStorageMode := httpapi.SubscriptionAccountStorageMode(snap.CurrentAccount.StorageMode)
	if curStorageMode == "" {
		curStorageMode = topStorageMode
	}
	return httpapi.AntigravityNativeVaultView{
		ComputerId:    computerID,
		ViewerIsOwner: true,
		StorageMode:   topStorageMode,
		Revision:      optionalNonEmptyPtr(snap.Revision),
		CurrentAccount: httpapi.AntigravityNativeCurrentAccount{
			Present:        snap.CurrentAccount.Present,
			Saved:          snap.CurrentAccount.Saved,
			AccountId:      optionalNonEmptyPtr(snap.CurrentAccount.AccountID),
			Email:          optionalNonEmptyPtr(snap.CurrentAccount.Email),
			DisplayName:    optionalNonEmptyPtr(snap.CurrentAccount.DisplayName),
			Subject:        optionalNonEmptyPtr(snap.CurrentAccount.Subject),
			AuthMethod:     optionalNonEmptyPtr(snap.CurrentAccount.AuthMethod),
			AccountKeyHash: optionalNonEmptyPtr(snap.CurrentAccount.AccountKeyHash),
			StorageMode:    curStorageMode,
			Revision:       optionalNonEmptyPtr(snap.CurrentAccount.Revision),
		},
		Accounts:        accounts,
		Changed:         snap.Changed,
		Deduplicated:    snap.Deduplicated,
		TargetAccountId: optionalNonEmptyPtr(snap.TargetAccountID),
		InvalidatedOk:   snap.InvalidatedOK,
	}
}

func (a *App) writePublicSubscriptionPoolError(c *gin.Context, action string, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, subscriptionpool.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, subscriptionpool.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Subscription account operation is forbidden")
	case errors.Is(err, subscriptionpool.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Subscription account was not found")
	case errors.Is(err, subscriptionpool.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", "A subscription account with that label already exists for this runtime")
	case errors.Is(err, subscriptionpool.ErrLimitExceeded):
		a.writeError(c, http.StatusConflict, "SUBSCRIPTION_ACCOUNT_LIMIT_REACHED", "This Computer reached the maximum number of subscription accounts")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) writeAgentSubscriptionPoolError(c *gin.Context, action string, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, subscriptionpool.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidInput, err.Error())
	case errors.Is(err, subscriptionpool.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Subscription account operation is forbidden")
	case errors.Is(err, subscriptionpool.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Subscription account was not found")
	case errors.Is(err, subscriptionpool.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeVersionConflict, "A subscription account with that label already exists for this runtime")
	case errors.Is(err, subscriptionpool.ErrLimitExceeded):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeOperationForbidden, "This Computer reached the maximum number of subscription accounts")
	default:
		a.logger.Error(action, "error", err)
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Subscription account operation failed")
	}
	return true
}

func publicSubscriptionPoolView(view subscriptionpool.PoolView) httpapi.SubscriptionAccountPoolView {
	accounts := make([]httpapi.SubscriptionAccount, 0, len(view.Accounts))
	for _, acct := range view.Accounts {
		accounts = append(accounts, publicSubscriptionAccount(acct))
	}
	return httpapi.SubscriptionAccountPoolView{
		ComputerId:    view.ComputerID,
		ViewerIsOwner: view.ViewerIsOwner,
		Accounts:      accounts,
		Summary:       publicSubscriptionSummary(view.Summary),
	}
}

func publicSubscriptionUsageView(view subscriptionpool.UsageView) httpapi.SubscriptionAccountUsageView {
	accounts := make([]httpapi.SubscriptionAccount, 0, len(view.Accounts))
	for _, acct := range view.Accounts {
		accounts = append(accounts, publicSubscriptionAccount(acct))
	}
	return httpapi.SubscriptionAccountUsageView{
		ComputerId: view.ComputerID,
		Accounts:   accounts,
		Summary:    publicSubscriptionSummary(view.Summary),
	}
}

func publicSubscriptionAccount(acct subscriptionpool.Account) httpapi.SubscriptionAccount {
	var bucketCooldowns *map[string]time.Time
	if len(acct.BucketCooldowns) > 0 {
		copied := maps.Clone(acct.BucketCooldowns)
		bucketCooldowns = &copied
	}
	var isNativeActive *bool
	if acct.IsNativeActive || strings.TrimSpace(acct.StorageMode) != "" {
		active := acct.IsNativeActive
		isNativeActive = &active
	}
	var storageMode *httpapi.SubscriptionAccountStorageMode
	if mode := strings.TrimSpace(acct.StorageMode); mode != "" {
		typed := httpapi.SubscriptionAccountStorageMode(mode)
		storageMode = &typed
	}
	return httpapi.SubscriptionAccount{
		Id:              acct.ID,
		ComputerId:      acct.ComputerID,
		Runtime:         httpapi.SubscriptionAccountRuntime(acct.Runtime),
		Label:           acct.Label,
		HomeDir:         optionalNonEmptyPtr(acct.HomeDir),
		ConfigRef:       optionalNonEmptyPtr(acct.ConfigRef),
		Priority:        acct.Priority,
		Enabled:         acct.Enabled,
		Status:          httpapi.SubscriptionAccountStatus(acct.Status),
		CooldownUntil:   acct.CooldownUntil,
		BucketCooldowns: bucketCooldowns,
		AccountEmail:    optionalNonEmptyPtr(acct.AccountEmail),
		AccountSubject:  optionalNonEmptyPtr(acct.AccountSubject),
		IsNativeActive:  isNativeActive,
		StorageMode:     storageMode,
		LastError:       optionalNonEmptyPtr(acct.LastError),
		Usage: httpapi.SubscriptionAccountUsage{
			InputTokens:     acct.Usage.InputTokens,
			OutputTokens:    acct.Usage.OutputTokens,
			CacheReadTokens: acct.Usage.CacheReadTokens,
			Requests:        acct.Usage.Requests,
			WindowResetAt:   acct.Usage.WindowResetAt,
			UpdatedAt:       acct.Usage.UpdatedAt,
		},
		CreatedAt: acct.CreatedAt,
		UpdatedAt: acct.UpdatedAt,
	}
}

func publicSubscriptionSummary(s subscriptionpool.Summary) httpapi.SubscriptionAccountPoolSummary {
	return httpapi.SubscriptionAccountPoolSummary{
		TotalProfiles:        s.TotalProfiles,
		ReadyProfiles:        s.ReadyProfiles,
		RateLimitedProfiles:  s.RateLimitedProfiles,
		AuthExpiredProfiles:  s.AuthExpiredProfiles,
		DisabledProfiles:     s.DisabledProfiles,
		EarliestResetAt:      s.EarliestResetAt,
		TotalInputTokens:     s.TotalInputTokens,
		TotalOutputTokens:    s.TotalOutputTokens,
		TotalCacheReadTokens: s.TotalCacheReadTokens,
		TotalRequests:        s.TotalRequests,
	}
}

func agentSubscriptionPoolView(view subscriptionpool.PoolView) api.SubscriptionAccountPoolView {
	accounts := make([]api.SubscriptionAccount, 0, len(view.Accounts))
	for _, acct := range view.Accounts {
		accounts = append(accounts, agentSubscriptionAccount(acct))
	}
	return api.SubscriptionAccountPoolView{
		ComputerId:    view.ComputerID,
		ViewerIsOwner: view.ViewerIsOwner,
		Accounts:      accounts,
		Summary:       agentSubscriptionSummary(view.Summary),
	}
}

func agentSubscriptionUsageView(view subscriptionpool.UsageView) api.SubscriptionAccountUsageView {
	accounts := make([]api.SubscriptionAccount, 0, len(view.Accounts))
	for _, acct := range view.Accounts {
		accounts = append(accounts, agentSubscriptionAccount(acct))
	}
	return api.SubscriptionAccountUsageView{
		ComputerId: view.ComputerID,
		Accounts:   accounts,
		Summary:    agentSubscriptionSummary(view.Summary),
	}
}

func agentSubscriptionAccount(acct subscriptionpool.Account) api.SubscriptionAccount {
	var bucketCooldowns *map[string]time.Time
	if len(acct.BucketCooldowns) > 0 {
		copied := maps.Clone(acct.BucketCooldowns)
		bucketCooldowns = &copied
	}
	var isNativeActive *bool
	if acct.IsNativeActive || strings.TrimSpace(acct.StorageMode) != "" {
		active := acct.IsNativeActive
		isNativeActive = &active
	}
	var storageMode *api.SubscriptionAccountStorageMode
	if mode := strings.TrimSpace(acct.StorageMode); mode != "" {
		typed := api.SubscriptionAccountStorageMode(mode)
		storageMode = &typed
	}
	return api.SubscriptionAccount{
		Id:              acct.ID,
		ComputerId:      acct.ComputerID,
		Runtime:         api.SubscriptionAccountRuntime(acct.Runtime),
		Label:           acct.Label,
		HomeDir:         optionalNonEmptyPtr(acct.HomeDir),
		ConfigRef:       optionalNonEmptyPtr(acct.ConfigRef),
		Priority:        acct.Priority,
		Enabled:         acct.Enabled,
		Status:          api.SubscriptionAccountStatus(acct.Status),
		CooldownUntil:   acct.CooldownUntil,
		BucketCooldowns: bucketCooldowns,
		AccountEmail:    optionalNonEmptyPtr(acct.AccountEmail),
		AccountSubject:  optionalNonEmptyPtr(acct.AccountSubject),
		IsNativeActive:  isNativeActive,
		StorageMode:     storageMode,
		LastError:       optionalNonEmptyPtr(acct.LastError),
		Usage: api.SubscriptionAccountUsage{
			InputTokens:     acct.Usage.InputTokens,
			OutputTokens:    acct.Usage.OutputTokens,
			CacheReadTokens: acct.Usage.CacheReadTokens,
			Requests:        acct.Usage.Requests,
			WindowResetAt:   acct.Usage.WindowResetAt,
			UpdatedAt:       acct.Usage.UpdatedAt,
		},
		CreatedAt: acct.CreatedAt,
		UpdatedAt: acct.UpdatedAt,
	}
}

func agentSubscriptionSummary(s subscriptionpool.Summary) api.SubscriptionAccountPoolSummary {
	return api.SubscriptionAccountPoolSummary{
		TotalProfiles:        s.TotalProfiles,
		ReadyProfiles:        s.ReadyProfiles,
		RateLimitedProfiles:  s.RateLimitedProfiles,
		AuthExpiredProfiles:  s.AuthExpiredProfiles,
		DisabledProfiles:     s.DisabledProfiles,
		EarliestResetAt:      s.EarliestResetAt,
		TotalInputTokens:     s.TotalInputTokens,
		TotalOutputTokens:    s.TotalOutputTokens,
		TotalCacheReadTokens: s.TotalCacheReadTokens,
		TotalRequests:        s.TotalRequests,
	}
}

func derefString(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

func optionalNonEmptyPtr(v string) *string {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	copyVal := v
	return &copyVal
}
