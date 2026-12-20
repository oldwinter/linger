package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type agentPackageService interface {
	ExportForSponsor(ctx context.Context, accountID, tenantID, agentActorID string, opts agentpackage.ExportOptions) (agentpackage.ExportResult, error)
	ExportBundleForSponsor(ctx context.Context, accountID, tenantID string, opts agentpackage.BundleExportOptions) (agentpackage.ExportResult, error)
	ImportForSponsor(ctx context.Context, accountID, tenantID string, archiveBytes []byte, opts agentpackage.ImportOptions) (agentpackage.ImportOutcome, error)
	SponsorAccountForActor(ctx context.Context, tenantID, actorID string) (string, error)
}

type agentPackagePreviewService interface {
	RunForCaller(ctx context.Context, callerKey string, archiveBytes []byte, messages []agentpackage.PreviewMessage) (agentpackage.PreviewChatResult, error)
	RehearseSkill(ctx context.Context, caller string, base httpapi.SkillManifestContent, req httpapi.SkillRehearsalRequest) (httpapi.SkillRehearsalResult, error)
}

const (
	exportAgentPackageAction = "export_agent_package"
	importAgentPackageAction = "import_agent_package"
	maxAgentCLIImportBytes   = 68 << 20
	maxPreviewChatBodyBytes  = 24 << 20
	maxAgentOverridesBytes   = 64 << 10
	maxAgentOverridesItems   = 64
)

func (a *App) registerAgentPackages() {
	a.agentPackages = agentpackage.NewService(
		a.pool,
		a.artifacts,
		a.agents,
		a.agentRuntimeState,
		a.collaboration,
		a.mcpServers,
		a.logger,
	)
	completer, err := agentpackage.NewLoopbackCompleter(a.cfg.LocalInferenceURL, agentpackage.DefaultPreviewTimeout)
	if err != nil {
		if a.logger != nil {
			a.logger.Warn("agent_package.preview_completer_disabled", "error", err)
		}
		a.agentPackagePreview = nil
		return
	}
	a.agentPackagePreview = agentpackage.NewPreviewChatRunner(completer, agentpackage.DefaultMaxConcurrentPreviews)
	a.batchModel = completer
	a.batchSlot = make(chan struct{}, 1)
}

func (a *App) exportTenantAgentPackage(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	opts := agentpackage.DefaultExportOptions()
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		var req httpapi.AgentPackageExportRequest
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Agent package export request exceeds maximum size")
				return
			}
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent package export options are invalid")
			return
		}
		if req.IncludeMemory != nil {
			opts.IncludeMemory = *req.IncludeMemory
		}
		if req.IncludeSkills != nil {
			opts.IncludeSkills = *req.IncludeSkills
		}
		if req.IncludeSchedules != nil {
			opts.IncludeSchedules = *req.IncludeSchedules
		}
		if req.IncludeLookAround != nil {
			opts.IncludeLookAround = *req.IncludeLookAround
		}
		if req.IncludeMcpServers != nil {
			opts.IncludeMCPServers = *req.IncludeMcpServers
		}
		if req.Tagline != nil {
			opts.Tagline = *req.Tagline
		}
		if req.DemoPrompts != nil {
			opts.DemoPrompts = append([]string(nil), (*req.DemoPrompts)...)
		}
		if req.RedactSecrets != nil {
			opts.RedactSecrets = *req.RedactSecrets
		}
		if req.Passphrase != nil {
			opts.Passphrase = *req.Passphrase
		}
	}

	result, err := a.agentPackages.ExportForSponsor(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
		c.Param("agentId"),
		opts,
	)
	if a.writePublicAgentPackageError(c, "export Agent package", err) {
		return
	}
	writePublicExportArchive(c, result)
}

func (a *App) exportTenantAgentBundle(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	opts := agentpackage.DefaultBundleExportOptions()
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		var req httpapi.AgentPackageBundleExportRequest
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Agent bundle export request exceeds maximum size")
				return
			}
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent bundle export options are invalid")
			return
		}
		if req.AgentIds != nil {
			opts.AgentIDs = append([]string(nil), (*req.AgentIds)...)
			if req.IncludeAllAgents == nil && len(opts.AgentIDs) > 0 {
				opts.IncludeAllAgents = false
			}
		}
		if req.IncludeAllAgents != nil {
			opts.IncludeAllAgents = *req.IncludeAllAgents
		}
		if req.IncludeMemory != nil {
			opts.IncludeMemory = *req.IncludeMemory
		}
		if req.IncludeSkills != nil {
			opts.IncludeSkills = *req.IncludeSkills
		}
		if req.IncludeSchedules != nil {
			opts.IncludeSchedules = *req.IncludeSchedules
		}
		if req.IncludeLookAround != nil {
			opts.IncludeLookAround = *req.IncludeLookAround
		}
		if req.IncludeMcpServers != nil {
			opts.IncludeMCPServers = *req.IncludeMcpServers
		}
		if req.IncludePersonalProfile != nil {
			opts.IncludePersonalProfile = *req.IncludePersonalProfile
		}
		if req.IncludeMyRules != nil {
			opts.IncludeMyRules = *req.IncludeMyRules
		}
		if req.IncludeAccountSettings != nil {
			opts.IncludeAccountSettings = *req.IncludeAccountSettings
		}
		if req.ClientPreferences != nil {
			opts.ClientPreferences = *req.ClientPreferences
		}
		if req.RedactSecrets != nil {
			opts.RedactSecrets = *req.RedactSecrets
		}
		if req.Passphrase != nil {
			opts.Passphrase = *req.Passphrase
		}
	}

	result, err := a.agentPackages.ExportBundleForSponsor(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
		opts,
	)
	if a.writePublicAgentPackageError(c, "export Agent migration bundle", err) {
		return
	}
	writePublicExportArchive(c, result)
}

func writePublicExportArchive(c *gin.Context, result agentpackage.ExportResult) {
	c.Header("Cache-Control", "no-store")
	if result.Blocked {
		c.JSON(http.StatusUnprocessableEntity, publicBlockedResponse(
			"Export blocked: potential secrets were detected; enable auto-redaction or remove secrets before exporting.",
			result.Findings,
			result.Stripped,
		))
		return
	}
	c.Header("Content-Disposition", `attachment; filename="`+result.Filename+`"`)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("X-Linger-Package-Sha256", result.SHA256)
	c.Header("X-Linger-Package-Encrypted", strconv.FormatBool(result.Encrypted))
	c.Header("X-Linger-Package-Redactions-Count", strconv.Itoa(len(result.Redactions)))
	contentType := "application/zip"
	if result.Encrypted {
		contentType = "application/octet-stream"
	}
	c.Data(http.StatusOK, contentType, result.Archive)
}

