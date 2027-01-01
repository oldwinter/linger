package app

import (
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalchannel"
	teamhubapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const externalChannelManagementMaxBytes = 64 << 10

func (a *App) receiveExternalChannelCallback(c *gin.Context) {
	if c.Request.Body == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "External channel callback body is required")
		return
	}
	rawBody, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, externalchannel.MaxInboundBodyBytes))
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Callback payload exceeds the 1 MiB limit")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Failed to read callback body")
		return
	}
	provider, err := externalchannel.ParseProvider(c.Param("provider"))
	if err != nil {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Unsupported external channel provider")
		return
	}
	outcome, err := a.externalChannels.ReceiveInbound(
		c.Request.Context(),
		provider,
		c.Param("relayRouteId"),
		c.Request.Header,
		rawBody,
	)
	if a.writePublicExternalChannelError(c, "receive external channel callback", err) {
		return
	}
	if outcome.Status == "url_verification" && outcome.Challenge != "" {
		c.JSON(http.StatusOK, gin.H{"challenge": outcome.Challenge})
		return
	}
	c.JSON(http.StatusAccepted, publicExternalInboundModel(outcome))
}

func (a *App) listAgentExternalAskers(c *gin.Context) {
	params := contractParams[httpapi.ListAgentExternalAskersParams](c)
	includeRevoked := params.IncludeRevoked != nil && *params.IncludeRevoked
	items, err := a.externalChannels.ListAskers(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		includeRevoked,
	)
	if a.writePublicExternalChannelError(c, "list external askers", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicExternalAskerListModel(items))
}

func (a *App) allowAgentExternalAsker(c *gin.Context) {
	var request httpapi.ExternalAskerAllowRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "External asker request is invalid")
		return
	}
	displayName := ""
	if request.DisplayName != nil {
		displayName = *request.DisplayName
	}
	created, err := a.externalChannels.AllowAsker(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		externalchannel.AllowAskerInput{
			Provider:       externalchannel.Provider(request.Provider),
			WorkspaceID:    request.WorkspaceId,
			ExternalUserID: request.ExternalUserId,
			DisplayName:    displayName,
		},
	)
	if a.writePublicExternalChannelError(c, "allow external asker", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, publicExternalAskerModel(created))
}

func (a *App) revokeAgentExternalAsker(c *gin.Context) {
	revoked, err := a.externalChannels.RevokeAsker(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("askerId"),
	)
	if a.writePublicExternalChannelError(c, "revoke external asker", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicExternalAskerModel(revoked))
}

func (a *App) listAgentExternalChannelBindings(c *gin.Context) {
	items, err := a.externalChannels.ListBindings(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
	)
	if a.writePublicExternalChannelError(c, "list external channel bindings", err) {
		return
	}
	out := make([]httpapi.ExternalChannelBinding, 0, len(items))
	for _, item := range items {
		out = append(out, publicExternalBindingModel(item))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.ExternalChannelBindingListResponse{Items: out})
}

func (a *App) createAgentExternalChannelBinding(c *gin.Context) {
	var request httpapi.ExternalChannelBindingCreateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "External channel binding request is invalid")
		return
	}
	created, err := a.externalChannels.CreateBinding(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		externalchannel.CreateBindingInput{
			Provider:            externalchannel.Provider(request.Provider),
			WorkspaceID:         request.WorkspaceId,
			WorkspaceName:       externalChannelString(request.WorkspaceName),
			ExternalBotID:       externalChannelString(request.ExternalBotId),
			ExternalBotHandle:   externalChannelString(request.ExternalBotHandle),
			OwnerExternalUserID: externalChannelString(request.OwnerExternalUserId),
			DefaultRoomID:       request.DefaultRoomId,
			SigningSecret:       externalChannelString(request.SigningSecret),
			BotToken:            externalChannelString(request.BotToken),
			ConfigRefreshToken:  externalChannelString(request.ConfigRefreshToken),
			MirrorOwnerReplies:  request.MirrorOwnerReplies,
			Enabled:             request.Enabled,
		},
	)
	if a.writePublicExternalChannelError(c, "create external channel binding", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, publicExternalBindingModel(created))
}

