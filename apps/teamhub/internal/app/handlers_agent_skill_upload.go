package app

import (
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const agentSkillUploadConfirmationRequiredMessage = "Agents must publish or install Skills through the owner-confirmed Agent Skill publish endpoint"

func hasForbiddenAuthorizationHeader(c *gin.Context) bool {
	if c == nil || c.Request == nil {
		return false
	}
	values := c.Request.Header.Values("Authorization")
	if len(values) > 1 {
		return true
	}
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return true
		}
	}
	return false
}

// forbidAgentCredentialOnHumanRoute fails closed with 403 Forbidden whenever
// an Agent principal or any Authorization header attempts to bypass the
// confirmation-gated Agent Skill publish route by hitting a human-only Skill
// upload endpoint.
func (a *App) forbidAgentCredentialOnHumanRoute() gin.HandlerFunc {
	return func(c *gin.Context) {
		if _, isAgent := agentcredential.PrincipalFromContext(c.Request.Context()); isAgent || hasForbiddenAuthorizationHeader(c) {
			a.writeError(c, http.StatusForbidden, "FORBIDDEN", agentSkillUploadConfirmationRequiredMessage)
			c.Abort()
			return
		}
		c.Next()
	}
}

func (a *App) requireHumanSkillUploadSponsor(c *gin.Context) (string, bool) {
	if _, isAgent := agentcredential.PrincipalFromContext(c.Request.Context()); isAgent || hasForbiddenAuthorizationHeader(c) {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", agentSkillUploadConfirmationRequiredMessage)
		return "", false
	}
	raw, exists := c.Get(principalKey)
	if !exists {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", agentSkillUploadConfirmationRequiredMessage)
		return "", false
	}
	p, ok := raw.(principal)
	if !ok || strings.TrimSpace(p.Session.AccountID) == "" || strings.TrimSpace(p.Session.HumanActorID) == "" {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", agentSkillUploadConfirmationRequiredMessage)
		return "", false
	}
	return p.Session.AccountID, true
}

func (a *App) uploadAgentSkillPackage(c *gin.Context) {
	accountID, ok := a.requireHumanSkillUploadSponsor(c)
	if !ok {
		return
	}
	tenantID, agentID := c.Param("tenantId"), c.Param("agentId")
	if err := a.agents.AuthorizeSkillPackageUpload(c.Request.Context(), accountID, tenantID, agentID); a.notFoundOrError(c, "authorize Skill package upload", err) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.UploadAgentSkillPackageParams](c)
	var opts agentregistry.SkillPackageUploadOptions
	if params.ExpectedSkillId != nil || params.ExpectedBindingVersion != nil {
		if params.ExpectedSkillId == nil || *params.ExpectedSkillId == "" || params.ExpectedBindingVersion == nil || *params.ExpectedBindingVersion < 1 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Both the bound Skill and revision are required")
			return
		}
		opts.ExpectedSkillID = *params.ExpectedSkillId
		opts.ExpectedBindingVersion = *params.ExpectedBindingVersion
	}
	pkg, err := a.parseAgentSkillPackageUpload(c)
	if err != nil {
		a.writeSkillPackageUploadError(c, err)
		return
	}
	a.captureVaultPreMutation(c, vaultmirror.TriggerPreSkillChange, agentID, "Before uploading Skill package")
	result, err := a.agents.UploadSkillPackageWithOptions(c.Request.Context(), agentregistry.SponsorSkillUploadCaller(accountID), tenantID, agentID, key, pkg, opts)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Agent or editable bound Skill was not found")
	case errors.Is(err, agentregistry.ErrAgentSkillBindingConflict):
		a.writeError(c, http.StatusConflict, "SKILL_BINDING_CONFLICT", "Skill configuration changed; reload before saving")
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "idempotency key was used with different input")
	case errors.Is(err, agentregistry.ErrSkillPackageImmutable):
		a.writeError(c, http.StatusConflict, "SKILL_MANIFEST_IMMUTABLE", "Choose a new version; an existing version cannot be overwritten")
	case errors.Is(err, agentregistry.ErrSkillIdentityConflict):
		a.writeError(c, http.StatusConflict, "SKILL_IDENTITY_CONFLICT", "SKILL.md name must match the original Skill identity")
	case errors.Is(err, agentregistry.ErrSkillDefaultNameConflict), errors.Is(err, agentregistry.ErrAgentSkillEffectiveSetInvalid):
		a.writeError(c, http.StatusConflict, "SKILL_SET_CONFLICT", "The resulting Skill set has a name, identity, availability, or capacity conflict")
	case errors.Is(err, agentregistry.ErrSkillInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_SKILL_CONFIG", "The saved configuration is not valid for this Skill")
	case errors.Is(err, agentregistry.ErrSkillManifestInactive):
		a.writeError(c, http.StatusConflict, "SKILL_MANIFEST_INACTIVE", "The source Skill is not active")
	case a.notFoundOrError(c, "upload Agent Skill package", err):
	default:
		a.scheduleVaultMirrorSync(c)
		writeResultResponse(c, result)
	}
}

func (a *App) parseAgentSkillPackageUpload(c *gin.Context) (skill.Package, error) {
	if err := extendUploadReadDeadline(c); err != nil {
		return skill.Package{}, err
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, a.cfg.SkillPackageMaxArchiveBytes+(1<<20))
	if err := c.Request.ParseMultipartForm(a.cfg.SkillPackageMaxArchiveBytes + (1 << 20)); err != nil {
		return skill.Package{}, agentregistry.ErrSkillPackageTooLarge
	}
	defer c.Request.MultipartForm.RemoveAll()
	if len(c.Request.MultipartForm.Value) > 0 {
		return skill.Package{}, errors.New("unexpected Skill upload field")
	}
	for key, files := range c.Request.MultipartForm.File {
		if key != "package" || len(files) != 1 {
			return skill.Package{}, errors.New("unexpected Skill upload file")
		}
	}
	file, header, err := c.Request.FormFile("package")
	if err != nil {
		return skill.Package{}, err
	}
	defer file.Close()
	if header.Size <= 0 || header.Size > a.cfg.SkillPackageMaxArchiveBytes {
		return skill.Package{}, agentregistry.ErrSkillPackageTooLarge
	}
	content, err := io.ReadAll(io.LimitReader(file, a.cfg.SkillPackageMaxArchiveBytes+1))
	if err != nil {
		return skill.Package{}, err
	}
	if int64(len(content)) > a.cfg.SkillPackageMaxArchiveBytes {
		return skill.Package{}, agentregistry.ErrSkillPackageTooLarge
	}
	pkg, err := skill.ParseUploadedPackage(content, header.Filename, skill.PackageLimits{
		MaxFiles: config.SkillPackageMaxFiles, MaxFileBytes: config.SkillPackageMaxFileBytes,
		MaxTotalBytes: config.SkillPackageMaxTotalBytes, MaxCompressionRatio: 200,
	})
	if errors.Is(err, skill.ErrPackageLimitExceeded) {
		return skill.Package{}, agentregistry.ErrSkillPackageTooLarge
	}
	return pkg, err
}
