package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const cliActionCodeSideChatDelete = "side_chat.delete"

type agentSideChatService interface {
	agentRoomReadAuthorizer
	ListSideChats(ctx context.Context, accountID, roomID string, includeArchived bool, ephemeralFilter, kindFilter string) (httpapi.SideChatList, error)
	CreateSideChat(ctx context.Context, accountID, roomID string, request httpapi.SideChatCreateRequest) (httpapi.SideChatSummary, error)
	UpdateSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest) (httpapi.SideChatSummary, error)
	DeleteSideChat(ctx context.Context, accountID, roomID, sideChatID string) error
	RecapSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest) (httpapi.SideChatRecapResult, error)
	CompareSideChat(ctx context.Context, accountID, roomID, sideChatID string) (httpapi.ChatBranchComparison, error)
}

type agentSideChatIdempotencyService interface {
	CreateSideChatWithOperationID(ctx context.Context, accountID, roomID string, request httpapi.SideChatCreateRequest, operationID string) (httpapi.SideChatSummary, error)
	UpdateSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest, operationID string) (httpapi.SideChatSummary, error)
	DeleteSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID, operationID string) error
	RecapSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest, operationID string) (httpapi.SideChatRecapResult, error)
}

type agentSideChatAgentCreatorService interface {
	CreateSideChatByAgentWithOperationID(ctx context.Context, accountID, creatorAgentActorID, roomID string, request httpapi.SideChatCreateRequest, operationID string) (httpapi.SideChatSummary, error)
}

func resolveSideChatCreateOperationID(c *gin.Context, bodyOperationID *string) (string, bool) {
	var operationID string
	if bodyOperationID != nil {
		operationID = *bodyOperationID
		if !cliOperationIDPattern.MatchString(operationID) {
			return "", false
		}
	}
	for _, name := range []string{"X-TeamHub-Operation-Id", "Idempotency-Key"} {
		values := c.Request.Header.Values(name)
		if len(values) == 0 {
			continue
		}
		if len(values) != 1 || !cliOperationIDPattern.MatchString(values[0]) {
			return "", false
		}
		if operationID != "" && operationID != values[0] {
			return "", false
		}
		operationID = values[0]
	}
	return operationID, true
}

type sideChatDeleteConfirmParams struct {
	RoomID      string `json:"room_id"`
	SideChatID  string `json:"side_chat_id"`
	TenantID    string `json:"tenant_id"`
	OperationID string `json:"operation_id,omitempty"`
}

func (a *App) sideChatService() agentSideChatService {
	if a.agentSideChats != nil {
		return a.agentSideChats
	}
	if a.collaboration != nil {
		return a.collaboration
	}
	return nil
}

func (a *App) registerSideChatCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	if _, exists := a.cliActions.Lookup(cliActionCodeSideChatDelete); exists {
		return
	}
	_ = a.cliActions.Register(cliActionCodeSideChatDelete, cliActionHandlerFunc{
		checkTOCTOU: a.checkSideChatDeleteTOCTOU,
		execute:     a.executeSideChatDelete,
	})
}

func (a *App) listAgentSideChats(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "side_chat_list", "Side Chat list")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSideChatListRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	svc := a.sideChatService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Side Chat service is unavailable")
		return
	}
	if _, err := verifyAgentRoomReadAccess(c.Request.Context(), svc, auth, roomID); a.writeAgentSideChatError(c, "verify Side Chat list Room access", err) {
		return
	}
	includeArchived := req.IncludeArchived != nil && *req.IncludeArchived
	ephemeral, kind := "", ""
	if req.Ephemeral != nil {
		ephemeral = string(*req.Ephemeral)
	}
	if req.Kind != nil {
		kind = string(*req.Kind)
	}
	list, err := svc.ListSideChats(c.Request.Context(), auth.SponsorAccountID, roomID, includeArchived, ephemeral, kind)
	if a.writeAgentSideChatError(c, "list Agent Side Chats", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSideChatList(list))
}

