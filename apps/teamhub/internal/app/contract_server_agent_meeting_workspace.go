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
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	cliActionCodeMeetingsHide       = "meetings.hide"
	agentMeetingMemoMaxBytes        = 512 << 10
	agentMeetingTranscriptMaxBytes  = 256 << 10
	agentMeetingSpeakerMaxBytes     = 32 << 10
	agentMeetingHideMaxBytes        = 32 << 10
	agentMeetingMaxRationaleRunes   = 240
	agentMeetingDryRunPreviewMaxLen = 200
)

type agentMeetingWorkspaceService interface {
	GetMemo(ctx context.Context, tenantID, ownerActorID, captureID string) (meetingworkspace.Memo, error)
	PutMemoAgent(ctx context.Context, input meetingworkspace.PutMemoAgentInput) (meetingworkspace.Memo, error)
	GetTranscript(ctx context.Context, tenantID, ownerActorID, captureID string) (meetingworkspace.TranscriptWorkspace, error)
	ApplyTranscriptEditAgent(ctx context.Context, input meetingworkspace.ApplyTranscriptEditAgentInput) (meetingworkspace.TranscriptWorkspace, error)
	UpsertSpeakerAgent(ctx context.Context, input meetingworkspace.UpsertSpeakerAgentInput) (meetingworkspace.UpsertSpeakerAgentResult, error)
	DeleteSpeakerAgent(ctx context.Context, input meetingworkspace.DeleteSpeakerAgentInput) (bool, error)
	ValidateSpeakerContactReferences(ctx context.Context, tenantID, ownerActorID, wikiContactID, contactDocID string) error
	InspectCaptureState(ctx context.Context, tenantID, ownerActorID, captureID string) (meetingworkspace.CaptureHideState, error)
	HideMeetingAgent(ctx context.Context, tenantID, ownerActorID, captureID, expectedStateVersion string) error
}

var _ agentMeetingWorkspaceService = (*meetingworkspace.Service)(nil)

type meetingHideConfirmParams struct {
	TenantID  string `json:"tenant_id"`
	CaptureID string `json:"capture_id"`
}

func (a *App) meetingWorkspaceAgentService() agentMeetingWorkspaceService {
	if a.agentMeetingWorkspace != nil {
		return a.agentMeetingWorkspace
	}
	if a.meetingWorkspace != nil {
		return a.meetingWorkspace
	}
	return nil
}

func (a *App) requireMeetingWorkspaceAgentService(c *gin.Context) (agentMeetingWorkspaceService, bool) {
	svc := a.meetingWorkspaceAgentService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Meeting workspace service is unavailable")
		return nil, false
	}
	return svc, true
}

// registerMeetingWorkspaceCliActionHandlers binds the Meeting Workspace Tier C
// confirmation executor (`meetings.hide`) on the App's CliActionRegistry.
func (a *App) registerMeetingWorkspaceCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	if _, exists := a.cliActions.Lookup(cliActionCodeMeetingsHide); exists {
		return
	}
	_ = a.cliActions.Register(cliActionCodeMeetingsHide, a.meetingHideExecutor())
}

func (a *App) getAgentMeetingMemo(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_memo_get", "Meeting memo")
	if !ok {
		return
	}
	captureID, ok := a.parseAgentMeetingMemoQuery(c)
	if !ok {
		return
	}
	svc, ok := a.requireMeetingWorkspaceAgentService(c)
	if !ok {
		return
	}
	memo, err := svc.GetMemo(c.Request.Context(), auth.TenantID, ownerActorID, captureID)
	if a.writeAgentMeetingWorkspaceError(c, "read agent meeting memo", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingMemo(memo))
}

