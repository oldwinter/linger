package app

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	cliActionCodeGalleryClear     = "gallery.clear"
	agentGalleryMaxCursorBytes    = 1024
	agentGalleryMaxRationaleRunes = 240
)

var (
	agentGalleryHideAllowedFields = map[string]struct{}{
		"document_version_id":    {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentGalleryRestoreAllowedFields = map[string]struct{}{
		"document_version_id":    {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentGalleryRestoreAllAllowedFields = map[string]struct{}{
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentGalleryClearAllowedFields = map[string]struct{}{
		"origin":                 {},
		"room_id":                {},
		"rationale":              {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
)

type agentLibraryGalleryService interface {
	ListGallery(ctx context.Context, input document.ListGalleryInput) (document.GalleryPage, error)
	InspectGalleryItem(ctx context.Context, accountID, tenantID, documentVersionID string) (document.GalleryItemState, error)
	HideAgentGalleryItem(ctx context.Context, input document.HideAgentGalleryItemInput) (document.HideAgentGalleryItemResult, error)
	RestoreAgentGalleryItem(ctx context.Context, input document.RestoreAgentGalleryItemInput) (document.RestoreGalleryItemResult, error)
	PlanRestoreAllGallery(ctx context.Context, accountID, tenantID string) (document.GalleryRestoreAllPlan, error)
	RestoreAllAgentGallery(ctx context.Context, input document.RestoreAllAgentGalleryInput) (document.RestoreAllGalleryResult, error)
	PlanClearGallery(ctx context.Context, input document.ClearGalleryInput) (document.GalleryClearPlan, error)
	ClearAgentGallery(ctx context.Context, input document.ClearAgentGalleryInput) (document.ClearGalleryResult, error)
}

var _ agentLibraryGalleryService = (*document.Service)(nil)

type galleryClearConfirmParams struct {
	TenantID string `json:"tenant_id"`
	Origin   string `json:"origin"`
	RoomID   string `json:"room_id,omitempty"`
}

func (a *App) libraryGalleryService() agentLibraryGalleryService {
	if a.agentLibraryGallery != nil {
		return a.agentLibraryGallery
	}
	if a.documents != nil {
		return a.documents
	}
	return nil
}

func (a *App) requireLibraryGalleryService(c *gin.Context) (agentLibraryGalleryService, bool) {
	svc := a.libraryGalleryService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Library Gallery service is unavailable")
		return nil, false
	}
	return svc, true
}

// registerLibraryGalleryCliActionHandlers binds the Library Image Gallery
// Tier C confirmation executor on the App's CliActionRegistry.
func (a *App) registerLibraryGalleryCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	if _, exists := a.cliActions.Lookup(cliActionCodeGalleryClear); exists {
		return
	}
	_ = a.cliActions.Register(cliActionCodeGalleryClear, a.galleryClearExecutor())
}

// decodeAgentGalleryJSONObject enforces strict token-level JSON object parsing:
// requires a single top-level `{...}` object (rejecting top-level null, arrays,
// primitives, empty bodies, or trailing tokens), rejects any duplicate key,
// rejects any unknown or wrong-case key outside allowedKeys, rejects explicit
// JSON null on EVERY occurrence (never allowing a later duplicate key to mask
// an earlier null), rejects forbidden execution-authority claims, and rejects
// NUL bytes and invalid UTF-8.
func (a *App) decodeAgentGalleryJSONObject(c *gin.Context, allowedKeys map[string]struct{}, target any) bool {
	if c.Request == nil || c.Request.Body == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	body := http.MaxBytesReader(c.Writer, c.Request.Body, agentregistry.AgentRequestMaxBytes)
	data, err := io.ReadAll(body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Request body exceeds maximum allowed size")
			return false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body could not be read")
		return false
	}
	if !utf8.Valid(data) || jsonContainsNUL(data) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body contains invalid characters")
		return false
	}
	tokDec := json.NewDecoder(bytes.NewReader(data))
	openTok, err := tokDec.Token()
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	if delim, ok := openTok.(json.Delim); !ok || delim != '{' {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	seenKeys := make(map[string]struct{}, len(allowedKeys))
	seenFolded := make(map[string]struct{}, len(allowedKeys))
	for tokDec.More() {
		keyTok, err := tokDec.Token()
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body is invalid")
			return false
		}
		key, ok := keyTok.(string)
		if !ok {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body is invalid")
			return false
		}
		folded := strings.ToLower(key)
		for _, forbidden := range agentExecutionClaimKeys {
			if folded == forbidden {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent commands cannot supply execution authority: "+forbidden)
				return false
			}
		}
		if _, allowed := allowedKeys[key]; !allowed {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request contains an unknown or improperly cased field")
			return false
		}
		if _, dup := seenKeys[key]; dup {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request contains duplicate fields")
			return false
		}
		if _, dupFold := seenFolded[folded]; dupFold {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request contains duplicate fields")
			return false
		}
		seenKeys[key] = struct{}{}
		seenFolded[folded] = struct{}{}

		var rawVal json.RawMessage
		if err := tokDec.Decode(&rawVal); err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body is invalid")
			return false
		}
		if bytes.Equal(bytes.TrimSpace(rawVal), []byte("null")) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request fields must not be null")
			return false
		}
	}
	closeTok, err := tokDec.Token()
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body is invalid")
		return false
	}
	if delim, ok := closeTok.(json.Delim); !ok || delim != '}' {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body is invalid")
		return false
	}
	if _, err := tokDec.Token(); !errors.Is(err, io.EOF) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must contain one JSON object")
		return false
	}

	typedDec := json.NewDecoder(bytes.NewReader(data))
	typedDec.DisallowUnknownFields()
	if err := typedDec.Decode(target); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request body is invalid")
		return false
	}
	if err := typedDec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must contain one JSON object")
		return false
	}
	return true
}

