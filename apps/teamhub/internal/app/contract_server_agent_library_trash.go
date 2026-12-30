package app

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const cliActionCodeDocsTrashPurge = "docs.trash.purge"

var (
	agentLibraryTrashMoveAllowedFields = map[string]struct{}{
		"document_ids":           {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentLibraryTrashRestoreAllowedFields = map[string]struct{}{
		"document_id":            {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentLibraryTrashPurgeAllowedFields = map[string]struct{}{
		"purge_all":              {},
		"document_ids":           {},
		"rationale":              {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
)

type agentLibraryTrashPurgeRequestPayload struct {
	PurgeAll             *bool     `json:"purge_all"`
	DocumentIds          *[]string `json:"document_ids"`
	Rationale            *string   `json:"rationale"`
	DryRun               *bool     `json:"dry_run"`
	ExpectedStateVersion *string   `json:"expected_state_version"`
	OperationId          *string   `json:"operation_id"`
}

type libraryTrashPurgeFrozenTarget struct {
	DocumentID        string `json:"document_id"`
	ExpectedTrashedAt string `json:"expected_trashed_at"`
}

type libraryTrashPurgeConfirmParams struct {
	TenantID       string                          `json:"tenant_id"`
	PurgeAll       bool                            `json:"purge_all,omitempty"`
	SnapshotToken  string                          `json:"snapshot_token,omitempty"`
	EligibleDigest string                          `json:"eligible_digest"`
	Targets        []libraryTrashPurgeFrozenTarget `json:"targets,omitempty"`
}

type libraryTrashPurgeIdempotencyParams struct {
	TenantID    string   `json:"tenant_id"`
	PurgeAll    bool     `json:"purge_all,omitempty"`
	DocumentIDs []string `json:"document_ids,omitempty"`
}

// registerLibraryTrashCliActionHandlers binds the Library Trash permanent purge
// Tier C confirmation executor on the App's CliActionRegistry.
func (a *App) registerLibraryTrashCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	if _, exists := a.cliActions.Lookup(cliActionCodeDocsTrashPurge); exists {
		return
	}
	_ = a.cliActions.Register(cliActionCodeDocsTrashPurge, a.libraryTrashPurgeExecutor())
}

func (a *App) verifyAgentLibraryExpectedStateVersion(c *gin.Context, expected, current, resourceLabel string) bool {
	if expected == "" {
		return true
	}
	if current != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(current)) == 1 {
		return true
	}
	a.writeAgentLibraryVersionConflict(c, resourceLabel, current)
	return false
}

func (a *App) moveAgentLibraryDocumentsToTrash(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "library_trash_move", "Library Trash move")
	if !ok {
		return
	}
	if !validAgentGalleryOpaqueID(auth.TenantID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Trash move requires a bound Tenant")
		return
	}
	var req teamhubagentapi.AgentLibraryTrashMoveRequest
	if !a.decodeAgentLibraryJSONObject(c, agentLibraryTrashMoveAllowedFields, &req) {
		return
	}
	sortedIDs, err := document.NormalizeUniqueDocumentIDs(req.DocumentIds)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "document_ids must contain 1 to 200 unique valid opaque identifiers")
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
	svc, ok := a.requireLibraryDocsService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		plan, err := svc.PlanMoveLibraryDocumentsToTrash(c.Request.Context(), document.PlanMoveLibraryDocumentsToTrashInput{
			AccountID:   ownerAccountID,
			TenantID:    auth.TenantID,
			DocumentIDs: sortedIDs,
		})
		if a.writeAgentLibraryDocsError(c, "plan agent Library Trash move", err) {
			return
		}
		if !a.verifyAgentLibraryExpectedStateVersion(c, expectedVersion, plan.StateVersion, "Library Document") {
			return
		}
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		targetID, targetName := selectMoveDryRunTarget(plan.Targets, sortedIDs[0])
		stateBefore := "active"
		stateAfter := "trashed"
		summary := fmt.Sprintf("Move %d active Document(s) to Library Trash (%d already trashed, %d unavailable); reversible via docs trash restore", plan.EligibleCount, plan.AlreadyTrashedCount, plan.UnavailableCount)
		var changes []teamhubagentapi.AgentDryRunDiffChange
		switch {
		case plan.EligibleCount > 0:
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagArchiveStateChange)
			changes = []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("status", "active", "trashed"),
				dryRunDiffChange("eligible_count", strconv.Itoa(plan.EligibleCount), "0"),
				dryRunDiffChange("already_trashed_count", strconv.Itoa(plan.AlreadyTrashedCount), strconv.Itoa(plan.AlreadyTrashedCount+plan.EligibleCount)),
			}
			if plan.UnavailableCount > 0 {
				changes = append(changes, dryRunDiffChange("unavailable_count", strconv.Itoa(plan.UnavailableCount), strconv.Itoa(plan.UnavailableCount)))
			}
			if titles := formatSampleDocumentTitles(extractActiveMoveTargetTitles(plan.Targets), plan.EligibleCount); titles != "" {
				changes = append(changes, dryRunDiffChange("titles", titles, titles))
			}
		case plan.AlreadyTrashedCount > 0:
			stateBefore = "trashed"
			stateAfter = "trashed"
			summary = fmt.Sprintf("0 active Document(s) to move (%d already trashed, %d unavailable; no-op)", plan.AlreadyTrashedCount, plan.UnavailableCount)
			changes = []teamhubagentapi.AgentDryRunDiffChange{}
		default:
			stateBefore = "unavailable"
			stateAfter = "unavailable"
			summary = fmt.Sprintf("0 active Document(s) to move (0 already trashed, %d unavailable; no-op)", plan.UnavailableCount)
			changes = []teamhubagentapi.AgentDryRunDiffChange{}
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "library_trash_move",
			AffectedCount:        plan.EligibleCount,
			ExpectedStateVersion: plan.StateVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "library_document",
			TargetID:             targetID,
			TargetName:           targetName,
			StateBefore:          stateBefore,
			StateAfter:           stateAfter,
			Summary:              summary,
			Changes:              changes,
		})
		return
	}

	result, err := svc.MoveAgentLibraryDocumentsToTrash(c.Request.Context(), document.MoveAgentLibraryDocumentsToTrashInput{
		AccountID:               ownerAccountID,
		TenantID:                auth.TenantID,
		AgentActorID:            auth.AgentActorID,
		OwnerActorID:            ownerActorID,
		DocumentIDs:             sortedIDs,
		HasExpectedStateVersion: req.ExpectedStateVersion != nil,
		ExpectedStateVersion:    expectedVersion,
		OperationID:             operationID,
	})
	if a.writeAgentLibraryDocsError(c, "move agent Library Documents to Trash", err) {
		return
	}
	failed := make([]teamhubagentapi.AgentLibraryTrashMoveFailure, 0, len(result.Failed))
	for _, f := range result.Failed {
		failed = append(failed, teamhubagentapi.AgentLibraryTrashMoveFailure{
			DocumentId: f.DocumentID,
			Code:       sanitizeAgentLibraryText(f.Code, 64),
			Message:    sanitizeAgentLibraryText(f.Message, 256),
		})
	}
	succeeded := result.Succeeded
	if succeeded == nil {
		succeeded = []string{}
	}
	alreadyTrashed := result.AlreadyTrashed
	if alreadyTrashed == nil {
		alreadyTrashed = []string{}
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentLibraryTrashMoveResult{
		Succeeded:      succeeded,
		AlreadyTrashed: alreadyTrashed,
		Failed:         failed,
		StateVersion:   result.StateVersion,
	})
}

