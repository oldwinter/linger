package app

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	localSkillScanLifetime   = 10 * time.Minute
	localSkillImportLifetime = 2 * time.Minute
)

var (
	localSkillSlugPattern   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`)
	localSkillSHA256Pattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func (a *App) scanLocalSkills(c *gin.Context) {
	var request httpapi.LocalSkillScanRequest
	if err := decodeJSON(c, &request); err != nil || !validLocalSkillRuntime(string(request.RuntimeType)) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local Skill scan request is invalid")
		return
	}
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	ownerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	if a.localComputers == nil {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_SKILL_SCAN_UNAVAILABLE", "Local Skill scanning is unavailable")
		return
	}
	// A scan only reads the Computer, so a retried request scans again and the
	// snapshot is never stored.
	scanID := idgen.New("local_skill_scan")
	result, err := a.localComputers.ScanLocalSkills(c.Request.Context(), roomagent.LocalSkillScanCommand{
		TenantID: tenantID, OwnerActorID: ownerID, ComputerID: computerID,
		CommandID: scanID, ScanID: scanID, RuntimeType: string(request.RuntimeType),
		ExpiresAt: time.Now().UTC().Add(localSkillScanLifetime),
	})
	if err != nil {
		a.writeLocalSkillGatewayError(c, "scan Local Skills", err)
		return
	}
	c.JSON(http.StatusOK, localSkillScanModel(result))
}

func localSkillScanModel(scan roomagent.LocalSkillScan) httpapi.LocalSkillScan {
	items := make([]httpapi.LocalSkillCandidate, 0, len(scan.Items))
	for _, item := range scan.Items {
		normalizations := make([]string, len(item.Normalizations))
		copy(normalizations, item.Normalizations)
		riskFlags := make([]string, len(item.RiskFlags))
		copy(riskFlags, item.RiskFlags)
		model := httpapi.LocalSkillCandidate{
			NativeSource: item.NativeSource, NativeEnabled: item.NativeEnabled,
			CandidateRef: item.CandidateRef, Name: item.Name, Description: item.Description,
			PackageSha256: item.PackageSHA256, FileCount: item.FileCount, SizeBytes: item.SizeBytes,
			Normalizations: normalizations, RiskFlags: riskFlags,
			Importability: httpapi.LocalSkillCandidateImportability(item.Importability),
		}
		if item.ErrorCode != "" {
			model.ErrorCode = &item.ErrorCode
		}
		if item.ErrorDetail != "" {
			model.ErrorDetail = &item.ErrorDetail
		}
		if item.ManifestExcerpt != "" {
			model.ManifestExcerpt = &item.ManifestExcerpt
		}
		items = append(items, model)
	}
	return httpapi.LocalSkillScan{
		ScanId: scan.ScanID, ComputerId: scan.ComputerID,
		RuntimeType: httpapi.LocalSkillScanRuntimeType(scan.RuntimeType), ExpiresAt: scan.ExpiresAt, Items: items,
	}
}

func validLocalSkillRuntime(runtimeType string) bool {
	switch runtimeType {
	case "codex", "claude", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh":
		return true
	default:
		return false
	}
}

func (a *App) importLocalSkill(c *gin.Context) {
	var request httpapi.LocalSkillImportRequest
	if err := decodeJSON(c, &request); err != nil || !validLocalSkillRuntime(string(request.RuntimeType)) || !validLocalSkillSlug(request.SkillName) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local Skill import request is invalid")
		return
	}
	expectedSHA := ""
	if request.ExpectedPackageSha256 != nil {
		expectedSHA = *request.ExpectedPackageSha256
		if !localSkillSHA256Pattern.MatchString(expectedSHA) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Expected Skill package digest is invalid")
			return
		}
	}
	conflictPolicy := agentregistry.SkillConflictError
	if request.OnConflict != nil {
		switch *request.OnConflict {
		case httpapi.LocalSkillImportConflictError:
			conflictPolicy = agentregistry.SkillConflictError
		case httpapi.LocalSkillImportConflictNewVersion:
			conflictPolicy = agentregistry.SkillConflictNewVersion
		default:
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local Skill conflict policy is invalid")
			return
		}
	}
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	ownerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	accountID := currentPrincipal(c).Session.AccountID
	agentID := ""
	if request.AgentId != nil && *request.AgentId != "" {
		agentID = *request.AgentId
		if err := a.agents.AuthorizeSkillPackageUpload(c.Request.Context(), accountID, tenantID, agentID); a.notFoundOrError(c, "authorize local Skill Agent binding", err) {
			return
		}
	}
	if a.localComputers == nil {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_SKILL_IMPORT_UNAVAILABLE", "Local Skill import is unavailable")
		return
	}
	commandID := idgen.New("local_skill_import")
	archive, err := a.localComputers.PackageLocalSkill(c.Request.Context(), roomagent.LocalSkillPackageCommand{
		TenantID:              tenantID,
		OwnerActorID:          ownerID,
		ComputerID:            computerID,
		CommandID:             commandID,
		RuntimeType:           string(request.RuntimeType),
		SkillName:             request.SkillName,
		ExpectedPackageSHA256: expectedSHA,
		ExpiresAt:             time.Now().UTC().Add(localSkillImportLifetime),
	})
	if err != nil {
		a.writeLocalSkillPackageGatewayError(c, err)
		return
	}
	zipBytes, err := base64.StdEncoding.DecodeString(archive.ArchiveZIPBase64)
	if err != nil || len(zipBytes) == 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_SKILL_PACKAGE", "Local Computer returned an unreadable Skill archive")
		return
	}
	if int64(len(zipBytes)) > a.cfg.SkillPackageMaxArchiveBytes {
		a.writeSkillPackageUploadError(c, agentregistry.ErrSkillPackageTooLarge)
		return
	}
	pkg, err := skill.ParsePackage(bytes.NewReader(zipBytes), int64(len(zipBytes)), skill.PackageLimits{
		MaxFiles: config.SkillPackageMaxFiles, MaxFileBytes: config.SkillPackageMaxFileBytes,
		MaxTotalBytes: config.SkillPackageMaxTotalBytes, MaxCompressionRatio: 200,
	})
	if err != nil {
		if errors.Is(err, skill.ErrPackageLimitExceeded) {
			a.writeSkillPackageUploadError(c, agentregistry.ErrSkillPackageTooLarge)
			return
		}
		a.writeSkillPackageUploadError(c, err)
		return
	}
	actualSHA := hex.EncodeToString(pkg.SHA256[:])
	if pkg.Name != request.SkillName || actualSHA != archive.PackageSHA256 || (expectedSHA != "" && actualSHA != expectedSHA) {
		a.writeError(c, http.StatusConflict, "LOCAL_SKILL_CHANGED", "Local Skill content did not match the scanned package digest; rescan and try again")
		return
	}
	if agentID != "" {
		a.captureVaultPreMutation(c, vaultmirror.TriggerPreSkillChange, agentID, "Before importing local Skill")
	}
	confirmScripts := request.ConfirmScripts != nil && *request.ConfirmScripts
	result, err := a.agents.ImportLocalSkillPackage(c.Request.Context(), accountID, tenantID, ownerID, key, pkg, agentregistry.LocalSkillImportOptions{
		OnConflict:     conflictPolicy,
		AgentID:        agentID,
		ConfirmScripts: confirmScripts,
		RiskFlags:      archive.RiskFlags,
	})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Target Agent was not found")
	case errors.Is(err, agentregistry.ErrLocalSkillScriptsConfirmRequired):
		a.writeError(c, http.StatusConflict, "LOCAL_SKILL_SCRIPTS_CONFIRMATION_REQUIRED", "This local Skill includes runnable scripts and requires explicit confirmation before importing")
	case errors.Is(err, agentregistry.ErrSkillAlreadyExists):
		a.writeError(c, http.StatusConflict, "SKILL_ALREADY_EXISTS", "A personal Skill with this name already exists in your Library")
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "idempotency key was used with different input")
	case errors.Is(err, agentregistry.ErrSkillPackageImmutable):
		a.writeError(c, http.StatusConflict, "SKILL_MANIFEST_IMMUTABLE", "Choose a new version; an existing version cannot be overwritten")
	case errors.Is(err, agentregistry.ErrSkillDefaultNameConflict), errors.Is(err, agentregistry.ErrAgentSkillEffectiveSetInvalid):
		a.writeError(c, http.StatusConflict, "SKILL_SET_CONFLICT", "The imported Skill conflicts with an existing or built-in default Skill")
	case errors.Is(err, agentregistry.ErrSkillInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_SKILL_CONFIG", "The imported Skill configuration is invalid")
	case a.notFoundOrError(c, "import Local Skill", err):
	default:
		if agentID != "" {
			a.scheduleVaultMirrorSync(c)
		}
		writeResultResponse(c, result)
	}
}

func validLocalSkillSlug(name string) bool {
	return len(name) >= 1 && len(name) <= 64 && !strings.Contains(name, "--") && localSkillSlugPattern.MatchString(name)
}

func (a *App) writeLocalSkillPackageGatewayError(c *gin.Context, err error) {
	var pkgErr *roomagent.LocalSkillPackageError
	switch {
	case errors.Is(err, roomagent.ErrLocalSkillNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_SKILL_NOT_FOUND", "Local Skill was not found on the Local Computer")
	case errors.Is(err, roomagent.ErrLocalSkillPackageTooLarge):
		a.writeSkillPackageUploadError(c, agentregistry.ErrSkillPackageTooLarge)
	case errors.As(err, &pkgErr):
		status := pkgErr.Status
		if status != http.StatusBadRequest && status != http.StatusConflict {
			status = http.StatusConflict
		}
		msg := pkgErr.Message
		if msg == "" {
			msg = "Local Skill could not be packaged for import"
		}
		a.writeError(c, status, pkgErr.Code, msg)
	default:
		a.writeLocalSkillGatewayError(c, "package Local Skill", err)
	}
}

func (a *App) writeLocalSkillGatewayError(c *gin.Context, action string, err error) {
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found or is offline")
	case errors.Is(err, roomagent.ErrLocalSkillCapabilityUnavailable):
		a.writeError(c, http.StatusConflict, "LOCAL_SKILL_CAPABILITY_UNAVAILABLE", "Upgrade the Local Computer before scanning Skills")
	default:
		a.logger.Error(action, "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_SKILL_SERVICE_UNAVAILABLE", "Local Skill service is unavailable")
	}
}
