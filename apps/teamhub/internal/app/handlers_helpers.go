package app

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) previewTenantAgentArchive(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	preview, err := a.agents.PreviewTenantAgentArchive(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
	)
	if a.writeHelperError(c, "preview Agent archive", err) {
		return
	}
	c.JSON(http.StatusOK, preview)
}

func (a *App) archiveTenantAgent(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var request httpapi.AgentArchiveRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "archive request body is invalid")
		return
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreAgentArchive, c.Param("agentId"), "Before archiving Agent")
	result, err := a.agents.ArchiveTenantAgent(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		key,
		request,
	)
	if a.writeHelperError(c, "archive Agent", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	writeResultResponse(c, result)
}

func (a *App) restoreTenantAgent(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var request httpapi.AgentRestoreRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "restore request body is invalid")
		return
	}
	result, err := a.agents.RestoreTenantAgent(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		key,
		request,
	)
	if a.writeHelperError(c, "restore Agent", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	writeResultResponse(c, result)
}

func (a *App) getHelperOverview(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	overview, err := a.agents.GetHelperOverview(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
	)
	if a.writeHelperError(c, "load Helper overview", err) {
		return
	}
	routines := make([]httpapi.Routine, 0, len(overview.Routines))
	for _, r := range overview.Routines {
		routines = append(routines, reminderModel(r))
	}
	c.JSON(http.StatusOK, httpapi.HelperOverview{
		Agent:            overview.Agent,
		DirectRoomId:     overview.DirectRoomID,
		Goals:            overview.Goals,
		PendingDecisions: overview.PendingDecisions,
		Routines:         routines,
		KnowledgeSources: overview.KnowledgeSources,
		RecentHandoffs:   overview.RecentHandoffs,
		ActiveRunCount:   overview.ActiveRunCount,
		SharedRoomCount:  overview.SharedRoomCount,
	})
}

func (a *App) completeHelperGoal(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var request httpapi.HelperGoalCompleteRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "goal completion request body is invalid")
		return
	}
	result, err := a.agents.CompleteHelperGoal(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("workItemId"),
		key,
		request,
	)
	if a.writeHelperError(c, "complete Helper goal", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.HelperGoalCompleteResponse{
		Agent:                   result.Agent,
		WorkItem:                workItemModel(result.WorkItem),
		SuggestedHandoffTargets: result.SuggestedHandoffTargets,
	})
}

func (a *App) listHelperKnowledgeSources(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	result, err := a.agents.ListHelperKnowledgeSources(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
	)
	if a.writeHelperError(c, "list Helper knowledge sources", err) {
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) createHelperKnowledgeSource(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var request httpapi.HelperKnowledgeSourceCreateRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "knowledge source request body is invalid")
		return
	}
	result, err := a.agents.CreateHelperKnowledgeSource(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		key,
		request,
	)
	if a.writeHelperError(c, "create Helper knowledge source", err) {
		return
	}
	writeResultResponse(c, result)
}

func (a *App) deleteHelperKnowledgeSource(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	err := a.agents.DeleteHelperKnowledgeSource(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		c.Param("sourceId"),
	)
	if a.writeHelperError(c, "delete Helper knowledge source", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) previewHelperHandoff(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	var request httpapi.HelperHandoffPreviewRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "handoff preview request body is invalid")
		return
	}
	preview, err := a.agents.PreviewHelperHandoff(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		request,
	)
	if a.writeHelperError(c, "preview Helper handoff", err) {
		return
	}
	c.JSON(http.StatusOK, preview)
}

func (a *App) commitHelperHandoff(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var request httpapi.HelperHandoffCommitRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "handoff commit request body is invalid")
		return
	}
	result, err := a.agents.CommitHelperHandoff(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
		key,
		request,
		workItemModel,
	)
	if a.writeHelperError(c, "commit Helper handoff", err) {
		return
	}
	writeResultResponse(c, result)
}

func (a *App) listHelperHandoffs(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	result, err := a.agents.ListHelperHandoffs(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("agentId"),
	)
	if a.writeHelperError(c, "list Helper handoffs", err) {
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) planHelperIntake(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	var request httpapi.HelperIntakePlanRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Helper intake request body is invalid")
		return
	}
	result, err := a.agents.PlanHelperIntake(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		request,
	)
	if a.writeHelperError(c, "plan Helper intake", err) {
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) createOrReuseHelperFromConversation(c *gin.Context) {
	if !a.requireSpace(c, c.Param("tenantId")) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var request httpapi.HelperFromConversationRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "conversation-to-helper request body is invalid")
		return
	}
	result, err := a.agents.CreateOrReuseHelperFromConversation(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		key,
		request,
		workItemModel,
	)
	if a.writeHelperError(c, "create or reuse Helper from conversation", err) {
		return
	}
	a.scheduleVaultMirrorSync(c)
	writeResultResponse(c, result)
}

