package app

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var (
	agentMeetingPreferencesUpdateAllowedFields = map[string]struct{}{
		"auto_summarize_meetings":    {},
		"default_template_id":        {},
		"default_length_mode":        {},
		"auto_format_preference":     {},
		"self_speaker_profile":       {},
		"clear_self_speaker_profile": {},
		"dry_run":                    {},
		"expected_state_version":     {},
		"operation_id":               {},
	}
	agentMeetingAutoFormatAllowedFields = map[string]struct{}{
		"instructions": {},
		"variables":    {},
	}
	agentMeetingSelfSpeakerAllowedFields = map[string]struct{}{
		"display_name":       {},
		"default_speaker_id": {},
		"wiki_contact_id":    {},
	}
	agentMeetingSeriesDefaultSetAllowedFields = map[string]struct{}{
		"template_id":            {},
		"length_mode":            {},
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
	agentMeetingSeriesDefaultDeleteAllowedFields = map[string]struct{}{
		"dry_run":                {},
		"expected_state_version": {},
		"operation_id":           {},
	}
)

func (a *App) getAgentMeetingPreferences(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_preferences_get", "Meeting workspace preferences")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting preferences GET") {
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}
	prefs, err := svc.GetPreferencesAgent(c.Request.Context(), auth.TenantID, ownerActorID)
	if a.writeAgentMeetingTemplatesError(c, "read agent meeting preferences", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingWorkspacePreferences(prefs))
}

func (a *App) updateAgentMeetingPreferences(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_preferences_set", "Meeting workspace preferences update")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting preferences PUT") {
		return
	}
	var req teamhubagentapi.AgentMeetingWorkspacePreferencesUpdateRequest
	if !a.decodeAgentMeetingStrictJSON(c, agentMeetingPreferencesMaxBytes, false, strictJSONObjectSpec{
		allowedKeys: agentMeetingPreferencesUpdateAllowedFields,
		nestedObjects: map[string]strictJSONObjectSpec{
			"auto_format_preference": {
				allowedKeys:  agentMeetingAutoFormatAllowedFields,
				requiredKeys: []string{"instructions", "variables"},
				stringArrays: map[string]struct{}{"variables": {}},
			},
			"self_speaker_profile": {
				allowedKeys: agentMeetingSelfSpeakerAllowedFields,
			},
		},
	}, &req) {
		return
	}
	if req.ClearSelfSpeakerProfile != nil && !*req.ClearSelfSpeakerProfile {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "clear_self_speaker_profile must be true when provided")
		return
	}
	clearSelf := derefBool(req.ClearSelfSpeakerProfile)
	if clearSelf && req.SelfSpeakerProfile != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "clear_self_speaker_profile and self_speaker_profile are mutually exclusive")
		return
	}
	if req.AutoSummarizeMeetings == nil &&
		req.DefaultTemplateId == nil &&
		req.DefaultLengthMode == nil &&
		req.AutoFormatPreference == nil &&
		req.SelfSpeakerProfile == nil &&
		!clearSelf {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Specify at least one preference field to update")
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
	if expectedVersion != "" && !meetingworkspace.ValidPreferencesStateVersion(expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mpref1 state token")
		return
	}

	patch, errMsg := buildAgentPreferencesUpdateInput(req, clearSelf)
	if errMsg != "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, errMsg)
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		current, err := svc.GetPreferencesAgent(c.Request.Context(), auth.TenantID, ownerActorID)
		if a.writeAgentMeetingTemplatesError(c, "inspect agent meeting preferences for dry-run", err) {
			return
		}
		liveVersion := meetingworkspace.PreferencesStateVersion(current)
		if !a.verifyAgentMeetingStateVersion(c, expectedVersion, liveVersion, "Meeting workspace preferences") {
			return
		}
		resolvedTemplateID := current.DefaultTemplateID
		if patch.DefaultTemplateID != nil {
			tpl, err := svc.ResolveTemplateAgent(c.Request.Context(), auth.TenantID, ownerActorID, *patch.DefaultTemplateID)
			if errors.Is(err, meetingworkspace.ErrNotFound) {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "default_template_id does not reference an accessible summary template")
				return
			}
			if a.writeAgentMeetingTemplatesError(c, "validate default_template_id for preferences dry-run", err) {
				return
			}
			resolvedTemplateID = tpl.ID
		}
		if patch.SelfSpeakerProfileSet && patch.SelfSpeakerProfile != nil && patch.SelfSpeakerProfile.WikiContactID != "" {
			if err := svc.ValidateSpeakerContactReferences(c.Request.Context(), auth.TenantID, ownerActorID, patch.SelfSpeakerProfile.WikiContactID, ""); a.writeAgentMeetingTemplatesError(c, "validate self speaker contact for preferences dry-run", err) {
				return
			}
		}
		a.writeAgentDryRunPlan(c, auth, buildAgentPreferencesDryRunSpec(auth.TenantID, current, patch, resolvedTemplateID, liveVersion))
		return
	}

	saved, err := svc.UpdatePreferencesAgent(c.Request.Context(), meetingworkspace.UpdatePreferencesAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		Update:               patch,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingTemplatesError(c, "update agent meeting preferences", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingWorkspacePreferences(saved))
}