func (a *App) listAgentLibraryGallery(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "gallery_list", "Library Gallery")
	if !ok {
		return
	}
	input, ok := a.parseAgentGalleryListInput(c, ownerAccountID, auth.TenantID)
	if !ok {
		return
	}
	svc, ok := a.requireLibraryGalleryService(c)
	if !ok {
		return
	}
	page, err := svc.ListGallery(c.Request.Context(), input)
	if a.writeAgentLibraryGalleryError(c, "list agent Library Gallery images", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentLibraryGalleryPage(page))
}

func (a *App) hideAgentLibraryGalleryItem(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "gallery_hide", "Library Gallery hide")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentLibraryGalleryHideRequest
	if !a.decodeAgentGalleryJSONObject(c, agentGalleryHideAllowedFields, &req) {
		return
	}
	if !validAgentGalleryOpaqueID(req.DocumentVersionId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "document_version_id must be a valid opaque identifier")
		return
	}
	operationID, ok := resolveGalleryOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	svc, ok := a.requireLibraryGalleryService(c)
	if !ok {
		return
	}
	if derefBool(req.DryRun) {
		item, err := svc.InspectGalleryItem(c.Request.Context(), ownerAccountID, auth.TenantID, req.DocumentVersionId)
		if a.writeAgentLibraryGalleryError(c, "inspect agent Library Gallery image for hide", err) {
			return
		}
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, item.StateVersion, "Library Gallery image") {
			return
		}
		state := "visible"
		affectedCount := 1
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{
			teamhubagentapi.AgentDryRunRiskFlagMetadataChange,
		}
		if item.Hidden {
			state = "hidden"
			affectedCount = 0
			riskFlags = []teamhubagentapi.AgentDryRunRiskFlag{}
		}
		sanitizedFilename := sanitizeAgentGalleryText(item.Filename, 200)
		summary := fmt.Sprintf("Soft-hide Library Gallery image %s (%s); source conversation remains untouched", req.DocumentVersionId, sanitizedFilename)
		if affectedCount == 0 {
			summary = fmt.Sprintf("Library Gallery image %s (%s) is already hidden (no-op)", req.DocumentVersionId, sanitizedFilename)
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "gallery_hide",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: item.StateVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "library_gallery_item",
			TargetID:             req.DocumentVersionId,
			TargetName:           sanitizedFilename,
			StateBefore:          state,
			StateAfter:           "hidden",
			Summary:              summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("visibility", state, "hidden"),
			},
		})
		return
	}

	result, err := svc.HideAgentGalleryItem(c.Request.Context(), document.HideAgentGalleryItemInput{
		AccountID:            ownerAccountID,
		TenantID:             auth.TenantID,
		DocumentVersionID:    req.DocumentVersionId,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentLibraryGalleryError(c, "hide agent Library Gallery image", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentLibraryGalleryHideResult{
		DocumentVersionId: result.DocumentVersionID,
		Hidden:            result.Hidden,
	})
}

func (a *App) restoreAgentLibraryGalleryItem(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "gallery_restore", "Library Gallery restore")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentLibraryGalleryRestoreRequest
	if !a.decodeAgentGalleryJSONObject(c, agentGalleryRestoreAllowedFields, &req) {
		return
	}
	if !validAgentGalleryOpaqueID(req.DocumentVersionId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "document_version_id must be a valid opaque identifier")
		return
	}
	operationID, ok := resolveGalleryOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	svc, ok := a.requireLibraryGalleryService(c)
	if !ok {
		return
	}
	if derefBool(req.DryRun) {
		item, err := svc.InspectGalleryItem(c.Request.Context(), ownerAccountID, auth.TenantID, req.DocumentVersionId)
		if a.writeAgentLibraryGalleryError(c, "inspect agent Library Gallery image for restore", err) {
			return
		}
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, item.StateVersion, "Library Gallery image") {
			return
		}
		state := "visible"
		affectedCount := 0
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		if item.Hidden {
			state = "hidden"
			affectedCount = 1
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
		}
		sanitizedFilename := sanitizeAgentGalleryText(item.Filename, 200)
		summary := fmt.Sprintf("Restore soft-hidden Library Gallery image %s (%s)", req.DocumentVersionId, sanitizedFilename)
		if affectedCount == 0 {
			summary = fmt.Sprintf("Library Gallery image %s (%s) is already visible (no-op)", req.DocumentVersionId, sanitizedFilename)
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "gallery_restore",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: item.StateVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "library_gallery_item",
			TargetID:             req.DocumentVersionId,
			TargetName:           sanitizedFilename,
			StateBefore:          state,
			StateAfter:           "visible",
			Summary:              summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("visibility", state, "visible"),
			},
		})
		return
	}

	result, err := svc.RestoreAgentGalleryItem(c.Request.Context(), document.RestoreAgentGalleryItemInput{
		AccountID:            ownerAccountID,
		TenantID:             auth.TenantID,
		DocumentVersionID:    req.DocumentVersionId,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentLibraryGalleryError(c, "restore agent Library Gallery image", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentLibraryGalleryRestoreResult{
		DocumentVersionId: result.DocumentVersionID,
		Restored:          result.Restored,
	})
}

func (a *App) restoreAllAgentLibraryGalleryItems(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "gallery_restore_all", "Library Gallery restore-all")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentLibraryGalleryRestoreAllRequest
	if !a.decodeAgentGalleryJSONObject(c, agentGalleryRestoreAllAllowedFields, &req) {
		return
	}
	operationID, ok := resolveGalleryOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	svc, ok := a.requireLibraryGalleryService(c)
	if !ok {
		return
	}
	if derefBool(req.DryRun) {
		plan, err := svc.PlanRestoreAllGallery(c.Request.Context(), ownerAccountID, auth.TenantID)
		if a.writeAgentLibraryGalleryError(c, "inspect hidden Library Gallery images for restore-all", err) {
			return
		}
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, plan.StateVersion, "Library Gallery hidden items") {
			return
		}
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		if plan.HiddenCount > 0 {
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
		}
		summary := fmt.Sprintf("Restore %d soft-hidden Library Gallery image(s)", plan.HiddenCount)
		if plan.HiddenCount == 0 {
			summary = "No soft-hidden Library Gallery images to restore (no-op)"
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "gallery_restore_all",
			AffectedCount:        plan.HiddenCount,
			ExpectedStateVersion: plan.StateVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "library_gallery",
			TargetID:             auth.TenantID,
			TargetName:           "Library Gallery",
			StateBefore:          "hidden",
			StateAfter:           "visible",
			Summary:              summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("hidden_count", strconv.Itoa(plan.HiddenCount), "0"),
			},
		})
		return
	}

	result, err := svc.RestoreAllAgentGallery(c.Request.Context(), document.RestoreAllAgentGalleryInput{
		AccountID:            ownerAccountID,
		TenantID:             auth.TenantID,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentLibraryGalleryError(c, "restore all agent Library Gallery images", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentLibraryGalleryRestoreAllResult{
		RestoredCount: result.RestoredCount,
	})
}

func (a *App) clearAgentLibraryGallery(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "gallery_clear", "Library Gallery clear")
	if !ok {
		return
	}
	sponsorAccountID := strings.TrimSpace(auth.SponsorAccountID)
	if sponsorAccountID == "" || sponsorAccountID != ownerAccountID {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Gallery clear requires a matching bound Sponsor account")
		return
	}
	var req teamhubagentapi.AgentLibraryGalleryClearRequest
	if !a.decodeAgentGalleryJSONObject(c, agentGalleryClearAllowedFields, &req) {
		return
	}
	operationID, ok := resolveGalleryOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	origin := document.GalleryOriginAll
	if req.Origin != nil {
		parsedOrigin, valid := parseAgentGalleryOriginFilter(string(*req.Origin))
		if !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "origin must be all, generated, or uploaded")
			return
		}
		origin = parsedOrigin
	}
	roomID := ""
	if req.RoomId != nil {
		if !validAgentGalleryOpaqueID(*req.RoomId) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "room_id must be a valid opaque identifier")
			return
		}
		roomID = *req.RoomId
	}
	if req.Rationale != nil {
		if !utf8.ValidString(*req.Rationale) || strings.ContainsRune(*req.Rationale, '\x00') || utf8.RuneCountInString(strings.TrimSpace(*req.Rationale)) > agentGalleryMaxRationaleRunes {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "rationale must be valid UTF-8 up to 240 characters without NUL bytes")
			return
		}
	}
	svc, ok := a.requireLibraryGalleryService(c)
	if !ok {
		return
	}
	plan, err := svc.PlanClearGallery(c.Request.Context(), document.ClearGalleryInput{
		AccountID: ownerAccountID,
		TenantID:  auth.TenantID,
		Origin:    origin,
		RoomID:    roomID,
	})
	if a.writeAgentLibraryGalleryError(c, "preflight clear agent Library Gallery images", err) {
		return
	}
	if !a.verifyAgentExpectedStateVersion(c, expectedVersion, plan.StateVersion, "Library Gallery") {
		return
	}

	roomLabel := "all"
	targetID := auth.TenantID
	targetName := "Library Gallery"
	if roomID != "" {
		roomLabel = roomID
		targetID = roomID
		if clean := sanitizeAgentGalleryText(plan.RoomName, 200); clean != "" {
			targetName = clean
		}
	}

	summary := galleryClearSummary(plan.VisibleCount, origin, roomID)
	if derefBool(req.DryRun) {
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "gallery_clear",
			RequiresConfirmation: true,
			AffectedCount:        plan.VisibleCount,
			ExpectedStateVersion: plan.StateVersion,
			RiskFlags: []teamhubagentapi.AgentDryRunRiskFlag{
				teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
			},
			ResourceType: "library_gallery",
			TargetID:     targetID,
			TargetName:   targetName,
			StateBefore:  "visible",
			StateAfter:   "hidden",
			Summary:      summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("origin", string(origin), string(origin)),
				dryRunDiffChange("room_id", roomLabel, roomLabel),
				dryRunDiffChange("visible_count", strconv.Itoa(plan.VisibleCount), "0"),
			},
		})
		return
	}

	if plan.VisibleCount == 0 {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "No visible Library Gallery images match the selected filter")
		return
	}

	paramsBytes, err := json.Marshal(galleryClearConfirmParams{
		TenantID: auth.TenantID,
		Origin:   string(origin),
		RoomID:   roomID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare Library Gallery clear confirmation")
		return
	}

	cmdPreview := "teamhub gallery clear"
	if origin != document.GalleryOriginAll {
		cmdPreview += " --origin " + string(origin)
	}
	if roomID != "" {
		cmdPreview += " --room-id " + roomID
	}

	var sharedKey *idempotency.Key
	if operationID != "" {
		k := idempotency.AccountKey(ownerAccountID, document.GalleryAgentIdempotencyOperation(auth.TenantID), operationID)
		sharedKey = &k
	}

	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodeGalleryClear,
		Domain:               "gallery",
		RiskLevel:            "high",
		ExpectedStateVersion: plan.StateVersion,
		Params:               paramsBytes,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "origin", Before: string(origin), After: string(origin)},
			{Field: "room_id", Before: roomLabel, After: roomLabel},
			{Field: "visible_count", Before: strconv.Itoa(plan.VisibleCount), After: "0"},
		},
		AgentRationale:       derefString(req.Rationale),
		TargetSummary:        summary,
		ActionSummary:        summary,
		CommandPreview:       cmdPreview,
		RiskFlags:            nil,
		OperationID:          operationID,
		SharedIdempotencyKey: sharedKey,
	})
}