func (a *App) updateAgentExternalChannelBinding(c *gin.Context) {
	var request httpapi.ExternalChannelBindingUpdateRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "External channel binding update request is invalid")
		return
	}
	input := externalchannel.UpdateBindingInput{
		WorkspaceName:       request.WorkspaceName,
		ExternalBotID:       request.ExternalBotId,
		ExternalBotHandle:   request.ExternalBotHandle,
		OwnerExternalUserID: request.OwnerExternalUserId,
		DefaultRoomID:       request.DefaultRoomId,
		ClearDefaultRoomID:  request.DefaultRoomId != nil && strings.TrimSpace(*request.DefaultRoomId) == "",
		SigningSecret:       request.SigningSecret,
		BotToken:            request.BotToken,
		ConfigRefreshToken:  request.ConfigRefreshToken,
		MirrorOwnerReplies:  request.MirrorOwnerReplies,
		Enabled:             request.Enabled,
	}
	updated, err := a.externalChannels.UpdateBinding(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("bindingId"),
		input,
	)
	if a.writePublicExternalChannelError(c, "update external channel binding", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicExternalBindingModel(updated))
}

func (a *App) deleteAgentExternalChannelBinding(c *gin.Context) {
	err := a.externalChannels.DeleteBinding(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("bindingId"),
	)
	if a.writePublicExternalChannelError(c, "delete external channel binding", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) listAgentExternalConversationLinks(c *gin.Context) {
	params := contractParams[httpapi.ListAgentExternalConversationLinksParams](c)
	includeMuted := params.IncludeMuted != nil && *params.IncludeMuted
	limit := externalchannel.DefaultLinkListLimit
	if params.Limit != nil {
		limit = *params.Limit
	}
	workItemID := externalChannelString(params.WorkItemId)
	items, err := a.externalChannels.ListConversationLinks(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		includeMuted,
		limit,
		workItemID,
	)
	if a.writePublicExternalChannelError(c, "list external conversation links", err) {
		return
	}
	out := make([]httpapi.ExternalConversationLink, 0, len(items))
	for _, item := range items {
		out = append(out, publicExternalLinkModel(item))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.ExternalConversationLinkListResponse{Items: out})
}

func (a *App) leaveAgentExternalThread(c *gin.Context) {
	updated, err := a.externalChannels.LeaveThread(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("linkId"),
	)
	if a.writePublicExternalChannelError(c, "leave external thread", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicExternalLinkModel(updated))
}

func (a *App) bindAgentExternalThreadWorkItem(c *gin.Context) {
	var request httpapi.ExternalThreadBindWorkItemRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Bind work item request is invalid")
		return
	}
	updated, err := a.externalChannels.BindThreadToWorkItem(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("linkId"),
		request.WorkItemId,
	)
	if a.writePublicExternalChannelError(c, "bind external thread work item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicExternalLinkModel(updated))
}

func (a *App) listAgentExternalThreadContext(c *gin.Context) {
	params := contractParams[httpapi.ListAgentExternalThreadContextParams](c)
	limit := 50
	if params.Limit != nil {
		limit = *params.Limit
	}
	items, err := a.externalChannels.ListConversationContext(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("linkId"),
		limit,
	)
	if a.writePublicExternalChannelError(c, "list external thread context", err) {
		return
	}
	out := make([]httpapi.ExternalConversationContextEntry, 0, len(items))
	for _, item := range items {
		out = append(out, httpapi.ExternalConversationContextEntry{
			Id:                item.ID,
			LinkId:            item.LinkID,
			ExternalUserId:    item.ExternalUserID,
			DisplayName:       item.DisplayName,
			ExternalMessageId: item.ExternalMessageID,
			Body:              item.Body,
			CanAuthorize:      item.CanAuthorize,
			ReceivedAt:        item.ReceivedAt,
		})
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.ExternalConversationContextListResponse{Items: out})
}

// Agent CLI handlers (/api/agent/v1/external-channels/*).

func (a *App) listAgentCliExternalAskers(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.AgentExternalAskerListRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "external askers query is invalid"); err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "External askers query is invalid")
			return
		}
	}
	includeRevoked := req.IncludeRevoked != nil && *req.IncludeRevoked
	items, err := a.externalChannels.ListAskersForAgent(c.Request.Context(), a.agentAuth, token, includeRevoked)
	if a.writeAgentExternalChannelError(c, "list external askers", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentExternalAskerListModel(items))
}

