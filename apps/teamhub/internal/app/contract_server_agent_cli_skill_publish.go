package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

var agentCLIOperationPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

func skillPublishConfirmationHash(roomID, operationID, packageSHA256, action, source, allowedToolsDigest string) [sha256.Size]byte {
	return sha256.Sum256([]byte(
		roomID + "\x00" +
			operationID + "\x00" +
			packageSHA256 + "\x00" +
			action + "\x00" +
			source + "\x00" +
			allowedToolsDigest,
	))
}

func skillPublishConfirmationResponse(
	roomID, messageID, decisionID string,
	replayed bool,
	review typedcard.AgentSkillReviewView,
) agentCLISkillPackageConfirmationResult {
	return agentCLISkillPackageConfirmationResult{
		Status:             "confirmation_pending",
		Action:             review.Action,
		SkillName:          review.SkillName,
		Name:               review.SkillName,
		ManifestVersion:    review.ManifestVersion,
		Source:             review.Source,
		AllowedTools:       review.AllowedTools,
		AllowedToolsStatus: review.AllowedToolsStatus,
		ElevatedTools:      review.ElevatedTools,
		PackageSHA256:      review.PackageSHA256,
		RoomID:             roomID,
		MessageID:          messageID,
		InteractionID:      decisionID,
		Replayed:           replayed,
	}
}