func (a *App) galleryClearExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: a.checkGalleryClearTOCTOU,
		execute:     a.executeGalleryClear,
	}
}

func (a *App) checkGalleryClearTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params galleryClearConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		!validAgentGalleryOpaqueID(params.TenantID) ||
		strings.TrimSpace(req.SponsorAccountID) == "" {
		return fmt.Errorf("%w: invalid library gallery clear parameters", ErrCliActionStateConflict)
	}
	origin, validOrigin := parseAgentGalleryOriginFilter(params.Origin)
	if !validOrigin || (params.RoomID != "" && !validAgentGalleryOpaqueID(params.RoomID)) {
		return fmt.Errorf("%w: invalid library gallery clear filter", ErrCliActionStateConflict)
	}
	svc := a.libraryGalleryService()
	if svc == nil {
		return errors.New("library gallery service is unavailable")
	}
	plan, err := svc.PlanClearGallery(ctx, document.ClearGalleryInput{
		AccountID: req.SponsorAccountID,
		TenantID:  params.TenantID,
		Origin:    origin,
		RoomID:    params.RoomID,
	})
	if errors.Is(err, document.ErrNotFound) {
		return fmt.Errorf("%w: library gallery is no longer accessible", ErrCliActionStateConflict)
	}
	if err != nil {
		return err
	}
	if plan.VisibleCount == 0 {
		return fmt.Errorf("%w: no visible library gallery images remain in the selected scope", ErrCliActionStateConflict)
	}
	if req.ExpectedStateVersion == "" || subtle.ConstantTimeCompare([]byte(plan.StateVersion), []byte(req.ExpectedStateVersion)) != 1 {
		return fmt.Errorf("%w: library gallery contents changed before approval", ErrCliActionStateConflict)
	}
	return nil
}