func (a *App) importTenantAgentPackage(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	dryRun := false
	if rawDryRun := strings.TrimSpace(c.Query("dry_run")); rawDryRun != "" {
		parsed, err := strconv.ParseBool(rawDryRun)
		if err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "dry_run must be a boolean")
			return
		}
		dryRun = parsed
	}

	limits := agentpackage.DefaultBundleLimits()
	archiveBytes, opts, err := parsePublicAgentPackageMultipart(c, limits, dryRun)
	if err != nil {
		if errors.Is(err, agentpackage.ErrArchiveTooLarge) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", "Agent package archive exceeds the maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_PACKAGE_UPLOAD", err.Error())
		return
	}

	if !dryRun {
		a.captureVaultPreMutation(c, vaultmirror.TriggerPreAgentImport, "", "Before importing Agent package")
	}
	outcome, err := a.agentPackages.ImportForSponsor(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
		archiveBytes,
		opts,
	)
	if a.writePublicAgentPackageError(c, "import Agent package", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	if outcome.Parsed.Blocked {
		c.JSON(http.StatusUnprocessableEntity, publicBlockedResponse(
			"Import blocked: potential secrets were detected inside the uploaded archive.",
			outcome.Parsed.Findings,
			outcome.Parsed.Plan.Stripped,
		))
		return
	}
	status := http.StatusCreated
	if outcome.DryRun {
		status = http.StatusOK
	} else {
		a.scheduleVaultMirrorSync(c)
	}
	c.JSON(status, publicImportResponse(outcome))
}

func (a *App) previewChatTenantAgentPackage(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if !a.requireLocalAiLabHostOwner(c) {
		return
	}
	if a.agentPackagePreview == nil {
		a.writeError(c, http.StatusServiceUnavailable, "PREVIEW_MODEL_UNAVAILABLE", "Local sandbox preview model endpoint is not configured")
		return
	}
	var req httpapi.AgentPackagePreviewChatRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxPreviewChatBodyBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Agent package preview payload exceeds maximum size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent package preview chat request is invalid")
		return
	}
	encodedArchive := strings.TrimSpace(req.ArchiveBase64)
	if encodedArchive == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "archive_base64 must be valid base64-encoded ZIP bytes")
		return
	}
	maxArchiveBytes := agentpackage.DefaultLimits().MaxArchiveBytes
	if int64(base64.StdEncoding.DecodedLen(len(encodedArchive))) > maxArchiveBytes+2 {
		a.writeError(c, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", "Agent package archive exceeds maximum size")
		return
	}
	archiveBytes, err := base64.StdEncoding.DecodeString(encodedArchive)
	if err != nil || len(archiveBytes) == 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "archive_base64 must be valid base64-encoded ZIP bytes")
		return
	}
	if int64(len(archiveBytes)) > maxArchiveBytes {
		a.writeError(c, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", "Agent package archive exceeds maximum size")
		return
	}

	messages := make([]agentpackage.PreviewMessage, 0, len(req.Messages))
	for _, m := range req.Messages {
		messages = append(messages, agentpackage.PreviewMessage{
			Role:    string(m.Role),
			Content: m.Content,
		})
	}
	session := currentPrincipal(c).Session
	callerKey := session.HumanTenantID + ":" + session.HumanActorID
	result, err := a.agentPackagePreview.RunForCaller(c.Request.Context(), callerKey, archiveBytes, messages)
	if err != nil {
		switch {
		case errors.Is(err, agentpackage.ErrPreviewTurnLimitReached):
			a.writeError(c, http.StatusBadRequest, "TRIAL_TURN_LIMIT_REACHED", "Sandbox preview is limited to 3 user turns; import the Agent to continue")
			return
		case errors.Is(err, agentpackage.ErrInvalidPreviewMessage):
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
			return
		case errors.Is(err, agentpackage.ErrPreviewRateLimited):
			c.Header("Retry-After", "60")
			a.writeError(c, http.StatusTooManyRequests, "PREVIEW_RATE_LIMITED", "Too many sandbox preview requests; retry shortly")
			return
		case errors.Is(err, agentpackage.ErrPreviewBusy):
			c.Header("Retry-After", "3")
			a.writeError(c, http.StatusTooManyRequests, "PREVIEW_BUSY", "Sandbox preview is busy; retry in a few seconds")
			return
		case errors.Is(err, agentpackage.ErrPreviewModelUnavailable):
			a.writeError(c, http.StatusServiceUnavailable, "PREVIEW_MODEL_UNAVAILABLE", "Local sandbox preview model is unavailable")
			return
		}
		if a.writePublicAgentPackageError(c, "preview Agent package", err) {
			return
		}
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	if result.Blocked {
		c.JSON(http.StatusUnprocessableEntity, publicBlockedResponse(
			"Preview blocked: potential secrets were detected inside the uploaded archive.",
			result.Findings,
			result.Stripped,
		))
		return
	}
	guarantees := make([]httpapi.AgentPackagePreviewChatResponseSandboxGuarantees, 0, len(result.SandboxGuarantees))
	for _, g := range result.SandboxGuarantees {
		guarantees = append(guarantees, httpapi.AgentPackagePreviewChatResponseSandboxGuarantees(g))
	}
	c.JSON(http.StatusOK, httpapi.AgentPackagePreviewChatResponse{
		ManifestSummary:   publicManifestSummary(result.Manifest),
		Reply:             result.Reply,
		TurnIndex:         result.TurnIndex,
		RemainingTurns:    result.RemainingTurns,
		MaxTurns:          result.MaxTurns,
		SandboxGuarantees: guarantees,
	})
}

func (a *App) rejectExternalNonOwnerAgentContext(c *gin.Context, auth agentauth.Authorization, action string) bool {
	resolver := a.externalAttribution
	if resolver == nil && a.externalChannels != nil {
		resolver = a.externalChannels
	}
	if resolver == nil {
		return false
	}
	attr, err := resolver.ResolveExternalAttribution(
		c.Request.Context(),
		auth.TenantID,
		auth.AgentActorID,
		auth.RoomID,
		auth.ParticipantTaskID,
	)
	if err != nil {
		if a.logger != nil {
			a.logger.Error("agent_api.external_attribution_failed", "action", action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "External channel attribution could not be verified")
		return true
	}
	if attr.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "This action is not permitted in an externally triggered non-owner session")
		return true
	}
	return false
}

