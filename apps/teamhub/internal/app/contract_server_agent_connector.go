package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) prepareConnectorFileUpload(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var input agentconnectedapps.FileUploadInput
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8192), &input, "invalid upload metadata"); err != nil {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Invalid file upload metadata")
		return
	}
	startedAt := time.Now()
	target, err := a.agentConnectedApps.PrepareFileUpload(connectorCallContext(c), token, input)
	if a.writeAgentConnectedAppsErrorWithStage(c, "prepare connector file upload", "files_upload_request", err, time.Since(startedAt)) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(200, target)
}

// Account selection never borrows a Human's connection. Only the existing card
// decision can create a grant; this endpoint merely requests that decision.
func (a *App) resolveConnectorAccount(c *gin.Context) {
	startedAt := time.Now()
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var (
		auth    agentauth.Authorization
		hasAuth bool
	)
	if a.agentAuth != nil {
		var err error
		auth, err = a.agentAuth.Authorize(c.Request.Context(), token, "list_connected_apps")
		if err != nil {
			stage := "authorize"
			if !isClientAgentAuthError(err) {
				stage = a.resolveConnectorAccountAuthFailureStage(c)
			}
			a.writeConnectorAuthError(c, "resolve connector account", "resolve connector account", stage, err, time.Since(startedAt))
			return
		}
		if auth.IsReadOnlySweep() {
			a.writeReadOnlySweepForbidden(c)
			return
		}
		hasAuth = true
	}
	var input struct {
		AppKey  string  `json:"app_key"`
		Account *string `json:"account,omitempty"`
	}
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid account selector"); err != nil {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Invalid account selector")
		return
	}
	selector := ""
	if input.Account != nil {
		selector = *input.Account
	}
	if input.AppKey == "" || strings.TrimSpace(input.AppKey) != input.AppKey || utf8.RuneCountInString(input.AppKey) > 120 || strings.ContainsAny(input.AppKey, "\r\n\x00") || input.Account != nil && (selector == "" || strings.TrimSpace(selector) != selector || utf8.RuneCountInString(selector) > 240 || strings.ContainsAny(selector, "\r\n\x00")) {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Invalid application key or account selector")
		return
	}
	// No Composio app can be connected without the deployment's Composio key,
	// so the user is asked for the key first; the Agent then asks again.
	// Feishu Mail connects through the owner's lark-cli instead, and Google
	// Workspace apps bypass the Composio key prompt whenever Direct Google OAuth
	// is configured and active (effective_auth_mode == "direct_oauth") for the
	// Sponsor account.
	providerConfigured := a.externalSources.ProviderConfigured()
	if !providerConfigured && input.AppKey != externalsource.FeishuMailAppKey {
		if !slices.ContainsFunc(a.externalSources.ListApps(), func(app externalsource.ExternalApp) bool { return app.Key == input.AppKey }) {
			a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Unsupported application")
			return
		}
		var (
			directActive bool
			err          error
		)
		if hasAuth {
			directActive, err = a.directGoogleActiveForAuth(c.Request.Context(), auth, input.AppKey)
		}
		if a.writeConnectedAppsPreAuthError(c, "resolve connector account", err, time.Since(startedAt)) {
			return
		}
		if !directActive {
			a.requestProviderKeyWithDiagnostics(c, token, input.AppKey, "resolve connector account", startedAt)
			return
		}
	}
	connections, err := a.listConnectorAccounts(c.Request.Context(), token)
	if a.writeAgentConnectedAppsErrorWithStage(c, "resolve connector account", "list_connected_apps", err, time.Since(startedAt)) {
		return
	}
	selected, candidates := selectConnectorAccount(connections, input.AppKey, selector)
	c.Header("Cache-Control", "no-store")
	if selected != nil {
		c.JSON(200, gin.H{"status": "ready", "account": agentConnectedAppToContract(*selected)})
		return
	}
	if len(candidates) > 0 {
		items := make([]api.AgentConnectedApp, len(candidates))
		for i, candidate := range candidates {
			items[i] = agentConnectedAppToContract(candidate)
		}
		c.JSON(200, gin.H{"status": "account_ambiguous", "candidates": items})
		return
	}
	if !providerConfigured && input.AppKey != externalsource.FeishuMailAppKey {
		a.requestProviderKeyWithDiagnostics(c, token, input.AppKey, "resolve connector account", startedAt)
		return
	}
	if !a.externalSources.SupportsAgentTools(input.AppKey) {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Unsupported application")
		return
	}
	displayName := input.AppKey
	catalog := a.externalSources.ListApps()
	if i := slices.IndexFunc(catalog, func(app externalsource.ExternalApp) bool { return app.Key == input.AppKey }); i >= 0 {
		displayName = catalog[i].DisplayName
	}
	prompt := connectorAuthorizationPrompt(displayName, selector)
	requestedAccount := selector
	if isConnectionIDSelector(selector) {
		requestedAccount = ""
	}
	if roomID, card, ok := a.postConnectorCardWithDiagnostics(c, token, "list_connected_apps", "resolve connector account", startedAt, prompt, typedcard.DecisionCommand{
		ConnectionAuth: &typedcard.ConnectionAuthDecision{Prompt: prompt, AppKey: input.AppKey, Account: requestedAccount, ReusePending: true},
	}); ok {
		c.JSON(200, gin.H{"status": "authorization_required", "room_id": roomID, "message_id": card.MessageID, "interaction_id": card.DecisionID})
	}
}