func (a *App) executeGalleryClear(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params galleryClearConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		!validAgentGalleryOpaqueID(params.TenantID) ||
		strings.TrimSpace(req.SponsorAccountID) == "" {
		return cliActionFailed("invalid library gallery clear parameters")
	}
	origin, validOrigin := parseAgentGalleryOriginFilter(params.Origin)
	if !validOrigin || (params.RoomID != "" && !validAgentGalleryOpaqueID(params.RoomID)) {
		return cliActionFailed("invalid library gallery clear filter")
	}
	if decTenant := strings.TrimSpace(decision.TenantID); decTenant != "" && decTenant != params.TenantID {
		return cliActionFailed("library gallery tenant mismatch")
	}
	svc := a.libraryGalleryService()
	if svc == nil {
		return cliActionFailed("library gallery service is unavailable")
	}
	result, err := svc.ClearAgentGallery(ctx, document.ClearAgentGalleryInput{
		AccountID:            req.SponsorAccountID,
		TenantID:             params.TenantID,
		Origin:               origin,
		RoomID:               params.RoomID,
		ExpectedStateVersion: req.ExpectedStateVersion,
	})
	if err != nil {
		if errors.Is(err, document.ErrVersionConflict) {
			return cliActionFailed("state_conflict: library gallery contents changed before approval")
		}
		if errors.Is(err, document.ErrNotFound) {
			return cliActionFailed("library gallery is no longer accessible")
		}
		if errors.Is(err, document.ErrInvalidInput) {
			return cliActionFailed("library gallery clear filter is invalid")
		}
		return cliActionFailed("library gallery clear could not complete")
	}
	data := map[string]any{
		"tenant_id":    params.TenantID,
		"origin":       string(origin),
		"hidden_count": result.HiddenCount,
	}
	if params.RoomID != "" {
		data["room_id"] = params.RoomID
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data:   data,
	}, nil
}

