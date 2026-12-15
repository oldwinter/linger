package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	cliActionCodeBriefingAsrAction = "briefing.asr.action"
	cliActionCodeBriefingTtsAction = "briefing.tts.action"
)

var (
	readAgentLocalSpeechRecord = func(ctx context.Context, a *App, tenantID, sponsorActorID, computerID string) (agentruntimestate.LocalSpeechRecord, error) {
		if a.agentRuntimeState == nil {
			return agentruntimestate.LocalSpeechRecord{}, errors.New("agent runtime state unavailable")
		}
		return a.agentRuntimeState.LocalSpeech(ctx, tenantID, sponsorActorID, computerID)
	}
	readAgentLocalTtsRecord = func(ctx context.Context, a *App, tenantID, sponsorActorID, computerID string) (agentruntimestate.LocalTtsRecord, error) {
		if a.agentRuntimeState == nil {
			return agentruntimestate.LocalTtsRecord{}, errors.New("agent runtime state unavailable")
		}
		return a.agentRuntimeState.LocalTts(ctx, tenantID, sponsorActorID, computerID)
	}
)

func (a *App) lookupBriefingLocalComputer(ctx context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
	if a.localComputerGetter != nil {
		return a.localComputerGetter(ctx, computerID)
	}
	if a.agentRuntimeState == nil {
		return agentruntimestate.LocalComputer{}, errors.New("agent runtime state unavailable")
	}
	return a.agentRuntimeState.GetLocalComputer(ctx, computerID)
}

