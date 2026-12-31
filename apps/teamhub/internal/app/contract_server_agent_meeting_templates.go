package app

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const cliActionCodeMeetingsTemplatesDelete = "meetings.templates.delete"

var (
	agentMeetingTemplateSectionAllowedFields = map[string]struct{}{
		"key":           {},
		"heading_en":    {},
		"heading_zh_cn": {},
		"guidance":      {},
	}
	agentMeetingTemplateCreateAllowedFields = map[string]struct{}{
		"slug":                   {},
		"name_en":                {},
		"name_zh_cn":             {},
		"description_en":         {},
		"description_zh_cn":      {},
		"sections":               {},
		"prompt_instructions":    {},
		"allowed_variables":      {},
		"default_length_mode":    {},
		"is_favorite":            {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingTemplateUpdateAllowedFields = map[string]struct{}{
		"name_en":                {},
		"name_zh_cn":             {},
		"description_en":         {},
		"description_zh_cn":      {},
		"sections":               {},
		"prompt_instructions":    {},
		"allowed_variables":      {},
		"default_length_mode":    {},
		"is_favorite":            {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingTemplateDeleteAllowedFields = map[string]struct{}{
		"rationale":              {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingTemplateFavoriteAllowedFields = map[string]struct{}{
		"is_favorite":            {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
)

type meetingTemplateDeleteIdempotencyParams struct {
	TenantID   string `json:"tenant_id"`
	TemplateID string `json:"template_id"`
}

type meetingTemplateDeleteConfirmParams struct {
	TenantID              string `json:"tenant_id"`
	TemplateID            string `json:"template_id"`
	ExpectedCascadeDigest string `json:"expected_cascade_digest"`
	DefaultInPreferences  bool   `json:"default_in_preferences,omitempty"`
	SeriesDefaultsRemoved int    `json:"series_defaults_removed,omitempty"`
	SummaryConfigsReset   int    `json:"summary_configs_reset,omitempty"`
}

// registerMeetingTemplateCliActionHandlers binds the Meeting Summary Template
// Tier C confirmation executor (`meetings.templates.delete`) on the App's
// CliActionRegistry.
func (a *App) registerMeetingTemplateCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	if _, exists := a.cliActions.Lookup(cliActionCodeMeetingsTemplatesDelete); exists {
		return
	}
	_ = a.cliActions.Register(cliActionCodeMeetingsTemplatesDelete, a.meetingTemplateDeleteExecutor())
}

func (a *App) listAgentMeetingTemplates(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_templates_list", "Meeting summary templates")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting templates GET") {
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}
	templates, seriesDefaults, err := svc.ListTemplatesAgent(c.Request.Context(), auth.TenantID, ownerActorID)
	if a.writeAgentMeetingTemplatesError(c, "list agent meeting templates", err) {
		return
	}
	items := make([]teamhubagentapi.AgentMeetingSummaryTemplate, 0, len(templates))
	for _, tpl := range templates {
		items = append(items, projectAgentMeetingTemplate(tpl))
	}
	defaults := make([]teamhubagentapi.AgentMeetingSeriesTemplateDefault, 0, len(seriesDefaults))
	for _, d := range seriesDefaults {
		defaults = append(defaults, projectAgentMeetingSeriesDefault(d))
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentMeetingSummaryTemplateListResponse{
		Items:                    items,
		SeriesDefaults:           defaults,
		AllowedTemplateVariables: append([]string(nil), meetingworkspace.AllowedTemplateVariables...),
		StateVersion:             meetingworkspace.TemplateListStateVersion(templates, seriesDefaults),
	})
}

func (a *App) createAgentMeetingTemplate(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_templates_create", "Meeting summary template create")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting templates POST") {
		return
	}
	var req teamhubagentapi.AgentMeetingSummaryTemplateCreateRequest
	if !a.decodeAgentMeetingStrictJSON(c, agentMeetingTemplateMaxBytes, false, strictJSONObjectSpec{
		allowedKeys:  agentMeetingTemplateCreateAllowedFields,
		requiredKeys: []string{"slug", "name_en"},
		objectArrays: map[string]strictJSONObjectSpec{
			"sections": {
				allowedKeys:  agentMeetingTemplateSectionAllowedFields,
				requiredKeys: []string{"key", "heading_en"},
			},
		},
		stringArrays: map[string]struct{}{"allowed_variables": {}},
	}, &req) {
		return
	}
	operationID, ok := resolveAgentMeetingOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	createInput := toDomainCreateTemplateInput(req)
	if err := meetingworkspace.ValidateCreateTemplateAgent(createInput); err != nil {
		a.writeAgentMeetingTemplatesError(c, "validate create agent meeting template", err)
		return
	}
	normalizedSlug := strings.ToLower(strings.TrimSpace(req.Slug))
	if expectedVersion != "" && !meetingworkspace.ValidTemplateSlugStateVersion(normalizedSlug, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mtplslug1 state token for slug")
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		existing, err := svc.InspectTemplateSlugAgent(c.Request.Context(), auth.TenantID, ownerActorID, normalizedSlug)
		if a.writeAgentMeetingTemplatesError(c, "inspect template slug for create dry-run", err) {
			return
		}
		liveVersion := meetingworkspace.TemplateSlugStateVersion(normalizedSlug, existing)
		if !a.verifyAgentMeetingStateVersion(c, expectedVersion, liveVersion, "Meeting summary template slug") {
			return
		}
		if existing != nil {
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeConflict, "A summary template with this slug already exists")
			return
		}
		lengthMode := createInput.DefaultLengthMode
		if lengthMode == "" {
			lengthMode = string(meetingworkspace.LengthModeStandard)
		}
		namePreview := sanitizeAgentMeetingPreviewText(createInput.NameEn, 120)
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_templates_create",
			AffectedCount:        1,
			ExpectedStateVersion: liveVersion,
			RiskFlags:            []teamhubagentapi.AgentDryRunRiskFlag{teamhubagentapi.AgentDryRunRiskFlagMetadataChange},
			ResourceType:         "meeting_summary_template",
			TargetID:             normalizedSlug,
			TargetName:           namePreview,
			StateBefore:          "absent",
			StateAfter:           "created",
			Summary:              fmt.Sprintf("Create custom meeting summary template %q (slug %s, length %s, %d sections)", namePreview, normalizedSlug, lengthMode, len(createInput.Sections)),
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("slug", "", normalizedSlug),
				dryRunDiffChange("name_en", "", namePreview),
				dryRunDiffChange("default_length_mode", "", lengthMode),
				dryRunDiffChange("sections_count", "0", strconv.Itoa(len(createInput.Sections))),
				dryRunDiffChange("is_favorite", "false", strconv.FormatBool(createInput.IsFavorite)),
			},
		})
		return
	}

	created, err := svc.CreateTemplateAgent(c.Request.Context(), meetingworkspace.CreateTemplateAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		Template:             createInput,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingTemplatesError(c, "create agent meeting template", err) {
		return
	}
	c.JSON(http.StatusCreated, projectAgentMeetingTemplate(created))
}

func (a *App) updateAgentMeetingTemplate(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_templates_update", "Meeting summary template update")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting template PATCH") {
		return
	}
	templateID, ok := a.parseAgentMeetingTemplateIDParam(c)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMeetingSummaryTemplateUpdateRequest
	if !a.decodeAgentMeetingStrictJSON(c, agentMeetingTemplateMaxBytes, false, strictJSONObjectSpec{
		allowedKeys: agentMeetingTemplateUpdateAllowedFields,
		objectArrays: map[string]strictJSONObjectSpec{
			"sections": {
				allowedKeys:  agentMeetingTemplateSectionAllowedFields,
				requiredKeys: []string{"key", "heading_en"},
			},
		},
		stringArrays: map[string]struct{}{"allowed_variables": {}},
	}, &req) {
		return
	}
	if req.NameEn == nil &&
		req.NameZhCn == nil &&
		req.DescriptionEn == nil &&
		req.DescriptionZhCn == nil &&
		req.Sections == nil &&
		req.PromptInstructions == nil &&
		req.AllowedVariables == nil &&
		req.DefaultLengthMode == nil &&
		req.IsFavorite == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Specify at least one template field to update")
		return
	}
	operationID, ok := resolveAgentMeetingOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	if expectedVersion != "" && !meetingworkspace.ValidTemplateStateVersion(templateID, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mtpl1 state token for templateId")
		return
	}
	patch := toDomainUpdateTemplateInput(req)
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		if meetingworkspace.IsBuiltinTemplate(templateID) {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Built-in summary templates cannot be modified or deleted")
			return
		}
		inspection, err := svc.InspectTemplateAgent(c.Request.Context(), auth.TenantID, ownerActorID, templateID)
		if a.writeAgentMeetingTemplatesError(c, "inspect template for update dry-run", err) {
			return
		}
		if !a.verifyAgentMeetingStateVersion(c, expectedVersion, inspection.StateVersion, "Meeting summary template") {
			return
		}
		next, err := meetingworkspace.ApplyTemplatePatchPure(inspection.Template, patch)
		if a.writeAgentMeetingTemplatesError(c, "validate template patch for dry-run", err) {
			return
		}
		a.writeAgentDryRunPlan(c, auth, buildAgentTemplateUpdateDryRunSpec(inspection.Template, next, inspection.StateVersion))
		return
	}

	updated, err := svc.UpdateTemplateAgent(c.Request.Context(), meetingworkspace.UpdateTemplateAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		TemplateID:           templateID,
		Patch:                patch,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingTemplatesError(c, "update agent meeting template", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingTemplate(updated))
}