func (a *App) exportAgentCliPackage(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, exportAgentPackageAction)
	if a.writeAgentAuthError(c, "authorize export Agent package", err) {
		return
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Agent package export is forbidden in an external non-Owner context")
		return
	}
	if a.rejectExternalNonOwnerAgentContext(c, auth, exportAgentPackageAction) {
		return
	}
	var req api.AgentPackageCliExportRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}

	wantsBundle := req.Bundle != nil && *req.Bundle
	wantsWorkspaceModules := (req.IncludePersonalProfile != nil && *req.IncludePersonalProfile) ||
		(req.IncludeMyRules != nil && *req.IncludeMyRules) ||
		(req.IncludeAccountSettings != nil && *req.IncludeAccountSettings)

	if wantsBundle || wantsWorkspaceModules {
		if auth.AgentType != "anotherme" {
			a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Full-machine bundle and workspace module exports require Another Me authority")
			return
		}
		sponsorActorID := strings.TrimSpace(auth.UserArtifactOwnerActorID)
		if sponsorActorID == "" || (strings.TrimSpace(auth.SponsorActorID) != "" && strings.TrimSpace(auth.SponsorActorID) != sponsorActorID) {
			a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Full-machine bundle export requires a bound Another Me owner")
			return
		}
		accountID, err := a.agentPackages.SponsorAccountForActor(c.Request.Context(), auth.TenantID, sponsorActorID)
		if a.writeCLIAgentPackageError(c, "resolve sponsor account", err) {
			return
		}
		bOpts := agentpackage.DefaultBundleExportOptions()
		if req.ActorId != nil && strings.TrimSpace(*req.ActorId) != "" {
			bOpts.AgentIDs = []string{strings.TrimSpace(*req.ActorId)}
			bOpts.IncludeAllAgents = false
		}
		if req.IncludeMemory != nil {
			bOpts.IncludeMemory = *req.IncludeMemory
		}
		if req.IncludeSkills != nil {
			bOpts.IncludeSkills = *req.IncludeSkills
		}
		if req.IncludeSchedules != nil {
			bOpts.IncludeSchedules = *req.IncludeSchedules
		}
		if req.IncludeLookAround != nil {
			bOpts.IncludeLookAround = *req.IncludeLookAround
		}
		if req.IncludeMcpServers != nil {
			bOpts.IncludeMCPServers = *req.IncludeMcpServers
		}
		if req.IncludePersonalProfile != nil {
			bOpts.IncludePersonalProfile = *req.IncludePersonalProfile
		}
		if req.IncludeMyRules != nil {
			bOpts.IncludeMyRules = *req.IncludeMyRules
		}
		if req.IncludeAccountSettings != nil {
			bOpts.IncludeAccountSettings = *req.IncludeAccountSettings
		}
		if req.RedactSecrets != nil {
			bOpts.RedactSecrets = *req.RedactSecrets
		}
		if req.Passphrase != nil {
			bOpts.Passphrase = *req.Passphrase
		}

		result, err := a.agentPackages.ExportBundleForSponsor(c.Request.Context(), accountID, auth.TenantID, bOpts)
		if a.writeCLIAgentPackageError(c, "export Agent migration bundle", err) {
			return
		}
		writeCLIExportArchive(c, result)
		return
	}

	// Lock single-Agent CLI package export strictly to the calling Agent's own
	// identity so a General Agent cannot exfiltrate another Agent or AnotherMe
	// owned by the same Sponsor.
	if req.ActorId != nil {
		requestedActorID := strings.TrimSpace(*req.ActorId)
		if requestedActorID != "" && requestedActorID != auth.AgentActorID {
			a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Agent CLI package export may only export the calling Agent itself")
			return
		}
	}
	targetActorID := auth.AgentActorID
	sponsorActorID := strings.TrimSpace(auth.SponsorActorID)
	if auth.AgentType == "anotherme" {
		sponsorActorID = strings.TrimSpace(auth.UserArtifactOwnerActorID)
		if sponsorActorID == "" || (strings.TrimSpace(auth.SponsorActorID) != "" && strings.TrimSpace(auth.SponsorActorID) != sponsorActorID) {
			a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Agent package export requires a bound Another Me owner")
			return
		}
	}
	accountID, err := a.agentPackages.SponsorAccountForActor(c.Request.Context(), auth.TenantID, sponsorActorID)
	if a.writeCLIAgentPackageError(c, "resolve sponsor account", err) {
		return
	}
	opts := agentpackage.DefaultExportOptions()
	if req.IncludeMemory != nil {
		opts.IncludeMemory = *req.IncludeMemory
	}
	if req.IncludeSkills != nil {
		opts.IncludeSkills = *req.IncludeSkills
	}
	if req.IncludeSchedules != nil {
		opts.IncludeSchedules = *req.IncludeSchedules
	}
	if req.IncludeLookAround != nil {
		opts.IncludeLookAround = *req.IncludeLookAround
	}
	if req.IncludeMcpServers != nil {
		opts.IncludeMCPServers = *req.IncludeMcpServers
	}
	if req.RedactSecrets != nil {
		opts.RedactSecrets = *req.RedactSecrets
	}
	if req.Passphrase != nil {
		opts.Passphrase = *req.Passphrase
	}

	result, err := a.agentPackages.ExportForSponsor(c.Request.Context(), accountID, auth.TenantID, targetActorID, opts)
	if a.writeCLIAgentPackageError(c, "export Agent package", err) {
		return
	}
	writeCLIExportArchive(c, result)
}

func writeCLIExportArchive(c *gin.Context, result agentpackage.ExportResult) {
	c.Header("Cache-Control", "no-store")
	if result.Blocked {
		c.JSON(http.StatusUnprocessableEntity, cliBlockedResponse(
			"Export blocked: potential secrets were detected in this Agent; pass --redact-secrets to auto-redact or remove secrets.",
			result.Findings,
			result.Stripped,
		))
		return
	}
	c.Header("Content-Disposition", `attachment; filename="`+result.Filename+`"`)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("X-Linger-Package-Sha256", result.SHA256)
	c.Header("X-Linger-Package-Encrypted", strconv.FormatBool(result.Encrypted))
	c.Header("X-Linger-Package-Redactions-Count", strconv.Itoa(len(result.Redactions)))
	contentType := "application/zip"
	if result.Encrypted {
		contentType = "application/octet-stream"
	}
	c.Data(http.StatusOK, contentType, result.Archive)
}