func (a *App) putAgentMeetingMemo(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_memo_set", "Meeting memo update")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingQueryParams(c) {
		return
	}
	var req teamhubagentapi.AgentMeetingMemoSetRequest
	if !a.decodeAgentMeetingWorkspaceJSONObject(
		c,
		agentMeetingMemoMaxBytes,
		agentMeetingMemoSetAllowedFields,
		agentMeetingMemoSetRequiredFields,
		&req,
	) {
		return
	}
	if !meetingworkspace.ValidCaptureID(req.CaptureId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be a valid opaque identifier")
		return
	}
	if utf8.RuneCountInString(req.MemoMarkdown) > meetingworkspace.MaxMemoRunes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "memo_markdown exceeds maximum allowed length")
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
	if expectedVersion != "" {
		if _, _, valid := meetingworkspace.ParseMemoStateVersion(expectedVersion); !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mmemo1 state token")
			return
		}
	}
	svc, ok := a.requireMeetingWorkspaceAgentService(c)
	if !ok {
		return
	}
	if derefBool(req.DryRun) {
		current, err := svc.GetMemo(c.Request.Context(), auth.TenantID, ownerActorID, req.CaptureId)
		if a.writeAgentMeetingWorkspaceError(c, "inspect agent meeting memo for dry-run", err) {
			return
		}
		liveVersion := meetingworkspace.MemoStateVersion(current)
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, liveVersion, "Meeting memo") {
			return
		}
		willMutate := current.Version == 0 || current.MemoMarkdown != req.MemoMarkdown
		affectedCount := 0
		nextVersion := current.Version
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		if willMutate {
			affectedCount = 1
			nextVersion = current.Version + 1
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
		}
		beforePreview := sanitizeAgentMeetingPreviewText(current.MemoMarkdown, agentMeetingDryRunPreviewMaxLen)
		afterPreview := sanitizeAgentMeetingPreviewText(req.MemoMarkdown, agentMeetingDryRunPreviewMaxLen)
		summary := fmt.Sprintf("Save private memo for meeting %s (version %d -> %d)", req.CaptureId, current.Version, nextVersion)
		if !willMutate {
			summary = fmt.Sprintf("Private memo for meeting %s is unchanged (no-op; version remains v%d)", req.CaptureId, current.Version)
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_memo_set",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: liveVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "meeting_memo",
			TargetID:             req.CaptureId,
			TargetName:           req.CaptureId,
			StateBefore:          "v" + strconv.Itoa(current.Version),
			StateAfter:           "v" + strconv.Itoa(nextVersion),
			Summary:              summary,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("memo_markdown", beforePreview, afterPreview),
				dryRunDiffChange("memo_runes", strconv.Itoa(utf8.RuneCountInString(current.MemoMarkdown)), strconv.Itoa(utf8.RuneCountInString(req.MemoMarkdown))),
			},
		})
		return
	}

	saved, err := svc.PutMemoAgent(c.Request.Context(), meetingworkspace.PutMemoAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		CaptureID:            req.CaptureId,
		MemoMarkdown:         req.MemoMarkdown,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingWorkspaceError(c, "save agent meeting memo", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingMemo(saved))
}

func (a *App) getAgentMeetingTranscript(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_transcript_get", "Meeting transcript")
	if !ok {
		return
	}
	captureID, includeOriginal, ok := a.parseAgentMeetingTranscriptQuery(c)
	if !ok {
		return
	}
	svc, ok := a.requireMeetingWorkspaceAgentService(c)
	if !ok {
		return
	}
	ws, err := svc.GetTranscript(c.Request.Context(), auth.TenantID, ownerActorID, captureID)
	if a.writeAgentMeetingWorkspaceError(c, "read agent meeting transcript", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingTranscript(ws, includeOriginal))
}