// connectorAuthorizationPrompt is the Human-facing ask on a ConnectionAuth
// card. A selector that is a connection ID is internal and never shown.
func connectorAuthorizationPrompt(displayName, selector string) string {
	if selector == "" || isConnectionIDSelector(selector) {
		return fmt.Sprintf("Please connect and authorize your %s account so I can continue.", displayName)
	}
	return fmt.Sprintf("Please connect and authorize the %s account %s so I can continue.", displayName, selector)
}

// requestProviderKeyWithDiagnostics posts, or reuses, the card asking the
// Agent's Human for the deployment's Composio API key, and answers
// provider_key_required so the Agent runs the command again once the key is
// saved. appKey names the app that needed it, when the command said.
func (a *App) requestProviderKeyWithDiagnostics(c *gin.Context, token, appKey, operation string, startedAt time.Time) {
	prompt := "Please add a Composio API key so I can use connected apps."
	if slices.ContainsFunc(a.externalSources.ListApps(), func(app externalsource.ExternalApp) bool { return app.Key == appKey }) {
		prompt = fmt.Sprintf("Please add a Composio API key so I can connect %s. Every connected app needs it.", appKey)
	} else {
		appKey = ""
	}
	if _, _, ok := a.postConnectorCardWithDiagnostics(c, token, "list_connected_apps", operation, startedAt, prompt, typedcard.DecisionCommand{
		ProviderKey: &typedcard.ProviderKeyDecision{Prompt: prompt, AppKey: appKey},
	}); ok {
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeProviderKeyRequired,
			"The user has not added a Composio API key; a card asking for it was posted in this chat")
	}
}

// askForProviderKey answers a connected app command refused only because the
// deployment has no Composio API key with the card that asks for it.
func (a *App) askForProviderKey(c *gin.Context, token, appKey string, err error) bool {
	return a.askForProviderKeyWithDiagnostics(c, token, appKey, "request connector authorization", time.Now(), err)
}

func (a *App) askForProviderKeyWithDiagnostics(c *gin.Context, token, appKey, operation string, startedAt time.Time, err error) bool {
	if !errors.Is(err, agentauth.ErrProviderKeyRequired) {
		return false
	}
	a.requestProviderKeyWithDiagnostics(c, token, appKey, operation, startedAt)
	return true
}

// postConnectorCard posts the card that asks the Agent's Human for what a
// command still needs; action is the command's business action. It writes
// the error response itself and reports whether the card was posted.
func (a *App) postConnectorCard(c *gin.Context, token, action, prompt string, command typedcard.DecisionCommand) (string, typedcard.CreateResult, bool) {
	return a.postConnectorCardWithDiagnostics(c, token, action, "request connector authorization", time.Now(), prompt, command)
}