func (a *App) setAgentMeetingTemplateFavorite(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_templates_favorite", "Meeting summary template favorite")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting template favorite PUT") {
		return
	}
	templateID, ok := a.parseAgentMeetingTemplateIDParam(c)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMeetingSummaryTemplateFavoriteRequest
	if !a.decodeAgentMeetingStrictJSON(c, agentMeetingSeriesDefMaxBytes, false, strictJSONObjectSpec{
		allowedKeys:  agentMeetingTemplateFavoriteAllowedFields,
		requiredKeys: []string{"is_favorite"},
	}, &req) {
		return
	}
	operationID, ok := resolveAgentMeetingOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	if expectedVersion != "" && !meetingworkspace.ValidTemplateStateVersion(templateID, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mtpl1 state token for templateId")
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		inspection, err := svc.InspectTemplateAgent(c.Request.Context(), auth.TenantID, ownerActorID, templateID)
		if a.writeAgentMeetingTemplatesError(c, "inspect template for favorite dry-run", err) {
			return
		}
		if !a.verifyAgentMeetingStateVersion(c, expectedVersion, inspection.StateVersion, "Meeting summary template") {
			return
		}
		tpl := inspection.Template
		willMutate := tpl.IsFavorite != req.IsFavorite
		affectedCount := 0
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		verb := "Pin"
		if !req.IsFavorite {
			verb = "Unpin"
		}
		namePreview := sanitizeAgentMeetingPreviewText(tpl.Name.En, 120)
		summary := fmt.Sprintf("Template %s (%s) already has is_favorite=%t (no-op)", tpl.ID, namePreview, req.IsFavorite)
		if willMutate {
			affectedCount = 1
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
			summary = fmt.Sprintf("%s meeting summary template %s (%s)", verb, tpl.ID, namePreview)
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_templates_favorite",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: inspection.StateVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "meeting_summary_template",
			TargetID:             tpl.ID,
			TargetName:           namePreview,
			StateBefore:          "favorite=" + strconv.FormatBool(tpl.IsFavorite),
			StateAfter:           "favorite=" + strconv.FormatBool(req.IsFavorite),
			Summary:              summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("is_favorite", strconv.FormatBool(tpl.IsFavorite), strconv.FormatBool(req.IsFavorite)),
			},
		})
		return
	}

	updated, err := svc.SetTemplateFavoriteAgent(c.Request.Context(), meetingworkspace.SetTemplateFavoriteAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		TemplateID:           templateID,
		IsFavorite:           req.IsFavorite,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingTemplatesError(c, "set agent meeting template favorite", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingTemplate(updated))
}