func (a *App) applyAgentMeetingTranscriptEdit(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_transcript_edit", "Meeting transcript edit")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingQueryParams(c) {
		return
	}
	var req teamhubagentapi.AgentMeetingTranscriptEditRequest
	if !a.decodeAgentMeetingWorkspaceJSONObject(
		c,
		agentMeetingTranscriptMaxBytes,
		agentMeetingTranscriptEditAllowedFields,
		agentMeetingTranscriptEditRequiredFields,
		&req,
	) {
		return
	}
	if !meetingworkspace.ValidCaptureID(req.CaptureId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be a valid opaque identifier")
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
	if expectedVersion != "" {
		if _, _, valid := meetingworkspace.ParseTranscriptStateVersion(expectedVersion); !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mtrans1 state token")
			return
		}
	}
	editInput, errMsg := validateAndBuildAgentTranscriptEditInput(req)
	if errMsg != "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, errMsg)
		return
	}
	svc, ok := a.requireMeetingWorkspaceAgentService(c)
	if !ok {
		return
	}
	if derefBool(req.DryRun) {
		ws, err := svc.GetTranscript(c.Request.Context(), auth.TenantID, ownerActorID, req.CaptureId)
		if a.writeAgentMeetingWorkspaceError(c, "inspect agent meeting transcript for dry-run", err) {
			return
		}
		liveVersion := meetingworkspace.TranscriptStateVersion(ws)
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, liveVersion, "Meeting transcript") {
			return
		}
		planSpec, err := buildAgentTranscriptEditDryRunSpec(ws, liveVersion, editInput)
		if a.writeAgentMeetingWorkspaceError(c, "simulate agent meeting transcript edit", err) {
			return
		}
		a.writeAgentDryRunPlan(c, auth, planSpec)
		return
	}

	updated, err := svc.ApplyTranscriptEditAgent(c.Request.Context(), meetingworkspace.ApplyTranscriptEditAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		CaptureID:            req.CaptureId,
		Edit:                 editInput,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingWorkspaceError(c, "apply agent meeting transcript edit", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentMeetingTranscript(updated, false))
}