func (a *App) postConnectorCardWithDiagnostics(
	c *gin.Context,
	token, action, operation string,
	startedAt time.Time,
	prompt string,
	command typedcard.DecisionCommand,
) (string, typedcard.CreateResult, bool) {
	c.Header("Cache-Control", "no-store")
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, action)
	if a.writeConnectorCardAuthError(c, operation, err, time.Since(startedAt)) {
		return "", typedcard.CreateResult{}, false
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Only the owner can request a connection decision")
		return "", typedcard.CreateResult{}, false
	}
	if auth.IsReadOnlySweep() {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Decision card creation is forbidden during a read-only sweep")
		return "", typedcard.CreateResult{}, false
	}
	if auth.Principal == nil || auth.SponsorActorID == "" {
		a.writeAgentAPIError(c, 403, api.AgentApiErrorCodeForbidden, "Connection authorization requires an eligible chat and Human decision owner")
		return "", typedcard.CreateResult{}, false
	}
	roomID := auth.RoomID
	if auth.ParticipantTaskID != "" {
		// A delegated Task's card goes to the Room that delegated it.
		roomID, err = a.sponsorConfirmationRoom(c.Request.Context(), auth)
	} else if roomID == "" && auth.Target.Kind == "" {
		roomID, err = a.collaboration.CurrentDirectRoom(c.Request.Context(), auth.TenantID, auth.SponsorActorID, auth.AgentActorID)
	}
	if err != nil || roomID == "" {
		a.writeAgentAPIError(c, 403, api.AgentApiErrorCodeForbidden, "Run this command from an eligible Room or Task chat to request account authorization")
		return "", typedcard.CreateResult{}, false
	}
	digest := sha256.Sum256([]byte(roomID + "\x00" + auth.AgentActorID + "\x00" + prompt))
	// A fresh key allows a new request after denial/expiry; the service deduplicates
	// pending cards under the same membership lock used by grant decisions.
	key := "connector-auth-" + idgen.New("request")
	command.Principal, command.DeciderActorID, command.AlterEgoTaskID = auth.Principal, auth.SponsorActorID, auth.ParticipantTaskID
	result, err := a.createConnectorDecision(c.Request.Context(), roomID, auth.AgentID, key, digest[:], command)
	if err != nil {
		if errors.Is(err, typedcard.ErrForbidden) || errors.Is(err, typedcard.ErrNotFound) || errors.Is(err, typedcard.ErrInvalid) {
			a.writeAgentAPIError(c, 403, api.AgentApiErrorCodeForbidden, "Connection authorization is unavailable in this chat")
		} else {
			a.logConnectedAppsUnavailableWarn(
				c, operation, http.StatusServiceUnavailable,
				api.AgentApiErrorCodeDependencyUnavailable,
				"connector_card_create", err, 0, 0, time.Since(startedAt),
			)
			a.writeAgentAPIError(c, 503, api.AgentApiErrorCodeDependencyUnavailable, "Connection authorization is temporarily unavailable")
		}
		return "", typedcard.CreateResult{}, false
	}
	return roomID, result, true
}

func isClientAgentAuthError(err error) bool {
	return errors.Is(err, agentauth.ErrInvalid) ||
		errors.Is(err, agentauth.ErrCredentialInvalid) ||
		errors.Is(err, agentauth.ErrForbidden)
}

// resolveConnectorAccountAuthFailureStage performs a bounded best-effort peek
// of app_key only after a server/dependency authorization failure (503/500) so
// diagnostic WARN logs retain the specific preauth/card stage without reading
// untrusted request bodies before client auth checks.
func (a *App) resolveConnectorAccountAuthFailureStage(c *gin.Context) string {
	if a.externalSources == nil || a.externalSources.ProviderConfigured() || c.Request == nil || c.Request.Body == nil {
		return "authorize"
	}
	var input struct {
		AppKey string `json:"app_key"`
	}
	if err := json.NewDecoder(io.LimitReader(c.Request.Body, 4096)).Decode(&input); err != nil {
		return "authorize"
	}
	if input.AppKey == "" || input.AppKey == externalsource.FeishuMailAppKey {
		return "authorize"
	}
	if !slices.ContainsFunc(a.externalSources.ListApps(), func(app externalsource.ExternalApp) bool { return app.Key == input.AppKey }) {
		return "authorize"
	}
	if isDirectGoogleAppKey(input.AppKey) && a.googleDirectBridgeConfigured() {
		return "direct_google_preauth"
	}
	return "connector_card_authorize"
}

