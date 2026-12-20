package app

import (
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getAgentIdentity(c *gin.Context) {
	identity, err := a.agents.AgentIdentity(c.Request.Context(), c.Param("agentId"))
	if a.notFoundOrError(c, "resolve Agent identity", err) {
		return
	}
	c.JSON(http.StatusOK, identity)
}

func (a *App) listTenantAgents(c *gin.Context) {
	page, ok := a.tenantAgentDirectoryPage(c)
	if !ok {
		return
	}
	if status := strings.TrimSpace(c.Query("status")); status != "" {
		switch httpapi.TenantAgentListStatusFilter(status) {
		case httpapi.TenantAgentListStatusFilterActive, httpapi.TenantAgentListStatusFilterArchived, httpapi.TenantAgentListStatusFilterAll:
			page.Status = status
		default:
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "status must be active, archived, or all")
			return
		}
	}
	if purpose := strings.TrimSpace(c.Query("purpose")); purpose != "" {
		if !agentregistry.ValidHelperPurpose(httpapi.HelperPurpose(purpose)) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "purpose is invalid")
			return
		}
		page.Purpose = purpose
	}
	if query := strings.TrimSpace(c.Query("q")); query != "" {
		if !utf8.ValidString(query) || strings.ContainsRune(query, '\x00') || utf8.RuneCountInString(query) > 120 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "search query is invalid")
			return
		}
		page.Query = query
	}
	result, err := a.agents.ListTenantAgents(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), page)
	if a.writeTenantAgentDirectoryError(c, err) {
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) listTenantAgentAvailability(c *gin.Context) {
	page, ok := a.tenantAgentDirectoryPage(c)
	if !ok {
		return
	}
	result, err := a.agents.ListTenantAgentAvailability(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), page)
	if a.writeTenantAgentDirectoryError(c, err) {
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) tenantAgentDirectoryPage(c *gin.Context) (agentregistry.DirectoryPage, bool) {
	cursor, limit, ok := parsePage(c)
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_PAGE", "invalid pagination parameters")
		return agentregistry.DirectoryPage{}, false
	}
	if !a.requireSpace(c, c.Param("tenantId")) {
		return agentregistry.DirectoryPage{}, false
	}
	return agentregistry.DirectoryPage{Cursor: cursor, Limit: limit}, true
}

func (a *App) writeTenantAgentDirectoryError(c *gin.Context, err error) bool {
	if errors.Is(err, agentregistry.ErrInvalidAgentCursor) {
		a.writeError(c, http.StatusBadRequest, "INVALID_PAGE", "invalid pagination parameters")
		return true
	}
	return a.notFoundOrError(c, "list Tenant Agents", err)
}

// validAgentName reports whether an Agent name fits the contract
// character bound and contains no NUL bytes.
func validAgentName(name string) bool {
	name = strings.TrimSpace(name)
	return name != "" &&
		utf8.ValidString(name) &&
		!strings.ContainsRune(name, '\x00') &&
		utf8.RuneCountInString(name) <= agentregistry.MaxNameRunes
}

// validAgentText reports whether an Agent name and instructions fit
// the contract character bounds and contain no NUL bytes.
func validAgentText(name, instructions string) bool {
	instructions = strings.TrimSpace(instructions)
	return validAgentName(name) &&
		instructions != "" &&
		utf8.ValidString(instructions) &&
		!strings.ContainsRune(instructions, '\x00') &&
		utf8.RuneCountInString(instructions) <= agentregistry.MaxInstructionsRunes
}