func (a *App) upsertAgentMeetingSpeaker(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_speaker_set", "Meeting speaker set")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingQueryParams(c) {
		return
	}
	var req teamhubagentapi.AgentMeetingSpeakerSetRequest
	if !a.decodeAgentMeetingWorkspaceJSONObject(
		c,
		agentMeetingSpeakerMaxBytes,
		agentMeetingSpeakerSetAllowedFields,
		agentMeetingSpeakerSetRequiredFields,
		&req,
	) {
		return
	}
	if !meetingworkspace.ValidCaptureID(req.CaptureId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be a valid opaque identifier")
		return
	}
	if !meetingworkspace.ValidSpeakerID(req.SpeakerId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "speaker_id must be 1 to 64 lowercase alphanumeric, underscore, or hyphen characters")
		return
	}
	displayName := strings.TrimSpace(req.DisplayName)
	if displayName == "" || utf8.RuneCountInString(displayName) > meetingworkspace.MaxSpeakerDisplayNameRunes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "display_name must be 1 to 120 characters")
		return
	}
	wikiContactID := strings.TrimSpace(derefString(req.WikiContactId))
	if utf8.RuneCountInString(wikiContactID) > meetingworkspace.MaxWikiContactIDRunes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "wiki_contact_id exceeds maximum length")
		return
	}
	contactDocID := strings.TrimSpace(derefString(req.ContactDocumentId))
	if contactDocID != "" && !meetingworkspace.ValidCaptureID(contactDocID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "contact_document_id must be a valid opaque identifier")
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
	if expectedVersion != "" && !meetingworkspace.ValidSpeakerStateVersion(req.SpeakerId, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mspk1 state token for speaker_id")
		return
	}
	svc, ok := a.requireMeetingWorkspaceAgentService(c)
	if !ok {
		return
	}
	isSelf := derefBool(req.IsSelf)
	saveSelfProfile := isSelf
	if req.SaveAsSelfProfile != nil {
		saveSelfProfile = *req.SaveAsSelfProfile && isSelf
	}
	if derefBool(req.DryRun) {
		ws, err := svc.GetTranscript(c.Request.Context(), auth.TenantID, ownerActorID, req.CaptureId)
		if a.writeAgentMeetingWorkspaceError(c, "inspect agent meeting speaker for dry-run", err) {
			return
		}
		if err := svc.ValidateSpeakerContactReferences(c.Request.Context(), auth.TenantID, ownerActorID, wikiContactID, contactDocID); a.writeAgentMeetingWorkspaceError(c, "validate speaker contact references for dry-run", err) {
			return
		}
		existing := findSpeakerBindingByID(ws.Speakers, req.SpeakerId)
		liveVersion := meetingworkspace.SpeakerStateVersion(req.SpeakerId, existing)
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, liveVersion, "Meeting speaker") {
			return
		}
		a.writeAgentDryRunPlan(c, auth, buildAgentSpeakerSetDryRunSpec(
			ws,
			req.CaptureId,
			req.SpeakerId,
			displayName,
			wikiContactID,
			contactDocID,
			isSelf,
			saveSelfProfile,
			existing,
			liveVersion,
		))
		return
	}

	result, err := svc.UpsertSpeakerAgent(c.Request.Context(), meetingworkspace.UpsertSpeakerAgentInput{
		OwnerAccountID: ownerAccountID,
		TenantID:       auth.TenantID,
		OwnerActorID:   ownerActorID,
		CaptureID:      req.CaptureId,
		Speaker: meetingworkspace.UpsertSpeakerInput{
			SpeakerID:         req.SpeakerId,
			DisplayName:       displayName,
			WikiContactID:     wikiContactID,
			ContactDocumentID: contactDocID,
			IsSelf:            isSelf,
			SaveAsSelfProfile: req.SaveAsSelfProfile,
		},
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingWorkspaceError(c, "upsert agent meeting speaker", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentMeetingSpeakerSetResult{
		CaptureId:          req.CaptureId,
		Speaker:            projectAgentMeetingSpeakerBinding(result.Speaker),
		SelfSpeakerProfile: projectAgentMeetingSelfSpeakerProfile(result.SelfSpeakerProfile),
		StateVersion:       result.StateVersion,
	})
}

func (a *App) deleteAgentMeetingSpeaker(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_speaker_delete", "Meeting speaker delete")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingQueryParams(c) {
		return
	}
	var req teamhubagentapi.AgentMeetingSpeakerDeleteRequest
	if !a.decodeAgentMeetingWorkspaceJSONObject(
		c,
		agentMeetingSpeakerMaxBytes,
		agentMeetingSpeakerDeleteAllowedFields,
		agentMeetingSpeakerDeleteRequiredFields,
		&req,
	) {
		return
	}
	if !meetingworkspace.ValidCaptureID(req.CaptureId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be a valid opaque identifier")
		return
	}
	if !meetingworkspace.ValidSpeakerID(req.SpeakerId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "speaker_id must be 1 to 64 lowercase alphanumeric, underscore, or hyphen characters")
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
	if expectedVersion != "" && !meetingworkspace.ValidSpeakerStateVersion(req.SpeakerId, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mspk1 state token for speaker_id")
		return
	}
	svc, ok := a.requireMeetingWorkspaceAgentService(c)
	if !ok {
		return
	}
	if derefBool(req.DryRun) {
		ws, err := svc.GetTranscript(c.Request.Context(), auth.TenantID, ownerActorID, req.CaptureId)
		if a.writeAgentMeetingWorkspaceError(c, "inspect agent meeting speaker for delete dry-run", err) {
			return
		}
		existing := findSpeakerBindingByID(ws.Speakers, req.SpeakerId)
		liveVersion := meetingworkspace.SpeakerStateVersion(req.SpeakerId, existing)
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, liveVersion, "Meeting speaker") {
			return
		}
		if existing == nil {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Meeting speaker binding was not found")
			return
		}
		beforeName := sanitizeAgentMeetingPreviewText(existing.DisplayName, 120)
		hasOtherExplicitSelf := findOtherExplicitSelfSpeaker(ws.Speakers, req.SpeakerId) != nil
		afterResolved := meetingworkspace.ResolveFallbackSpeaker(req.SpeakerId, hasOtherExplicitSelf, ws.SelfSpeakerProfile)
		afterName := sanitizeAgentMeetingPreviewText(afterResolved.DisplayName, 120)
		stateAfter := "fallback"
		summary := fmt.Sprintf("Remove custom speaker binding %s (%s) on meeting %s", req.SpeakerId, beforeName, req.CaptureId)
		if afterResolved.IsSelf {
			stateAfter = "self_profile_default"
			summary = fmt.Sprintf("Remove custom speaker binding %s (%s) on meeting %s; owner self_speaker_profile (%s) will re-apply", req.SpeakerId, beforeName, req.CaptureId, afterName)
		}
		changes := []teamhubagentapi.AgentDryRunDiffChange{
			dryRunDiffChange("speaker_id", req.SpeakerId, req.SpeakerId),
			dryRunDiffChange("display_name", beforeName, afterName),
			dryRunDiffChange("is_self", strconv.FormatBool(existing.IsSelf), strconv.FormatBool(afterResolved.IsSelf)),
		}
		if existing.WikiContactID != "" || afterResolved.WikiContactID != "" {
			changes = append(changes, dryRunDiffChange(
				"wiki_contact_id",
				sanitizeAgentMeetingPreviewText(existing.WikiContactID, 120),
				sanitizeAgentMeetingPreviewText(afterResolved.WikiContactID, 120),
			))
		}
		if existing.ContactDocumentID != "" {
			changes = append(changes, dryRunDiffChange(
				"contact_document_id",
				sanitizeAgentMeetingPreviewText(existing.ContactDocumentID, 120),
				"",
			))
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_speaker_delete",
			AffectedCount:        1,
			ExpectedStateVersion: liveVersion,
			RiskFlags:            []teamhubagentapi.AgentDryRunRiskFlag{teamhubagentapi.AgentDryRunRiskFlagMetadataChange},
			ResourceType:         "meeting_speaker",
			TargetID:             req.CaptureId,
			TargetName:           beforeName,
			StateBefore:          "bound",
			StateAfter:           stateAfter,
			Summary:              summary,
			Changes:              changes,
		})
		return
	}

	deleted, err := svc.DeleteSpeakerAgent(c.Request.Context(), meetingworkspace.DeleteSpeakerAgentInput{
		OwnerAccountID:       ownerAccountID,
		TenantID:             auth.TenantID,
		OwnerActorID:         ownerActorID,
		CaptureID:            req.CaptureId,
		SpeakerID:            req.SpeakerId,
		ExpectedStateVersion: expectedVersion,
		OperationID:          operationID,
	})
	if a.writeAgentMeetingWorkspaceError(c, "delete agent meeting speaker", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentMeetingSpeakerDeleteResult{
		CaptureId: req.CaptureId,
		SpeakerId: req.SpeakerId,
		Deleted:   deleted,
	})
}