func (a *App) writeHelperError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var blockedErr *agentregistry.HelperArchiveBlockedError
	var openWorkErr *workitem.OpenWorkError
	switch {
	case errors.As(err, &blockedErr):
		details := make([]httpapi.ErrorDetail, 0, 3)
		if blockedErr.ActiveRunCount > 0 {
			code := "active_runs"
			details = append(details, httpapi.ErrorDetail{
				Field:  "active_runs",
				Code:   &code,
				Reason: fmt.Sprintf("%d active run(s)", blockedErr.ActiveRunCount),
			})
		}
		if blockedErr.PendingDecisionCount > 0 {
			code := "pending_decisions"
			details = append(details, httpapi.ErrorDetail{
				Field:  "pending_decisions",
				Code:   &code,
				Reason: fmt.Sprintf("%d pending decision(s)", blockedErr.PendingDecisionCount),
			})
		}
		if blockedErr.OpenWorkItemCount > 0 {
			code := "open_work_items"
			details = append(details, httpapi.ErrorDetail{
				Field:  "open_work_items",
				Code:   &code,
				Reason: fmt.Sprintf("%d open work item(s)", blockedErr.OpenWorkItemCount),
			})
		}
		a.writeErrorWithDetails(c, http.StatusConflict, "HELPER_ARCHIVE_BLOCKED", blockedErr.Error(), details)
	case errors.As(err, &openWorkErr):
		a.writeWorkItemHasOpenWorkError(c, openWorkErr)
	case errors.Is(err, agentregistry.ErrHelperNotFound), errors.Is(err, pgx.ErrNoRows), errors.Is(err, workitem.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "resource was not found")
	case errors.Is(err, collaboration.ErrAgentSponsorRequired), errors.Is(err, workitem.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "AGENT_SPONSOR_REQUIRED", "only the Agent Sponsor can manage this Helper")
	case errors.Is(err, agentregistry.ErrHelperConsentRequired):
		a.writeError(c, http.StatusBadRequest, "HELPER_CONSENT_REQUIRED", "explicit confirmation is required before creating or reusing a Helper")
	case errors.Is(err, agentregistry.ErrHelperInvalidInput), errors.Is(err, workitem.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Helper request input is invalid")
	case errors.Is(err, agentregistry.ErrHelperArchiveUnavailable):
		a.writeError(c, http.StatusConflict, "HELPER_ARCHIVE_UNAVAILABLE", "this Agent cannot be archived in its current state")
	case errors.Is(err, agentregistry.ErrHelperNotArchived):
		a.writeError(c, http.StatusConflict, "HELPER_NOT_ARCHIVED", "this Helper is not archived")
	case errors.Is(err, agentregistry.ErrHelperHandoffDigestMismatch):
		a.writeError(c, http.StatusConflict, "HANDOFF_DIGEST_MISMATCH", "confirmed_payload_sha256 does not match confirmed_items")
	case errors.Is(err, agentregistry.ErrHelperKnowledgeDuplicate):
		a.writeError(c, http.StatusConflict, "KNOWLEDGE_SOURCE_DUPLICATE", "knowledge source is already attached to this Helper")
	case errors.Is(err, agentregistry.ErrHelperRuntimeUnavailable), errors.Is(err, agentregistry.ErrAgentPlacementTargetUnavailable):
		a.writeAgentPlacementUnavailableError(c)
	case errors.Is(err, agentregistry.ErrAgentConfigurationConflict), errors.Is(err, workitem.ErrConflict):
		a.writeError(c, http.StatusConflict, "AGENT_CONFIGURATION_CONFLICT", "resource changed; refresh and try again")
	case errors.Is(err, agentregistry.ErrAgentUpdateUnavailable):
		a.writeError(c, http.StatusConflict, "AGENT_UPDATE_UNAVAILABLE", "Agent cannot be modified from its current state")
	case errors.Is(err, agentregistry.ErrAgentLimitReached):
		a.writeAgentLimitReachedError(c)
	case errors.Is(err, idempotency.ErrConflict), errors.Is(err, workitem.ErrIdempotencyConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with different input")
	default:
		a.internalError(c, action, err)
	}
	return true
}