func (a *App) deleteAgentMeetingTemplate(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_templates_delete", "Meeting summary template delete")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting template DELETE") {
		return
	}
	sponsorAccountID := strings.TrimSpace(auth.SponsorAccountID)
	if sponsorAccountID == "" || sponsorAccountID != ownerAccountID {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Meeting summary template deletion requires a matching bound Sponsor account")
		return
	}
	templateID, ok := a.parseAgentMeetingTemplateIDParam(c)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMeetingSummaryTemplateDeleteRequest
	if !a.decodeAgentMeetingStrictJSON(c, agentMeetingTemplateDelMaxBytes, true, strictJSONObjectSpec{
		allowedKeys: agentMeetingTemplateDeleteAllowedFields,
	}, &req) {
		return
	}
	if req.Rationale != nil {
		trimmed := strings.TrimSpace(*req.Rationale)
		if !utf8.ValidString(*req.Rationale) || strings.ContainsRune(*req.Rationale, '\x00') ||
			trimmed == "" || utf8.RuneCountInString(trimmed) > agentMeetingMaxRationaleRunes {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "rationale must be 1 to 240 valid UTF-8 characters without NUL bytes")
			return
		}
	}
	operationID, ok := resolveAgentMeetingOperationID(c, req.OperationId)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be valid and match any X-TeamHub-Operation-Id or Idempotency-Key header")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	if expectedVersion != "" && !meetingworkspace.ValidTemplateStateVersion(templateID, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mtpl1 state token for templateId")
		return
	}

	idemParamsBytes, err := json.Marshal(meetingTemplateDeleteIdempotencyParams{
		TenantID:   auth.TenantID,
		TemplateID: templateID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare template deletion confirmation")
		return
	}
	var sharedKey *idempotency.Key
	if operationID != "" {
		k := idempotency.AccountKey(ownerAccountID, meetingworkspace.MeetingWorkspaceAgentIdempotencyOperation(auth.TenantID), operationID)
		sharedKey = &k
	}
	rationaleHash := sha256.Sum256([]byte(derefString(req.Rationale)))
	fpBytes, err := json.Marshal(struct {
		Version                 string `json:"v"`
		Action                  string `json:"action"`
		TenantID                string `json:"tenant_id"`
		AgentActorID            string `json:"agent_actor_id"`
		OwnerActorID            string `json:"owner_actor_id"`
		TemplateID              string `json:"template_id"`
		HasRationale            bool   `json:"has_rationale"`
		RationaleSHA256         string `json:"rationale_sha256"`
		HasExpectedStateVersion bool   `json:"has_expected_state_version"`
		ExpectedStateVersion    string `json:"expected_state_version"`
	}{
		Version:                 "mtpl_del_fp_v1",
		Action:                  "meetings_templates_delete",
		TenantID:                auth.TenantID,
		AgentActorID:            auth.AgentActorID,
		OwnerActorID:            ownerActorID,
		TemplateID:              templateID,
		HasRationale:            req.Rationale != nil,
		RationaleSHA256:         fmt.Sprintf("%x", rationaleHash),
		HasExpectedStateVersion: req.ExpectedStateVersion != nil,
		ExpectedStateVersion:    expectedVersion,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare template deletion confirmation")
		return
	}

	replaySpec := CliConfirmationSpec{
		ActionCode:           cliActionCodeMeetingsTemplatesDelete,
		Domain:               "meetings",
		RiskLevel:            typedcard.CliActionRiskLevelHigh,
		Params:               idemParamsBytes,
		IdempotencyParams:    idemParamsBytes,
		AgentRationale:       derefString(req.Rationale),
		RiskFlags:            []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:          operationID,
		SharedIdempotencyKey: sharedKey,
		RequestFingerprint:   string(fpBytes),
		ExcludeExpectedStateVersionFromIdempotencyHash: true,
	}

	// #3226 ordering invariant: resolve room-agent and shared idempotency
	// replays or payload conflicts BEFORE live-state existence or built-in
	// checks so retries remain deterministic after deletion or drift. Any
	// replayed pending card still carries its frozen ExpectedCascadeDigest, so
	// subsequent cascade drift fails closed at Sponsor approval with
	// state_conflict and 0 deletions.
	if !derefBool(req.DryRun) && operationID != "" && a.tryWriteCliConfirmationReplay(c, auth, replaySpec) {
		return
	}

	if meetingworkspace.IsBuiltinTemplate(templateID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Built-in summary templates cannot be modified or deleted")
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}
	inspection, err := svc.InspectTemplateAgent(c.Request.Context(), auth.TenantID, ownerActorID, templateID)
	if a.writeAgentMeetingTemplatesError(c, "inspect agent meeting template for delete", err) {
		return
	}
	if !a.verifyAgentMeetingStateVersion(c, expectedVersion, inspection.StateVersion, "Meeting summary template") {
		return
	}

	tpl := inspection.Template
	targetName := sanitizeAgentMeetingPreviewText(tpl.Name.En, 120)
	if targetName == "" {
		targetName = tpl.ID
	}
	affectedCount := 1 + inspection.SeriesDefaultCount + inspection.SummaryConfigCount
	if inspection.IsDefaultInPreferences {
		affectedCount++
	}
	summary := fmt.Sprintf("Permanently delete custom meeting summary template %s (%s)", tpl.ID, targetName)
	if inspection.IsDefaultInPreferences || inspection.SeriesDefaultCount > 0 || inspection.SummaryConfigCount > 0 {
		summary = fmt.Sprintf(
			"Permanently delete custom meeting summary template %s (%s); resets default=%t, removes %d series default(s), resets %d summary config(s)",
			tpl.ID,
			targetName,
			inspection.IsDefaultInPreferences,
			inspection.SeriesDefaultCount,
			inspection.SummaryConfigCount,
		)
	}

	if derefBool(req.DryRun) {
		changes := []teamhubagentapi.AgentDryRunDiffChange{
			dryRunDiffChange("template_id", tpl.ID, "(deleted)"),
			dryRunDiffChange("slug", tpl.Slug, "(deleted)"),
			dryRunDiffChange("name_en", targetName, "(deleted)"),
			dryRunDiffChange("default_in_preferences", strconv.FormatBool(inspection.IsDefaultInPreferences), "false"),
			dryRunDiffChange("series_defaults_removed", strconv.Itoa(inspection.SeriesDefaultCount), "0"),
			dryRunDiffChange("summary_configs_reset", strconv.Itoa(inspection.SummaryConfigCount), "0"),
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_templates_delete",
			RequiresConfirmation: true,
			AffectedCount:        affectedCount,
			ExpectedStateVersion: inspection.StateVersion,
			RiskFlags: []teamhubagentapi.AgentDryRunRiskFlag{
				teamhubagentapi.AgentDryRunRiskFlagDestructive,
				teamhubagentapi.AgentDryRunRiskFlagIrreversible,
				teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
			},
			ResourceType: "meeting_summary_template",
			TargetID:     tpl.ID,
			TargetName:   targetName,
			StateBefore:  "active",
			StateAfter:   "deleted",
			Summary:      summary,
			Changes:      changes,
		})
		return
	}

	fullParamsBytes, err := json.Marshal(meetingTemplateDeleteConfirmParams{
		TenantID:              auth.TenantID,
		TemplateID:            tpl.ID,
		ExpectedCascadeDigest: inspection.CascadeDigest,
		DefaultInPreferences:  inspection.IsDefaultInPreferences,
		SeriesDefaultsRemoved: inspection.SeriesDefaultCount,
		SummaryConfigsReset:   inspection.SummaryConfigCount,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare template deletion confirmation")
		return
	}
	replaySpec.Params = fullParamsBytes
	replaySpec.ExpectedStateVersion = inspection.StateVersion
	replaySpec.FrozenDiff = []typedcard.CliActionDiffItem{
		{Field: "template_id", Before: tpl.ID, After: "(deleted)"},
		{Field: "slug", Before: tpl.Slug, After: "(deleted)"},
		{Field: "name_en", Before: targetName, After: "(deleted)"},
		{Field: "default_in_preferences", Before: strconv.FormatBool(inspection.IsDefaultInPreferences), After: "false"},
		{Field: "series_defaults_removed", Before: strconv.Itoa(inspection.SeriesDefaultCount), After: "0"},
		{Field: "summary_configs_reset", Before: strconv.Itoa(inspection.SummaryConfigCount), After: "0"},
	}
	replaySpec.TargetSummary = summary
	replaySpec.ActionSummary = summary
	replaySpec.CommandPreview = "teamhub meetings templates delete " + tpl.ID
	a.createAndWriteCliConfirmation(c, auth, replaySpec)
}

func (a *App) meetingTemplateDeleteExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: a.checkMeetingTemplateDeleteTOCTOU,
		execute:     a.executeMeetingTemplateDelete,
	}
}

func (a *App) checkMeetingTemplateDeleteTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params meetingTemplateDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		!meetingworkspace.ValidCaptureID(params.TenantID) ||
		!meetingworkspace.ValidTemplateID(params.TemplateID) ||
		!meetingworkspace.ValidTemplateDeleteCascadeDigest(params.ExpectedCascadeDigest) ||
		strings.TrimSpace(req.SponsorActorID) == "" {
		return fmt.Errorf("%w: invalid meeting template delete parameters", ErrCliActionStateConflict)
	}
	if meetingworkspace.IsBuiltinTemplate(params.TemplateID) {
		return fmt.Errorf("%w: built-in summary templates cannot be deleted", ErrCliActionStateConflict)
	}
	svc := a.meetingTemplatesAgentService()
	if svc == nil {
		return errors.New("meeting workspace service is unavailable")
	}
	inspection, err := svc.InspectTemplateAgent(ctx, params.TenantID, req.SponsorActorID, params.TemplateID)
	if errors.Is(err, meetingworkspace.ErrNotFound) || errors.Is(err, meetingworkspace.ErrOwnerUnavailable) {
		return fmt.Errorf("%w: meeting summary template is no longer accessible", ErrCliActionStateConflict)
	}
	if err != nil {
		return err
	}
	if req.ExpectedStateVersion == "" || subtle.ConstantTimeCompare([]byte(inspection.StateVersion), []byte(req.ExpectedStateVersion)) != 1 {
		return fmt.Errorf("%w: meeting summary template changed before approval", ErrCliActionStateConflict)
	}
	if subtle.ConstantTimeCompare([]byte(inspection.CascadeDigest), []byte(params.ExpectedCascadeDigest)) != 1 {
		return fmt.Errorf("%w: meeting summary template cascade impact changed before approval", ErrCliActionStateConflict)
	}
	return nil
}