func (a *App) hideAgentMeeting(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, ownerActorID, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "meetings_hide", "Meeting hide")
	if !ok {
		return
	}
	if !a.rejectAgentMeetingQueryParams(c) {
		return
	}
	sponsorAccountID := strings.TrimSpace(auth.SponsorAccountID)
	if sponsorAccountID == "" || sponsorAccountID != ownerAccountID {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Meeting hide requires a matching bound Sponsor account")
		return
	}
	var req teamhubagentapi.AgentMeetingHideRequest
	if !a.decodeAgentMeetingWorkspaceJSONObject(
		c,
		agentMeetingHideMaxBytes,
		agentMeetingHideAllowedFields,
		agentMeetingHideRequiredFields,
		&req,
	) {
		return
	}
	if !meetingworkspace.ValidCaptureID(req.CaptureId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "capture_id must be a valid opaque identifier")
		return
	}
	if req.Rationale != nil {
		if !utf8.ValidString(*req.Rationale) || strings.ContainsRune(*req.Rationale, '\x00') || utf8.RuneCountInString(strings.TrimSpace(*req.Rationale)) > agentMeetingMaxRationaleRunes {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "rationale must be valid UTF-8 up to 240 characters without NUL bytes")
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
	if expectedVersion != "" && !meetingworkspace.ValidHideStateVersion(req.CaptureId, expectedVersion) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "expected_state_version must be a valid mhide1 state token for capture_id")
		return
	}
	svc, ok := a.requireMeetingWorkspaceAgentService(c)
	if !ok {
		return
	}
	state, err := svc.InspectCaptureState(c.Request.Context(), auth.TenantID, ownerActorID, req.CaptureId)
	if a.writeAgentMeetingWorkspaceError(c, "inspect agent meeting for hide", err) {
		return
	}
	if !a.verifyAgentExpectedStateVersion(c, expectedVersion, state.HideStateVersion, "Meeting") {
		return
	}

	targetName := sanitizeAgentMeetingPreviewText(state.RoomName, 200)
	if targetName == "" {
		targetName = req.CaptureId
	}
	if derefBool(req.DryRun) {
		if state.IsHidden {
			a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
				Action:               "meetings_hide",
				RequiresConfirmation: true,
				AffectedCount:        0,
				ExpectedStateVersion: state.HideStateVersion,
				RiskFlags:            []teamhubagentapi.AgentDryRunRiskFlag{teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired},
				ResourceType:         "meeting",
				TargetID:             req.CaptureId,
				TargetName:           targetName,
				StateBefore:          "hidden",
				StateAfter:           "hidden",
				Summary:              fmt.Sprintf("Meeting %s (%s) is already hidden from your Meetings view (no-op)", req.CaptureId, targetName),
				Changes: []teamhubagentapi.AgentDryRunDiffChange{
					dryRunDiffChange("visibility", "hidden", "hidden"),
				},
			})
			return
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "meetings_hide",
			RequiresConfirmation: true,
			AffectedCount:        1,
			ExpectedStateVersion: state.HideStateVersion,
			RiskFlags: []teamhubagentapi.AgentDryRunRiskFlag{
				teamhubagentapi.AgentDryRunRiskFlagDestructive,
				teamhubagentapi.AgentDryRunRiskFlagIrreversible,
				teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
			},
			ResourceType: "meeting",
			TargetID:     req.CaptureId,
			TargetName:   targetName,
			StateBefore:  "visible",
			StateAfter:   "hidden",
			Summary:      fmt.Sprintf("Hide meeting %s (%s) from your Meetings view; capture artifacts and Memory remain preserved", req.CaptureId, targetName),
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("visibility", "visible", "hidden"),
				dryRunDiffChange("memo_version", strconv.Itoa(state.MemoVersion), strconv.Itoa(state.MemoVersion)),
				dryRunDiffChange("transcript_revision", strconv.Itoa(state.TranscriptRevisionVersion), strconv.Itoa(state.TranscriptRevisionVersion)),
			},
		})
		return
	}

	if state.IsHidden {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Meeting is already hidden from your Meetings view")
		return
	}

	paramsBytes, err := json.Marshal(meetingHideConfirmParams{
		TenantID:  auth.TenantID,
		CaptureID: req.CaptureId,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare meeting hide confirmation")
		return
	}

	summary := fmt.Sprintf("Hide meeting %s (%s) from your Meetings view", req.CaptureId, targetName)
	var sharedKey *idempotency.Key
	if operationID != "" {
		k := idempotency.AccountKey(ownerAccountID, meetingworkspace.MeetingWorkspaceAgentIdempotencyOperation(auth.TenantID), operationID)
		sharedKey = &k
	}
	rationaleHash := sha256.Sum256([]byte(derefString(req.Rationale)))
	requestFingerprint := fmt.Sprintf(
		"hidefp1:%t:%x:%t:%s",
		req.Rationale != nil,
		rationaleHash,
		req.ExpectedStateVersion != nil,
		expectedVersion,
	)

	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodeMeetingsHide,
		Domain:               "meetings",
		RiskLevel:            typedcard.CliActionRiskLevelHigh,
		ExpectedStateVersion: state.HideStateVersion,
		Params:               paramsBytes,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "capture_id", Before: req.CaptureId, After: req.CaptureId},
			{Field: "visibility", Before: "visible", After: "hidden"},
		},
		AgentRationale:       derefString(req.Rationale),
		TargetSummary:        summary,
		ActionSummary:        summary,
		CommandPreview:       "teamhub meetings hide " + req.CaptureId,
		RiskFlags:            []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:          operationID,
		SharedIdempotencyKey: sharedKey,
		RequestFingerprint:   requestFingerprint,
	})
}