func (a *App) allowAgentCliExternalAsker(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.ExternalAskerAllowRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "allow external asker input is invalid"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Allow external asker input is invalid")
		return
	}
	asker, err := a.externalChannels.AllowAskerForAgent(c.Request.Context(), a.agentAuth, token, externalchannel.AllowAskerInput{
		Provider:       externalchannel.Provider(req.Provider),
		WorkspaceID:    req.WorkspaceId,
		ExternalUserID: req.ExternalUserId,
		DisplayName:    externalChannelString(req.DisplayName),
	})
	if a.writeAgentExternalChannelError(c, "allow external asker", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, agentExternalAskerModel(asker))
}

func (a *App) revokeAgentCliExternalAsker(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.AgentExternalAskerRevokeRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "revoke external asker input is invalid"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Revoke external asker input is invalid")
		return
	}
	var provider externalchannel.Provider
	if req.Provider != nil {
		provider = externalchannel.Provider(*req.Provider)
	}
	asker, err := a.externalChannels.RevokeAskerForAgent(
		c.Request.Context(),
		a.agentAuth,
		token,
		externalChannelString(req.AskerId),
		provider,
		externalChannelString(req.WorkspaceId),
		externalChannelString(req.ExternalUserId),
	)
	if a.writeAgentExternalChannelError(c, "revoke external asker", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentExternalAskerModel(asker))
}

func (a *App) listAgentCliExternalChannelBindings(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	items, err := a.externalChannels.ListBindingsForAgent(c.Request.Context(), a.agentAuth, token)
	if a.writeAgentExternalChannelError(c, "list external channel bindings", err) {
		return
	}
	if !a.rejectEmptyAgentBodyExecutionClaims(c) {
		return
	}
	out := make([]teamhubapi.ExternalChannelBinding, 0, len(items))
	for _, item := range items {
		out = append(out, agentExternalBindingModel(item))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubapi.ExternalChannelBindingListResponse{Items: out})
}

func (a *App) createAgentCliExternalChannelBinding(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.ExternalChannelBindingCreateRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "external channel binding input is invalid"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "External channel binding input is invalid")
		return
	}
	created, err := a.externalChannels.CreateBindingForAgent(c.Request.Context(), a.agentAuth, token, externalchannel.CreateBindingInput{
		Provider:            externalchannel.Provider(req.Provider),
		WorkspaceID:         req.WorkspaceId,
		WorkspaceName:       externalChannelString(req.WorkspaceName),
		ExternalBotID:       externalChannelString(req.ExternalBotId),
		ExternalBotHandle:   externalChannelString(req.ExternalBotHandle),
		OwnerExternalUserID: externalChannelString(req.OwnerExternalUserId),
		DefaultRoomID:       req.DefaultRoomId,
		SigningSecret:       externalChannelString(req.SigningSecret),
		BotToken:            externalChannelString(req.BotToken),
		ConfigRefreshToken:  externalChannelString(req.ConfigRefreshToken),
		MirrorOwnerReplies:  req.MirrorOwnerReplies,
		Enabled:             req.Enabled,
	})
	if a.writeAgentExternalChannelError(c, "create external channel binding", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, agentExternalBindingModel(created))
}