func buildAgentPreferencesUpdateInput(
	req teamhubagentapi.AgentMeetingWorkspacePreferencesUpdateRequest,
	clearSelf bool,
) (meetingworkspace.UpdatePreferencesInput, string) {
	input := meetingworkspace.UpdatePreferencesInput{
		AutoSummarizeMeetings: req.AutoSummarizeMeetings,
	}
	if req.DefaultTemplateId != nil {
		tplID := strings.TrimSpace(*req.DefaultTemplateId)
		if !meetingworkspace.ValidTemplateID(tplID) {
			return meetingworkspace.UpdatePreferencesInput{}, "default_template_id must be 1 to 128 valid identifier characters"
		}
		input.DefaultTemplateID = &tplID
	}
	if req.DefaultLengthMode != nil {
		mode := strings.TrimSpace(string(*req.DefaultLengthMode))
		if !meetingworkspace.ValidLengthMode(mode) {
			return meetingworkspace.UpdatePreferencesInput{}, "default_length_mode must be concise, standard, or detailed"
		}
		input.DefaultLengthMode = &mode
	}
	if req.AutoFormatPreference != nil {
		if utf8.RuneCountInString(req.AutoFormatPreference.Instructions) > meetingworkspace.MaxAutoFormatInstructionRunes {
			return meetingworkspace.UpdatePreferencesInput{}, "auto_format_preference.instructions exceeds maximum length"
		}
		if len(req.AutoFormatPreference.Variables) > len(meetingworkspace.AllowedTemplateVariables) {
			return meetingworkspace.UpdatePreferencesInput{}, "auto_format_preference.variables exceeds maximum count"
		}
		if err := meetingworkspace.ValidateTemplateVariables(req.AutoFormatPreference.Instructions, req.AutoFormatPreference.Variables); err != nil {
			return meetingworkspace.UpdatePreferencesInput{}, err.Error()
		}
		input.AutoFormatSet = true
		input.AutoFormatInstruction = req.AutoFormatPreference.Instructions
		input.AutoFormatVariables = append([]string(nil), req.AutoFormatPreference.Variables...)
	}
	if clearSelf {
		input.SelfSpeakerProfileSet = true
		input.SelfSpeakerProfile = nil
	} else if req.SelfSpeakerProfile != nil {
		p := &meetingworkspace.SelfSpeakerProfile{
			DisplayName:      strings.TrimSpace(derefString(req.SelfSpeakerProfile.DisplayName)),
			DefaultSpeakerID: strings.TrimSpace(derefString(req.SelfSpeakerProfile.DefaultSpeakerId)),
			WikiContactID:    strings.TrimSpace(derefString(req.SelfSpeakerProfile.WikiContactId)),
		}
		if p.DefaultSpeakerID != "" && !meetingworkspace.ValidSpeakerID(p.DefaultSpeakerID) {
			return meetingworkspace.UpdatePreferencesInput{}, "self_speaker_profile.default_speaker_id must be a valid speaker identifier"
		}
		if utf8.RuneCountInString(p.DisplayName) > meetingworkspace.MaxSpeakerDisplayNameRunes {
			return meetingworkspace.UpdatePreferencesInput{}, "self_speaker_profile.display_name exceeds maximum length"
		}
		if utf8.RuneCountInString(p.WikiContactID) > meetingworkspace.MaxWikiContactIDRunes {
			return meetingworkspace.UpdatePreferencesInput{}, "self_speaker_profile.wiki_contact_id exceeds maximum length"
		}
		input.SelfSpeakerProfileSet = true
		input.SelfSpeakerProfile = p
	}
	return input, ""
}