type briefingAsrActionConfirmParams struct {
	TenantID          string  `json:"tenant_id"`
	ComputerID        string  `json:"computer_id"`
	Action            string  `json:"action"`
	ModelID           *string `json:"model_id,omitempty"`
	UseGPU            *bool   `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int    `json:"keep_loaded_seconds,omitempty"`
	Language          *string `json:"language,omitempty"`
	IncludeGPUEngine  *bool   `json:"include_gpu_engine,omitempty"`
}

type briefingTtsActionConfirmParams struct {
	TenantID          string   `json:"tenant_id"`
	ComputerID        string   `json:"computer_id"`
	Action            string   `json:"action"`
	ModelID           *string  `json:"model_id,omitempty"`
	Voice             *string  `json:"voice,omitempty"`
	Speed             *float32 `json:"speed,omitempty"`
	ResponseFormat    *string  `json:"response_format,omitempty"`
	UseGPU            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int     `json:"keep_loaded_seconds,omitempty"`
	Language          *string  `json:"language,omitempty"`
	IncludeGPUEngine  *bool    `json:"include_gpu_engine,omitempty"`
}

// registerBriefingCliActionHandlers registers Tier C confirmation executors for
// local speech (ASR) and local TTS runtime/model actions.
func (a *App) registerBriefingCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	registrations := []struct {
		code    string
		handler CliActionHandler
	}{
		{cliActionCodeBriefingAsrAction, cliActionHandlerFunc{execute: a.executeBriefingAsrAction}},
		{cliActionCodeBriefingTtsAction, cliActionHandlerFunc{execute: a.executeBriefingTtsAction}},
	}
	for _, reg := range registrations {
		if _, exists := a.cliActions.Lookup(reg.code); !exists {
			_ = a.cliActions.Register(reg.code, reg.handler)
		}
	}
}

func (a *App) requireAgentVoiceLocalSpeech(c *gin.Context) bool {
	if !a.voiceLocalSpeech {
		a.writeAgentAPIError(
			c,
			http.StatusServiceUnavailable,
			teamhubagentapi.AgentApiErrorCodeDependencyUnavailable,
			"Local speech and TTS management is disabled on this deployment",
		)
		return false
	}
	return true
}

func isBriefingLocalStateMissing(err error) bool {
	if errors.Is(err, agentruntimestate.ErrNotFound) {
		return true
	}
	return errors.Is(err, agentruntimestate.ErrInvalid)
}

func (a *App) parseAgentBriefingDownloadFlag(c *gin.Context) (bool, bool) {
	downloadBool, validBool := parseOptionalQueryBool(c, "download")
	if !validBool {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Query parameter download must be true or false")
		return false, false
	}
	return downloadBool != nil && *downloadBool, true
}

func (a *App) writeBriefingComputerMissingError(c *gin.Context) {
	a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Sponsor Local Computer was not found")
}

func (a *App) getAgentBriefingAsrStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_asr_status")
	if !ok || !a.requireAgentVoiceLocalSpeech(c) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	record, err := readAgentLocalSpeechRecord(c.Request.Context(), a, computer.Owner.TenantID, auth.SponsorActorID, computer.ComputerID)
	if err != nil {
		if isBriefingLocalStateMissing(err) {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Local Computer speech status was not found")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local speech snapshot is temporarily unavailable")
		return
	}
	view, err := localSpeechView(record, auth.SponsorActorID, time.Now())
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not project local speech status")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentBriefingAsrStatus(view))
}

func (a *App) refreshAgentBriefingAsr(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_asr_refresh")
	if !ok || !a.requireAgentVoiceLocalSpeech(c) {
		return
	}
	var req teamhubagentapi.AgentBriefingRefreshRequest
	if !a.decodeOptionalBriefingJSON(c, &req) {
		return
	}
	computer, speechGateway, ok := a.resolveAgentLocalSpeechGateway(c, auth)
	if !ok {
		return
	}
	refusal, err := speechGateway.ActOnLocalSpeech(c.Request.Context(), roomagent.LocalSpeechActionCommand{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: auth.SponsorActorID,
		ComputerID:   computer.ComputerID,
		RequestID:    ids.New("local_speech_action"),
		Action:       "refresh",
		ExpiresAt:    time.Now().UTC().Add(localSpeechActionLifetime),
	})
	if a.writeAgentLocalSpeechActionError(c, refusal, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, teamhubagentapi.AgentBriefingRefreshAcceptedResponse{
		ComputerId: computer.ComputerID,
		Action:     "refresh",
	})
}

func (a *App) actAgentBriefingAsr(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_asr_action")
	if !ok || !a.requireAgentVoiceLocalSpeech(c) {
		return
	}
	var req teamhubagentapi.AgentBriefingAsrActionRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	pubReq := httpapi.LocalSpeechActionRequest{
		Action:            httpapi.LocalSpeechActionRequestAction(req.Action),
		ModelId:           req.ModelId,
		UseGpu:            req.UseGpu,
		KeepLoadedSeconds: req.KeepLoadedSeconds,
		Language:          req.Language,
		IncludeGpuEngine:  req.IncludeGpuEngine,
	}
	if !validBriefingSpeechStrings(req.OperationId, req.ModelId, req.Language, req.Rationale) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Local ASR action contains disallowed NUL bytes or invalid UTF-8")
		return
	}
	if !validLocalSpeechAction(pubReq) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Local ASR action parameters are invalid")
		return
	}
	if pubReq.ModelId != nil && voice.RetiredLocalModel(*pubReq.ModelId) &&
		pubReq.Action != httpapi.LocalSpeechActionRequestCancel && pubReq.Action != httpapi.LocalSpeechActionRequestRemove {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Requested local ASR model is retired or unknown")
		return
	}
	computer, _, ok := a.resolveAgentLocalSpeechGateway(c, auth)
	if !ok {
		return
	}
	paramsBytes, err := json.Marshal(briefingAsrActionConfirmParams{
		TenantID:          computer.Owner.TenantID,
		ComputerID:        computer.ComputerID,
		Action:            string(req.Action),
		ModelID:           req.ModelId,
		UseGPU:            req.UseGpu,
		KeepLoadedSeconds: req.KeepLoadedSeconds,
		Language:          req.Language,
		IncludeGPUEngine:  req.IncludeGpuEngine,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare local ASR confirmation")
		return
	}
	modelLabel := derefString(req.ModelId)
	summaryLine := fmt.Sprintf("Run local ASR action %q on Computer %s", string(req.Action), computer.ComputerID)
	if modelLabel != "" {
		summaryLine = fmt.Sprintf("Run local ASR action %q for model %q on Computer %s", string(req.Action), modelLabel, computer.ComputerID)
	}
	diff := []typedcard.CliActionDiffItem{
		{Field: "computer_id", Before: computer.ComputerID, After: computer.ComputerID},
		{Field: "action", Before: "", After: string(req.Action)},
	}
	if modelLabel != "" {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "model_id", Before: "", After: modelLabel})
	}
	if req.Language != nil {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "language", Before: "", After: *req.Language})
	}
	var riskFlags []string
	if req.Action == teamhubagentapi.AgentBriefingLocalSpeechActionRemove {
		riskFlags = []string{typedcard.CliActionRiskFlagIrreversible}
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodeBriefingAsrAction,
		Domain:         "briefing",
		RiskLevel:      "high",
		Params:         paramsBytes,
		FrozenDiff:     diff,
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summaryLine,
		ActionSummary:  summaryLine,
		CommandPreview: fmt.Sprintf("teamhub briefing asr action %s", string(req.Action)),
		RiskFlags:      riskFlags,
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) executeBriefingAsrAction(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params briefingAsrActionConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.TenantID) == "" || strings.TrimSpace(params.ComputerID) == "" {
		return cliActionFailed("invalid local ASR action parameters")
	}
	if !widgetTenantMatches(decision, params.TenantID) {
		return cliActionFailed("local ASR action tenant mismatch")
	}
	if !a.voiceLocalSpeech {
		return cliActionFailed("local speech management is disabled")
	}
	speechGateway, hasGateway := a.localComputers.(roomagent.LocalSpeechManagement)
	if !hasGateway || speechGateway == nil {
		return cliActionFailed("local speech service is unavailable")
	}
	computer, err := a.lookupBriefingLocalComputer(ctx, params.ComputerID)
	if err != nil || computer.Owner.TenantID != params.TenantID || computer.Owner.OwnerActorID != req.SponsorActorID {
		return cliActionFailed("local Computer ownership check failed")
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		return cliActionFailed("local Computer is offline")
	}
	cmd := roomagent.LocalSpeechActionCommand{
		TenantID:          params.TenantID,
		OwnerActorID:      req.SponsorActorID,
		ComputerID:        params.ComputerID,
		RequestID:         ids.New("local_speech_action"),
		Action:            params.Action,
		ModelID:           derefString(params.ModelID),
		UseGPU:            params.UseGPU,
		KeepLoadedSeconds: params.KeepLoadedSeconds,
		Language:          derefString(params.Language),
		IncludeGPUEngine:  params.IncludeGPUEngine,
		ExpiresAt:         time.Now().UTC().Add(localSpeechActionLifetime),
	}
	refusal, err := speechGateway.ActOnLocalSpeech(ctx, cmd)
	if err != nil {
		return cliActionFailed("local ASR action failed: " + err.Error())
	}
	if refusal != nil {
		return cliActionFailed("local ASR action refused: " + refusal.Code)
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"computer_id": params.ComputerID,
			"action":      params.Action,
			"model_id":    derefString(params.ModelID),
		},
	}, nil
}

func (a *App) getAgentBriefingTtsStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_tts_status")
	if !ok || !a.requireAgentVoiceLocalSpeech(c) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	record, err := readAgentLocalTtsRecord(c.Request.Context(), a, computer.Owner.TenantID, auth.SponsorActorID, computer.ComputerID)
	if err != nil {
		if isBriefingLocalStateMissing(err) {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Local Computer TTS status was not found")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local TTS snapshot is temporarily unavailable")
		return
	}
	view, err := localTtsView(record, auth.SponsorActorID, time.Now())
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not project local TTS status")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentBriefingTtsStatus(view))
}

func (a *App) refreshAgentBriefingTts(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_tts_refresh")
	if !ok || !a.requireAgentVoiceLocalSpeech(c) {
		return
	}
	var req teamhubagentapi.AgentBriefingRefreshRequest
	if !a.decodeOptionalBriefingJSON(c, &req) {
		return
	}
	computer, ttsGateway, ok := a.resolveAgentLocalTtsGateway(c, auth)
	if !ok {
		return
	}
	refusal, err := ttsGateway.ActOnLocalTts(c.Request.Context(), roomagent.LocalTtsActionCommand{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: auth.SponsorActorID,
		ComputerID:   computer.ComputerID,
		RequestID:    ids.New("local_tts_action"),
		Action:       "refresh",
		ExpiresAt:    time.Now().UTC().Add(localTtsActionLifetime),
	})
	if a.writeAgentLocalTtsActionError(c, refusal, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, teamhubagentapi.AgentBriefingRefreshAcceptedResponse{
		ComputerId: computer.ComputerID,
		Action:     "refresh",
	})
}

func (a *App) actAgentBriefingTts(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_tts_action")
	if !ok || !a.requireAgentVoiceLocalSpeech(c) {
		return
	}
	var req teamhubagentapi.AgentBriefingTtsActionRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	var pubFormat *httpapi.LocalTtsResponseFormat
	if req.ResponseFormat != nil {
		f := httpapi.LocalTtsResponseFormat(*req.ResponseFormat)
		pubFormat = &f
	}
	pubReq := httpapi.LocalTtsActionRequest{
		Action:            httpapi.LocalTtsActionRequestAction(req.Action),
		ModelId:           req.ModelId,
		Voice:             req.Voice,
		Speed:             req.Speed,
		ResponseFormat:    pubFormat,
		UseGpu:            req.UseGpu,
		KeepLoadedSeconds: req.KeepLoadedSeconds,
		Language:          req.Language,
		IncludeGpuEngine:  req.IncludeGpuEngine,
	}
	if !validBriefingSpeechStrings(req.OperationId, req.ModelId, req.Voice, req.Language, req.Rationale) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Local TTS action contains disallowed NUL bytes or invalid UTF-8")
		return
	}
	if !validLocalTtsAction(pubReq) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Local TTS action parameters are invalid")
		return
	}
	if pubReq.ModelId != nil && voice.RetiredLocalModel(*pubReq.ModelId) &&
		pubReq.Action != httpapi.LocalTtsActionRequestCancel && pubReq.Action != httpapi.LocalTtsActionRequestRemove {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Requested local TTS model is retired or unknown")
		return
	}
	if pubReq.Voice != nil &&
		pubReq.Action != httpapi.LocalTtsActionRequestCancel && pubReq.Action != httpapi.LocalTtsActionRequestRemove {
		if voice.RetiredLocalVoice(derefString(pubReq.ModelId), *pubReq.Voice) {
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Requested local TTS voice is retired or unknown")
			return
		}
	}
	computer, _, ok := a.resolveAgentLocalTtsGateway(c, auth)
	if !ok {
		return
	}
	var respFmtStr *string
	if req.ResponseFormat != nil {
		v := string(*req.ResponseFormat)
		respFmtStr = &v
	}
	paramsBytes, err := json.Marshal(briefingTtsActionConfirmParams{
		TenantID:          computer.Owner.TenantID,
		ComputerID:        computer.ComputerID,
		Action:            string(req.Action),
		ModelID:           req.ModelId,
		Voice:             req.Voice,
		Speed:             req.Speed,
		ResponseFormat:    respFmtStr,
		UseGPU:            req.UseGpu,
		KeepLoadedSeconds: req.KeepLoadedSeconds,
		Language:          req.Language,
		IncludeGPUEngine:  req.IncludeGpuEngine,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare local TTS confirmation")
		return
	}
	modelLabel := derefString(req.ModelId)
	summaryLine := fmt.Sprintf("Run local TTS action %q on Computer %s", string(req.Action), computer.ComputerID)
	if modelLabel != "" {
		summaryLine = fmt.Sprintf("Run local TTS action %q for model %q on Computer %s", string(req.Action), modelLabel, computer.ComputerID)
	}
	diff := []typedcard.CliActionDiffItem{
		{Field: "computer_id", Before: computer.ComputerID, After: computer.ComputerID},
		{Field: "action", Before: "", After: string(req.Action)},
	}
	if modelLabel != "" {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "model_id", Before: "", After: modelLabel})
	}
	if req.Voice != nil {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "voice", Before: "", After: *req.Voice})
	}
	var riskFlags []string
	if req.Action == teamhubagentapi.AgentBriefingLocalSpeechActionRemove {
		riskFlags = []string{typedcard.CliActionRiskFlagIrreversible}
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodeBriefingTtsAction,
		Domain:         "briefing",
		RiskLevel:      "high",
		Params:         paramsBytes,
		FrozenDiff:     diff,
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summaryLine,
		ActionSummary:  summaryLine,
		CommandPreview: fmt.Sprintf("teamhub briefing tts action %s", string(req.Action)),
		RiskFlags:      riskFlags,
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) executeBriefingTtsAction(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params briefingTtsActionConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.TenantID) == "" || strings.TrimSpace(params.ComputerID) == "" {
		return cliActionFailed("invalid local TTS action parameters")
	}
	if !widgetTenantMatches(decision, params.TenantID) {
		return cliActionFailed("local TTS action tenant mismatch")
	}
	if !a.voiceLocalSpeech {
		return cliActionFailed("local TTS management is disabled")
	}
	ttsGateway, hasGateway := a.localComputers.(roomagent.LocalTtsManagement)
	if !hasGateway || ttsGateway == nil {
		return cliActionFailed("local TTS service is unavailable")
	}
	computer, err := a.lookupBriefingLocalComputer(ctx, params.ComputerID)
	if err != nil || computer.Owner.TenantID != params.TenantID || computer.Owner.OwnerActorID != req.SponsorActorID {
		return cliActionFailed("local Computer ownership check failed")
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		return cliActionFailed("local Computer is offline")
	}
	cmd := roomagent.LocalTtsActionCommand{
		TenantID:          params.TenantID,
		OwnerActorID:      req.SponsorActorID,
		ComputerID:        params.ComputerID,
		RequestID:         ids.New("local_tts_action"),
		Action:            params.Action,
		ModelID:           derefString(params.ModelID),
		Voice:             derefString(params.Voice),
		Speed:             params.Speed,
		ResponseFormat:    derefString(params.ResponseFormat),
		UseGPU:            params.UseGPU,
		KeepLoadedSeconds: params.KeepLoadedSeconds,
		Language:          derefString(params.Language),
		IncludeGPUEngine:  params.IncludeGPUEngine,
		ExpiresAt:         time.Now().UTC().Add(localTtsActionLifetime),
	}
	refusal, err := ttsGateway.ActOnLocalTts(ctx, cmd)
	if err != nil {
		return cliActionFailed("local TTS action failed: " + err.Error())
	}
	if refusal != nil {
		return cliActionFailed("local TTS action refused: " + refusal.Code)
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"computer_id": params.ComputerID,
			"action":      params.Action,
			"model_id":    derefString(params.ModelID),
		},
	}, nil
}

func (a *App) synthesizeAgentBriefingTts(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_tts_speak")
	if !ok || !a.requireAgentVoiceLocalSpeech(c) {
		return
	}
	downloadAudio, validBool := a.parseAgentBriefingDownloadFlag(c)
	if !validBool {
		return
	}

	var req teamhubagentapi.AgentBriefingTtsSpeakRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	var pubFormat *httpapi.LocalTtsResponseFormat
	if req.ResponseFormat != nil {
		f := httpapi.LocalTtsResponseFormat(*req.ResponseFormat)
		pubFormat = &f
	}
	pubReq := httpapi.LocalTtsSynthesizeRequest{
		Input:             req.Input,
		ModelId:           req.ModelId,
		Voice:             req.Voice,
		Speed:             req.Speed,
		ResponseFormat:    pubFormat,
		UseGpu:            req.UseGpu,
		KeepLoadedSeconds: req.KeepLoadedSeconds,
		Instructions:      req.Instructions,
	}
	if !validLocalTtsSynthesize(pubReq) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Local TTS synthesis parameters are invalid")
		return
	}
	computer, ttsGateway, ok := a.resolveAgentLocalTtsGateway(c, auth)
	if !ok {
		return
	}
	modelID, keepVoice, ok := a.resolveAgentTtsSynthesisModel(c, req.ModelId, req.Voice, computer.Owner.TenantID, auth.SponsorActorID, computer.ComputerID)
	if !ok {
		return
	}
	cmd := roomagent.LocalTtsSynthesizeCommand{
		TenantID:          computer.Owner.TenantID,
		OwnerActorID:      auth.SponsorActorID,
		ComputerID:        computer.ComputerID,
		Input:             req.Input,
		ModelID:           modelID,
		Speed:             req.Speed,
		UseGPU:            req.UseGpu,
		KeepLoadedSeconds: req.KeepLoadedSeconds,
		Instructions:      derefString(req.Instructions),
	}
	if req.Voice != nil && keepVoice {
		cmd.Voice = *req.Voice
	}
	if req.ResponseFormat != nil {
		cmd.ResponseFormat = string(*req.ResponseFormat)
	}
	result, err := ttsGateway.SynthesizeLocalTts(c.Request.Context(), cmd)
	if err != nil {
		a.writeAgentTtsSynthError(c, err)
		return
	}
	audioBytes, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(result.AudioWavBase64))
	if decErr != nil {
		a.writeAgentAPIError(c, http.StatusBadGateway, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local TTS sidecar returned malformed audio bytes")
		return
	}
	contentType := strings.TrimSpace(result.ContentType)
	if contentType == "" {
		contentType = "audio/wav"
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	if downloadAudio {
		c.Header("X-TeamHub-Audio-Model", result.Model)
		c.Header("X-TeamHub-Audio-Voice", result.Voice)
		c.Header("X-TeamHub-Audio-Sample-Rate", strconv.Itoa(result.SampleRate))
		c.Header("X-TeamHub-Audio-Duration-Seconds", strconv.FormatFloat(float64(result.DurationSeconds), 'f', 3, 32))
		c.Header("X-TeamHub-Audio-Requested-Device", result.RequestedDevice)
		if result.EffectiveDevice != nil {
			c.Header("X-TeamHub-Audio-Effective-Device", *result.EffectiveDevice)
		}
		if result.FallbackReason != nil {
			c.Header("X-TeamHub-Audio-Fallback-Reason", *result.FallbackReason)
		}
		c.Data(http.StatusOK, contentType, audioBytes)
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentBriefingTtsSpeakResponse{
		AudioBytes:      len(audioBytes),
		AudioStripped:   true,
		ContentType:     contentType,
		SampleRate:      result.SampleRate,
		DurationSeconds: result.DurationSeconds,
		Model:           result.Model,
		Voice:           result.Voice,
		RequestedDevice: result.RequestedDevice,
		EffectiveDevice: result.EffectiveDevice,
		FallbackReason:  result.FallbackReason,
	})
}

func (a *App) resolveAgentTtsSynthesisModel(
	c *gin.Context,
	requested, voiceID *string,
	tenantID, sponsorActorID, computerID string,
) (string, bool, bool) {
	if requested != nil {
		if voice.RetiredLocalModel(*requested) {
			a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Requested local TTS model is retired or unknown")
			return "", false, false
		}
		keep := voiceID == nil || !voice.RetiredLocalVoice(*requested, *voiceID)
		return *requested, keep, true
	}
	record, err := readAgentLocalTtsRecord(c.Request.Context(), a, tenantID, sponsorActorID, computerID)
	if err != nil {
		return "", true, true
	}
	modelID, keepVoice, known := voice.SynthesisModel(record.Snapshot, derefString(voiceID))
	if !known {
		return "", true, true
	}
	if modelID == "" {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "No active local TTS model is installed on this Computer")
		return "", false, false
	}
	return modelID, keepVoice, true
}

func (a *App) resolveAgentLocalSpeechGateway(
	c *gin.Context,
	auth agentauth.Authorization,
) (agentruntimestate.LocalComputer, roomagent.LocalSpeechManagement, bool) {
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return agentruntimestate.LocalComputer{}, nil, false
	}
	gateway, ok := a.localComputers.(roomagent.LocalSpeechManagement)
	if !ok || gateway == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local speech gateway is unavailable")
		return agentruntimestate.LocalComputer{}, nil, false
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sponsor Local Computer is currently offline")
		return agentruntimestate.LocalComputer{}, nil, false
	}
	return computer, gateway, true
}

func (a *App) resolveAgentLocalTtsGateway(
	c *gin.Context,
	auth agentauth.Authorization,
) (agentruntimestate.LocalComputer, roomagent.LocalTtsManagement, bool) {
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return agentruntimestate.LocalComputer{}, nil, false
	}
	gateway, ok := a.localComputers.(roomagent.LocalTtsManagement)
	if !ok || gateway == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local TTS gateway is unavailable")
		return agentruntimestate.LocalComputer{}, nil, false
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sponsor Local Computer is currently offline")
		return agentruntimestate.LocalComputer{}, nil, false
	}
	return computer, gateway, true
}

func (a *App) writeAgentLocalSpeechActionError(c *gin.Context, refusal *roomagent.LocalSpeechActionRefusal, err error) bool {
	if err == nil && refusal == nil {
		return false
	}
	if refusal != nil {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Local speech action refused: "+refusal.Code)
		return true
	}
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeBriefingComputerMissingError(c)
	case errors.Is(err, roomagent.ErrLocalComputerOffline), errors.Is(err, roomagent.ErrLocalSpeechUnsupported), errors.Is(err, roomagent.ErrLocalSpeechTimeout):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local speech runtime is unavailable or timed out")
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local speech action could not complete")
	}
	return true
}

func (a *App) writeAgentLocalTtsActionError(c *gin.Context, refusal *roomagent.LocalTtsActionRefusal, err error) bool {
	if err == nil && refusal == nil {
		return false
	}
	if refusal != nil {
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Local TTS action refused: "+refusal.Code)
		return true
	}
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeBriefingComputerMissingError(c)
	case errors.Is(err, roomagent.ErrLocalComputerOffline), errors.Is(err, roomagent.ErrLocalTtsUnsupported), errors.Is(err, roomagent.ErrLocalTtsTimeout):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local TTS runtime is unavailable or timed out")
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local TTS action could not complete")
	}
	return true
}

func (a *App) writeAgentTtsSynthError(c *gin.Context, err error) {
	var synthErr *roomagent.LocalTtsSynthesizeError
	switch {
	case errors.As(err, &synthErr):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Local TTS synthesis refused: "+synthErr.Code)
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeBriefingComputerMissingError(c)
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local TTS synthesis is temporarily unavailable")
	}
}

func projectAgentBriefingAsrStatus(view httpapi.LocalSpeechView) teamhubagentapi.AgentBriefingAsrStatusResponse {
	models := make([]teamhubagentapi.AgentBriefingAsrModelSummary, 0, len(view.Models))
	for _, m := range view.Models {
		langs := append([]string(nil), m.Languages...)
		if langs == nil {
			langs = []string{}
		}
		models = append(models, teamhubagentapi.AgentBriefingAsrModelSummary{
			Id:            m.Id,
			Name:          m.Name,
			Engine:        m.Engine,
			Languages:     langs,
			State:         string(m.State),
			Active:        m.Active,
			GpuSupported:  m.GpuSupported,
			DiskSizeBytes: m.DiskSizeBytes,
		})
	}
	out := teamhubagentapi.AgentBriefingAsrStatusResponse{
		ComputerId:  view.Computer.ComputerId,
		Online:      view.Computer.Status == httpapi.LocalModelsComputerOnline,
		Available:   view.Available,
		ObservedAt:  view.ObservedAt,
		ToolVersion: view.ToolVersion,
		Models:      models,
	}
	if view.Reason != nil {
		reason := string(view.Reason.Code)
		out.UnavailableReason = &reason
	}
	if view.Config != nil {
		out.ActiveModel = view.Config.ModelId
		lang := view.Config.Language
		out.Language = &lang
		useGPU := view.Config.UseGpu
		out.UseGpu = &useGPU
		keep := view.Config.KeepLoadedSeconds
		out.KeepLoadedSeconds = &keep
	}
	if view.Runtime != nil {
		st := string(view.Runtime.State)
		out.RuntimeState = &st
		if view.Runtime.ActiveModel != nil {
			out.ActiveModel = view.Runtime.ActiveModel
		}
		if view.Runtime.EffectiveDevice != nil {
			dev := string(*view.Runtime.EffectiveDevice)
			out.EffectiveDevice = &dev
		}
	}
	return out
}

func projectAgentBriefingTtsStatus(view httpapi.LocalTtsView) teamhubagentapi.AgentBriefingTtsStatusResponse {
	models := make([]teamhubagentapi.AgentBriefingTtsModelSummary, 0, len(view.Models))
	for _, m := range view.Models {
		langs := append([]string(nil), m.Languages...)
		if langs == nil {
			langs = []string{}
		}
		models = append(models, teamhubagentapi.AgentBriefingTtsModelSummary{
			Id:            m.Id,
			Name:          m.Name,
			Engine:        m.Engine,
			Languages:     langs,
			State:         string(m.State),
			Active:        m.Active,
			GpuSupported:  m.GpuSupported,
			DiskSizeBytes: m.DiskSizeBytes,
			DefaultVoice:  m.DefaultVoice,
			VoiceCount:    m.VoiceCount,
		})
	}
	out := teamhubagentapi.AgentBriefingTtsStatusResponse{
		ComputerId:  view.Computer.ComputerId,
		Online:      view.Computer.Status == httpapi.LocalModelsComputerOnline,
		Available:   view.Available,
		ObservedAt:  view.ObservedAt,
		ToolVersion: view.ToolVersion,
		Models:      models,
	}
	if view.Reason != nil {
		reason := string(view.Reason.Code)
		out.UnavailableReason = &reason
	}
	if view.Config != nil {
		out.ActiveModel = view.Config.ModelId
		out.DefaultVoice = view.Config.Voice
		speed := view.Config.Speed
		out.Speed = &speed
		fmtVal := teamhubagentapi.AgentBriefingLocalTtsResponseFormat(view.Config.ResponseFormat)
		out.ResponseFormat = &fmtVal
		lang := view.Config.Language
		out.Language = &lang
		useGPU := view.Config.UseGpu
		out.UseGpu = &useGPU
		keep := view.Config.KeepLoadedSeconds
		out.KeepLoadedSeconds = &keep
	}
	if view.Runtime != nil {
		st := string(view.Runtime.State)
		out.RuntimeState = &st
		if view.Runtime.ActiveModel != nil {
			out.ActiveModel = view.Runtime.ActiveModel
		}
		if view.Runtime.DefaultVoice != nil {
			out.DefaultVoice = view.Runtime.DefaultVoice
		}
		if view.Runtime.EffectiveDevice != nil {
			dev := string(*view.Runtime.EffectiveDevice)
			out.EffectiveDevice = &dev
		}
	}
	return out
}

func validBriefingSpeechStrings(values ...*string) bool {
	for _, ptr := range values {
		if ptr == nil {
			continue
		}
		if !utf8.ValidString(*ptr) || strings.ContainsRune(*ptr, 0) {
			return false
		}
	}
	return true
}