func (a *App) importAgentCliPackage(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	// Authorize before buffering up to 68 MiB of base64 JSON payload so
	// unauthenticated requests cannot amplify memory or CPU usage.
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, importAgentPackageAction)
	if a.writeAgentAuthError(c, "authorize import Agent package", err) {
		return
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Agent package import is forbidden in an external non-Owner context")
		return
	}
	if a.rejectExternalNonOwnerAgentContext(c, auth, importAgentPackageAction) {
		return
	}
	if auth.Principal == nil || auth.AgentType != "anotherme" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Agent CLI package import requires Another Me authority")
		return
	}
	sponsorActorID := strings.TrimSpace(auth.UserArtifactOwnerActorID)
	if sponsorActorID == "" || (strings.TrimSpace(auth.SponsorActorID) != "" && strings.TrimSpace(auth.SponsorActorID) != sponsorActorID) {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Agent CLI package import requires a bound Another Me owner")
		return
	}
	var req api.AgentPackageCliImportRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxAgentCLIImportBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, api.AgentApiErrorCodePayloadTooLarge, "Agent package payload exceeds maximum size")
			return
		}
		if a.writeAgentExecutionClaimError(c, err) {
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Agent package import request is invalid")
		return
	}
	encodedArchive := strings.TrimSpace(req.ArchiveBase64)
	if encodedArchive == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "archive_base64 must be valid base64-encoded ZIP or encrypted archive bytes")
		return
	}
	maxArchiveBytes := agentpackage.DefaultBundleLimits().MaxArchiveBytes
	// Guard decoded allocation size before base64 decoding.
	if int64(base64.StdEncoding.DecodedLen(len(encodedArchive))) > maxArchiveBytes+2 {
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, api.AgentApiErrorCodePayloadTooLarge, "Agent package archive exceeds maximum size")
		return
	}
	archiveBytes, err := base64.StdEncoding.DecodeString(encodedArchive)
	if err != nil || len(archiveBytes) == 0 {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "archive_base64 must be valid base64-encoded ZIP or encrypted archive bytes")
		return
	}
	if int64(len(archiveBytes)) > maxArchiveBytes {
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, api.AgentApiErrorCodePayloadTooLarge, "Agent package archive exceeds maximum size")
		return
	}
	accountID, err := a.agentPackages.SponsorAccountForActor(c.Request.Context(), auth.TenantID, sponsorActorID)
	if a.writeCLIAgentPackageError(c, "resolve sponsor account", err) {
		return
	}

	opts := agentpackage.DefaultImportOptions()
	opts.DryRun = req.DryRun != nil && *req.DryRun
	opts.FallbackAgentActorID = auth.AgentActorID
	if req.Passphrase != nil {
		opts.Passphrase = *req.Passphrase
	}
	if req.Name != nil {
		opts.NameOverride = strings.TrimSpace(*req.Name)
	}
	if req.ComputerId != nil {
		opts.ComputerID = strings.TrimSpace(*req.ComputerId)
	}
	if req.WorkspaceGrantId != nil {
		opts.WorkspaceGrantID = strings.TrimSpace(*req.WorkspaceGrantId)
	}
	if req.RuntimeType != nil {
		opts.RuntimeType = strings.TrimSpace(*req.RuntimeType)
	}
	if req.Model != nil {
		opts.Model = strings.TrimSpace(*req.Model)
	}
	if req.ReasoningEffort != nil {
		opts.ReasoningEffort = strings.TrimSpace(*req.ReasoningEffort)
	}
	if req.ConflictPolicy != nil {
		opts.ConflictPolicy = strings.TrimSpace(string(*req.ConflictPolicy))
	}
	if req.WorkspaceMergePolicy != nil {
		opts.WorkspaceMergePolicy = strings.TrimSpace(string(*req.WorkspaceMergePolicy))
	}
	if req.ImportMemory != nil {
		opts.ImportMemory = *req.ImportMemory
	}
	if req.ImportSkills != nil {
		opts.ImportSkills = *req.ImportSkills
	}
	if req.ImportSchedules != nil {
		opts.ImportSchedules = *req.ImportSchedules
	}
	if req.ImportLookAround != nil {
		opts.ImportLookAround = *req.ImportLookAround
	}
	if req.ImportMcpServers != nil {
		opts.ImportMCPServers = *req.ImportMcpServers
	}
	if req.ImportPersonalProfile != nil {
		opts.ImportPersonalProfile = *req.ImportPersonalProfile
	}
	if req.ImportMyRules != nil {
		opts.ImportMyRules = *req.ImportMyRules
	}
	if req.ImportAccountSettings != nil {
		opts.ImportAccountSettings = *req.ImportAccountSettings
	}

	if !opts.DryRun {
		a.captureVaultPreMutationForTenant(c.Request.Context(), accountID, auth.TenantID, vaultmirror.TriggerPreAgentImport, "", "Before importing Agent package via CLI")
	}
	outcome, err := a.agentPackages.ImportForSponsor(c.Request.Context(), accountID, auth.TenantID, archiveBytes, opts)
	if a.writeCLIAgentPackageError(c, "import Agent package", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	if outcome.Parsed.Blocked {
		c.JSON(http.StatusUnprocessableEntity, cliBlockedResponse(
			"Import blocked: potential secrets were detected inside the uploaded archive.",
			outcome.Parsed.Findings,
			outcome.Parsed.Plan.Stripped,
		))
		return
	}
	status := http.StatusCreated
	if outcome.DryRun {
		status = http.StatusOK
	} else {
		a.scheduleVaultMirrorSyncForTenant(c.Request.Context(), accountID, auth.TenantID)
	}
	c.JSON(status, cliImportResponse(outcome))
}