func buildAgentPreferencesDryRunSpec(
	tenantID string,
	current meetingworkspace.WorkspacePreferences,
	patch meetingworkspace.UpdatePreferencesInput,
	resolvedTemplateID string,
	liveVersion string,
) agentDryRunPlanSpec {
	var changes []teamhubagentapi.AgentDryRunDiffChange
	changed := false
	if patch.AutoSummarizeMeetings != nil {
		if *patch.AutoSummarizeMeetings != current.AutoSummarizeMeetings {
			changed = true
		}
		changes = append(changes, dryRunDiffChange(
			"auto_summarize_meetings",
			strconv.FormatBool(current.AutoSummarizeMeetings),
			strconv.FormatBool(*patch.AutoSummarizeMeetings),
		))
	}
	if patch.DefaultTemplateID != nil {
		if resolvedTemplateID != current.DefaultTemplateID {
			changed = true
		}
		changes = append(changes, dryRunDiffChange("default_template_id", current.DefaultTemplateID, resolvedTemplateID))
	}
	if patch.DefaultLengthMode != nil {
		if *patch.DefaultLengthMode != string(current.DefaultLengthMode) {
			changed = true
		}
		changes = append(changes, dryRunDiffChange("default_length_mode", string(current.DefaultLengthMode), *patch.DefaultLengthMode))
	}
	if patch.AutoFormatSet {
		afterInstr := strings.TrimSpace(patch.AutoFormatInstruction)
		if afterInstr != current.AutoFormatInstructions || strings.Join(patch.AutoFormatVariables, ",") != strings.Join(current.AutoFormatVariables, ",") {
			changed = true
		}
		changes = append(changes,
			dryRunDiffChange("auto_format_instructions", sanitizeAgentMeetingPreviewText(current.AutoFormatInstructions, agentMeetingDryRunPreviewMaxLen), sanitizeAgentMeetingPreviewText(afterInstr, agentMeetingDryRunPreviewMaxLen)),
			dryRunDiffChange("auto_format_variables", strings.Join(current.AutoFormatVariables, ","), strings.Join(patch.AutoFormatVariables, ",")),
		)
	}
	if patch.SelfSpeakerProfileSet {
		beforeSelf := formatSelfSpeakerSummary(current.SelfSpeakerProfile)
		afterSelf := formatSelfSpeakerSummary(patch.SelfSpeakerProfile)
		if beforeSelf != afterSelf {
			changed = true
		}
		changes = append(changes, dryRunDiffChange("self_speaker_profile", beforeSelf, afterSelf))
	}
	willMutate := changed || current.UpdatedAt == nil
	affectedCount := 0
	riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
	stateBefore := "configured"
	if current.UpdatedAt == nil {
		stateBefore = "default"
	}
	stateAfter := "configured"
	summary := "Update Meeting Workspace preferences"
	if !willMutate {
		summary = "Meeting Workspace preferences are unchanged (no-op)"
	} else {
		affectedCount = 1
		riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
	}
	return agentDryRunPlanSpec{
		Action:               "meetings_preferences_set",
		AffectedCount:        affectedCount,
		ExpectedStateVersion: liveVersion,
		RiskFlags:            riskFlags,
		ResourceType:         "meeting_workspace_preferences",
		TargetID:             tenantID,
		TargetName:           "Meeting Workspace Preferences",
		StateBefore:          stateBefore,
		StateAfter:           stateAfter,
		Summary:              summary,
		Changes:              changes,
	}
}