func (a *App) restoreAgentLibraryTrashDocument(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "library_trash_restore", "Library Trash restore")
	if !ok {
		return
	}
	if !validAgentGalleryOpaqueID(auth.TenantID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Trash restore requires a bound Tenant")
		return
	}
	var req teamhubagentapi.AgentLibraryTrashRestoreRequest
	if !a.decodeAgentLibraryJSONObject(c, agentLibraryTrashRestoreAllowedFields, &req) {
		return
	}
	if !validAgentGalleryOpaqueID(req.DocumentId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "document_id must be a valid opaque identifier")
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
	svc, ok := a.requireLibraryDocsService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		plan, err := svc.InspectLibraryTrashRestoreDocument(c.Request.Context(), document.InspectLibraryTrashRestoreInput{
			AccountID:  ownerAccountID,
			TenantID:   auth.TenantID,
			DocumentID: req.DocumentId,
		})
		if a.writeAgentLibraryDocsError(c, "inspect agent Library Trash Document for restore", err) {
			return
		}
		if !a.verifyAgentLibraryExpectedStateVersion(c, expectedVersion, plan.StateVersion, "Library Document") {
			return
		}
		affectedCount := 0
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		if plan.Status == "trashed" {
			affectedCount = 1
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagArchiveStateChange)
		}
		sanitizedTitle := sanitizeAgentLibraryText(plan.Title, 200)
		summary := fmt.Sprintf("Restore Library Document %s (%s) from Trash to active status", req.DocumentId, sanitizedTitle)
		if affectedCount == 0 {
			summary = fmt.Sprintf("Library Document %s (%s) is already active (no-op)", req.DocumentId, sanitizedTitle)
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "library_trash_restore",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: plan.StateVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "library_document",
			TargetID:             req.DocumentId,
			TargetName:           sanitizedTitle,
			StateBefore:          plan.Status,
			StateAfter:           "active",
			Summary:              summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("status", plan.Status, "active"),
			},
		})
		return
	}

	result, err := svc.RestoreAgentLibraryTrashDocument(c.Request.Context(), document.RestoreAgentLibraryTrashInput{
		AccountID:               ownerAccountID,
		TenantID:                auth.TenantID,
		AgentActorID:            auth.AgentActorID,
		OwnerActorID:            ownerActorID,
		DocumentID:              req.DocumentId,
		HasExpectedStateVersion: req.ExpectedStateVersion != nil,
		ExpectedStateVersion:    expectedVersion,
		OperationID:             operationID,
	})
	if a.writeAgentLibraryDocsError(c, "restore agent Library Trash Document", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentLibraryTrashRestoreResult{
		DocumentId:   result.DocumentID,
		Restored:     result.Restored,
		StateVersion: result.StateVersion,
	})
}