func (a *App) deleteAgentCliExternalChannelBinding(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.AgentExternalChannelBindingDeleteRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "delete external channel binding input is invalid"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Delete external channel binding input is invalid")
		return
	}
	err := a.externalChannels.DeleteBindingForAgent(c.Request.Context(), a.agentAuth, token, req.BindingId)
	if a.writeAgentExternalChannelError(c, "delete external channel binding", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) listAgentCliExternalThreads(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.AgentExternalConversationLinkListRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "external threads query is invalid"); err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "External threads query is invalid")
			return
		}
	}
	includeMuted := req.IncludeMuted != nil && *req.IncludeMuted
	limit := externalchannel.DefaultLinkListLimit
	if req.Limit != nil {
		limit = *req.Limit
	}
	workItemID := externalChannelString(req.WorkItemId)
	items, err := a.externalChannels.ListConversationLinksForAgent(c.Request.Context(), a.agentAuth, token, includeMuted, limit, workItemID)
	if a.writeAgentExternalChannelError(c, "list external threads", err) {
		return
	}
	out := make([]teamhubapi.ExternalConversationLink, 0, len(items))
	for _, item := range items {
		out = append(out, agentExternalLinkModel(item))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubapi.ExternalConversationLinkListResponse{Items: out})
}

func (a *App) leaveAgentCliExternalThread(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.AgentExternalThreadLeaveRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "leave external thread input is invalid"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Leave external thread input is invalid")
		return
	}
	updated, err := a.externalChannels.LeaveThreadForAgent(c.Request.Context(), a.agentAuth, token, req.LinkId)
	if a.writeAgentExternalChannelError(c, "leave external thread", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentExternalLinkModel(updated))
}

func (a *App) bindAgentCliExternalThreadWorkItem(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.AgentExternalThreadBindWorkItemRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "bind external thread work item input is invalid"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Bind external thread work item input is invalid")
		return
	}
	updated, err := a.externalChannels.BindThreadToWorkItemForAgent(c.Request.Context(), a.agentAuth, token, req.LinkId, req.WorkItemId)
	if a.writeAgentExternalChannelError(c, "bind external thread work item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, agentExternalLinkModel(updated))
}