func (a *App) parseAgentGalleryListInput(c *gin.Context, ownerAccountID, tenantID string) (document.ListGalleryInput, bool) {
	queryValues := c.Request.URL.Query()
	for _, values := range queryValues {
		for _, value := range values {
			if !utf8.ValidString(value) || strings.ContainsRune(value, '\x00') {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery query parameters contain invalid characters")
				return document.ListGalleryInput{}, false
			}
		}
	}
	for _, key := range []string{"origin", "room_id", "q", "hidden_only", "cursor", "limit"} {
		if len(queryValues[key]) > 1 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, key+" must be specified at most once")
			return document.ListGalleryInput{}, false
		}
	}

	var (
		origin     = document.GalleryOriginAll
		roomID     string
		query      string
		hiddenOnly bool
		cursor     string
		limit      = document.DefaultGalleryPageLimit
	)

	if rawParams, exists := c.Get(contractParamsKey); exists {
		params := rawParams.(teamhubagentapi.ListAgentLibraryGalleryParams)
		if params.Origin != nil {
			parsedOrigin, valid := parseAgentGalleryOriginFilter(string(*params.Origin))
			if !valid {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "origin must be all, generated, or uploaded")
				return document.ListGalleryInput{}, false
			}
			origin = parsedOrigin
		}
		if params.RoomId != nil {
			roomID = *params.RoomId
		}
		if params.Q != nil {
			query = *params.Q
		}
		if params.HiddenOnly != nil {
			hiddenOnly = *params.HiddenOnly
		}
		if params.Cursor != nil {
			cursor = *params.Cursor
		}
		if params.Limit != nil {
			limit = *params.Limit
		}
	} else {
		if rawOrigin, present := queryValues["origin"]; present {
			if len(rawOrigin) != 1 {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "origin must be specified at most once")
				return document.ListGalleryInput{}, false
			}
			parsedOrigin, valid := parseAgentGalleryOriginFilter(rawOrigin[0])
			if !valid {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "origin must be all, generated, or uploaded")
				return document.ListGalleryInput{}, false
			}
			origin = parsedOrigin
		}
		if rawRoom, present := queryValues["room_id"]; present {
			if len(rawRoom) != 1 {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "room_id must be specified at most once")
				return document.ListGalleryInput{}, false
			}
			roomID = rawRoom[0]
		}
		if rawQ, present := queryValues["q"]; present {
			if len(rawQ) != 1 {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "q must be specified at most once")
				return document.ListGalleryInput{}, false
			}
			query = rawQ[0]
		}
		if rawHidden, present := queryValues["hidden_only"]; present {
			if len(rawHidden) != 1 {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "hidden_only must be true or false")
				return document.ListGalleryInput{}, false
			}
			switch rawHidden[0] {
			case "true":
				hiddenOnly = true
			case "false":
				hiddenOnly = false
			default:
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "hidden_only must be true or false")
				return document.ListGalleryInput{}, false
			}
		}
		if rawCursor, present := queryValues["cursor"]; present {
			if len(rawCursor) != 1 {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor must be specified at most once")
				return document.ListGalleryInput{}, false
			}
			cursor = rawCursor[0]
		}
		if rawLimit, present := queryValues["limit"]; present {
			if len(rawLimit) != 1 {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be an integer between 1 and 100")
				return document.ListGalleryInput{}, false
			}
			parsed, err := strconv.Atoi(rawLimit[0])
			if err != nil {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be an integer between 1 and 100")
				return document.ListGalleryInput{}, false
			}
			limit = parsed
		}
	}

	if _, present := queryValues["room_id"]; present && !validAgentGalleryOpaqueID(roomID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "room_id must be a valid opaque identifier")
		return document.ListGalleryInput{}, false
	}
	if roomID != "" && !validAgentGalleryOpaqueID(roomID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "room_id must be a valid opaque identifier")
		return document.ListGalleryInput{}, false
	}
	if utf8.RuneCountInString(strings.TrimSpace(query)) > document.MaxGalleryQueryRunes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "q must be at most 200 characters")
		return document.ListGalleryInput{}, false
	}
	if _, present := queryValues["cursor"]; present && (cursor == "" || len(cursor) > agentGalleryMaxCursorBytes) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor must be 1 to 1024 bytes")
		return document.ListGalleryInput{}, false
	}
	if cursor != "" && len(cursor) > agentGalleryMaxCursorBytes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor must be 1 to 1024 bytes")
		return document.ListGalleryInput{}, false
	}
	if limit < 1 || limit > document.MaxGalleryPageLimit {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be between 1 and 100")
		return document.ListGalleryInput{}, false
	}

	return document.ListGalleryInput{
		AccountID:  ownerAccountID,
		TenantID:   tenantID,
		Origin:     origin,
		RoomID:     roomID,
		Query:      query,
		HiddenOnly: hiddenOnly,
		Cursor:     cursor,
		Limit:      limit,
	}, true
}

