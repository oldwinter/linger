package app

import (
	"context"
	"encoding/base64"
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
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type agentPackageService interface {
	ExportForSponsor(ctx context.Context, accountID, tenantID, agentActorID string, opts agentpackage.ExportOptions) (agentpackage.ExportResult, error)
	ImportForSponsor(ctx context.Context, accountID, tenantID string, archiveBytes []byte, opts agentpackage.ImportOptions) (agentpackage.ImportOutcome, error)
	SponsorAccountForActor(ctx context.Context, tenantID, actorID string) (string, error)
}

type agentPackagePreviewService interface {
	RunForCaller(ctx context.Context, callerKey string, archiveBytes []byte, messages []agentpackage.PreviewMessage) (agentpackage.PreviewChatResult, error)
}

const (
	exportAgentPackageAction = "export_agent_package"
	importAgentPackageAction = "import_agent_package"
	maxAgentCLIImportBytes   = 24 << 20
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
		if req.IncludeMcpServers != nil {
			opts.IncludeMCPServers = *req.IncludeMcpServers
		}
		if req.Tagline != nil {
			opts.Tagline = *req.Tagline
		}
		if req.DemoPrompts != nil {
			opts.DemoPrompts = append([]string(nil), (*req.DemoPrompts)...)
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
	c.Header("Cache-Control", "no-store")
	if result.Blocked {
		c.JSON(http.StatusUnprocessableEntity, publicBlockedResponse(
			"Export blocked: potential secrets were detected in this Agent; no archive was produced.",
			result.Findings,
			result.Stripped,
		))
		return
	}
	c.Header("Content-Disposition", `attachment; filename="`+result.Filename+`"`)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("X-Linger-Package-Sha256", result.SHA256)
	c.Data(http.StatusOK, "application/zip", result.Archive)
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

	limits := agentpackage.DefaultLimits()
	archiveBytes, opts, err := parsePublicAgentPackageMultipart(c, limits, dryRun)
	if err != nil {
		if errors.Is(err, agentpackage.ErrArchiveTooLarge) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", "Agent package archive exceeds the maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_PACKAGE_UPLOAD", err.Error())
		return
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
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxAgentCLIImportBytes)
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
	// Lock CLI package export strictly to the calling Agent's own identity so a
	// General Agent cannot exfiltrate another Agent or AnotherMe owned by the
	// same Sponsor.
	if req.ActorId != nil {
		requestedActorID := strings.TrimSpace(*req.ActorId)
		if requestedActorID != "" && requestedActorID != auth.AgentActorID {
			a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Agent CLI package export may only export the calling Agent itself")
			return
		}
	}
	targetActorID := auth.AgentActorID
	accountID, err := a.agentPackages.SponsorAccountForActor(c.Request.Context(), auth.TenantID, auth.SponsorActorID)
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
	if req.IncludeMcpServers != nil {
		opts.IncludeMCPServers = *req.IncludeMcpServers
	}

	result, err := a.agentPackages.ExportForSponsor(c.Request.Context(), accountID, auth.TenantID, targetActorID, opts)
	if a.writeCLIAgentPackageError(c, "export Agent package", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	if result.Blocked {
		c.JSON(http.StatusUnprocessableEntity, cliBlockedResponse(
			"Export blocked: potential secrets were detected in this Agent; no archive was produced.",
			result.Findings,
			result.Stripped,
		))
		return
	}
	c.Header("Content-Disposition", `attachment; filename="`+result.Filename+`"`)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("X-Linger-Package-Sha256", result.SHA256)
	c.Data(http.StatusOK, "application/zip", result.Archive)
}

func (a *App) importAgentCliPackage(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	// Authorize before buffering up to 24 MiB of base64 JSON payload so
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
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "archive_base64 must be valid base64-encoded ZIP bytes")
		return
	}
	maxArchiveBytes := agentpackage.DefaultLimits().MaxArchiveBytes
	// Guard decoded allocation size before base64 decoding.
	if int64(base64.StdEncoding.DecodedLen(len(encodedArchive))) > maxArchiveBytes+2 {
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, api.AgentApiErrorCodePayloadTooLarge, "Agent package archive exceeds maximum size")
		return
	}
	archiveBytes, err := base64.StdEncoding.DecodeString(encodedArchive)
	if err != nil || len(archiveBytes) == 0 {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "archive_base64 must be valid base64-encoded ZIP bytes")
		return
	}
	if int64(len(archiveBytes)) > maxArchiveBytes {
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, api.AgentApiErrorCodePayloadTooLarge, "Agent package archive exceeds maximum size")
		return
	}
	accountID, err := a.agentPackages.SponsorAccountForActor(c.Request.Context(), auth.TenantID, auth.SponsorActorID)
	if a.writeCLIAgentPackageError(c, "resolve sponsor account", err) {
		return
	}

	opts := agentpackage.ImportOptions{
		DryRun:               req.DryRun != nil && *req.DryRun,
		ImportMemory:         req.ImportMemory == nil || *req.ImportMemory,
		ImportMCPServers:     req.ImportMcpServers == nil || *req.ImportMcpServers,
		FallbackAgentActorID: auth.AgentActorID,
	}
	if req.Name != nil {
		opts.NameOverride = strings.TrimSpace(*req.Name)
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

	opts := agentpackage.ImportOptions{
		DryRun:           dryRun,
		NameOverride:     strings.TrimSpace(c.Request.FormValue("name")),
		ComputerID:       strings.TrimSpace(c.Request.FormValue("computer_id")),
		WorkspaceGrantID: strings.TrimSpace(c.Request.FormValue("workspace_grant_id")),
		RuntimeType:      strings.TrimSpace(c.Request.FormValue("runtime_type")),
		Model:            strings.TrimSpace(c.Request.FormValue("model")),
		ReasoningEffort:  strings.TrimSpace(c.Request.FormValue("reasoning_effort")),
		VisibilityScope:  strings.TrimSpace(c.Request.FormValue("visibility_scope")),
		ImportMemory:     true,
		ImportMCPServers: true,
	}
	if raw := strings.TrimSpace(c.Request.FormValue("import_memory")); raw != "" {
		v, err := strconv.ParseBool(raw)
		if err != nil {
			return nil, agentpackage.ImportOptions{}, errors.New("import_memory must be true or false")
		}
		opts.ImportMemory = v
	}
	if raw := strings.TrimSpace(c.Request.FormValue("import_mcp_servers")); raw != "" {
		v, err := strconv.ParseBool(raw)
		if err != nil {
			return nil, agentpackage.ImportOptions{}, errors.New("import_mcp_servers must be true or false")
		}
		opts.ImportMCPServers = v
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
	case errors.Is(err, agentpackage.ErrUnsupportedSchemaVersion),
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
		outFindings = append(outFindings, httpapi.AgentPackageSecretFinding{
			File:           f.File,
			Line:           f.Line,
			Column:         f.Column,
			Rule:           f.Rule,
			Severity:       httpapi.AgentPackageSecretFindingSeverity(f.Severity),
			MaskedLocation: f.MaskedLocation,
		})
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
		outFindings = append(outFindings, api.AgentPackageSecretFinding{
			File:           f.File,
			Line:           f.Line,
			Column:         f.Column,
			Rule:           f.Rule,
			Severity:       api.AgentPackageSecretFindingSeverity(f.Severity),
			MaskedLocation: f.MaskedLocation,
		})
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
	return summary
}

func publicImportResponse(outcome agentpackage.ImportOutcome) httpapi.AgentPackageImportResponse {
	summary := publicManifestSummary(outcome.Parsed.Manifest)
	comes := make([]httpapi.AgentPackagePlanItem, 0, len(outcome.Parsed.Plan.Comes))
	for _, item := range outcome.Parsed.Plan.Comes {
		comes = append(comes, httpapi.AgentPackagePlanItem{
			Kind:   httpapi.AgentPackagePlanItemKind(item.Kind),
			Name:   item.Name,
			Detail: item.Detail,
		})
	}
	stripped := make([]httpapi.AgentPackageStrippedItem, 0, len(outcome.Parsed.Plan.Stripped))
	for _, item := range outcome.Parsed.Plan.Stripped {
		stripped = append(stripped, httpapi.AgentPackageStrippedItem{
			Kind:   item.Kind,
			Name:   item.Name,
			Reason: item.Reason,
		})
	}
	resp := httpapi.AgentPackageImportResponse{
		DryRun:   outcome.DryRun,
		Blocked:  outcome.Parsed.Blocked,
		Manifest: summary,
		Plan: httpapi.AgentPackageImportPlan{
			Comes:              comes,
			Stripped:           stripped,
			Warnings:           nonNilSlice(outcome.Parsed.Plan.Warnings),
			RequiredConnectors: nonNilSlice(outcome.Parsed.Plan.RequiredConnectors),
		},
		Findings: []httpapi.AgentPackageSecretFinding{},
	}
	if outcome.ImportedAgent != nil {
		imp := outcome.ImportedAgent
		agentSummary := &httpapi.AgentPackageImportedAgent{
			ActorId:            imp.ActorID,
			Name:               imp.Name,
			Description:        imp.Description,
			MemoryImported:     imp.MemoryImported,
			SkillsImported:     imp.SkillsImported,
			SchedulesImported:  imp.SchedulesImported,
			McpServersImported: imp.MCPServersImported,
		}
		if imp.AvatarKey != "" {
			ak := imp.AvatarKey
			agentSummary.AvatarKey = &ak
		}
		if imp.DirectRoomID != "" {
			rid := imp.DirectRoomID
			agentSummary.DirectRoomId = &rid
		}
		resp.ImportedAgent = agentSummary
	}
	return resp
}

func cliImportResponse(outcome agentpackage.ImportOutcome) api.AgentPackageImportResponse {
	m := outcome.Parsed.Manifest
	summary := api.AgentPackageManifestSummary{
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
	comes := make([]api.AgentPackagePlanItem, 0, len(outcome.Parsed.Plan.Comes))
	for _, item := range outcome.Parsed.Plan.Comes {
		comes = append(comes, api.AgentPackagePlanItem{
			Kind:   api.AgentPackagePlanItemKind(item.Kind),
			Name:   item.Name,
			Detail: item.Detail,
		})
	}
	stripped := make([]api.AgentPackageStrippedItem, 0, len(outcome.Parsed.Plan.Stripped))
	for _, item := range outcome.Parsed.Plan.Stripped {
		stripped = append(stripped, api.AgentPackageStrippedItem{
			Kind:   item.Kind,
			Name:   item.Name,
			Reason: item.Reason,
		})
	}
	resp := api.AgentPackageImportResponse{
		DryRun:   outcome.DryRun,
		Blocked:  outcome.Parsed.Blocked,
		Manifest: summary,
		Plan: api.AgentPackageImportPlan{
			Comes:              comes,
			Stripped:           stripped,
			Warnings:           nonNilSlice(outcome.Parsed.Plan.Warnings),
			RequiredConnectors: nonNilSlice(outcome.Parsed.Plan.RequiredConnectors),
		},
		Findings: []api.AgentPackageSecretFinding{},
	}
	if outcome.ImportedAgent != nil {
		imp := outcome.ImportedAgent
		agentSummary := &api.AgentPackageImportedAgent{
			ActorId:            imp.ActorID,
			Name:               imp.Name,
			Description:        imp.Description,
			MemoryImported:     imp.MemoryImported,
			SkillsImported:     imp.SkillsImported,
			SchedulesImported:  imp.SchedulesImported,
			McpServersImported: imp.MCPServersImported,
		}
		if imp.AvatarKey != "" {
			ak := imp.AvatarKey
			agentSummary.AvatarKey = &ak
		}
		if imp.DirectRoomID != "" {
			rid := imp.DirectRoomID
			agentSummary.DirectRoomId = &rid
		}
		resp.ImportedAgent = agentSummary
	}
	return resp
}

func nonNilSlice(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}