func (a *App) createAgentSideChat(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "side_chat_create", "Side Chat creation")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSideChatCreateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	operationID, validOp := resolveSideChatCreateOperationID(c, req.OperationId)
	if !validOp {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be a matching 1 to 128 character identifier")
		return
	}
	svc := a.sideChatService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Side Chat service is unavailable")
		return
	}
	if _, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, roomID); a.writeAgentSideChatError(c, "verify Side Chat creation Room tenant", err) {
		return
	}
	request := httpapi.SideChatCreateRequest{
		BranchRequestId:     req.BranchRequestId,
		Ephemeral:           req.Ephemeral,
		ForkedFromMessageId: req.ForkedFromMessageId,
		InitialPrompt:       req.InitialPrompt,
		Title:               req.Title,
		WorkItemId:          req.WorkItemId,
	}
	if req.Kind != nil {
		kind := httpapi.SideChatKind(*req.Kind)
		request.Kind = &kind
	}
	if req.TargetAgentActorId != nil {
		request.TargetAgentActorId = req.TargetAgentActorId
	}
	if req.ReasoningEffortOverride != nil {
		effort := httpapi.AgentReasoningEffort(*req.ReasoningEffortOverride)
		request.ReasoningEffortOverride = &effort
	}
	var created httpapi.SideChatSummary
	var createErr error
	if agentCreator, ok := svc.(agentSideChatAgentCreatorService); ok {
		created, createErr = agentCreator.CreateSideChatByAgentWithOperationID(c.Request.Context(), auth.SponsorAccountID, auth.AgentActorID, roomID, request, operationID)
	} else if idempotent, ok := svc.(agentSideChatIdempotencyService); ok {
		created, createErr = idempotent.CreateSideChatWithOperationID(c.Request.Context(), auth.SponsorAccountID, roomID, request, operationID)
	} else {
		created, createErr = svc.CreateSideChat(c.Request.Context(), auth.SponsorAccountID, roomID, request)
	}
	if a.writeAgentSideChatError(c, "create Agent Side Chat", createErr) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, projectAgentSideChatSummary(created))
}

func (a *App) updateAgentSideChat(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "side_chat_update", "Side Chat update")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSideChatUpdateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	if !isValidAgentIdentifier(req.SideChatId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "side_chat_id is required")
		return
	}
	svc := a.sideChatService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Side Chat service is unavailable")
		return
	}
	if _, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, roomID); a.writeAgentSideChatError(c, "verify Side Chat update Room tenant", err) {
		return
	}
	request := httpapi.SideChatUpdateRequest{
		Archived:                     req.Archived,
		ClearReasoningEffortOverride: req.ClearReasoningEffortOverride,
		Promote:                      req.Promote,
		Title:                        req.Title,
	}
	if req.ReasoningEffortOverride != nil {
		effort := httpapi.AgentReasoningEffort(*req.ReasoningEffortOverride)
		request.ReasoningEffortOverride = &effort
	}
	var updated httpapi.SideChatSummary
	var updateErr error
	operationID := resolveSidebarOperationID(c, req.OperationId)
	if idempotent, ok := svc.(agentSideChatIdempotencyService); ok {
		updated, updateErr = idempotent.UpdateSideChatWithOperationID(c.Request.Context(), auth.SponsorAccountID, roomID, req.SideChatId, request, operationID)
	} else {
		updated, updateErr = svc.UpdateSideChat(c.Request.Context(), auth.SponsorAccountID, roomID, req.SideChatId, request)
	}
	if a.writeAgentSideChatError(c, "update Agent Side Chat", updateErr) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSideChatSummary(updated))
}