func (a *App) purgeAgentLibraryTrash(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "library_trash_purge", "Library Trash purge")
	if !ok {
		return
	}
	if !validAgentGalleryOpaqueID(auth.TenantID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Trash purge requires a bound Tenant")
		return
	}
	sponsorAccountID := strings.TrimSpace(auth.SponsorAccountID)
	if sponsorAccountID == "" || sponsorAccountID != ownerAccountID {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Trash purge requires a matching bound Sponsor account")
		return
	}
	var req agentLibraryTrashPurgeRequestPayload
	if !a.decodeAgentLibraryJSONObject(c, agentLibraryTrashPurgeAllowedFields, &req) {
		return
	}
	hasPurgeAll := req.PurgeAll != nil
	hasDocIDs := req.DocumentIds != nil
	if hasPurgeAll == hasDocIDs {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Specify exactly one of purge_all=true or document_ids")
		return
	}
	var (
		purgeAll  bool
		sortedIDs []string
	)
	if hasPurgeAll {
		if !*req.PurgeAll {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "purge_all must be true when provided")
			return
		}
		purgeAll = true
	} else {
		var normErr error
		sortedIDs, normErr = document.NormalizeUniqueDocumentIDs(*req.DocumentIds)
		if normErr != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "document_ids must contain 1 to 200 unique valid opaque identifiers")
			return
		}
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
	if req.Rationale != nil {
		trimmed := strings.TrimSpace(*req.Rationale)
		if !utf8.ValidString(*req.Rationale) || strings.ContainsRune(*req.Rationale, '\x00') ||
			trimmed == "" || utf8.RuneCountInString(trimmed) > agentLibraryDocsMaxRationaleLen {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "rationale must be 1 to 240 valid UTF-8 characters without NUL bytes")
			return
		}
	}

	var sharedKey *idempotency.Key
	if operationID != "" {
		k := idempotency.AccountKey(ownerAccountID, document.LibraryTrashAgentIdempotencyOperation(auth.TenantID), operationID)
		sharedKey = &k
	}
	idemParamsBytes, err := json.Marshal(libraryTrashPurgeIdempotencyParams{
		TenantID:    auth.TenantID,
		PurgeAll:    purgeAll,
		DocumentIDs: sortedIDs,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare Library Trash purge confirmation")
		return
	}
	rationaleHash := sha256.Sum256([]byte(derefString(req.Rationale)))
	fpBytes, err := json.Marshal(struct {
		Version                 string   `json:"v"`
		Action                  string   `json:"action"`
		TenantID                string   `json:"tenant_id"`
		AgentActorID            string   `json:"agent_actor_id"`
		OwnerActorID            string   `json:"owner_actor_id"`
		PurgeAll                bool     `json:"purge_all"`
		DocumentIDs             []string `json:"document_ids,omitempty"`
		HasRationale            bool     `json:"has_rationale"`
		RationaleSHA256         string   `json:"rationale_sha256"`
		HasExpectedStateVersion bool     `json:"has_expected_state_version"`
		ExpectedStateVersion    string   `json:"expected_state_version"`
	}{
		Version:                 "ltrash_purge_fp_v1",
		Action:                  "library_trash_purge",
		TenantID:                auth.TenantID,
		AgentActorID:            auth.AgentActorID,
		OwnerActorID:            ownerActorID,
		PurgeAll:                purgeAll,
		DocumentIDs:             sortedIDs,
		HasRationale:            req.Rationale != nil,
		RationaleSHA256:         fmt.Sprintf("%x", rationaleHash),
		HasExpectedStateVersion: req.ExpectedStateVersion != nil,
		ExpectedStateVersion:    expectedVersion,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare Library Trash purge confirmation")
		return
	}

	// #3226 ordering invariant: resolve idempotency replays or cross-tier /
	// parameter-mismatch conflicts BEFORE live-state checks so retries remain
	// deterministic after state drift or Sponsor decision transitions.
	replaySpec := CliConfirmationSpec{
		ActionCode:           cliActionCodeDocsTrashPurge,
		Domain:               "docs",
		RiskLevel:            typedcard.CliActionRiskLevelCritical,
		Params:               idemParamsBytes,
		IdempotencyParams:    idemParamsBytes,
		AgentRationale:       derefString(req.Rationale),
		RiskFlags:            []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:          operationID,
		SharedIdempotencyKey: sharedKey,
		RequestFingerprint:   string(fpBytes),
		ExcludeExpectedStateVersionFromIdempotencyHash: true,
	}
	if !derefBool(req.DryRun) && operationID != "" && a.tryWriteCliConfirmationReplay(c, auth, replaySpec) {
		return
	}

	svc, ok := a.requireLibraryDocsService(c)
	if !ok {
		return
	}
	plan, err := svc.PlanPurgeTrash(c.Request.Context(), document.PlanPurgeTrashInput{
		AccountID:   ownerAccountID,
		TenantID:    auth.TenantID,
		PurgeAll:    purgeAll,
		DocumentIDs: sortedIDs,
	})
	if a.writeAgentLibraryDocsError(c, "preflight purge agent Library Trash", err) {
		return
	}
	if !a.verifyAgentLibraryExpectedStateVersion(c, expectedVersion, plan.StateVersion, "Library Trash") {
		return
	}
	if plan.EligibleCount == 0 {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "No eligible trashed Documents can be permanently purged")
		return
	}

	scopeLabel := "all"
	targetID := auth.TenantID
	targetName := "Library Trash"
	cmdPreview := "teamhub docs trash purge --all"
	if !purgeAll {
		scopeLabel = fmt.Sprintf("selected:%d", len(sortedIDs))
		targetID, targetName = selectEligiblePurgeDryRunTarget(plan.Targets, sortedIDs[0])
		cmdPreview = "teamhub docs trash purge --document-ids " + strings.Join(sortedIDs, ",")
	}
	summary := formatLibraryTrashPurgeSummary(plan, purgeAll)
	titlesPreview := formatSampleDocumentTitles(extractEligiblePurgeTargetTitles(plan.Targets), plan.EligibleCount)

	if derefBool(req.DryRun) {
		changes := []teamhubagentapi.AgentDryRunDiffChange{
			dryRunDiffChange("scope", scopeLabel, scopeLabel),
			dryRunDiffChange("eligible_count", strconv.Itoa(plan.EligibleCount), "0"),
			dryRunDiffChange("protected_count", strconv.Itoa(plan.ProtectedCount), strconv.Itoa(plan.ProtectedCount)),
			dryRunDiffChange("reclaimable_bytes", strconv.FormatInt(plan.ReclaimableBytes, 10), "0"),
		}
		if titlesPreview != "" {
			changes = append(changes, dryRunDiffChange("titles", titlesPreview, "permanently_purged"))
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "library_trash_purge",
			RequiresConfirmation: true,
			AffectedCount:        plan.EligibleCount,
			ExpectedStateVersion: plan.StateVersion,
			RiskFlags: []teamhubagentapi.AgentDryRunRiskFlag{
				teamhubagentapi.AgentDryRunRiskFlagDestructive,
				teamhubagentapi.AgentDryRunRiskFlagIrreversible,
				teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
			},
			ResourceType: "library_trash",
			TargetID:     targetID,
			TargetName:   targetName,
			StateBefore:  "trashed",
			StateAfter:   "purged",
			Summary:      summary,
			Changes:      changes,
		})
		return
	}

	confirmParams := libraryTrashPurgeConfirmParams{
		TenantID:       auth.TenantID,
		PurgeAll:       purgeAll,
		EligibleDigest: plan.EligibleDigest,
	}
	if purgeAll {
		confirmParams.SnapshotToken = plan.SnapshotToken
	} else {
		frozenTargets := make([]libraryTrashPurgeFrozenTarget, 0, len(plan.Targets))
		for _, t := range plan.Targets {
			frozenTargets = append(frozenTargets, libraryTrashPurgeFrozenTarget{
				DocumentID:        t.DocumentID,
				ExpectedTrashedAt: t.TrashedAt.UTC().Truncate(time.Microsecond).Format(time.RFC3339Nano),
			})
		}
		confirmParams.Targets = frozenTargets
	}
	paramsBytes, err := json.Marshal(confirmParams)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare Library Trash purge confirmation")
		return
	}

	frozenDiff := []typedcard.CliActionDiffItem{
		{Field: "scope", Before: scopeLabel, After: scopeLabel},
		{Field: "eligible_count", Before: strconv.Itoa(plan.EligibleCount), After: "0"},
		{Field: "protected_count", Before: strconv.Itoa(plan.ProtectedCount), After: strconv.Itoa(plan.ProtectedCount)},
		{Field: "reclaimable_bytes", Before: strconv.FormatInt(plan.ReclaimableBytes, 10), After: "0"},
	}
	if titlesPreview != "" {
		frozenDiff = append(frozenDiff, typedcard.CliActionDiffItem{
			Field:  "titles",
			Before: titlesPreview,
			After:  "permanently_purged",
		})
	}

	replaySpec.ExpectedStateVersion = plan.StateVersion
	replaySpec.Params = paramsBytes
	replaySpec.FrozenDiff = frozenDiff
	replaySpec.TargetSummary = summary
	replaySpec.ActionSummary = summary
	replaySpec.CommandPreview = cmdPreview
	a.createAndWriteCliConfirmation(c, auth, replaySpec)
}