func (a *App) executeMeetingTemplateDelete(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params meetingTemplateDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		!meetingworkspace.ValidCaptureID(params.TenantID) ||
		!meetingworkspace.ValidTemplateID(params.TemplateID) ||
		!meetingworkspace.ValidTemplateDeleteCascadeDigest(params.ExpectedCascadeDigest) ||
		strings.TrimSpace(req.SponsorActorID) == "" {
		return cliActionFailed("invalid meeting template delete parameters")
	}
	if decTenant := strings.TrimSpace(decision.TenantID); decTenant != "" && decTenant != params.TenantID {
		return cliActionFailed("meeting template delete tenant mismatch")
	}
	if meetingworkspace.IsBuiltinTemplate(params.TemplateID) {
		return cliActionFailed("built-in summary templates cannot be deleted")
	}
	svc := a.meetingTemplatesAgentService()
	if svc == nil {
		return cliActionFailed("meeting workspace service is unavailable")
	}
	res, err := svc.DeleteTemplateAgent(ctx, params.TenantID, req.SponsorActorID, params.TemplateID, req.ExpectedStateVersion, params.ExpectedCascadeDigest)
	if err != nil {
		if errors.Is(err, meetingworkspace.ErrVersionConflict) {
			return cliActionFailed("state_conflict: meeting summary template or cascade impact changed before approval")
		}
		if errors.Is(err, meetingworkspace.ErrNotFound) || errors.Is(err, meetingworkspace.ErrOwnerUnavailable) {
			return cliActionFailed("state_conflict: meeting summary template is no longer accessible")
		}
		if errors.Is(err, meetingworkspace.ErrBuiltinTemplateImmutable) {
			return cliActionFailed("built-in summary templates cannot be deleted")
		}
		return cliActionFailed("meeting summary template delete could not complete")
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"tenant_id":               params.TenantID,
			"template_id":             params.TemplateID,
			"deleted":                 true,
			"default_reset":           res.DefaultReset,
			"series_defaults_removed": res.SeriesDefaultsRemoved,
			"summary_configs_reset":   res.SummaryConfigsReset,
		},
	}, nil
}