func (a *App) prepareAgentCliExternalReply(c *gin.Context) {
	token, ok := a.enterpriseAgentExternalChannelBearer(c)
	if !ok {
		return
	}
	var req teamhubapi.ExternalReplyPrepareRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, externalChannelManagementMaxBytes), &req, "prepare external reply input is invalid"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Prepare external reply input is invalid")
		return
	}
	includeDeepLink := true
	if req.IncludeDeepLink != nil {
		includeDeepLink = *req.IncludeDeepLink
	}
	prepared, err := a.externalChannels.PrepareOutboundReplyForAgent(c.Request.Context(), a.agentAuth, token, externalchannel.OutboundReplyInput{
		LinkID:          req.LinkId,
		Body:            req.Body,
		AuthoredByOwner: req.AuthoredByOwner != nil && *req.AuthoredByOwner,
		IncludeDeepLink: includeDeepLink,
	})
	if a.writeAgentExternalChannelError(c, "prepare external reply", err) {
		return
	}
	resp := teamhubapi.ExternalReplyPreparedResponse{
		LinkId:              prepared.LinkID,
		Provider:            teamhubapi.ExternalChannelProvider(prepared.Provider),
		WorkspaceId:         prepared.WorkspaceID,
		ChannelId:           prepared.ChannelID,
		ThreadId:            prepared.ThreadID,
		Body:                prepared.Body,
		AttributionApplied:  prepared.AttributionApplied,
		DeepLink:            teamhubapi.ExternalChannelDeepLink{Label: prepared.DeepLink.Label, Url: prepared.DeepLink.URL},
		SkippedMirrorPolicy: prepared.SkippedMirrorPolicy,
	}
	if prepared.AttributionFooter != "" {
		resp.AttributionFooter = &prepared.AttributionFooter
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) writePublicExternalChannelError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, externalchannel.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "External channel request is invalid")
	case errors.Is(err, externalchannel.ErrSignatureInvalid):
		a.writeError(c, http.StatusUnauthorized, "INVALID_SIGNATURE", "External channel signature verification failed")
	case errors.Is(err, externalchannel.ErrForbidden), errors.Is(err, externalchannel.ErrBindingDisabled):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", err.Error())
	case errors.Is(err, externalchannel.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "External channel resource was not found")
	case errors.Is(err, externalchannel.ErrConflict), errors.Is(err, externalchannel.ErrAskerLimitReached), errors.Is(err, externalchannel.ErrThreadMuted):
		a.writeError(c, http.StatusConflict, "CONFLICT", err.Error())
	case errors.Is(err, externalchannel.ErrStorageUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SECRET_STORAGE_UNAVAILABLE", "Secret encryption key is not configured on this deployment")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) writeAgentExternalChannelError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, agentauth.ErrCredentialInvalid) || errors.Is(err, agentauth.ErrTaskContextForbidden) || errors.Is(err, agentauth.ErrForbidden) || errors.Is(err, agentauth.ErrInvalid) {
		return a.writeAgentAuthError(c, action, err)
	}
	switch {
	case errors.Is(err, externalchannel.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "External channel input is invalid")
	case errors.Is(err, externalchannel.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubapi.AgentApiErrorCodeForbidden, "External channel operation is forbidden")
	case errors.Is(err, externalchannel.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubapi.AgentApiErrorCodeNotFound, "External channel resource was not found")
	case errors.Is(err, externalchannel.ErrConflict), errors.Is(err, externalchannel.ErrAskerLimitReached), errors.Is(err, externalchannel.ErrThreadMuted):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubapi.AgentApiErrorCodeVersionConflict, err.Error())
	case errors.Is(err, externalchannel.ErrStorageUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Secret storage is not configured")
	default:
		a.logger.Error("external_channel.agent_cli_failed", "action", action, "request_id", c.GetString("request_id"), "error", err)
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubapi.AgentApiErrorCodeInternalError, "External channel request failed")
	}
	return true
}

func publicExternalAskerModel(item externalchannel.Asker) httpapi.ExternalAsker {
	return httpapi.ExternalAsker{
		Id:               item.ID,
		TenantId:         item.TenantID,
		AgentActorId:     item.AgentActorID,
		Provider:         httpapi.ExternalChannelProvider(item.Provider),
		WorkspaceId:      item.WorkspaceID,
		ExternalUserId:   item.ExternalUserID,
		DisplayName:      item.DisplayName,
		GrantedByActorId: item.GrantedByActorID,
		Status:           httpapi.ExternalAskerStatus(item.Status),
		CreatedAt:        item.CreatedAt,
		UpdatedAt:        item.UpdatedAt,
		RevokedAt:        item.RevokedAt,
	}
}

func publicExternalAskerListModel(items []externalchannel.Asker) httpapi.ExternalAskerListResponse {
	out := make([]httpapi.ExternalAsker, 0, len(items))
	active := 0
	for _, item := range items {
		if item.Status == externalchannel.AskerStatusActive {
			active++
		}
		out = append(out, publicExternalAskerModel(item))
	}
	return httpapi.ExternalAskerListResponse{
		Items:       out,
		ActiveCount: active,
		MaxActive:   externalchannel.MaxActiveAskersPerAgent,
	}
}