func (a *App) libraryTrashPurgeExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: a.checkLibraryTrashPurgeTOCTOU,
		execute:     a.executeLibraryTrashPurge,
	}
}

func validAgentLibraryStateToken(token string) bool {
	if len(token) == 0 || len(token) > 128 {
		return false
	}
	for i := 0; i < len(token); i++ {
		b := token[i]
		isAlphaNum := (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
		if i == 0 {
			if !isAlphaNum {
				return false
			}
			continue
		}
		if !isAlphaNum && b != '_' && b != '-' && b != ':' {
			return false
		}
	}
	return true
}

func decodeLibraryTrashPurgeConfirmParams(raw json.RawMessage) (libraryTrashPurgeConfirmParams, []document.PurgeTrashTarget, []string, error) {
	var params libraryTrashPurgeConfirmParams
	if err := json.Unmarshal(raw, &params); err != nil || !validAgentGalleryOpaqueID(params.TenantID) {
		return libraryTrashPurgeConfirmParams{}, nil, nil, errors.New("invalid library trash purge parameters")
	}
	if !validAgentLibraryStateToken(params.EligibleDigest) {
		return libraryTrashPurgeConfirmParams{}, nil, nil, errors.New("invalid library trash purge eligible digest")
	}
	if params.PurgeAll {
		if len(params.Targets) > 0 || !validAgentLibraryStateToken(params.SnapshotToken) {
			return libraryTrashPurgeConfirmParams{}, nil, nil, errors.New("conflicting library trash purge parameters")
		}
		return params, nil, nil, nil
	}
	if params.SnapshotToken != "" || len(params.Targets) == 0 || len(params.Targets) > document.MaxBatchDocumentIDs {
		return libraryTrashPurgeConfirmParams{}, nil, nil, errors.New("invalid library trash purge targets")
	}
	targets := make([]document.PurgeTrashTarget, 0, len(params.Targets))
	docIDs := make([]string, 0, len(params.Targets))
	for _, item := range params.Targets {
		parsedAt, err := time.Parse(time.RFC3339Nano, item.ExpectedTrashedAt)
		if err != nil || parsedAt.IsZero() {
			return libraryTrashPurgeConfirmParams{}, nil, nil, errors.New("invalid library trash purge timestamp")
		}
		targets = append(targets, document.PurgeTrashTarget{
			DocumentID:        item.DocumentID,
			ExpectedTrashedAt: parsedAt.UTC().Truncate(time.Microsecond),
		})
		docIDs = append(docIDs, item.DocumentID)
	}
	if _, err := document.NormalizeUniqueDocumentIDs(docIDs); err != nil {
		return libraryTrashPurgeConfirmParams{}, nil, nil, errors.New("invalid library trash purge target ids")
	}
	return params, targets, docIDs, nil
}

func (a *App) checkLibraryTrashPurgeTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	if strings.TrimSpace(req.SponsorAccountID) == "" {
		return fmt.Errorf("%w: missing sponsor account for library trash purge", ErrCliActionStateConflict)
	}
	params, _, docIDs, err := decodeLibraryTrashPurgeConfirmParams(req.Params)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrCliActionStateConflict, err)
	}
	svc := a.libraryDocsService()
	if svc == nil {
		return errors.New("library document service is unavailable")
	}
	plan, err := svc.PlanPurgeTrash(ctx, document.PlanPurgeTrashInput{
		AccountID:   req.SponsorAccountID,
		TenantID:    params.TenantID,
		PurgeAll:    params.PurgeAll,
		DocumentIDs: docIDs,
	})
	if errors.Is(err, document.ErrNotFound) {
		return fmt.Errorf("%w: library trash is no longer accessible", ErrCliActionStateConflict)
	}
	if err != nil {
		return err
	}
	if plan.EligibleCount == 0 {
		return fmt.Errorf("%w: no eligible trashed documents remain to purge", ErrCliActionStateConflict)
	}
	if !params.PurgeAll && len(plan.Targets) != len(params.Targets) {
		return fmt.Errorf("%w: selected trashed documents changed before approval", ErrCliActionStateConflict)
	}
	if params.PurgeAll && subtle.ConstantTimeCompare([]byte(plan.SnapshotToken), []byte(params.SnapshotToken)) != 1 {
		return fmt.Errorf("%w: library trash snapshot changed before approval", ErrCliActionStateConflict)
	}
	if subtle.ConstantTimeCompare([]byte(plan.EligibleDigest), []byte(params.EligibleDigest)) != 1 {
		return fmt.Errorf("%w: library trash eligibility changed before approval", ErrCliActionStateConflict)
	}
	if req.ExpectedStateVersion == "" || subtle.ConstantTimeCompare([]byte(plan.StateVersion), []byte(req.ExpectedStateVersion)) != 1 {
		return fmt.Errorf("%w: library trash changed before approval", ErrCliActionStateConflict)
	}
	return nil
}