func parsePublicAgentPackageMultipart(
	c *gin.Context,
	limits agentpackage.Limits,
	dryRun bool,
) ([]byte, agentpackage.ImportOptions, error) {
	if err := extendUploadReadDeadline(c); err != nil {
		return nil, agentpackage.ImportOptions{}, err
	}
	maxMultipart := limits.MaxArchiveBytes + (1 << 20)
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxMultipart)
	if err := c.Request.ParseMultipartForm(maxMultipart); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return nil, agentpackage.ImportOptions{}, agentpackage.ErrArchiveTooLarge
		}
		return nil, agentpackage.ImportOptions{}, errors.New("upload must be multipart/form-data with a package file")
	}
	if c.Request.MultipartForm != nil {
		defer c.Request.MultipartForm.RemoveAll()
	}

	file, header, err := c.Request.FormFile("package")
	if err != nil {
		return nil, agentpackage.ImportOptions{}, errors.New("multipart field 'package' is required")
	}
	defer file.Close()
	if header.Size > limits.MaxArchiveBytes {
		return nil, agentpackage.ImportOptions{}, agentpackage.ErrArchiveTooLarge
	}
	content, err := io.ReadAll(io.LimitReader(file, limits.MaxArchiveBytes+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return nil, agentpackage.ImportOptions{}, agentpackage.ErrArchiveTooLarge
		}
		return nil, agentpackage.ImportOptions{}, err
	}
	if int64(len(content)) > limits.MaxArchiveBytes {
		return nil, agentpackage.ImportOptions{}, agentpackage.ErrArchiveTooLarge
	}
	if len(content) == 0 {
		return nil, agentpackage.ImportOptions{}, errors.New("uploaded package archive is empty")
	}

	opts := agentpackage.DefaultImportOptions()
	opts.DryRun = dryRun
	opts.Passphrase = c.Request.FormValue("passphrase")
	opts.NameOverride = strings.TrimSpace(c.Request.FormValue("name"))
	opts.ComputerID = strings.TrimSpace(c.Request.FormValue("computer_id"))
	opts.WorkspaceGrantID = strings.TrimSpace(c.Request.FormValue("workspace_grant_id"))
	opts.RuntimeType = strings.TrimSpace(c.Request.FormValue("runtime_type"))
	opts.Model = strings.TrimSpace(c.Request.FormValue("model"))
	opts.ReasoningEffort = strings.TrimSpace(c.Request.FormValue("reasoning_effort"))
	opts.VisibilityScope = strings.TrimSpace(c.Request.FormValue("visibility_scope"))
	if raw := strings.TrimSpace(c.Request.FormValue("conflict_policy")); raw != "" {
		opts.ConflictPolicy = raw
	}
	if raw := strings.TrimSpace(c.Request.FormValue("workspace_merge_policy")); raw != "" {
		opts.WorkspaceMergePolicy = raw
	}

	boolFields := []struct {
		field  string
		target *bool
	}{
		{"import_memory", &opts.ImportMemory},
		{"import_skills", &opts.ImportSkills},
		{"import_schedules", &opts.ImportSchedules},
		{"import_look_around", &opts.ImportLookAround},
		{"import_mcp_servers", &opts.ImportMCPServers},
		{"import_personal_profile", &opts.ImportPersonalProfile},
		{"import_my_rules", &opts.ImportMyRules},
		{"import_account_settings", &opts.ImportAccountSettings},
	}
	for _, bf := range boolFields {
		if raw := strings.TrimSpace(c.Request.FormValue(bf.field)); raw != "" {
			v, parseErr := strconv.ParseBool(raw)
			if parseErr != nil {
				return nil, agentpackage.ImportOptions{}, errors.New(bf.field + " must be true or false")
			}
			*bf.target = v
		}
	}

	if rawOverrides := strings.TrimSpace(c.Request.FormValue("agent_overrides_json")); rawOverrides != "" {
		if len(rawOverrides) > maxAgentOverridesBytes {
			return nil, agentpackage.ImportOptions{}, errors.New("agent_overrides_json exceeds 64 KiB limit")
		}
		var overrides []agentpackage.ImportAgentOverride
		if unmarshalErr := json.Unmarshal([]byte(rawOverrides), &overrides); unmarshalErr != nil {
			return nil, agentpackage.ImportOptions{}, errors.New("agent_overrides_json must be a valid JSON array")
		}
		if len(overrides) > maxAgentOverridesItems {
			return nil, agentpackage.ImportOptions{}, errors.New("agent_overrides_json exceeds maximum of 64 items")
		}
		opts.AgentOverrides = overrides
	}

	return content, opts, nil
}

func (a *App) writePublicAgentPackageError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, agentpackage.ErrNotFound), errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "AGENT_NOT_FOUND", "Agent or Tenant was not found")
	case errors.Is(err, agentpackage.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "AGENT_SPONSOR_REQUIRED", "only the Agent Sponsor can export this Agent package")
	case errors.Is(err, agentpackage.ErrArchiveTooLarge):
		a.writeError(c, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", err.Error())
	case errors.Is(err, agentpackage.ErrPassphraseRequired):
		a.writeError(c, http.StatusUnprocessableEntity, "PASSPHRASE_REQUIRED", "this backup package is encrypted; provide the backup passphrase to continue")
	case errors.Is(err, agentpackage.ErrInvalidPassphrase):
		a.writeError(c, http.StatusUnprocessableEntity, "INVALID_PASSPHRASE", "the provided backup passphrase is incorrect or the encrypted archive is corrupted")
	case errors.Is(err, agentpackage.ErrWeakPassphrase):
		a.writeError(c, http.StatusBadRequest, "WEAK_PASSPHRASE", err.Error())
	case errors.Is(err, agentpackage.ErrEncryptedPackageNotAllowed):
		a.writeError(c, http.StatusBadRequest, "ENCRYPTED_PACKAGE_NOT_ALLOWED", "encrypted backup packages cannot be used in sandbox preview chat")
	case errors.Is(err, agentpackage.ErrBundlePreviewNotSupported):
		a.writeError(c, http.StatusBadRequest, "BUNDLE_PREVIEW_NOT_SUPPORTED", "multi-Agent migration bundles cannot be previewed in sandbox chat")
	case errors.Is(err, agentpackage.ErrUnsupportedSchemaVersion):
		a.writeError(c, http.StatusBadRequest, "UNSUPPORTED_SCHEMA_VERSION", err.Error())
	case errors.Is(err, agentpackage.ErrUnsafeArchivePath):
		a.writeError(c, http.StatusBadRequest, "UNSAFE_ARCHIVE_PATH", err.Error())
	case errors.Is(err, agentpackage.ErrSecretBearingField):
		a.writeError(c, http.StatusBadRequest, "SECRET_BEARING_FIELD", err.Error())
	case errors.Is(err, agentpackage.ErrRuntimeRequired):
		a.writeError(c, http.StatusBadRequest, "RUNTIME_REQUIRED", err.Error())
	case errors.Is(err, agentpackage.ErrInvalidArchive):
		a.writeError(c, http.StatusBadRequest, "INVALID_PACKAGE", err.Error())
	case errors.Is(err, agentregistry.ErrAgentLimitReached):
		a.writeError(c, http.StatusConflict, "AGENT_LIMIT_REACHED", "you already have 50 Agents; delete one before importing another")
	case errors.Is(err, agentregistry.ErrAgentPlacementTargetUnavailable):
		a.writeError(c, http.StatusConflict, "AGENT_PLACEMENT_TARGET_UNAVAILABLE", agentregistry.AgentPlacementTargetUnavailableMessage)
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) writeCLIAgentPackageError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, agentpackage.ErrNotFound), errors.Is(err, pgx.ErrNoRows):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Agent was not found")
	case errors.Is(err, agentpackage.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Only an active Agent of your Sponsor can be exported")
	case errors.Is(err, agentpackage.ErrArchiveTooLarge):
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, api.AgentApiErrorCodePayloadTooLarge, err.Error())
	case errors.Is(err, agentpackage.ErrPassphraseRequired):
		a.writeAgentAPIError(c, http.StatusUnprocessableEntity, api.AgentApiErrorCodePassphraseRequired, "This backup package is encrypted; pass --passphrase-file to decrypt it")
	case errors.Is(err, agentpackage.ErrInvalidPassphrase):
		a.writeAgentAPIError(c, http.StatusUnprocessableEntity, api.AgentApiErrorCodeInvalidPassphrase, "The provided backup passphrase is incorrect or the encrypted archive is corrupted")
	case errors.Is(err, agentpackage.ErrWeakPassphrase),
		errors.Is(err, agentpackage.ErrEncryptedPackageNotAllowed),
		errors.Is(err, agentpackage.ErrBundlePreviewNotSupported),
		errors.Is(err, agentpackage.ErrUnsupportedSchemaVersion),
		errors.Is(err, agentpackage.ErrUnsafeArchivePath),
		errors.Is(err, agentpackage.ErrSecretBearingField),
		errors.Is(err, agentpackage.ErrRuntimeRequired),
		errors.Is(err, agentpackage.ErrInvalidArchive):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, err.Error())
	case errors.Is(err, agentregistry.ErrAgentLimitReached):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeAgentLimitReached, "Your Sponsor already has 50 Agents; delete one before importing another")
	case errors.Is(err, agentregistry.ErrAgentPlacementTargetUnavailable):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeOperationForbidden, agentregistry.AgentPlacementTargetUnavailableMessage)
	default:
		a.logger.Error("agent_package.agent_cli_failed", "action", action, "request_id", c.GetString("request_id"), "error", err)
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Agent package operation failed")
	}
	return true
}