func toDomainCreateTemplateInput(req teamhubagentapi.AgentMeetingSummaryTemplateCreateRequest) meetingworkspace.CreateTemplateInput {
	input := meetingworkspace.CreateTemplateInput{
		Slug:               req.Slug,
		NameEn:             req.NameEn,
		NameZhCN:           derefString(req.NameZhCn),
		DescriptionEn:      derefString(req.DescriptionEn),
		DescriptionZhCN:    derefString(req.DescriptionZhCn),
		PromptInstructions: derefString(req.PromptInstructions),
		IsFavorite:         derefBool(req.IsFavorite),
	}
	if req.Sections != nil {
		input.Sections = toDomainAgentTemplateSections(*req.Sections)
	}
	if req.AllowedVariables != nil {
		input.AllowedVariables = append([]string(nil), *req.AllowedVariables...)
	}
	if req.DefaultLengthMode != nil {
		input.DefaultLengthMode = string(*req.DefaultLengthMode)
	}
	return input
}

func toDomainUpdateTemplateInput(req teamhubagentapi.AgentMeetingSummaryTemplateUpdateRequest) meetingworkspace.UpdateTemplateInput {
	input := meetingworkspace.UpdateTemplateInput{
		NameEn:             req.NameEn,
		NameZhCN:           req.NameZhCn,
		DescriptionEn:      req.DescriptionEn,
		DescriptionZhCN:    req.DescriptionZhCn,
		PromptInstructions: req.PromptInstructions,
		AllowedVariables:   req.AllowedVariables,
		IsFavorite:         req.IsFavorite,
	}
	if req.Sections != nil {
		secs := toDomainAgentTemplateSections(*req.Sections)
		input.Sections = &secs
	}
	if req.DefaultLengthMode != nil {
		v := string(*req.DefaultLengthMode)
		input.DefaultLengthMode = &v
	}
	return input
}