func formatSelfSpeakerSummary(p *meetingworkspace.SelfSpeakerProfile) string {
	if p == nil || (strings.TrimSpace(p.DisplayName) == "" && strings.TrimSpace(p.DefaultSpeakerID) == "" && strings.TrimSpace(p.WikiContactID) == "") {
		return "(none)"
	}
	parts := make([]string, 0, 3)
	if p.DisplayName != "" {
		parts = append(parts, "name="+sanitizeAgentMeetingPreviewText(p.DisplayName, 80))
	}
	if p.DefaultSpeakerID != "" {
		parts = append(parts, "speaker="+p.DefaultSpeakerID)
	}
	if p.WikiContactID != "" {
		parts = append(parts, "wiki="+sanitizeAgentMeetingPreviewText(p.WikiContactID, 80))
	}
	return strings.Join(parts, ", ")
}

func (a *App) setAgentMeetingSeriesDefault(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_series_defaults_set", "Meeting series default set")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting series default PUT") {
		return
	}
	seriesID, ok := a.parseAgentMeetingCalendarSeriesIDParam(c)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMeetingSeriesDefaultSetRequest
	if !a.decodeAgentMeetingStrictJSON(c, agentMeetingSeriesDefMaxBytes, false, strictJSONObjectSpec{
		allowedKeys:  agentMeetingSeriesDefaultSetAllowedFields,
		requiredKeys: []string{"template_id"},
	}, &req) {
		return
	}
	templateID := strings.TrimSpace(req.TemplateId)
	if !meetingworkspace.ValidTemplateID(templateID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "template_id must be 1 to 128 valid identifier characters")
		return
	}
	lengthMode := ""
	if req.LengthMode != nil {
		lengthMode = strings.TrimSpace(string(*req.LengthMode))
		if !meetingworkspace.ValidLengthMode(lengthMode) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "length_mode must be concise, standard, or detailed")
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
	if expectedVersion != "" && !meetingworkspace.ValidSeriesDefaultStateVersion(seriesID, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mser1 state token for calendarSeriesId")
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		tpl, err := svc.ResolveTemplateAgent(c.Request.Context(), auth.TenantID, ownerActorID, templateID)
		if a.writeAgentMeetingTemplatesError(c, "resolve template for series default dry-run", err) {
			return
		}
		existing, err := svc.InspectSeriesDefaultAgent(c.Request.Context(), auth.TenantID, ownerActorID, seriesID)
		if a.writeAgentMeetingTemplatesError(c, "inspect series default for dry-run", err) {
			return
		}
		liveVersion := meetingworkspace.SeriesDefaultStateVersion(seriesID, existing)
		if !a.verifyAgentMeetingStateVersion(c, expectedVersion, liveVersion, "Meeting series default") {
			return
		}
		resolvedMode := lengthMode
		if resolvedMode == "" {
			resolvedMode = string(tpl.DefaultLengthMode)
		}
		beforeTpl := "(unset)"
		beforeMode := "(unset)"
		stateBefore := "unset"
		if existing != nil {
			beforeTpl = existing.TemplateID
			beforeMode = string(existing.LengthMode)
			stateBefore = "configured"
		}
		willMutate := existing == nil || existing.TemplateID != tpl.ID || string(existing.LengthMode) != resolvedMode
		affectedCount := 0
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		summary := fmt.Sprintf("Recurring series %s already uses template %s (%s) (no-op)", sanitizeAgentMeetingPreviewText(seriesID, 80), tpl.ID, resolvedMode)
		if willMutate {
			affectedCount = 1
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
			summary = fmt.Sprintf("Set recurring series %s default template to %s (%s)", sanitizeAgentMeetingPreviewText(seriesID, 80), tpl.ID, resolvedMode)
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_series_defaults_set",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: liveVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "meeting_series_default",
			TargetID:             sanitizeAgentMeetingPreviewText(seriesID, 128),
			TargetName:           sanitizeAgentMeetingPreviewText(seriesID, 200),
			StateBefore:          stateBefore,
			StateAfter:           "configured",
			Summary:              summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("template_id", beforeTpl, tpl.ID),
				dryRunDiffChange("length_mode", beforeMode, resolvedMode),
			},
		})
		return
	}

	saved, err := svc.PutSeriesDefaultAgent(c.Request.Context(), meetingworkspace.PutSeriesDefaultAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		CalendarSeriesID:     seriesID,
		TemplateID:           templateID,
		LengthMode:           lengthMode,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingTemplatesError(c, "set agent meeting series default", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingSeriesDefault(saved))
}

