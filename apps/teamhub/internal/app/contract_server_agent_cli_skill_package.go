package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
)

// agentCLISkillPackageConfirmationResult describes the pending Sponsor
// confirmation card opened for an Agent-triggered Skill publish or install.
type agentCLISkillPackageConfirmationResult struct {
	Status             string   `json:"status"`
	Action             string   `json:"action"`
	SkillName          string   `json:"skill_name"`
	Name               string   `json:"name"`
	ManifestVersion    string   `json:"manifest_version,omitempty"`
	Source             string   `json:"source"`
	AllowedTools       []string `json:"allowed_tools"`
	AllowedToolsStatus string   `json:"allowed_tools_status"`
	ElevatedTools      []string `json:"elevated_tools,omitempty"`
	PackageSHA256      string   `json:"package_sha256"`
	RoomID             string   `json:"room_id"`
	MessageID          string   `json:"message_id"`
	InteractionID      string   `json:"interaction_id"`
	Replayed           bool     `json:"replayed"`
}

// parseAgentSkillPackageBody reads the deterministic archive the Agent Service
// packed. The declared digest is verified before parsing: a package whose bytes
// changed in transit must not become an immutable version under the digest the
// Runtime reported.
func (a *App) parseAgentSkillPackageBody(c *gin.Context, declaredSHA256 string) (skill.Package, error) {
	body := http.MaxBytesReader(c.Writer, c.Request.Body, a.cfg.SkillPackageMaxArchiveBytes+1)
	defer body.Close()
	content, err := io.ReadAll(body)
	if err != nil {
		return skill.Package{}, agentregistry.ErrSkillPackageTooLarge
	}
	if int64(len(content)) > a.cfg.SkillPackageMaxArchiveBytes || len(content) == 0 {
		return skill.Package{}, agentregistry.ErrSkillPackageTooLarge
	}
	digest := sha256.Sum256(content)
	if hex.EncodeToString(digest[:]) != declaredSHA256 {
		return skill.Package{}, errors.New("Skill package digest does not match the uploaded bytes")
	}
	pkg, err := skill.ParseUploadedPackage(content, "skill.zip", skill.PackageLimits{
		MaxFiles: config.SkillPackageMaxFiles, MaxFileBytes: config.SkillPackageMaxFileBytes,
		MaxTotalBytes: config.SkillPackageMaxTotalBytes, MaxCompressionRatio: 200,
	})
	if errors.Is(err, skill.ErrPackageLimitExceeded) {
		return skill.Package{}, agentregistry.ErrSkillPackageTooLarge
	}
	return pkg, err
}

// writeAgentSkillPackageRuntimeError maps publication failures onto the CLI
// error vocabulary the Runtime already understands, so an Agent reads the same
// reason a Sponsor would.
func (a *App) writeAgentSkillPackageRuntimeError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Agent or editable bound Skill was not found")
	case errors.Is(err, agentregistry.ErrAgentSkillBindingConflict):
		a.writeError(c, http.StatusConflict, "SKILL_BINDING_CONFLICT", "Skill configuration changed; retry the same command")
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
	case errors.Is(err, agentregistry.ErrSkillPackageTooLarge):
		a.writeSkillPackageUploadError(c, err)
	default:
		a.internalError(c, "publish Agent Skill package", err)
	}
}