func resolveGalleryOperationID(c *gin.Context, bodyOperationID *string) (string, bool) {
	var operationID string
	if bodyOperationID != nil {
		operationID = *bodyOperationID
		if !cliOperationIDPattern.MatchString(operationID) {
			return "", false
		}
	}
	for _, name := range []string{"X-TeamHub-Operation-Id", "Idempotency-Key"} {
		values := c.Request.Header.Values(name)
		if len(values) == 0 {
			continue
		}
		if len(values) != 1 || !cliOperationIDPattern.MatchString(values[0]) {
			return "", false
		}
		if operationID != "" && operationID != values[0] {
			return "", false
		}
		operationID = values[0]
	}
	return operationID, true
}

func parseAgentGalleryOriginFilter(raw string) (document.GalleryOriginFilter, bool) {
	switch document.GalleryOriginFilter(raw) {
	case document.GalleryOriginAll:
		return document.GalleryOriginAll, true
	case document.GalleryOriginGenerated:
		return document.GalleryOriginGenerated, true
	case document.GalleryOriginUploaded:
		return document.GalleryOriginUploaded, true
	default:
		return "", false
	}
}

func validAgentGalleryOpaqueID(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		b := id[i]
		isAlphaNum := (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
		if i == 0 {
			if !isAlphaNum {
				return false
			}
			continue
		}
		if !isAlphaNum && b != '_' && b != '-' {
			return false
		}
	}
	return true
}

