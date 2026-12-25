package app

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) writeSkillPackageUploadError(c *gin.Context, err error) {
	if errors.Is(err, agentregistry.ErrSkillPackageTooLarge) {
		code, limit := "too_large", a.cfg.SkillPackageMaxArchiveBytes
		a.writeErrorWithDetails(
			c,
			http.StatusRequestEntityTooLarge,
			"PAYLOAD_TOO_LARGE",
			fmt.Sprintf("Skill Package exceeds the %s limit", formatUploadLimitBytes(limit)),
			[]httpapi.ErrorDetail{{Field: "package", Code: &code, Reason: "exceeds the skill package size limit", LimitBytes: &limit}},
		)
		return
	}
	a.logger.Warn("reject Skill Package upload", "request_id", c.GetString("request_id"), "error", err)
	a.writeError(c, http.StatusBadRequest, "INVALID_SKILL_PACKAGE", err.Error())
}

func (a *App) listSkillManifests(c *gin.Context) {
	cursor, limit, ok := parsePage(c)
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_PAGE", "invalid pagination parameters")
		return
	}
	cursorSkill, cursorVersion, cursorOK := agentregistry.DecodeSkillCursor(cursor)
	if !cursorOK {
		a.writeError(c, http.StatusBadRequest, "INVALID_PAGE", "invalid pagination cursor")
		return
	}
	tenantID := c.Param("tenantId")
	callerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	page, err := a.agents.ListSkillManifests(c.Request.Context(), tenantID, callerID, cursorSkill, cursorVersion, limit)
	if a.notFoundOrError(c, "list skill manifests", err) {
		return
	}
	c.JSON(http.StatusOK, page)
}

func (a *App) getSkillManifestContent(c *gin.Context) {
	tenantID := c.Param("tenantId")
	callerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	content, err := a.agents.GetSkillManifestContent(
		c.Request.Context(),
		tenantID,
		callerID,
		c.Param("skillId"),
		c.Param("manifestVersion"),
	)
	if a.writeSkillError(c, "get skill manifest content", err) {
		return
	}
	c.JSON(http.StatusOK, content)
}

func (a *App) publishSkillManifest(c *gin.Context) {
	tenantID := c.Param("tenantId")
	callerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.PublishSkillManifestParams](c)
	targetSkillID := ""
	if params.SkillId != nil {
		targetSkillID = *params.SkillId
	}
	pkg, err := a.parseAgentSkillPackageUpload(c)
	if err != nil {
		a.writeSkillPackageUploadError(c, err)
		return
	}
	accountID := currentPrincipal(c).Session.AccountID
	result, err := a.agents.PublishSkillManifest(c.Request.Context(), accountID, tenantID, callerID, key, targetSkillID, pkg)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Skill was not found")
	case errors.Is(err, agentregistry.ErrSkillDefaultImmutable):
		a.writeError(c, http.StatusForbidden, "SKILL_DEFAULT_IMMUTABLE", "Built-in default Skills cannot be modified")
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "idempotency key was used with different input")
	case errors.Is(err, agentregistry.ErrSkillPackageImmutable):
		a.writeError(c, http.StatusConflict, "SKILL_MANIFEST_IMMUTABLE", "Choose a new version; an existing version cannot be overwritten")
	case errors.Is(err, agentregistry.ErrSkillIdentityConflict):
		a.writeError(c, http.StatusConflict, "SKILL_IDENTITY_CONFLICT", "SKILL.md name must match the original Skill identity")
	case errors.Is(err, agentregistry.ErrSkillDefaultNameConflict):
		a.writeError(c, http.StatusConflict, "SKILL_SET_CONFLICT", "Skill name belongs to a built-in default Skill")
	case errors.Is(err, agentregistry.ErrSkillManifestInactive):
		a.writeError(c, http.StatusConflict, "SKILL_MANIFEST_INACTIVE", "The source Skill is not active")
	case a.notFoundOrError(c, "publish standalone Skill manifest", err):
	default:
		writeResultResponse(c, result)
	}
}

func (a *App) deleteSkillManifest(c *gin.Context) {
	tenantID := c.Param("tenantId")
	callerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	allowTenantAdmin := a.canManageWorkspaceSkills(c)
	err := a.agents.DeleteSkillManifest(c.Request.Context(), tenantID, callerID, allowTenantAdmin, c.Param("skillId"))
	switch {
	case errors.Is(err, agentregistry.ErrSkillDeleteForbidden):
		a.writeError(c, http.StatusForbidden, "SKILL_DELETE_FORBIDDEN", "Built-in, platform, or unauthorized workspace Skills cannot be deleted")
	case a.writeSkillError(c, "delete skill manifest", err):
	default:
		a.scheduleVaultMirrorSync(c)
		c.Status(http.StatusNoContent)
	}
}

func (a *App) canManageWorkspaceSkills(c *gin.Context) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return false
	}
	switch currentPrincipal(c).OrgRole {
	case ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin:
		return true
	default:
		return false
	}
}

func (a *App) writeSkillError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Skill resource was not found")
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "idempotency key was used with different input")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) getSkillManifestFile(c *gin.Context) {
	tenantID := c.Param("tenantId")
	caller, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	params := contractParams[httpapi.GetSkillManifestFileParams](c)
	file, err := a.agents.GetSkillManifestFile(c.Request.Context(), tenantID, caller, c.Param("skillId"), c.Param("manifestVersion"), params.Path)
	if !a.writeSkillError(c, "read Skill file", err) {
		c.Header("Cache-Control", "private, no-store")
		c.JSON(http.StatusOK, file)
	}
}

func (a *App) restoreSkillManifest(c *gin.Context) {
	tenantID := c.Param("tenantId")
	caller, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var req httpapi.SkillRestoreRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid Skill restore request")
		return
	}
	result, err := a.agents.RestoreSkillManifest(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, caller, c.Param("skillId"), c.Param("manifestVersion"), key, req)
	switch {
	case errors.Is(err, agentregistry.ErrSkillInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Check the Skill files and binding settings")
	case errors.Is(err, agentregistry.ErrSkillManifestInactive):
		a.writeError(c, http.StatusConflict, "SKILL_MANIFEST_INACTIVE", "The source Skill is not active")
	case errors.Is(err, agentregistry.ErrAgentSkillBindingConflict), errors.Is(err, agentregistry.ErrAgentSkillEffectiveSetInvalid), errors.Is(err, agentregistry.ErrSkillPackageImmutable):
		a.writeError(c, http.StatusConflict, "SKILL_BINDING_CONFLICT", "Skill configuration changed. Reload before saving.")
	case a.writeSkillError(c, "restore Skill version", err):
	default:
		a.scheduleVaultMirrorSync(c)
		writeResultResponse(c, result)
	}
}