func publicBlockedResponse(
	message string,
	findings []agentpackage.SecretFinding,
	stripped []agentpackage.StrippedItem,
) httpapi.AgentPackageBlockedResponse {
	outFindings := make([]httpapi.AgentPackageSecretFinding, 0, len(findings))
	for _, f := range findings {
		item := httpapi.AgentPackageSecretFinding{
			File:           f.File,
			Line:           f.Line,
			Column:         f.Column,
			Rule:           f.Rule,
			Severity:       httpapi.AgentPackageSecretFindingSeverity(f.Severity),
			MaskedLocation: f.MaskedLocation,
		}
		if f.RedactedSnippet != "" {
			snippet := f.RedactedSnippet
			item.RedactedSnippet = &snippet
		}
		outFindings = append(outFindings, item)
	}
	outStripped := make([]httpapi.AgentPackageStrippedItem, 0, len(stripped))
	for _, s := range stripped {
		outStripped = append(outStripped, httpapi.AgentPackageStrippedItem{
			Kind:   s.Kind,
			Name:   s.Name,
			Reason: s.Reason,
		})
	}
	return httpapi.AgentPackageBlockedResponse{
		Blocked:  true,
		Code:     "SECRET_SCAN_BLOCKED",
		Message:  message,
		Findings: outFindings,
		Stripped: outStripped,
	}
}

func cliBlockedResponse(
	message string,
	findings []agentpackage.SecretFinding,
	stripped []agentpackage.StrippedItem,
) api.AgentPackageBlockedResponse {
	outFindings := make([]api.AgentPackageSecretFinding, 0, len(findings))
	for _, f := range findings {
		item := api.AgentPackageSecretFinding{
			File:           f.File,
			Line:           f.Line,
			Column:         f.Column,
			Rule:           f.Rule,
			Severity:       api.AgentPackageSecretFindingSeverity(f.Severity),
			MaskedLocation: f.MaskedLocation,
		}
		if f.RedactedSnippet != "" {
			snippet := f.RedactedSnippet
			item.RedactedSnippet = &snippet
		}
		outFindings = append(outFindings, item)
	}
	outStripped := make([]api.AgentPackageStrippedItem, 0, len(stripped))
	for _, s := range stripped {
		outStripped = append(outStripped, api.AgentPackageStrippedItem{
			Kind:   s.Kind,
			Name:   s.Name,
			Reason: s.Reason,
		})
	}
	return api.AgentPackageBlockedResponse{
		Blocked:  true,
		Code:     "SECRET_SCAN_BLOCKED",
		Message:  message,
		Findings: outFindings,
		Stripped: outStripped,
	}
}

func publicManifestSummary(m agentpackage.Manifest) httpapi.AgentPackageManifestSummary {
	summary := httpapi.AgentPackageManifestSummary{
		SchemaVersion:   m.SchemaVersion,
		PackageKind:     m.PackageKind,
		Name:            m.Agent.Name,
		Description:     m.Agent.Description,
		HasMemory:       m.Includes.Memory,
		MemoryFiles:     nonNilSlice(m.Includes.MemoryFiles),
		Skills:          nonNilSlice(m.Includes.Skills),
		SchedulesCount:  m.Includes.SchedulesCount,
		McpServersCount: m.Includes.MCPServersCount,
	}
	if m.Agent.AgentType != "" {
		at := httpapi.AgentPackageAgentType(m.Agent.AgentType)
		summary.AgentType = &at
	}
	if m.Agent.VisibilityScope != "" {
		vs := httpapi.AgentPackageVisibilityScope(m.Agent.VisibilityScope)
		summary.VisibilityScope = &vs
	}
	if m.Agent.InheritSharedMCPs {
		v := true
		summary.InheritSharedMcps = &v
	}
	if m.Agent.Tagline != "" {
		tl := m.Agent.Tagline
		summary.Tagline = &tl
	}
	if len(m.Agent.DemoPrompts) > 0 {
		prompts := append([]string(nil), m.Agent.DemoPrompts...)
		summary.DemoPrompts = &prompts
	}
	if m.Agent.AvatarKey != "" {
		ak := m.Agent.AvatarKey
		summary.AvatarKey = &ak
	}
	if m.Agent.AvatarFile != "" {
		v := true
		summary.HasAvatarImage = &v
	}
	if m.Includes.HasMemorySummary {
		v := true
		summary.HasMemorySummary = &v
	}
	if len(m.Includes.JournalMonths) > 0 {
		jm := append([]string(nil), m.Includes.JournalMonths...)
		summary.JournalMonths = &jm
	}
	if m.Includes.HasLookAround {
		v := true
		summary.HasLookAround = &v
	}
	if m.Agent.SuggestedRuntime != nil {
		summary.SuggestedRuntime = publicSuggestedRuntime(m.Agent.SuggestedRuntime)
	}
	return summary
}