func (a *App) recapAgentSideChat(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "side_chat_recap", "Side Chat recap")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSideChatRecapRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	if !isValidAgentIdentifier(req.SideChatId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "side_chat_id is required")
		return
	}
	svc := a.sideChatService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Side Chat service is unavailable")
		return
	}
	if _, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, roomID); a.writeAgentSideChatError(c, "verify Side Chat recap Room tenant", err) {
		return
	}
	recapRequest := httpapi.SideChatRecapRequest{
		Archive: req.Archive,
		Steer:   req.Steer,
		Summary: req.Summary,
	}
	var result httpapi.SideChatRecapResult
	var recapErr error
	operationID := resolveSidebarOperationID(c, req.OperationId)
	if idempotent, ok := svc.(agentSideChatIdempotencyService); ok {
		result, recapErr = idempotent.RecapSideChatWithOperationID(c.Request.Context(), auth.SponsorAccountID, roomID, req.SideChatId, recapRequest, operationID)
	} else {
		result, recapErr = svc.RecapSideChat(c.Request.Context(), auth.SponsorAccountID, roomID, req.SideChatId, recapRequest)
	}
	if a.writeAgentSideChatError(c, "recap Agent Side Chat", recapErr) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, projectAgentSideChatRecapResult(result))
}

func (a *App) compareAgentSideChat(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "side_chat_compare", "Side Chat comparison")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSideChatCompareRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	if !isValidAgentIdentifier(req.SideChatId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "side_chat_id is required")
		return
	}
	svc := a.sideChatService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Side Chat service is unavailable")
		return
	}
	if _, err := verifyAgentRoomReadAccess(c.Request.Context(), svc, auth, roomID); a.writeAgentSideChatError(c, "verify Side Chat comparison Room access", err) {
		return
	}
	comparison, err := svc.CompareSideChat(c.Request.Context(), auth.SponsorAccountID, roomID, req.SideChatId)
	if a.writeAgentSideChatError(c, "compare Agent Side Chat", err) {
		return
	}
	allowPlaintext := req.Unredacted != nil && *req.Unredacted && auth.AgentType == "anotherme" && auth.ParticipantTaskID == ""
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSideChatComparison(comparison, allowPlaintext))
}

func (a *App) deleteAgentSideChat(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "side_chat_delete", "Side Chat deletion")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSideChatDeleteRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	if !isValidAgentIdentifier(req.SideChatId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "side_chat_id is required")
		return
	}
	svc := a.sideChatService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Side Chat service is unavailable")
		return
	}
	parent, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, roomID)
	if a.writeAgentSideChatError(c, "verify Side Chat deletion parent Room", err) {
		return
	}
	sideChat, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, req.SideChatId)
	if a.writeAgentSideChatError(c, "verify Side Chat deletion target", err) {
		return
	}
	if sideChat.SideChatOfRoomId == nil || *sideChat.SideChatOfRoomId != parent.Id || sideChat.SideChatKind == nil || *sideChat.SideChatKind != httpapi.Btw {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Only caller-owned /btw Side Cabins can be deleted")
		return
	}
	params, err := json.Marshal(sideChatDeleteConfirmParams{RoomID: roomID, SideChatID: req.SideChatId, TenantID: auth.TenantID, OperationID: resolveSidebarOperationID(c, req.OperationId)})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare Side Chat deletion confirmation")
		return
	}
	summary := fmt.Sprintf("Permanently delete Side Cabin %q", sideChat.Name)
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode: cliActionCodeSideChatDelete,
		Domain:     "side_chat",
		RiskLevel:  "high",
		Params:     params,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "side_chat_id", Before: req.SideChatId, After: "deleted"},
			{Field: "title", Before: sideChat.Name, After: ""},
		},
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summary,
		ActionSummary:  summary,
		CommandPreview: fmt.Sprintf("teamhub side-chat delete %s", req.SideChatId),
		RiskFlags:      []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) checkSideChatDeleteTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params sideChatDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || !isValidAgentIdentifier(params.RoomID) || !isValidAgentIdentifier(params.SideChatID) || !isValidAgentIdentifier(params.TenantID) {
		return fmt.Errorf("%w: invalid Side Chat deletion parameters", ErrCliActionStateConflict)
	}
	svc := a.sideChatService()
	if svc == nil {
		return errors.New("Side Chat service is unavailable")
	}
	parent, err := verifyAgentRoomInTenant(ctx, svc, req.SponsorAccountID, params.TenantID, params.RoomID)
	if err != nil {
		return fmt.Errorf("%w: parent Room is no longer accessible", ErrCliActionStateConflict)
	}
	sideChat, err := verifyAgentRoomInTenant(ctx, svc, req.SponsorAccountID, params.TenantID, params.SideChatID)
	if err != nil || sideChat.SideChatOfRoomId == nil || *sideChat.SideChatOfRoomId != parent.Id || sideChat.SideChatKind == nil || *sideChat.SideChatKind != httpapi.Btw {
		return fmt.Errorf("%w: Side Cabin changed before approval", ErrCliActionStateConflict)
	}
	return nil
}