func (a *App) executeLibraryTrashPurge(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	if strings.TrimSpace(req.SponsorAccountID) == "" {
		return cliActionFailed("missing sponsor account for library trash purge")
	}
	params, targets, _, err := decodeLibraryTrashPurgeConfirmParams(req.Params)
	if err != nil {
		return cliActionFailed(err.Error())
	}
	if decTenant := strings.TrimSpace(decision.TenantID); decTenant != "" && decTenant != params.TenantID {
		return cliActionFailed("library trash purge tenant mismatch")
	}
	svc := a.libraryDocsService()
	if svc == nil {
		return cliActionFailed("library document service is unavailable")
	}
	purgeInput := document.PurgeTrashInput{
		AccountID:              req.SponsorAccountID,
		TenantID:               params.TenantID,
		ExpectedEligibleDigest: params.EligibleDigest,
	}
	if params.PurgeAll {
		purgeInput.PurgeAll = true
		purgeInput.ExpectedSnapshotToken = params.SnapshotToken
	} else {
		purgeInput.Targets = targets
		purgeInput.TargetsPresent = true
	}
	result, err := svc.PurgeTrash(ctx, purgeInput)
	if err != nil {
		if errors.Is(err, document.ErrTrashSnapshotChanged) || errors.Is(err, document.ErrVersionConflict) {
			return cliActionFailed("state_conflict: library trash changed before approval")
		}
		if errors.Is(err, document.ErrNotFound) {
			return cliActionFailed("state_conflict: library trash is no longer accessible")
		}
		if errors.Is(err, document.ErrInvalidInput) {
			return cliActionFailed("library trash purge parameters are invalid")
		}
		return cliActionFailed("library trash purge could not complete")
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"tenant_id":         params.TenantID,
			"purge_all":         params.PurgeAll,
			"purged_documents":  result.PurgedDocuments,
			"freed_bytes":       result.FreedBytes,
			"skipped_documents": result.SkippedDocuments,
		},
	}, nil
}