func (a *App) deleteAgentMeetingSeriesDefault(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_series_defaults_delete", "Meeting series default delete")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingNoQueryParams(c, "Meeting series default DELETE") {
		return
	}
	seriesID, ok := a.parseAgentMeetingCalendarSeriesIDParam(c)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMeetingSeriesDefaultDeleteRequest
	if !a.decodeAgentMeetingStrictJSON(c, agentMeetingSeriesDefMaxBytes, true, strictJSONObjectSpec{
		allowedKeys: agentMeetingSeriesDefaultDeleteAllowedFields,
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
	if expectedVersion != "" && !meetingworkspace.ValidSeriesDefaultStateVersion(seriesID, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mser1 state token for calendarSeriesId")
		return
	}
	svc, ok := a.requireMeetingTemplatesAgentService(c)
	if !ok {
		return
	}

	if derefBool(req.DryRun) {
		existing, err := svc.InspectSeriesDefaultAgent(c.Request.Context(), auth.TenantID, ownerActorID, seriesID)
		if a.writeAgentMeetingTemplatesError(c, "inspect series default for delete dry-run", err) {
			return
		}
		liveVersion := meetingworkspace.SeriesDefaultStateVersion(seriesID, existing)
		if !a.verifyAgentMeetingStateVersion(c, expectedVersion, liveVersion, "Meeting series default") {
			return
		}
		if existing == nil {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Meeting series template default was not found")
			return
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_series_defaults_delete",
			AffectedCount:        1,
			ExpectedStateVersion: liveVersion,
			RiskFlags:            []teamhubagentapi.AgentDryRunRiskFlag{teamhubagentapi.AgentDryRunRiskFlagMetadataChange},
			ResourceType:         "meeting_series_default",
			TargetID:             sanitizeAgentMeetingPreviewText(seriesID, 128),
			TargetName:           sanitizeAgentMeetingPreviewText(seriesID, 200),
			StateBefore:          "configured",
			StateAfter:           "removed",
			Summary:              fmt.Sprintf("Remove recurring series default override for %s (reverts to workspace default template)", sanitizeAgentMeetingPreviewText(seriesID, 80)),
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("template_id", existing.TemplateID, "(workspace default)"),
				dryRunDiffChange("length_mode", string(existing.LengthMode), "(workspace default)"),
			},
		})
		return
	}

	deleted, err := svc.DeleteSeriesDefaultAgent(c.Request.Context(), meetingworkspace.DeleteSeriesDefaultAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		CalendarSeriesID:     seriesID,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingTemplatesError(c, "delete agent meeting series default", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentMeetingSeriesDefaultDeleteResult{
		CalendarSeriesId: sanitizeAgentMeetingSingleLineText(seriesID, meetingworkspace.MaxCalendarSeriesIDRunes),
		Deleted:          deleted,
	})
}