func galleryClearSummary(totalCount int, origin document.GalleryOriginFilter, roomID string) string {
	scope := "origin=" + string(origin)
	if roomID != "" {
		scope += ", room=" + roomID
	}
	if totalCount == 0 {
		return fmt.Sprintf("No visible Library Gallery images match %s", scope)
	}
	noun := "images"
	if totalCount == 1 {
		noun = "image"
	}
	return fmt.Sprintf("Soft-hide %d visible Library Gallery %s (%s); reversible via restore-all", totalCount, noun, scope)
}

func stripGalleryControlAndBidi(raw string) string {
	if raw == "" {
		return ""
	}
	valid := strings.ToValidUTF8(raw, "")
	return strings.Map(func(r rune) rune {
		if isBidiControlRune(r) {
			return -1
		}
		switch r {
		case '\n', '\r', '\t', '\u2028', '\u2029':
			return ' '
		}
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, valid)
}

func sanitizeAgentGalleryText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	// Strip control and bidi override runes before secret/path redaction so
	// directional controls cannot split host path prefixes or token patterns.
	cleaned := stripGalleryControlAndBidi(raw)
	cleaned = SanitizeAgentSensitiveText(cleaned)
	cleaned = stripGalleryControlAndBidi(cleaned)
	collapsed := strings.Join(strings.Fields(cleaned), " ")
	return truncateRunesStr(collapsed, maxRunes)
}