func publicExternalBindingModel(item externalchannel.Binding) httpapi.ExternalChannelBinding {
	meta := httpapi.ExternalChannelCredentialMetadata{
		HasSigningSecret:      item.Credentials.HasSigningSecret,
		HasBotToken:           item.Credentials.HasBotToken,
		HasConfigRefreshToken: item.Credentials.HasConfigRefreshToken,
	}
	if item.Credentials.SigningSecretPreview != "" {
		meta.SigningSecretPreview = &item.Credentials.SigningSecretPreview
	}
	return httpapi.ExternalChannelBinding{
		Id:                  item.ID,
		TenantId:            item.TenantID,
		AgentActorId:        item.AgentActorID,
		Provider:            httpapi.ExternalChannelProvider(item.Provider),
		WorkspaceId:         item.WorkspaceID,
		WorkspaceName:       item.WorkspaceName,
		ExternalBotId:       item.ExternalBotID,
		ExternalBotHandle:   item.ExternalBotHandle,
		OwnerExternalUserId: item.OwnerExternalUserID,
		DefaultRoomId:       item.DefaultRoomID,
		RelayRouteId:        item.RelayRouteID,
		Credentials:         meta,
		MirrorOwnerReplies:  item.MirrorOwnerReplies,
		Enabled:             item.Enabled,
		CreatedByActorId:    item.CreatedByActorID,
		CreatedAt:           item.CreatedAt,
		UpdatedAt:           item.UpdatedAt,
	}
}

func publicExternalLinkModel(item externalchannel.ConversationLink) httpapi.ExternalConversationLink {
	return httpapi.ExternalConversationLink{
		Id:                    item.ID,
		TenantId:              item.TenantID,
		BindingId:             item.BindingID,
		AgentActorId:          item.AgentActorID,
		Provider:              httpapi.ExternalChannelProvider(item.Provider),
		WorkspaceId:           item.WorkspaceID,
		ChannelId:             item.ChannelID,
		ThreadId:              item.ThreadID,
		RoomId:                item.RoomID,
		ThreadRootMessageId:   item.ThreadRootMessageID,
		TaskId:                item.TaskID,
		TriggerExternalUserId: item.TriggerExternalUserID,
		TriggerDisplayName:    item.TriggerDisplayName,
		TriggeredByOwner:      item.TriggeredByOwner,
		ExternalUrl:           item.ExternalURL,
		DeepLink:              httpapi.ExternalChannelDeepLink{Label: item.DeepLink.Label, Url: item.DeepLink.URL},
		MutedAt:               item.MutedAt,
		MutedByActorId:        item.MutedByActorID,
		LastInboundAt:         item.LastInboundAt,
		LastOutboundAt:        item.LastOutboundAt,
		CreatedAt:             item.CreatedAt,
		UpdatedAt:             item.UpdatedAt,
	}
}

func publicExternalInboundModel(item externalchannel.InboundOutcome) httpapi.ExternalChannelInboundResponse {
	out := httpapi.ExternalChannelInboundResponse{
		Status:           item.Status,
		CanAuthorize:     item.CanAuthorize,
		Executed:         item.Executed,
		TriggeredByOwner: item.TriggeredByOwner,
	}
	if item.Challenge != "" {
		out.Challenge = &item.Challenge
	}
	if item.LinkID != "" {
		out.LinkId = &item.LinkID
	}
	if item.RoomID != "" {
		out.RoomId = &item.RoomID
	}
	if item.MessageID != "" {
		out.MessageId = &item.MessageID
	}
	if item.DecisionID != "" {
		out.DecisionId = &item.DecisionID
	}
	if item.ContextEntryID != "" {
		out.ContextEntryId = &item.ContextEntryID
	}
	if item.Unmuted {
		unmuted := true
		out.Unmuted = &unmuted
	}
	return out
}