func (a *App) createTenantAgent(c *gin.Context) {
	var request httpapi.TenantAgentCreateRequest
	if err := decodeJSON(c, &request); err != nil ||
		!validAgentText(request.Name, request.Instructions) ||
		agentregistry.ValidateTenantAgentCreateRuntime(request.Runtime) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent name, instructions, and any provided runtime settings must be valid")
		return
	}
	request.Name = strings.TrimSpace(request.Name)
	if request.Description != nil {
		description, valid := agentregistry.NormalizeAgentDescription(*request.Description)
		if !valid {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent name, instructions, and any provided runtime settings must be valid")
			return
		}
		request.Description = &description
	}
	if request.AvatarKey != nil && !agentregistry.ValidAgentAvatarKey(*request.AvatarKey) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent avatar is invalid")
		return
	}
	if request.HelperPurpose != nil && !agentregistry.ValidHelperPurpose(*request.HelperPurpose) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Helper purpose is invalid")
		return
	}
	if request.HelperRule != nil {
		rule := strings.TrimSpace(*request.HelperRule)
		if !utf8.ValidString(rule) || strings.ContainsRune(rule, '\x00') || utf8.RuneCountInString(rule) > 500 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Helper rule must be at most 500 characters")
			return
		}
		request.HelperRule = &rule
	}
	request.Instructions = strings.TrimSpace(request.Instructions)
	if request.Runtime != nil && request.Runtime.Model != nil {
		trimmed := strings.TrimSpace(*request.Runtime.Model)
		request.Runtime.Model = &trimmed
	}
	if request.Runtime != nil && request.Runtime.ReasoningEffort != nil {
		trimmed := strings.TrimSpace(*request.Runtime.ReasoningEffort)
		request.Runtime.ReasoningEffort = &trimmed
	}
	agentType := httpapi.CreatableAgentTypeGeneral
	if request.AgentType != nil {
		agentType = *request.AgentType
	}
	if !agentType.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent type is invalid")
		return
	}
	request.AgentType = &agentType
	visibility := httpapi.AgentVisibilityScopeSponsor
	if request.VisibilityScope != nil {
		visibility = *request.VisibilityScope
	}
	if !visibility.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent visibility scope is invalid")
		return
	}
	request.VisibilityScope = &visibility
	if err := agentregistry.NormalizeAgentRegistrationBindings(&request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_SKILL_REGISTRATION", "initial Skill registration is invalid")
		return
	}
	// A Human creation is not deduplicated: a repeated one creates another Agent.
	result, err := a.agents.ExecuteTenantAgentRegistration(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"), request, "")
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "tenant was not found")
	case errors.Is(err, agentregistry.ErrAgentLimitReached):
		a.writeAgentLimitReachedError(c)
	case errors.Is(err, agentregistry.ErrInvalidRuntimeOverride):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent runtime settings are invalid")
	case errors.Is(err, agentregistry.ErrAgentPlacementTargetUnavailable):
		a.writeAgentPlacementUnavailableError(c)
	case errors.Is(err, agentregistry.ErrAgentTemplateNotFound):
		a.writeError(c, http.StatusNotFound, "AGENT_TEMPLATE_NOT_FOUND", "referenced Agent template was not found")
	case errors.Is(err, agentregistry.ErrAgentRegistrationManifestNotFound):
		a.writeError(c, http.StatusNotFound, "REGISTRATION_MANIFEST_NOT_FOUND", "a referenced Skill Manifest was not found")
	case errors.Is(err, agentregistry.ErrSkillManifestNotCurrent):
		a.writeError(c, http.StatusBadRequest, "SKILL_MANIFEST_NOT_CURRENT", "platform Skill accepts only its current latest version")
	case errors.Is(err, agentregistry.ErrInvalidAgentSkillRegistration):
		a.writeError(c, http.StatusBadRequest, "INVALID_SKILL_REGISTRATION", "initial Skill registration is invalid")
	case err != nil:
		a.internalError(c, "register Agent", err)
	default:
		a.scheduleVaultMirrorSync(c)
		writeResultResponse(c, result)
	}
}

func (a *App) deleteTenantAgent(c *gin.Context) {
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreAgentDelete, c.Param("agentId"), "Before deleting Agent")
	result, err := a.agents.ExecuteTenantAgentDeletion(
		c.Request.Context(), currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"), c.Param("agentId"),
	)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "AGENT_NOT_FOUND", "Agent was not found")
	case errors.Is(err, collaboration.ErrAgentSponsorRequired):
		a.writeError(c, http.StatusForbidden, "AGENT_SPONSOR_REQUIRED", "only the Agent Sponsor can remove this Agent")
	case errors.Is(err, collaboration.ErrPendingCardDecision):
		a.writeError(c, http.StatusConflict, "PENDING_CARD_DECISION", "resolve pending card work before removing this Agent")
	case errors.Is(err, agentregistry.ErrAgentDeletionUnavailable):
		a.writeError(c, http.StatusConflict, "AGENT_DELETION_UNAVAILABLE", "Agent cannot be removed from its current state")
	case err != nil:
		a.internalError(c, "delete Agent", err)
	default:
		a.scheduleVaultMirrorSync(c)
		writeResultResponse(c, result)
	}
}

