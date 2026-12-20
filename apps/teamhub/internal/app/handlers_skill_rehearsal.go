package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) requireSkillRehearsal(c *gin.Context) bool {
	c.Header("Cache-Control", "no-store")
	if !localDisplay(c.Request) {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Local Skill rehearsal is unavailable")
		return false
	}
	return a.requireSpace(c, c.Param("tenantId")) && a.requireLocalAiLabHostOwner(c)
}

func (a *App) listSkillRehearsalSources(c *gin.Context) {
	if !a.requireSkillRehearsal(c) {
		return
	}
	items, err := a.agents.ListSkillRehearsalSources(c.Request.Context(), currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"), c.Param("agentId"), c.Param("skillId"))
	if a.writeSkillError(c, "list Skill rehearsal sources", err) {
		return
	}
	c.JSON(http.StatusOK, items)
}

func (a *App) rehearseAgentSkill(c *gin.Context) {
	if !a.requireSkillRehearsal(c) {
		return
	}
	var req api.SkillRehearsalRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10), &req, "expected one object") != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid Skill rehearsal")
		return
	}
	ctx := c.Request.Context()
	accountID := currentPrincipal(c).Session.AccountID
	content, _, err := a.agents.RehearsalBaseline(ctx, accountID, c.Param("tenantId"), c.Param("agentId"), c.Param("skillId"))
	if a.writeSkillError(c, "authorize Skill rehearsal", err) {
		return
	}
	if req.ManifestVersion != content.ManifestVersion {
		a.writeError(c, http.StatusConflict, "SKILL_BINDING_CONFLICT", "Skill binding changed. Reload before comparing.")
		return
	}
	if a.agentPackagePreview == nil {
		a.writeError(c, http.StatusServiceUnavailable, "PREVIEW_MODEL_UNAVAILABLE", "No local preview model is available")
		return
	}
	pair, err := a.agentPackagePreview.RehearseSkill(ctx, accountID, content, req)
	switch {
	case ctx.Err() != nil:
		return
	case errors.Is(err, agentpackage.ErrInvalidRehearsal):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Review the Skill name, input length and sensitive fields")
	case errors.Is(err, agentpackage.ErrPreviewBusy), errors.Is(err, agentpackage.ErrPreviewRateLimited):
		c.Header("Retry-After", "60")
		a.writeError(c, http.StatusTooManyRequests, "PREVIEW_RATE_LIMITED", "Local preview is busy. Try again later.")
	case err != nil:
		a.writeError(c, http.StatusServiceUnavailable, "PREVIEW_MODEL_UNAVAILABLE", "No local preview model is available")
	default:
		c.JSON(http.StatusOK, pair)
	}
}