func (a *App) executeSideChatDelete(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
	var params sideChatDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || !isValidAgentIdentifier(params.RoomID) || !isValidAgentIdentifier(params.SideChatID) || !isValidAgentIdentifier(params.TenantID) {
		return cliActionFailed("invalid Side Chat deletion parameters")
	}
	if decision.TenantID != "" && decision.TenantID != params.TenantID {
		return cliActionFailed("Side Chat tenant mismatch")
	}
	svc := a.sideChatService()
	if svc == nil {
		return cliActionFailed("Side Chat service is unavailable")
	}
	operationID := params.OperationID
	if idempotent, ok := svc.(agentSideChatIdempotencyService); ok {
		err := idempotent.DeleteSideChatWithOperationID(ctx, req.SponsorAccountID, params.RoomID, params.SideChatID, operationID)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return cliActionFailed("Side Cabin was already deleted or is no longer accessible")
			}
			if errors.Is(err, collaboration.ErrDirectRoomImmutable) {
				return cliActionFailed("only /btw Side Cabins can be deleted")
			}
			return cliActionFailed("Side Cabin deletion could not complete")
		}
		return typedcard.DecisionResult{Status: "succeeded", Data: map[string]any{"tenant_id": params.TenantID, "room_id": params.RoomID, "side_chat_id": params.SideChatID, "deleted": true}}, nil
	}
	if err := svc.DeleteSideChat(ctx, req.SponsorAccountID, params.RoomID, params.SideChatID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return cliActionFailed("Side Cabin was already deleted or is no longer accessible")
		}
		if errors.Is(err, collaboration.ErrDirectRoomImmutable) {
			return cliActionFailed("only /btw Side Cabins can be deleted")
		}
		return cliActionFailed("Side Cabin deletion could not complete")
	}
	return typedcard.DecisionResult{Status: "succeeded", Data: map[string]any{"tenant_id": params.TenantID, "room_id": params.RoomID, "side_chat_id": params.SideChatID, "deleted": true}}, nil
}

func (a *App) writeAgentSideChatError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, pgx.ErrNoRows),
		errors.Is(err, collaboration.ErrSideChatTargetAgentNotFound),
		errors.Is(err, collaboration.ErrSideChatForkMessageNotFound),
		errors.Is(err, collaboration.ErrSideChatWorkItemNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Side Chat or Room was not found")
	case errors.Is(err, collaboration.ErrSideChatInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Invalid Side Chat request")
	case errors.Is(err, idempotency.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "Idempotency key was already used with different input")
	case errors.Is(err, collaboration.ErrDirectRoomImmutable),
		errors.Is(err, collaboration.ErrSideChatParentNotDirect),
		errors.Is(err, collaboration.ErrRoomArchived),
		errors.Is(err, collaboration.ErrDirectRoomPeerInactive),
		errors.Is(err, collaboration.ErrPendingCardDecision),
		errors.Is(err, collaboration.ErrSideChatTargetAgentUnavailable),
		errors.Is(err, collaboration.ErrSideChatWorkItemAlreadyBound):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Side Chat operation is not allowed in the current Room state")
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Room participation is no longer active")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Side Chat operation could not complete")
	}
	return true
}