func (a *App) updateTenantAgent(c *gin.Context) {
	var request httpapi.TenantAgentUpdateRequest
	if err := decodeJSON(c, &request); err != nil || request.ExpectedConfigurationRevision < 1 ||
		(request.Name == nil && request.Description == nil && request.Instructions == nil && request.Runtime == nil && request.HelperPurpose == nil && request.HelperRule == nil) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "an expected revision and at least one Agent change are required")
		return
	}
	if request.HelperPurpose != nil && !agentregistry.ValidHelperPurpose(*request.HelperPurpose) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Helper purpose is invalid")
		return
	}
	if request.HelperRule != nil {
		rule := strings.TrimSpace(*request.HelperRule)
		if !utf8.ValidString(rule) || strings.ContainsRune(rule, '\x00') || utf8.RuneCountInString(rule) > 500 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Helper rule must be at most 500 characters")
			return
		}
		request.HelperRule = &rule
	}
	if request.Name != nil {
		name := strings.TrimSpace(*request.Name)
		if !validAgentName(name) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent name is invalid")
			return
		}
		request.Name = &name
	}
	if request.Description != nil {
		description, valid := agentregistry.NormalizeAgentDescription(*request.Description)
		if !valid {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent description is too long")
			return
		}
		request.Description = &description
	}
	if request.Instructions != nil && (strings.TrimSpace(*request.Instructions) == "" ||
		!utf8.ValidString(*request.Instructions) ||
		strings.ContainsRune(*request.Instructions, '\x00') ||
		utf8.RuneCountInString(*request.Instructions) > agentregistry.MaxInstructionsRunes) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent instructions must contain between 1 and 50000 characters")
		return
	}
	if request.Runtime != nil {
		request.Runtime.Model = strings.TrimSpace(request.Runtime.Model)
		if !agentregistry.ValidAgentRuntimeConfig(*request.Runtime) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent runtime is invalid")
			return
		}
	}
	if request.SourceRoomId != nil {
		trimmed := strings.TrimSpace(*request.SourceRoomId)
		if trimmed == "" || len(trimmed) > 64 || strings.ContainsRune(trimmed, '\x00') {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "source_room_id is invalid")
			return
		}
		request.SourceRoomId = &trimmed
	}
	execute := a.agents.ExecuteTenantAgentUpdate
	if request.Runtime == nil {
		// A profile-only change keeps running work and every Session.
		execute = a.agents.ExecuteTenantAgentProfileUpdate
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreSoulEdit, c.Param("agentId"), "Before updating Agent SOUL")
	agent, err := execute(
		c.Request.Context(), currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"), c.Param("agentId"), request,
	)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "AGENT_NOT_FOUND", "Agent was not found")
	case errors.Is(err, collaboration.ErrAgentSponsorRequired):
		a.writeError(c, http.StatusForbidden, "AGENT_SPONSOR_REQUIRED", "only the Agent Sponsor can edit this Agent")
	case errors.Is(err, agentregistry.ErrAgentHasActiveRuns):
		a.writeError(c, http.StatusConflict, "AGENT_BUSY", "Agent has an active Run")
	case errors.Is(err, agentregistry.ErrAgentSkillBindingConflict), errors.Is(err, agentregistry.ErrAgentConfigurationConflict):
		a.writeError(c, http.StatusConflict, "AGENT_CONFIGURATION_CONFLICT", "Agent configuration changed; refresh and try again")
	case errors.Is(err, agentregistry.ErrAgentUpdateUnavailable):
		a.writeError(c, http.StatusConflict, "AGENT_UPDATE_UNAVAILABLE", "Agent cannot be edited from its current state")
	case errors.Is(err, agentregistry.ErrInvalidRuntimeOverride):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent runtime settings are invalid")
	case errors.Is(err, agentregistry.ErrAgentPlacementTargetUnavailable):
		a.writeAgentPlacementUnavailableError(c)
	case err != nil:
		a.internalError(c, "update Agent", err)
	default:
		a.scheduleVaultMirrorSync(c)
		if request.Runtime != nil {
			a.prepareUpdatedRoomAgents(c, currentPrincipal(c).Session.AccountID, []string{agent.Actor.Id})
		}
		c.JSON(http.StatusOK, agent)
	}
}

func (a *App) writeAgentLimitReachedError(c *gin.Context) {
	a.writeError(c, http.StatusConflict, "AGENT_LIMIT_REACHED", "you already have 500 Agents; delete one before creating another")
}

func (a *App) writeAgentPlacementUnavailableError(c *gin.Context) {
	a.writeError(c, http.StatusConflict, "AGENT_PLACEMENT_TARGET_UNAVAILABLE", agentregistry.AgentPlacementTargetUnavailableMessage)
}