// publishAgentSkillPackage gates every Agent-triggered Skill publish or in-chat
// Skill install behind an explicit Sponsor confirmation card. It fails closed
// when no confirmation room is available and never writes to skills or bindings
// until the Sponsor approves the card.
func (a *App) publishAgentSkillPackage(c *gin.Context) {
	p, ok := a.authorizeAgentAction(c, "publish_agent_skill_package")
	if !ok {
		return
	}
	auth := agentActionAuthorization(c, p)
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Skill publish or install is forbidden in an external non-Owner context")
		return
	}
	if p.AgentType != "general" && p.AgentType != "anotherme" {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Agent type cannot publish Skill packages")
		return
	}
	ctx := c.Request.Context()

	operationID := c.GetHeader("X-TeamHub-Operation-Id")
	if operationID == "" {
		operationID = c.GetHeader("Idempotency-Key")
	}
	declaredSHA256 := c.GetHeader("X-Package-SHA256")
	if !agentCLIOperationPattern.MatchString(operationID) || !regexpAgentSkillDigest(declaredSHA256) {
		a.writeError(c, http.StatusBadRequest, "INVALID_INPUT", "A stable operation ID and archive SHA256 are required")
		return
	}

	pkg, err := a.parseAgentSkillPackageBody(c, declaredSHA256)
	if err != nil {
		a.writeSkillPackageUploadError(c, err)
		return
	}
	preview, err := a.agents.CheckAgentSkillPublishPreconditions(ctx, auth.TenantID, auth.AgentID, pkg)
	if err != nil {
		a.writeAgentSkillPackageRuntimeError(c, err)
		return
	}
	roomID, err := a.sponsorConfirmationRoom(ctx, auth)
	if err != nil || roomID == "" {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Skill publish or install requires owner confirmation in a chat room")
		return
	}

	rawSource := strings.TrimSpace(c.GetHeader("X-Skill-Source"))
	if rawSource == "" {
		rawSource = skill.ExtractFrontmatterSource(pkg.Frontmatter)
	}
	sanitizedSource := skill.SanitizeSkillSource(rawSource)
	reviewAction := skill.ResolveSkillReviewAction(c.GetHeader("X-Skill-Action"), sanitizedSource)
	allowedTools, allowedToolsStatus, elevatedTools, allowedToolsDigest := skill.ParseAndClassifyAllowedTools(pkg.Frontmatter.AllowedTools)
	packageSHA256 := hex.EncodeToString(pkg.SHA256[:])

	decisionID := typedcard.NewDecisionID()
	stagedFiles, err := a.agents.StageSkillPackageFiles(ctx, auth.TenantID, decisionID, pkg)
	if err != nil {
		a.writeAgentSkillPackageRuntimeError(c, err)
		return
	}

	decisionAction := typedcard.AgentChangeActionSkillPublish
	if reviewAction == skill.ReviewActionInstall {
		decisionAction = typedcard.AgentChangeActionSkillInstall
	}
	agentName := preview.AgentName
	if strings.TrimSpace(agentName) == "" {
		agentName = auth.AgentID
	}
	reviewView := typedcard.AgentSkillReviewView{
		Action:             reviewAction,
		SkillName:          pkg.Name,
		Description:        pkg.Description,
		ManifestVersion:    preview.ManifestVersion,
		Source:             sanitizedSource,
		AllowedTools:       allowedTools,
		AllowedToolsStatus: allowedToolsStatus,
		ElevatedTools:      elevatedTools,
		PackageSHA256:      packageSHA256,
		FileCount:          len(pkg.Files),
	}
	decision := typedcard.AgentChangeDecision{
		View: typedcard.AgentChangeView{
			Action:      decisionAction,
			AgentName:   agentName,
			Changes:     []typedcard.AgentChange{},
			SkillReview: &reviewView,
		},
		Request: typedcard.AgentChangeRequest{
			SkillPublish: &typedcard.AgentSkillPublishRequest{
				AgentManagementID: auth.AgentID,
				OperationID:       operationID,
				Action:            reviewAction,
				Source:            sanitizedSource,
				PackageSHA256:     packageSHA256,
				StagedFiles:       stagedFiles,
			},
		},
	}

	hash := skillPublishConfirmationHash(roomID, operationID, packageSHA256, reviewAction, sanitizedSource, allowedToolsDigest)
	claimedRunID := messagecreation.RunClaim(ctx)
	result, err := a.typedCards.CreateDecision(ctx, roomID, auth.AgentID, "skill-publish-"+operationID, hash[:], typedcard.DecisionCommand{
		DecisionID:     decisionID,
		Principal:      auth.Principal,
		DeciderActorID: auth.SponsorActorID,
		ClaimedRunID:   claimedRunID,
		AlterEgoTaskID: auth.ParticipantTaskID,
		AgentChange:    &decision,
	})
	if err != nil {
		a.agents.DeleteStagedSkillPackageFiles(ctx, auth.TenantID, decisionID, stagedFiles)
		a.writeDecisionRequestError(c, err)
		return
	}
	replayed := result.Replay || result.Status == http.StatusOK
	responseReview := reviewView
	if replayed {
		// The original pending/settled decision owns its own staged objects.
		a.agents.DeleteStagedSkillPackageFiles(ctx, auth.TenantID, decisionID, stagedFiles)
		// Replay returns the stored decision's canonical review metadata, never
		// echoing mutable incoming request headers.
		var storedView typedcard.AgentChangeView
		if len(result.DecisionView) == 0 || json.Unmarshal(result.DecisionView, &storedView) != nil || storedView.SkillReview == nil {
			a.writeError(c, http.StatusConflict, "CONFLICT", "Stored confirmation card metadata does not match this Skill operation")
			return
		}
		responseReview = *storedView.SkillReview
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, skillPublishConfirmationResponse(roomID, result.MessageID, result.DecisionID, replayed, responseReview))
}

// getAgentSkillPackage lets the Agent's Computer fetch the Skill packages its
// Context View names with the Agent credential it already holds.
func (a *App) getAgentSkillPackage(c *gin.Context) {
	manifestID := c.Param("manifestId")
	p, ok := a.authorizeAgentAction(c, "get_agent_skill_package")
	if !ok {
		return
	}
	a.writeAgentSkillManifestPackage(c, p.AgentID, manifestID)
}

func regexpAgentSkillDigest(value string) bool {
	return len(value) == 64 && strings.Trim(value, "0123456789abcdef") == ""
}