func projectAgentLibraryGalleryPage(page document.GalleryPage) teamhubagentapi.AgentLibraryGalleryListResponse {
	items := make([]teamhubagentapi.AgentLibraryGalleryItem, 0, len(page.Items))
	for _, item := range page.Items {
		var parentRoomID *teamhubagentapi.Id
		if item.ParentRoomID != "" {
			val := item.ParentRoomID
			parentRoomID = &val
		}
		origin := teamhubagentapi.AgentLibraryGalleryItemOriginUploaded
		if item.Origin == document.GalleryItemOriginGenerated {
			origin = teamhubagentapi.AgentLibraryGalleryItemOriginGenerated
		}
		authorKind := teamhubagentapi.AgentLibraryGalleryAuthorKindHuman
		if item.Author.Kind == "agent" {
			authorKind = teamhubagentapi.AgentLibraryGalleryAuthorKindAgent
		}
		items = append(items, teamhubagentapi.AgentLibraryGalleryItem{
			DocumentVersionId: item.DocumentVersionID,
			DocumentId:        item.DocumentID,
			MessageId:         item.MessageID,
			RoomId:            item.RoomID,
			RoomName:          sanitizeAgentGalleryText(item.RoomName, 200),
			ParentRoomId:      parentRoomID,
			Filename:          sanitizeAgentGalleryText(item.Filename, 255),
			MediaType:         sanitizeAgentGalleryText(item.MediaType, 128),
			SizeBytes:         item.SizeBytes,
			Sha256:            sanitizeAgentGalleryText(item.SHA256, 64),
			ImageWidth:        item.ImageWidth,
			ImageHeight:       item.ImageHeight,
			Origin:            origin,
			Author: teamhubagentapi.AgentLibraryGalleryAuthor{
				Id:          item.Author.ID,
				Kind:        authorKind,
				DisplayName: sanitizeAgentGalleryText(item.Author.DisplayName, 120),
			},
			CreatedAt: item.CreatedAt.UTC(),
		})
	}
	rooms := make([]teamhubagentapi.AgentLibraryGalleryRoomSummary, 0, len(page.Rooms))
	for _, room := range page.Rooms {
		rooms = append(rooms, teamhubagentapi.AgentLibraryGalleryRoomSummary{
			Id:         room.ID,
			Name:       sanitizeAgentGalleryText(room.Name, 200),
			ImageCount: room.ImageCount,
		})
	}
	resp := teamhubagentapi.AgentLibraryGalleryListResponse{
		Items:       items,
		TotalCount:  page.TotalCount,
		HiddenCount: page.HiddenCount,
		Rooms:       rooms,
		HasMore:     page.HasMore,
	}
	if page.NextCursor != "" {
		next := page.NextCursor
		resp.NextCursor = &next
	}
	return resp
}

func (a *App) writeAgentLibraryGalleryError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, document.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Gallery request is invalid")
	case errors.Is(err, document.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Library Gallery resource was not found")
	case errors.Is(err, document.ErrVersionConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Library Gallery state changed since the plan was computed; rerun with --dry-run to inspect the current state")
	case errors.Is(err, document.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "This operation_id was already used with different Library Gallery input")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Library Gallery operation could not complete")
	}
	return true
}