func toDomainAgentTemplateSections(items []teamhubagentapi.AgentMeetingSummaryTemplateSection) []meetingworkspace.TemplateSection {
	out := make([]meetingworkspace.TemplateSection, 0, len(items))
	for _, item := range items {
		out = append(out, meetingworkspace.TemplateSection{
			Key:         item.Key,
			HeadingEn:   item.HeadingEn,
			HeadingZhCN: derefString(item.HeadingZhCn),
			Guidance:    derefString(item.Guidance),
		})
	}
	return out
}

func buildAgentTemplateUpdateDryRunSpec(
	before, after meetingworkspace.Template,
	liveVersion string,
) agentDryRunPlanSpec {
	var changes []teamhubagentapi.AgentDryRunDiffChange
	changed := false
	if before.Name.En != after.Name.En {
		changed = true
		changes = append(changes, dryRunDiffChange("name_en", sanitizeAgentMeetingPreviewText(before.Name.En, 120), sanitizeAgentMeetingPreviewText(after.Name.En, 120)))
	}
	if before.Name.ZhCN != after.Name.ZhCN {
		changed = true
		changes = append(changes, dryRunDiffChange("name_zh_cn", sanitizeAgentMeetingPreviewText(before.Name.ZhCN, 120), sanitizeAgentMeetingPreviewText(after.Name.ZhCN, 120)))
	}
	if before.Description.En != after.Description.En {
		changed = true
		changes = append(changes, dryRunDiffChange("description_en", sanitizeAgentMeetingPreviewText(before.Description.En, 200), sanitizeAgentMeetingPreviewText(after.Description.En, 200)))
	}
	if before.Description.ZhCN != after.Description.ZhCN {
		changed = true
		changes = append(changes, dryRunDiffChange("description_zh_cn", sanitizeAgentMeetingPreviewText(before.Description.ZhCN, 200), sanitizeAgentMeetingPreviewText(after.Description.ZhCN, 200)))
	}
	if !slices.Equal(before.Sections, after.Sections) {
		changed = true
		changes = append(changes, dryRunDiffChange("sections_count", strconv.Itoa(len(before.Sections)), strconv.Itoa(len(after.Sections))))
	}
	if before.PromptInstructions != after.PromptInstructions {
		changed = true
		changes = append(changes, dryRunDiffChange("prompt_instructions", sanitizeAgentMeetingPreviewText(before.PromptInstructions, 200), sanitizeAgentMeetingPreviewText(after.PromptInstructions, 200)))
	}
	if !slices.Equal(before.AllowedVariables, after.AllowedVariables) {
		changed = true
		changes = append(changes, dryRunDiffChange("allowed_variables", strings.Join(before.AllowedVariables, ","), strings.Join(after.AllowedVariables, ",")))
	}
	if before.DefaultLengthMode != after.DefaultLengthMode {
		changed = true
		changes = append(changes, dryRunDiffChange("default_length_mode", string(before.DefaultLengthMode), string(after.DefaultLengthMode)))
	}
	if before.IsFavorite != after.IsFavorite {
		changed = true
		changes = append(changes, dryRunDiffChange("is_favorite", strconv.FormatBool(before.IsFavorite), strconv.FormatBool(after.IsFavorite)))
	}

	targetName := sanitizeAgentMeetingPreviewText(after.Name.En, 120)
	affectedCount := 0
	riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
	summary := fmt.Sprintf("Custom meeting summary template %s (%s) is unchanged (no-op)", before.ID, targetName)
	if changed {
		affectedCount = 1
		riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
		summary = fmt.Sprintf("Update custom meeting summary template %s (%s)", before.ID, targetName)
	}
	return agentDryRunPlanSpec{
		Action:               "meetings_templates_update",
		AffectedCount:        affectedCount,
		ExpectedStateVersion: liveVersion,
		RiskFlags:            riskFlags,
		ResourceType:         "meeting_summary_template",
		TargetID:             before.ID,
		TargetName:           targetName,
		StateBefore:          "active",
		StateAfter:           "active",
		Summary:              summary,
		Changes:              changes,
	}
}