func (a *App) writeConnectorAuthError(
	c *gin.Context,
	operation, authAction, stage string,
	err error,
	duration time.Duration,
) bool {
	if err == nil {
		return false
	}
	switch {
	case isClientAgentAuthError(err):
		return a.writeAgentAuthError(c, authAction, err)
	case databaseFailureCode(err) != "":
		a.logConnectedAppsUnavailableWarn(
			c, operation, http.StatusServiceUnavailable,
			api.AgentApiErrorCodeDependencyUnavailable,
			stage, err, 0, 0, duration,
		)
		return a.writeAgentAuthError(c, authAction, err)
	default:
		a.logConnectedAppsUnavailableWarn(
			c, operation, http.StatusInternalServerError,
			api.AgentApiErrorCodeInternalError,
			stage, err, 0, 0, duration,
		)
		return a.writeAgentAuthError(c, authAction, err)
	}
}

func (a *App) writeConnectorCardAuthError(c *gin.Context, operation string, err error, duration time.Duration) bool {
	return a.writeConnectorAuthError(c, operation, "request connector authorization", "connector_card_authorize", err, duration)
}

func selectConnectorAccount(connections []agentconnectedapps.ConnectedApp, app, selector string) (*agentconnectedapps.ConnectedApp, []agentconnectedapps.ConnectedApp) {
	staleID := isConnectionIDSelector(selector)
	items := make([]agentconnectedapps.ConnectedApp, 0)
	for _, connection := range connections {
		if connection.AppKey != app {
			continue
		}
		if selector != "" && connection.ConnectionID == selector {
			return &connection, nil
		}
		if selector == "" || staleID || strings.EqualFold(connection.Identity, selector) {
			items = append(items, connection)
		}
	}
	// A connection ID that matches nothing is stale: the Agent must choose
	// again rather than be handed another account, even when only one exists.
	if staleID {
		return nil, items
	}
	if len(items) == 1 {
		return &items[0], nil
	}
	if len(items) == 0 {
		return nil, nil
	}
	return nil, items
}

// isConnectionIDSelector reports whether an account selector has the
// structured connection ID format rather than being an identity label.
func isConnectionIDSelector(selector string) bool {
	return strings.HasPrefix(selector, "external_connection_")
}

func (a *App) prepareConnectorMailBody(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, "list_connected_apps")
	if a.writeAgentAuthError(c, "prepare mail body", err) {
		return
	}
	if auth.IsReadOnlySweep() {
		a.writeReadOnlySweepForbidden(c)
		return
	}
	var input struct {
		Content string `json:"content"`
	}
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 6<<20), &input, "invalid mail body"); err != nil || len(input.Content) > 1<<20 {
		if a.writeAgentExecutionClaimError(c, err) {
			return
		}
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Mail body exceeds its UTF-8 size limit or is invalid")
		return
	}
	html, err := agentconnectedapps.MailMarkdownHTML(input.Content)
	if errors.Is(err, agentconnectedapps.ErrMailRawHTML) {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Raw HTML in Markdown is unsupported; use --html for an HTML body")
		return
	}
	if err != nil {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Mail Markdown could not be converted")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"html": html})
}

func (a *App) bindConnectorTools(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var input agentconnectedapps.BindToolsInput
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8192), &input, "invalid bindings"); err != nil {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Invalid fixed tool bindings")
		return
	}
	startedAt := time.Now()
	result, err := a.bindConnectedAppTools(c.Request.Context(), token, input)
	if a.askForProviderKeyWithDiagnostics(c, token, "", "bind connector tools", startedAt, err) ||
		a.writeAgentConnectedAppsErrorWithStage(c, "bind connector tools", "tools_bind", err, time.Since(startedAt)) {
		return
	}
	tools := make([]gin.H, 0, len(result))
	for _, tool := range result {
		tools = append(tools, gin.H{"tool_slug": tool.ToolSlug, "tool_version": tool.ToolVersion, "app_key": tool.AppKey, "input_schema": tool.InputSchema})
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(200, gin.H{"tools": tools})
}

func (a *App) prepareConnectorNotionBody(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, "list_connected_apps")
	if a.writeAgentAuthError(c, "prepare Notion body", err) {
		return
	}
	if auth.IsReadOnlySweep() {
		a.writeReadOnlySweepForbidden(c)
		return
	}
	var input struct {
		Content  string `json:"content"`
		Markdown bool   `json:"markdown"`
	}
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 6<<20), &input, "invalid body"); err != nil {
		if a.writeAgentExecutionClaimError(c, err) {
			return
		}
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Invalid Notion body")
		return
	}
	result, err := agentconnectedapps.PrepareNotionBody(input.Content, input.Markdown)
	if err != nil {
		a.writeAgentAPIError(c, 400, api.AgentApiErrorCodeInvalidInput, "Unsupported Notion Markdown structure or content limit")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(200, result)
}