func formatLibraryTrashPurgeSummary(plan document.PurgeTrashPlan, purgeAll bool) string {
	scope := "selected trashed Documents"
	if purgeAll {
		scope = "all Library Trash Documents"
	}
	if plan.EligibleCount == 0 {
		return fmt.Sprintf("No eligible Documents to purge in %s (%d protected)", scope, plan.ProtectedCount)
	}
	return fmt.Sprintf("Permanently purge %d eligible Document(s) from %s (reclaiming ~%d bytes; %d protected skipped)",
		plan.EligibleCount, scope, plan.ReclaimableBytes, plan.ProtectedCount)
}

func extractActiveMoveTargetTitles(targets []document.LibraryTrashMovePlanTarget) []string {
	out := make([]string, 0, len(targets))
	for _, t := range targets {
		if t.Status == "active" {
			out = append(out, t.Title)
		}
	}
	return out
}

func extractEligiblePurgeTargetTitles(targets []document.PurgeTrashPlanTarget) []string {
	out := make([]string, 0, len(targets))
	for _, t := range targets {
		if t.Eligible {
			out = append(out, t.Title)
		}
	}
	return out
}

func selectMoveDryRunTarget(targets []document.LibraryTrashMovePlanTarget, fallbackID string) (string, string) {
	for _, t := range targets {
		if t.Status == "active" {
			name := sanitizeAgentLibraryText(t.Title, 200)
			if name == "" {
				name = t.DocumentID
			}
			return t.DocumentID, name
		}
	}
	if len(targets) > 0 {
		name := sanitizeAgentLibraryText(targets[0].Title, 200)
		if name == "" {
			name = targets[0].DocumentID
		}
		return targets[0].DocumentID, name
	}
	return fallbackID, ""
}