func publicSuggestedRuntime(sr *agentpackage.ManifestSuggestedRuntime) *httpapi.AgentPackageSuggestedRuntime {
	if sr == nil {
		return nil
	}
	out := &httpapi.AgentPackageSuggestedRuntime{}
	if sr.RuntimeType != "" {
		v := sr.RuntimeType
		out.RuntimeType = &v
	}
	if sr.Model != "" {
		v := sr.Model
		out.Model = &v
	}
	if sr.ReasoningEffort != "" {
		v := sr.ReasoningEffort
		out.ReasoningEffort = &v
	}
	return out
}

func publicPlan(plan agentpackage.ImportPlan) httpapi.AgentPackageImportPlan {
	comes := make([]httpapi.AgentPackagePlanItem, 0, len(plan.Comes))
	for _, item := range plan.Comes {
		comes = append(comes, httpapi.AgentPackagePlanItem{
			Kind:   httpapi.AgentPackagePlanItemKind(item.Kind),
			Name:   item.Name,
			Detail: item.Detail,
		})
	}
	stripped := make([]httpapi.AgentPackageStrippedItem, 0, len(plan.Stripped))
	for _, item := range plan.Stripped {
		stripped = append(stripped, httpapi.AgentPackageStrippedItem{
			Kind:   item.Kind,
			Name:   item.Name,
			Reason: item.Reason,
		})
	}
	return httpapi.AgentPackageImportPlan{
		Comes:              comes,
		Stripped:           stripped,
		Warnings:           nonNilSlice(plan.Warnings),
		RequiredConnectors: nonNilSlice(plan.RequiredConnectors),
	}
}

func publicImportedAgent(imp *agentpackage.ImportedAgentSummary) *httpapi.AgentPackageImportedAgent {
	if imp == nil {
		return nil
	}
	out := &httpapi.AgentPackageImportedAgent{
		ActorId:            imp.ActorID,
		Name:               imp.Name,
		Description:        imp.Description,
		MemoryImported:     imp.MemoryImported,
		SkillsImported:     imp.SkillsImported,
		SchedulesImported:  imp.SchedulesImported,
		McpServersImported: imp.MCPServersImported,
	}
	if imp.AgentType != "" {
		at := httpapi.AgentPackageAgentType(imp.AgentType)
		out.AgentType = &at
	}
	if imp.Action != "" {
		act := httpapi.AgentPackageImportAction(imp.Action)
		out.Action = &act
	}
	if imp.AvatarKey != "" {
		ak := imp.AvatarKey
		out.AvatarKey = &ak
	}
	if imp.HasAvatarImage {
		v := true
		out.HasAvatarImage = &v
	}
	if imp.DirectRoomID != "" {
		rid := imp.DirectRoomID
		out.DirectRoomId = &rid
	}
	if imp.SkillsReused > 0 {
		v := imp.SkillsReused
		out.SkillsReused = &v
	}
	if imp.LookAroundImported {
		v := true
		out.LookAroundImported = &v
	}
	return out
}

func publicRuntimeResolution(r agentpackage.RuntimeResolution) httpapi.AgentPackageRuntimeResolution {
	out := httpapi.AgentPackageRuntimeResolution{
		Status:    httpapi.AgentPackageRuntimeResolutionStatus(r.Status),
		MatchKind: httpapi.AgentPackageRuntimeResolutionMatchKind(r.MatchKind),
		Suggested: publicSuggestedRuntime(r.Suggested),
	}
	if r.ComputerID != "" {
		v := r.ComputerID
		out.ComputerId = &v
	}
	if r.ComputerDisplayName != "" {
		v := r.ComputerDisplayName
		out.ComputerDisplayName = &v
	}
	if r.WorkspaceGrantID != "" {
		v := r.WorkspaceGrantID
		out.WorkspaceGrantId = &v
	}
	if r.WorkspaceGrantLabel != "" {
		v := r.WorkspaceGrantLabel
		out.WorkspaceGrantLabel = &v
	}
	if r.RuntimeType != "" {
		v := r.RuntimeType
		out.RuntimeType = &v
	}
	if r.Model != "" {
		v := r.Model
		out.Model = &v
	}
	if r.ReasoningEffort != "" {
		v := r.ReasoningEffort
		out.ReasoningEffort = &v
	}
	if r.Reason != "" {
		v := r.Reason
		out.Reason = &v
	}
	return out
}