// isDirectGoogleAppKey reports whether appKey is one of the Google Workspace
// applications served natively through Direct Google OAuth without Composio.
func isDirectGoogleAppKey(appKey string) bool {
	switch appKey {
	case "gmail", "google_calendar", "googledrive":
		return true
	default:
		return false
	}
}

// directGoogleActionConfigured reports whether a connected app tool action may
// bypass the Composio API key gate because Direct Google OAuth is configured
// and active (effective_auth_mode == "direct_oauth") for (tenantID, accountID).
func (a *App) directGoogleActionConfigured(ctx context.Context, tenantID, accountID, _ string) (bool, error) {
	return a.directGoogleActiveForAccount(ctx, tenantID, accountID, "")
}

// directGoogleActiveForToken authenticates the caller for list_connected_apps
// and reports whether appKey is actively backed by Direct Google OAuth for the
// Sponsor account without requiring a Composio API key.
func (a *App) directGoogleActiveForToken(ctx context.Context, token, appKey string) (bool, error) {
	if !isDirectGoogleAppKey(appKey) || !a.googleDirectBridgeConfigured() || a.agentAuth == nil {
		return false, nil
	}
	auth, err := a.agentAuth.Authorize(ctx, token, "list_connected_apps")
	if err != nil {
		return false, err
	}
	return a.directGoogleActiveForAuth(ctx, auth, appKey)
}

func (a *App) directGoogleActiveForAuth(ctx context.Context, auth agentauth.Authorization, appKey string) (bool, error) {
	if !isDirectGoogleAppKey(appKey) || !a.googleDirectBridgeConfigured() {
		return false, nil
	}
	if auth.Principal == nil || !strings.EqualFold(strings.TrimSpace(auth.Principal.AgentType), "anotherme") {
		return false, nil
	}
	return a.directGoogleActiveForAccount(ctx, auth.TenantID, auth.SponsorAccountID, appKey)
}

// directGoogleActiveForAccount reports whether Direct Google OAuth has a live
// RPC bridge and is configured, connected, healthy, and active
// (effective_auth_mode == "direct_oauth") for (tenantID, accountID). When
// appKey is empty, any active Direct Google service satisfies the check.
func (a *App) directGoogleActiveForAccount(ctx context.Context, tenantID, accountID, appKey string) (bool, error) {
	if a == nil || !a.googleDirectBridgeConfigured() {
		return false, nil
	}
	if appKey != "" && !isDirectGoogleAppKey(appKey) {
		return false, nil
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if tenantID == "" || accountID == "" {
		return false, nil
	}
	view, err := a.googleDirect.GetConfig(ctx, tenantID, accountID)
	if err != nil {
		if errors.Is(err, directgoogle.ErrForbidden) || errors.Is(err, directgoogle.ErrStorageMissing) || errors.Is(err, directgoogle.ErrInvalid) {
			return false, nil
		}
		return false, err
	}
	if !view.Configured || !view.Connected || !view.TokenHealthy {
		return false, nil
	}
	for _, svc := range view.Services {
		if svc.EffectiveAuthMode != httpapi.GoogleServiceAuthModeDirectOAuth {
			continue
		}
		if appKey == "" || string(svc.Service) == appKey {
			return true, nil
		}
	}
	return false, nil
}

func (a *App) listConnectorAccounts(ctx context.Context, token string) ([]agentconnectedapps.ConnectedApp, error) {
	if a.connectorAccountList != nil {
		return a.connectorAccountList(ctx, token)
	}
	return a.agentConnectedApps.List(ctx, token)
}

func (a *App) bindConnectedAppTools(ctx context.Context, token string, input agentconnectedapps.BindToolsInput) ([]agentconnectedapps.AppTool, error) {
	if a.connectorBindTools != nil {
		return a.connectorBindTools(ctx, token, input)
	}
	return a.agentConnectedApps.BindTools(ctx, token, input)
}

func (a *App) createConnectorDecision(ctx context.Context, roomID, agentID, key string, digest []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error) {
	if a.connectorCreateDecision != nil {
		return a.connectorCreateDecision(ctx, roomID, agentID, key, digest, command)
	}
	return a.typedCards.CreateDecision(ctx, roomID, agentID, key, digest, command)
}