func (a *App) meetingHideExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: a.checkMeetingHideTOCTOU,
		execute:     a.executeMeetingHide,
	}
}

func (a *App) checkMeetingHideTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params meetingHideConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		!meetingworkspace.ValidCaptureID(params.TenantID) ||
		!meetingworkspace.ValidCaptureID(params.CaptureID) ||
		strings.TrimSpace(req.SponsorActorID) == "" {
		return fmt.Errorf("%w: invalid meeting hide parameters", ErrCliActionStateConflict)
	}
	svc := a.meetingWorkspaceAgentService()
	if svc == nil {
		return errors.New("meeting workspace service is unavailable")
	}
	state, err := svc.InspectCaptureState(ctx, params.TenantID, req.SponsorActorID, params.CaptureID)
	if errors.Is(err, meetingworkspace.ErrNotFound) {
		return fmt.Errorf("%w: meeting is no longer accessible", ErrCliActionStateConflict)
	}
	if err != nil {
		return err
	}
	if state.IsHidden {
		return fmt.Errorf("%w: meeting is already hidden", ErrCliActionStateConflict)
	}
	if req.ExpectedStateVersion == "" || subtle.ConstantTimeCompare([]byte(state.HideStateVersion), []byte(req.ExpectedStateVersion)) != 1 {
		return fmt.Errorf("%w: meeting state changed before approval", ErrCliActionStateConflict)
	}
	return nil
}

