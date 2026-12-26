package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const cliActionCodeWikiAnnotationDelete = "wiki.annotations.delete"

type wikiAnnotationDeleteConfirmParams struct {
	AnnotationID string `json:"annotation_id"`
	TenantID     string `json:"tenant_id"`
	PageKey      string `json:"page_key"`
}

// registerWikiPersonalCliActionHandlers binds Wave 2 Personal Wiki Tier C
// confirmation executors on the App's CliActionRegistry.
func (a *App) registerWikiPersonalCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	if _, exists := a.cliActions.Lookup(cliActionCodeWikiAnnotationDelete); exists {
		return
	}
	_ = a.cliActions.Register(cliActionCodeWikiAnnotationDelete, a.wikiAnnotationDeleteExecutor())
}

func (a *App) listAgentWikiAnnotations(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_annotations_list", "Personal Wiki annotations")
	if !ok {
		return
	}
	redact, allowed := a.parseAndResolveAgentRedactQuery(c, auth)
	if !allowed {
		return
	}
	pageKey := strings.TrimSpace(c.Query("page_key"))
	if len(pageKey) > maxWikiPageKeyChars {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "page_key is too long")
		return
	}
	svc, ok := a.requireWikiPersonalService(c)
	if !ok {
		return
	}
	items, err := svc.ListWikiPageAnnotations(c.Request.Context(), ownerAccountID, auth.TenantID, pageKey)
	if a.writeAgentWikiPersonalError(c, "list agent Personal Wiki annotations", err) {
		return
	}
	out := make([]teamhubagentapi.AgentWikiAnnotation, 0, len(items))
	for _, item := range items {
		out = append(out, projectAgentWikiAnnotation(item, redact))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentWikiAnnotationListResponse{Items: out})
}

func (a *App) createAgentWikiAnnotation(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_annotations_add", "Personal Wiki annotation create")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWikiAnnotationCreateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	kind := document.WikiPageAnnotationKind(req.Kind)
	if strings.TrimSpace(req.PageKey) == "" || !kind.Valid() || strings.TrimSpace(req.Content) == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "page_key, valid kind, and non-empty content are required")
		return
	}
	svc, ok := a.requireWikiPersonalService(c)
	if !ok {
		return
	}
	created, err := svc.CreateWikiPageAnnotation(
		c.Request.Context(),
		ownerAccountID,
		auth.TenantID,
		document.CreateWikiPageAnnotationInput{
			PageKey:       req.PageKey,
			Kind:          kind,
			TargetSection: derefString(req.TargetSection),
			Content:       req.Content,
		},
	)
	if a.writeAgentWikiPersonalError(c, "create agent Personal Wiki annotation", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, projectAgentWikiAnnotation(created, false))
}