func publicImportResponse(outcome agentpackage.ImportOutcome) httpapi.AgentPackageImportResponse {
	encrypted := outcome.Encrypted
	packageKind := outcome.PackageKind
	if packageKind == "" {
		packageKind = outcome.Parsed.Manifest.PackageKind
	}
	schemaVersion := outcome.SchemaVersion
	if schemaVersion == "" {
		schemaVersion = outcome.Parsed.Manifest.SchemaVersion
	}

	resp := httpapi.AgentPackageImportResponse{
		DryRun:        outcome.DryRun,
		Blocked:       outcome.Parsed.Blocked,
		Encrypted:     &encrypted,
		PackageKind:   &packageKind,
		SchemaVersion: &schemaVersion,
		Manifest:      publicManifestSummary(outcome.Parsed.Manifest),
		Plan:          publicPlan(outcome.Parsed.Plan),
		Findings:      []httpapi.AgentPackageSecretFinding{},
		ImportedAgent: publicImportedAgent(outcome.ImportedAgent),
	}

	if len(outcome.Agents) > 0 {
		items := make([]httpapi.AgentPackageImportAgentItem, 0, len(outcome.Agents))
		for _, ag := range outcome.Agents {
			item := httpapi.AgentPackageImportAgentItem{
				Slug:                    ag.Slug,
				AgentType:               httpapi.AgentPackageAgentType(ag.AgentType),
				ConflictDetected:        ag.ConflictDetected,
				EffectiveConflictPolicy: httpapi.AgentPackageConflictPolicy(ag.EffectiveConflictPolicy),
				RuntimeResolution:       publicRuntimeResolution(ag.RuntimeResolution),
				Manifest:                publicManifestSummary(ag.Parsed.Manifest),
				Plan:                    publicPlan(ag.Parsed.Plan),
				ImportedAgent:           publicImportedAgent(ag.ImportedAgent),
			}
			if ag.ExistingActorID != "" {
				v := ag.ExistingActorID
				item.ExistingActorId = &v
			}
			if ag.ExistingAgentName != "" {
				v := ag.ExistingAgentName
				item.ExistingAgentName = &v
			}
			items = append(items, item)
		}
		resp.Agents = &items
	}

	if len(outcome.AvailableComputers) > 0 {
		comps := make([]httpapi.AgentPackageTargetComputer, 0, len(outcome.AvailableComputers))
		for _, comp := range outcome.AvailableComputers {
			grants := make([]httpapi.AgentPackageTargetWorkspaceGrant, 0, len(comp.WorkspaceGrants))
			for _, g := range comp.WorkspaceGrants {
				grants = append(grants, httpapi.AgentPackageTargetWorkspaceGrant{
					GrantId: g.GrantID,
					Label:   g.Label,
					Mode:    g.Mode,
				})
			}
			runtimes := make([]httpapi.AgentPackageTargetRuntime, 0, len(comp.Runtimes))
			for _, rt := range comp.Runtimes {
				r := httpapi.AgentPackageTargetRuntime{
					Type:   rt.Type,
					Status: rt.Status,
					Models: nonNilSlice(rt.Models),
				}
				if rt.DefaultModel != "" {
					dm := rt.DefaultModel
					r.DefaultModel = &dm
				}
				runtimes = append(runtimes, r)
			}
			comps = append(comps, httpapi.AgentPackageTargetComputer{
				ComputerId:      comp.ComputerID,
				DisplayName:     comp.DisplayName,
				Status:          comp.Status,
				WorkspaceGrants: grants,
				Runtimes:        runtimes,
			})
		}
		resp.AvailableComputers = &comps
	}

	if outcome.WorkspacePreview != nil {
		wp := outcome.WorkspacePreview
		hasMyRules := wp.MyRulesCount > 0 || wp.MyCluesCount > 0
		for _, mod := range wp.IncludedModules {
			if mod == "my_rules" {
				hasMyRules = true
				break
			}
		}
		resp.WorkspacePreview = &httpapi.AgentPackageWorkspacePreview{
			HasPersonalProfile:     wp.HasPersonalProfile,
			HasUserMemory:          wp.HasUserMemory,
			HasMyRules:             hasMyRules,
			MyRulesCount:           wp.MyRulesCount,
			HasAccountProfile:      wp.HasAccountProfile,
			HasVoiceSettings:       wp.HasVoiceSettings,
			SystemModelRoutesCount: wp.SystemModelRouteCount,
			HasPrivacyRouter:       wp.HasPrivacyRouter,
			HasClientPreferences:   wp.HasClientPreferences,
			SharedMcpsCount:        wp.SharedMCPsCount,
		}
	}

	if outcome.WorkspaceImport != nil {
		wi := outcome.WorkspaceImport
		out := &httpapi.AgentPackageWorkspaceImportResult{
			SharedMcpsImported: wi.SharedMCPsImported,
		}
		if wi.PersonalProfileAction != "" {
			v := wi.PersonalProfileAction
			out.PersonalProfileAction = &v
		}
		if wi.UserMemoryAction != "" {
			v := wi.UserMemoryAction
			out.UserMemoryAction = &v
		}
		if wi.MyRulesAction != "" {
			v := wi.MyRulesAction
			out.MyRulesAction = &v
		}
		if wi.AccountProfileAction != "" {
			v := wi.AccountProfileAction
			out.AccountProfileAction = &v
		}
		if wi.VoiceSettingsAction != "" {
			v := wi.VoiceSettingsAction
			out.VoiceSettingsAction = &v
		}
		if wi.SystemModelRoutesApplied > 0 {
			v := "applied"
			out.SystemModelRoutesAction = &v
		}
		if wi.PrivacyRouterAction != "" {
			v := wi.PrivacyRouterAction
			out.PrivacyRouterAction = &v
		}
		if len(wi.ClientPreferences) > 0 {
			cp := wi.ClientPreferences
			out.ClientPreferences = &cp
		}
		if len(wi.Warnings) > 0 {
			w := append([]string(nil), wi.Warnings...)
			out.Warnings = &w
		}
		resp.WorkspaceImport = out
	}

	if len(outcome.PostImportChecklist) > 0 {
		checklist := make([]httpapi.AgentPackageChecklistItem, 0, len(outcome.PostImportChecklist))
		for _, item := range outcome.PostImportChecklist {
			cItem := httpapi.AgentPackageChecklistItem{
				Category: httpapi.AgentPackageChecklistCategory(item.Category),
				Severity: httpapi.AgentPackageChecklistSeverity(item.Severity),
				Title:    item.Title,
				Detail:   item.Detail,
			}
			if item.AgentSlug != "" {
				v := item.AgentSlug
				cItem.AgentSlug = &v
			}
			if item.AgentActorID != "" {
				v := item.AgentActorID
				cItem.AgentActorId = &v
			}
			if item.AgentName != "" {
				v := item.AgentName
				cItem.AgentName = &v
			}
			if item.TargetName != "" {
				v := item.TargetName
				cItem.TargetName = &v
			}
			if len(item.Metadata) > 0 {
				m := item.Metadata
				cItem.Metadata = &m
			}
			checklist = append(checklist, cItem)
		}
		resp.PostImportChecklist = &checklist
	}

	if len(outcome.Redactions) > 0 {
		reds := make([]httpapi.AgentPackageRedactionItem, 0, len(outcome.Redactions))
		for _, r := range outcome.Redactions {
			reds = append(reds, httpapi.AgentPackageRedactionItem{
				File:  r.File,
				Line:  r.Line,
				Rule:  r.Rule,
				Count: r.Count,
			})
		}
		resp.Redactions = &reds
	}

	return resp
}

func cliImportResponse(outcome agentpackage.ImportOutcome) api.AgentPackageImportResponse {
	pub := publicImportResponse(outcome)
	raw, _ := json.Marshal(pub)
	var out api.AgentPackageImportResponse
	_ = json.Unmarshal(raw, &out)
	if out.Findings == nil {
		out.Findings = []api.AgentPackageSecretFinding{}
	}
	if out.Manifest.MemoryFiles == nil {
		out.Manifest.MemoryFiles = []string{}
	}
	if out.Manifest.Skills == nil {
		out.Manifest.Skills = []string{}
	}
	if out.Plan.Comes == nil {
		out.Plan.Comes = []api.AgentPackagePlanItem{}
	}
	if out.Plan.Stripped == nil {
		out.Plan.Stripped = []api.AgentPackageStrippedItem{}
	}
	if out.Plan.Warnings == nil {
		out.Plan.Warnings = []string{}
	}
	if out.Plan.RequiredConnectors == nil {
		out.Plan.RequiredConnectors = []string{}
	}
	return out
}

func nonNilSlice(items []string) []string {
	if len(items) == 0 {
		return []string{}
	}
	out := make([]string, len(items))
	copy(out, items)
	return out
}