func (a *App) executeMeetingHide(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params meetingHideConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		!meetingworkspace.ValidCaptureID(params.TenantID) ||
		!meetingworkspace.ValidCaptureID(params.CaptureID) ||
		strings.TrimSpace(req.SponsorActorID) == "" {
		return cliActionFailed("invalid meeting hide parameters")
	}
	if decTenant := strings.TrimSpace(decision.TenantID); decTenant != "" && decTenant != params.TenantID {
		return cliActionFailed("meeting hide tenant mismatch")
	}
	svc := a.meetingWorkspaceAgentService()
	if svc == nil {
		return cliActionFailed("meeting workspace service is unavailable")
	}
	if err := svc.HideMeetingAgent(ctx, params.TenantID, req.SponsorActorID, params.CaptureID, req.ExpectedStateVersion); err != nil {
		if errors.Is(err, meetingworkspace.ErrVersionConflict) {
			return cliActionFailed("state_conflict: meeting state changed or was already hidden before approval")
		}
		if errors.Is(err, meetingworkspace.ErrNotFound) {
			return cliActionFailed("state_conflict: meeting is no longer accessible")
		}
		return cliActionFailed("meeting hide could not complete")
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"tenant_id":  params.TenantID,
			"capture_id": params.CaptureID,
			"hidden":     true,
		},
	}, nil
}