func (a *App) updateAgentWikiAnnotation(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_annotations_update", "Personal Wiki annotation update")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWikiAnnotationUpdateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	annotationID := strings.TrimSpace(req.AnnotationId)
	if annotationID == "" || len(annotationID) > 128 || strings.ContainsAny(annotationID, " \t\r\n") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "annotation_id is required")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	if req.Kind == nil && req.TargetSection == nil && req.Content == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Specify at least one field to update (kind, target_section, or content)")
		return
	}
	input := document.UpdateWikiPageAnnotationInput{
		TargetSection: req.TargetSection,
		Content:       req.Content,
	}
	if req.Kind != nil {
		kind := document.WikiPageAnnotationKind(*req.Kind)
		if !kind.Valid() {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "kind must be pinned_fact, correction, or archive_exclude")
			return
		}
		input.Kind = &kind
	}
	svc, ok := a.requireWikiPersonalService(c)
	if !ok {
		return
	}
	if derefBool(req.DryRun) || expectedVersion != "" {
		existing, err := svc.GetWikiPageAnnotation(c.Request.Context(), ownerAccountID, auth.TenantID, annotationID)
		if a.writeAgentWikiPersonalError(c, "inspect agent Personal Wiki annotation", err) {
			return
		}
		currentVersion := wikiAnnotationStateVersion(existing)
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, currentVersion, "Personal Wiki annotation") {
			return
		}
		if derefBool(req.DryRun) {
			changes := make([]teamhubagentapi.AgentDryRunDiffChange, 0, 3)
			changed := false
			nextKind := existing.Kind
			if input.Kind != nil {
				nextKind = *input.Kind
				if nextKind != existing.Kind {
					changed = true
				}
				changes = append(changes, dryRunDiffChange("kind", string(existing.Kind), string(nextKind)))
			}
			if input.TargetSection != nil {
				if *input.TargetSection != existing.TargetSection {
					changed = true
				}
				changes = append(changes, dryRunDiffChange("target_section", existing.TargetSection, *input.TargetSection))
			}
			if input.Content != nil {
				if *input.Content != existing.Content {
					changed = true
				}
				changes = append(changes, dryRunDiffChange("content", truncateRunesStr(SanitizeAgentSensitiveText(existing.Content), 160), truncateRunesStr(SanitizeAgentSensitiveText(*input.Content), 160)))
			}
			affectedCount := 0
			riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
			if changed {
				affectedCount = 1
				riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
			}
			a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
				Action:               "wiki_annotations_update",
				AffectedCount:        affectedCount,
				ExpectedStateVersion: currentVersion,
				RiskFlags:            riskFlags,
				ResourceType:         "wiki_annotation",
				TargetID:             existing.ID,
				TargetName:           existing.PageKey,
				StateBefore:          string(existing.Kind),
				StateAfter:           string(nextKind),
				Summary:              fmt.Sprintf("Update %s annotation %s on Wiki page %q", existing.Kind, existing.ID, existing.PageKey),
				Changes:              changes,
			})
			return
		}
	}
	updated, err := svc.UpdateWikiPageAnnotation(
		c.Request.Context(),
		ownerAccountID,
		auth.TenantID,
		annotationID,
		input,
	)
	if a.writeAgentWikiPersonalError(c, "update agent Personal Wiki annotation", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentWikiAnnotation(updated, false))
}

func (a *App) deleteAgentWikiAnnotation(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_annotations_delete", "Personal Wiki annotation delete")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWikiAnnotationDeleteRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	annotationID := strings.TrimSpace(req.AnnotationId)
	if annotationID == "" || len(annotationID) > 128 || strings.ContainsAny(annotationID, " \t\r\n") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Explicit annotation_id is required to delete an annotation")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	svc, ok := a.requireWikiPersonalService(c)
	if !ok {
		return
	}
	existing, err := svc.GetWikiPageAnnotation(c.Request.Context(), ownerAccountID, auth.TenantID, annotationID)
	if a.writeAgentWikiPersonalError(c, "preflight delete agent Personal Wiki annotation", err) {
		return
	}
	currentVersion := wikiAnnotationStateVersion(existing)
	if !a.verifyAgentExpectedStateVersion(c, expectedVersion, currentVersion, "Personal Wiki annotation") {
		return
	}
	summary := fmt.Sprintf("Delete %s annotation %s on Wiki page %q", existing.Kind, existing.ID, existing.PageKey)
	if derefBool(req.DryRun) {
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "wiki_annotations_delete",
			RequiresConfirmation: true,
			AffectedCount:        1,
			ExpectedStateVersion: currentVersion,
			RiskFlags: []teamhubagentapi.AgentDryRunRiskFlag{
				teamhubagentapi.AgentDryRunRiskFlagDestructive,
				teamhubagentapi.AgentDryRunRiskFlagIrreversible,
				teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
			},
			ResourceType: "wiki_annotation",
			TargetID:     existing.ID,
			TargetName:   existing.PageKey,
			StateBefore:  string(existing.Kind),
			StateAfter:   "deleted",
			Summary:      summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("annotation_id", existing.ID, "deleted"),
				dryRunDiffChange("page_key", existing.PageKey, existing.PageKey),
				dryRunDiffChange("kind", string(existing.Kind), "deleted"),
				dryRunDiffChange("content", truncateRunesStr(SanitizeAgentSensitiveText(existing.Content), 160), ""),
			},
		})
		return
	}
	paramsBytes, err := json.Marshal(wikiAnnotationDeleteConfirmParams{
		AnnotationID: existing.ID,
		TenantID:     auth.TenantID,
		PageKey:      existing.PageKey,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare Wiki annotation deletion confirmation")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodeWikiAnnotationDelete,
		Domain:               "wiki",
		RiskLevel:            "high",
		ExpectedStateVersion: currentVersion,
		Params:               paramsBytes,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "annotation_id", Before: existing.ID, After: "deleted"},
			{Field: "page_key", Before: existing.PageKey, After: existing.PageKey},
			{Field: "kind", Before: string(existing.Kind), After: "deleted"},
			{Field: "content", Before: truncateRunesStr(SanitizeAgentSensitiveText(existing.Content), 160), After: ""},
		},
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summary,
		ActionSummary:  summary,
		CommandPreview: fmt.Sprintf("teamhub wiki annotations delete %s", existing.ID),
		RiskFlags:      []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) wikiAnnotationDeleteExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: a.checkWikiAnnotationDeleteTOCTOU,
		execute:     a.executeWikiAnnotationDelete,
	}
}

func (a *App) checkWikiAnnotationDeleteTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params wikiAnnotationDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		strings.TrimSpace(params.AnnotationID) == "" ||
		strings.TrimSpace(params.TenantID) == "" {
		return fmt.Errorf("%w: invalid wiki annotation deletion parameters", ErrCliActionStateConflict)
	}
	svc := a.wikiPersonalService()
	if svc == nil {
		return errors.New("personal wiki service is unavailable")
	}
	existing, err := svc.GetWikiPageAnnotation(ctx, req.SponsorAccountID, params.TenantID, params.AnnotationID)
	if errors.Is(err, document.ErrNotFound) {
		return fmt.Errorf("%w: wiki annotation no longer exists", ErrCliActionStateConflict)
	}
	if err != nil {
		return err
	}
	if req.ExpectedStateVersion != "" && wikiAnnotationStateVersion(existing) != req.ExpectedStateVersion {
		return fmt.Errorf("%w: wiki annotation changed before approval", ErrCliActionStateConflict)
	}
	return nil
}

func (a *App) executeWikiAnnotationDelete(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params wikiAnnotationDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		strings.TrimSpace(params.AnnotationID) == "" ||
		strings.TrimSpace(params.TenantID) == "" {
		return cliActionFailed("invalid wiki annotation deletion parameters")
	}
	if decTenant := strings.TrimSpace(decision.TenantID); decTenant != "" && decTenant != params.TenantID {
		return cliActionFailed("wiki annotation tenant mismatch")
	}
	svc := a.wikiPersonalService()
	if svc == nil {
		return cliActionFailed("personal wiki service is unavailable")
	}
	if err := svc.DeleteWikiPageAnnotation(ctx, req.SponsorAccountID, params.TenantID, params.AnnotationID); err != nil {
		if errors.Is(err, document.ErrNotFound) {
			return cliActionFailed("wiki annotation was already deleted or is no longer accessible")
		}
		if errors.Is(err, document.ErrInvalidInput) {
			return cliActionFailed("wiki annotation identifier is invalid")
		}
		return cliActionFailed("wiki annotation deletion could not complete")
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"annotation_id": params.AnnotationID,
			"page_key":      params.PageKey,
			"tenant_id":     params.TenantID,
			"deleted":       true,
		},
	}, nil
}

func wikiAnnotationStateVersion(item document.WikiPageAnnotation) string {
	payload := strings.Join([]string{
		item.ID,
		item.TenantID,
		item.OwnerActorID,
		item.PageKey,
		string(item.Kind),
		item.TargetSection,
		item.Content,
		item.UpdatedAt.UTC().Format(time.RFC3339Nano),
	}, "|")
	sum := sha256.Sum256([]byte(payload))
	return "wannov1:" + hex.EncodeToString(sum[:16])
}

func projectAgentWikiAnnotation(item document.WikiPageAnnotation, redact bool) teamhubagentapi.AgentWikiAnnotation {
	return teamhubagentapi.AgentWikiAnnotation{
		Id:               item.ID,
		TenantId:         item.TenantID,
		OwnerActorId:     item.OwnerActorID,
		PageKey:          item.PageKey,
		Kind:             teamhubagentapi.AgentWikiAnnotationKind(item.Kind),
		TargetSection:    sanitizeAgentWikiText(item.TargetSection, redact),
		Content:          sanitizeAgentWikiText(item.Content, redact),
		CreatedByActorId: item.CreatedByActorID,
		CreatedAt:        item.CreatedAt,
		UpdatedAt:        item.UpdatedAt,
	}
}