func selectEligiblePurgeDryRunTarget(targets []document.PurgeTrashPlanTarget, fallbackID string) (string, string) {
	for _, t := range targets {
		if t.Eligible {
			name := sanitizeAgentLibraryText(t.Title, 200)
			if name == "" {
				name = t.DocumentID
			}
			return t.DocumentID, name
		}
	}
	return fallbackID, ""
}

func formatSampleDocumentTitles(titles []string, totalCount int) string {
	return formatSampleDocumentTitlesWithBudget(titles, totalCount, 220)
}

func formatSampleDocumentTitlesWithBudget(titles []string, totalCount, maxTotalRunes int) string {
	if len(titles) == 0 || maxTotalRunes <= 0 {
		return ""
	}
	const (
		maxItems     = 5
		maxItemRunes = 60
	)
	cleaned := make([]string, 0, min(len(titles), maxItems))
	for _, raw := range titles {
		if len(cleaned) >= maxItems {
			break
		}
		if s := sanitizeAgentLibraryText(raw, maxItemRunes); s != "" {
			cleaned = append(cleaned, s)
		}
	}
	if len(cleaned) == 0 {
		return ""
	}
	effectiveTotal := max(totalCount, len(titles))
	if effectiveTotal < len(cleaned) {
		effectiveTotal = len(cleaned)
	}
	moreSuffix := func(shown int) string {
		if effectiveTotal > shown {
			return fmt.Sprintf(" (+%d more)", effectiveTotal-shown)
		}
		return ""
	}

	selected := make([]string, 0, len(cleaned))
	usedRunes := 0
	for _, title := range cleaned {
		nextShown := len(selected) + 1
		suffix := moreSuffix(nextShown)
		suffixRunes := utf8.RuneCountInString(suffix)
		sepRunes := 0
		if len(selected) > 0 {
			sepRunes = 2 // ", "
		}
		titleRunes := utf8.RuneCountInString(title)
		if usedRunes+sepRunes+titleRunes+suffixRunes <= maxTotalRunes {
			selected = append(selected, title)
			usedRunes += sepRunes + titleRunes
			continue
		}
		if len(selected) == 0 {
			avail := maxTotalRunes - suffixRunes
			if avail <= 0 {
				return strings.TrimSpace(suffix)
			}
			clipped := truncateRunesStr(title, avail)
			if clipped != "" {
				selected = append(selected, clipped)
			}
		}
		break
	}
	if len(selected) == 0 {
		return strings.TrimSpace(moreSuffix(0))
	}
	return strings.Join(selected, ", ") + moreSuffix(len(selected))
}