func projectAgentSideChatList(list httpapi.SideChatList) teamhubagentapi.AgentSideChatList {
	items := make([]teamhubagentapi.AgentSideChatSummary, 0, len(list.Items))
	for _, item := range list.Items {
		items = append(items, projectAgentSideChatSummary(item))
	}
	return teamhubagentapi.AgentSideChatList{Items: items}
}

func projectAgentSideChatSummary(item httpapi.SideChatSummary) teamhubagentapi.AgentSideChatSummary {
	out := teamhubagentapi.AgentSideChatSummary{
		Id: item.Id, TenantId: item.TenantId, SideChatOfRoomId: item.SideChatOfRoomId,
		Title: item.Title, UnreadMessageCount: item.UnreadMessageCount,
		CreatedAt: item.CreatedAt, UpdatedAt: item.UpdatedAt,
		RunState: teamhubagentapi.AgentSideChatRunState(item.RunState),
	}
	out.ArchivedAt, out.BoundWorkItemId, out.Ephemeral, out.ForkedFromMessageId = item.ArchivedAt, item.BoundWorkItemId, item.Ephemeral, item.ForkedFromMessageId
	out.MemoryExcluded, out.MuteNotifications = item.MemoryExcluded, item.MuteNotifications
	if item.SideChatKind != nil {
		kind := teamhubagentapi.AgentSideChatKind(*item.SideChatKind)
		out.SideChatKind = &kind
	}
	if item.ReasoningEffortOverride != nil {
		effort := teamhubagentapi.AgentSideChatSummaryReasoningEffortOverride(*item.ReasoningEffortOverride)
		out.ReasoningEffortOverride = &effort
	}
	return out
}

func projectAgentSideChatRecapResult(result httpapi.SideChatRecapResult) teamhubagentapi.AgentSideChatRecapResult {
	message := teamhubagentapi.AgentSideChatRecapMessage{
		Id: result.Message.Id, Body: result.Message.RawMessage, CreatedAt: result.Message.CreatedAt,
		AuthorKind: teamhubagentapi.AgentSideChatRecapMessageAuthorKind(result.Message.Author.Kind),
	}
	return teamhubagentapi.AgentSideChatRecapResult{
		SideChat: projectAgentSideChatSummary(result.SideChat), Message: message,
		Steered: result.Steered, DowngradedToQueue: result.DowngradedToQueue, LocalRunId: result.LocalRunId,
	}
}

func projectAgentSideChatComparison(comparison httpapi.ChatBranchComparison, allowPlaintext bool) teamhubagentapi.AgentSideChatComparison {
	project := func(messages []httpapi.ChatBranchMessage) []teamhubagentapi.AgentSideChatComparisonMessage {
		out := make([]teamhubagentapi.AgentSideChatComparisonMessage, 0, len(messages))
		for _, message := range messages {
			text := "[redacted]"
			if allowPlaintext {
				text = message.Text
			}
			out = append(out, teamhubagentapi.AgentSideChatComparisonMessage{
				Id: message.Id, AuthorKind: teamhubagentapi.AgentSideChatComparisonMessageAuthorKind(message.AuthorKind), Text: text, CreatedAt: message.CreatedAt,
			})
		}
		return out
	}
	return teamhubagentapi.AgentSideChatComparison{TenantId: comparison.TenantId, Title: comparison.Title, Context: project(comparison.Context), Main: project(comparison.Main), Branch: project(comparison.Branch)}
}

var (
	_ agentSideChatService            = (*collaboration.Service)(nil)
	_ agentSideChatIdempotencyService = (*collaboration.Service)(nil)
)