func agentExternalAskerModel(item externalchannel.Asker) teamhubapi.ExternalAsker {
	return teamhubapi.ExternalAsker{
		Id:               item.ID,
		TenantId:         item.TenantID,
		AgentActorId:     item.AgentActorID,
		Provider:         teamhubapi.ExternalChannelProvider(item.Provider),
		WorkspaceId:      item.WorkspaceID,
		ExternalUserId:   item.ExternalUserID,
		DisplayName:      item.DisplayName,
		GrantedByActorId: item.GrantedByActorID,
		Status:           teamhubapi.ExternalAskerStatus(item.Status),
		CreatedAt:        item.CreatedAt,
		UpdatedAt:        item.UpdatedAt,
		RevokedAt:        item.RevokedAt,
	}
}

func agentExternalAskerListModel(items []externalchannel.Asker) teamhubapi.ExternalAskerListResponse {
	out := make([]teamhubapi.ExternalAsker, 0, len(items))
	active := 0
	for _, item := range items {
		if item.Status == externalchannel.AskerStatusActive {
			active++
		}
		out = append(out, agentExternalAskerModel(item))
	}
	return teamhubapi.ExternalAskerListResponse{
		Items:       out,
		ActiveCount: active,
		MaxActive:   externalchannel.MaxActiveAskersPerAgent,
	}
}

func agentExternalBindingModel(item externalchannel.Binding) teamhubapi.ExternalChannelBinding {
	meta := teamhubapi.ExternalChannelCredentialMetadata{
		HasSigningSecret:      item.Credentials.HasSigningSecret,
		HasBotToken:           item.Credentials.HasBotToken,
		HasConfigRefreshToken: item.Credentials.HasConfigRefreshToken,
	}
	if item.Credentials.SigningSecretPreview != "" {
		meta.SigningSecretPreview = &item.Credentials.SigningSecretPreview
	}
	return teamhubapi.ExternalChannelBinding{
		Id:                  item.ID,
		TenantId:            item.TenantID,
		AgentActorId:        item.AgentActorID,
		Provider:            teamhubapi.ExternalChannelProvider(item.Provider),
		WorkspaceId:         item.WorkspaceID,
		WorkspaceName:       item.WorkspaceName,
		ExternalBotId:       item.ExternalBotID,
		ExternalBotHandle:   item.ExternalBotHandle,
		OwnerExternalUserId: item.OwnerExternalUserID,
		DefaultRoomId:       item.DefaultRoomID,
		RelayRouteId:        item.RelayRouteID,
		Credentials:         meta,
		MirrorOwnerReplies:  item.MirrorOwnerReplies,
		Enabled:             item.Enabled,
		CreatedByActorId:    item.CreatedByActorID,
		CreatedAt:           item.CreatedAt,
		UpdatedAt:           item.UpdatedAt,
	}
}

func agentExternalLinkModel(item externalchannel.ConversationLink) teamhubapi.ExternalConversationLink {
	return teamhubapi.ExternalConversationLink{
		Id:                    item.ID,
		TenantId:              item.TenantID,
		BindingId:             item.BindingID,
		AgentActorId:          item.AgentActorID,
		Provider:              teamhubapi.ExternalChannelProvider(item.Provider),
		WorkspaceId:           item.WorkspaceID,
		ChannelId:             item.ChannelID,
		ThreadId:              item.ThreadID,
		RoomId:                item.RoomID,
		ThreadRootMessageId:   item.ThreadRootMessageID,
		TaskId:                item.TaskID,
		TriggerExternalUserId: item.TriggerExternalUserID,
		TriggerDisplayName:    item.TriggerDisplayName,
		TriggeredByOwner:      item.TriggeredByOwner,
		ExternalUrl:           item.ExternalURL,
		DeepLink:              teamhubapi.ExternalChannelDeepLink{Label: item.DeepLink.Label, Url: item.DeepLink.URL},
		MutedAt:               item.MutedAt,
		MutedByActorId:        item.MutedByActorID,
		LastInboundAt:         item.LastInboundAt,
		LastOutboundAt:        item.LastOutboundAt,
		CreatedAt:             item.CreatedAt,
		UpdatedAt:             item.UpdatedAt,
	}
}

func externalChannelString(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}
