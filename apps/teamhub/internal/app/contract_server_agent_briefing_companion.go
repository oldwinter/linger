package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	agentBriefingMaxTranscribeBodyBytes = 16 << 20
	agentBriefingMaxAudioDownloadBytes  = 32 << 20
	agentBriefingMaxUpstreamJSONBytes   = 24 << 20
)

var (
	agentBriefingIDPattern       = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
	agentBriefingLanguagePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`)
	agentBriefingMimePattern     = regexp.MustCompile(`^audio/[A-Za-z0-9.+-]{1,48}$`)
)

type agentBriefingBargeInSender func(
	ctx context.Context,
	token string,
	input agentsendmessage.Input,
) (agentsendmessage.Result, error)

var sendAgentBriefingBargeInMessage = func(a *App) agentBriefingBargeInSender {
	if a.agentSendMessages == nil {
		return nil
	}
	return a.agentSendMessages.Send
}

func (a *App) requireAnotherMeBriefingOwner(
	c *gin.Context,
	auth agentauth.Authorization,
	domainLabel string,
) (string, string, bool) {
	if auth.Principal == nil || strings.TrimSpace(auth.TenantID) == "" {
		a.writeAgentAPIError(
			c,
			http.StatusForbidden,
			teamhubagentapi.AgentApiErrorCodeOperationForbidden,
			domainLabel+" requires a bound Human owner",
		)
		return "", "", false
	}
	if auth.AgentType != "anotherme" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, domainLabel+" is restricted to Another Me")
		return "", "", false
	}
	ownerActor := strings.TrimSpace(auth.UserArtifactOwnerActorID)
	sponsorActor := strings.TrimSpace(auth.SponsorActorID)
	ownerAccount := strings.TrimSpace(auth.UserArtifactOwnerAccountID)
	mismatch := sponsorActor != "" && ownerActor != sponsorActor
	if ownerActor == "" || ownerAccount == "" || mismatch {
		a.writeAgentAPIError(
			c,
			http.StatusForbidden,
			teamhubagentapi.AgentApiErrorCodeOperationForbidden,
			domainLabel+" requires a bound Human owner",
		)
		return "", "", false
	}
	return ownerActor, ownerAccount, true
}

func (a *App) requireAgentBriefingHostOwner(c *gin.Context, auth agentauth.Authorization) bool {
	if _, err := a.resolveAgentOwnedComputer(
		c.Request.Context(),
		auth,
		true,
	); err != nil {
		a.writeCliComputerResolveError(c, err)
		return false
	}
	return true
}

func (a *App) decodeOptionalBriefingJSON(c *gin.Context, target any) bool {
	if c.Request.Body == nil || c.Request.ContentLength == 0 {
		return true
	}
	body := http.MaxBytesReader(c.Writer, c.Request.Body, agentEmptyBodyCheckMaxBytes*16)
	err := decodeStrictJSON(body, target, "briefing payload must contain one JSON object")
	if err == nil || errors.Is(err, io.EOF) {
		return true
	}
	if a.writeAgentExecutionClaimError(c, err) {
		return false
	}
	a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Briefing request JSON is invalid")
	return false
}

func (a *App) getAgentBriefingContext(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_context")
	if !ok {
		return
	}
	if strings.TrimSpace(auth.SponsorActorID) == "" || strings.TrimSpace(auth.SponsorAccountID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Voice Briefing context requires a bound Sponsor")
		return
	}
	ownerActorID, ownerAccountID, ok := a.requireAnotherMeBriefingOwner(c, auth, "Voice Briefing context")
	if !ok {
		return
	}
	now := voiceCompanionNow().UTC()
	sources := loadVoiceCompanionBriefingSources(c.Request.Context(), a, ownerAccountID, auth.TenantID, ownerActorID)
	awayRecap := buildBriefingAwayRecap(sources, ownerActorID, now)
	calendarEvents := buildBriefingCalendarEvents(sources.TrackingItems, now)
	meetingFollowUps := buildBriefingFollowUps(sources.NeedsYou, sources.WorkItems, ownerActorID)
	pocketNotes := buildBriefingPocketNotes(sources.PocketNotes, now)
	highlights := buildBriefingHighlights(sources.LookAroundItems)

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentBriefingContextResponse{
		DateLabel:        now.Format("2006-01-02"),
		AwayRecap:        convertAgentAwayRecap(awayRecap),
		CalendarEvents:   convertAgentCalendarEvents(calendarEvents),
		MeetingFollowUps: convertAgentFollowUps(meetingFollowUps),
		PocketNotes:      convertAgentPocketNotes(pocketNotes),
		Highlights:       convertAgentHighlights(highlights),
		Counts: teamhubagentapi.VoiceCompanionBriefingContextCounts{
			AwayRecap:        len(awayRecap),
			CalendarEvents:   len(calendarEvents),
			MeetingFollowUps: len(meetingFollowUps),
			PocketNotes:      len(pocketNotes),
			Highlights:       len(highlights),
		},
	})
}

func (a *App) submitAgentBriefingBargeIn(c *gin.Context) {
	token, _ := strictAgentBearer(c)
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_barge_in")
	if !ok {
		return
	}
	if strings.TrimSpace(auth.SponsorActorID) == "" || strings.TrimSpace(auth.SponsorAccountID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Voice Briefing barge-in requires a bound Sponsor")
		return
	}
	_, ownerAccountID, ok := a.requireAnotherMeBriefingOwner(c, auth, "Voice Briefing barge-in")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentBriefingBargeInRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	validated, bargeInErr := validateVoiceBargeInPayload(req.BriefingId, req.ChapterTitle, req.Utterance, req.TargetActorId)
	if bargeInErr != "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, bargeInErr)
		return
	}
	chapterTitle := validated.chapterTitle
	utterance := validated.utterance
	targetActorID := validated.targetActorID
	if req.OperationId != nil {
		rawOpID := strings.TrimSpace(*req.OperationId)
		if rawOpID != "" && (!utf8.ValidString(rawOpID) || !cliOperationIDPattern.MatchString(rawOpID)) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id contains disallowed characters")
			return
		}
	}
	// Never allow an Agent to open or message a Sponsor direct room with another actor.
	if targetActorID != "" && targetActorID != auth.AgentActorID {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent briefing barge-in cannot impersonate Sponsor to message another actor")
		return
	}
	ctx := c.Request.Context()
	roomID, err := resolveVoiceCompanionBargeInRoom(ctx, a, ownerAccountID, auth.TenantID, "")
	if err != nil {
		a.writeAgentBargeInResolveError(c, err)
		return
	}
	sender := sendAgentBriefingBargeInMessage(a)
	if sender == nil {
		a.writeAgentAPIError(
			c,
			http.StatusServiceUnavailable,
			teamhubagentapi.AgentApiErrorCodeDependencyUnavailable,
			"Voice Briefing barge-in delivery service is unavailable",
		)
		return
	}
	rawMessage := "[Voice Briefing \u00b7 " + chapterTitle + "] " + utterance
	idemKey := resolveSidebarOperationID(c, req.OperationId)
	if !idempotencyKeyPattern.MatchString(idemKey) {
		idemKey = idgen.New("barge_in")
	}
	digest := sha256.Sum256([]byte("agent_briefing_barge_in:" + roomID + "\x00" + idemKey))
	invocationID := "agent-invocation-sha256:" + hex.EncodeToString(digest[:])
	sendResult, err := sender(ctx, token, agentsendmessage.Input{
		SourceInboxIDs: []string{},
		InvocationID:   invocationID,
		InboxID:        "room:" + roomID,
		Atomic: &agentsendmessage.AtomicInput{
			Segments: []agentsendmessage.PreparedSegment{
				{Type: "text", Content: rawMessage},
			},
			Uploads: []agentsendmessage.PreparedUpload{},
		},
	})
	if err != nil {
		a.writeAgentBargeInCommitError(c, err)
		return
	}
	_, ackText := selectBargeInAcknowledgement(utterance)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentBriefingBargeInResponse{
		RoomId:              roomID,
		MessageId:           sendResult.MessageID,
		AcknowledgementText: ackText,
	})
}

func (a *App) getAgentBriefingLatest(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_latest")
	if !ok {
		return
	}
	if _, _, ok := a.requireAnotherMeBriefingOwner(c, auth, "Voice Briefing latest"); !ok {
		return
	}
	if !a.requireAgentBriefingHostOwner(c, auth) {
		return
	}
	status, raw, _, err := a.callNodeServicesVoiceCompanion(
		c.Request.Context(),
		http.MethodGet,
		"/v1/voice-companion/briefings/latest?includeAudio=false",
		nil,
		"application/json",
		localAiControlTimeout,
		agentBriefingMaxUpstreamJSONBytes,
	)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion briefing runtime is temporarily unavailable")
		return
	}
	if status < 200 || status >= 300 {
		a.writeAgentVoiceCompanionUpstreamError(c, status, raw)
		return
	}
	var envelope struct {
		Briefing json.RawMessage `json:"briefing"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		a.writeAgentAPIError(c, http.StatusBadGateway, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion returned an unreadable latest briefing payload")
		return
	}
	trimmed := bytes.TrimSpace(envelope.Briefing)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, teamhubagentapi.AgentBriefingLatestResponse{
			Available:     false,
			AudioStripped: true,
		})
		return
	}
	session, err := parseSanitizedBriefingSession(trimmed)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadGateway, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion returned an invalid briefing session")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentBriefingLatestResponse{
		Available:     true,
		AudioStripped: true,
		Briefing:      &session,
	})
}

func (a *App) generateAgentBriefing(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_generate")
	if !ok {
		return
	}
	ownerActorID, ownerAccountID, ok := a.requireAnotherMeBriefingOwner(c, auth, "Voice Briefing generate")
	if !ok {
		return
	}
	if !a.requireAgentBriefingHostOwner(c, auth) {
		return
	}
	var req teamhubagentapi.AgentBriefingGenerateRequest
	if !a.decodeOptionalBriefingJSON(c, &req) {
		return
	}
	style := "solo"
	if req.Style != nil {
		switch *req.Style {
		case teamhubagentapi.AgentBriefingStyleSolo, teamhubagentapi.AgentBriefingStyleDuo:
			style = string(*req.Style)
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "style must be solo or duo")
			return
		}
	}
	if req.TargetDurationSec != nil && (*req.TargetDurationSec < 30 || *req.TargetDurationSec > 1800) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "target_duration_sec must be between 30 and 1800")
		return
	}

	upstreamInput := a.buildUpstreamBriefingGenerateInput(c.Request.Context(), ownerAccountID, auth.TenantID, ownerActorID, req.Input, req.Locale)
	payload := map[string]any{
		"style": style,
		"input": upstreamInput,
	}
	if req.TargetDurationSec != nil {
		payload["targetDurationSec"] = *req.TargetDurationSec
	}
	if req.SynthesizeAudio != nil {
		payload["synthesizeAudio"] = *req.SynthesizeAudio
	}
	status, raw, _, err := a.callNodeServicesVoiceCompanion(
		c.Request.Context(),
		http.MethodPost,
		"/v1/voice-companion/briefings/generate",
		payload,
		"application/json",
		localAiProxyTimeout,
		agentBriefingMaxUpstreamJSONBytes,
	)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion briefing generator is temporarily unavailable")
		return
	}
	if status < 200 || status >= 300 {
		a.writeAgentVoiceCompanionUpstreamError(c, status, raw)
		return
	}
	session, err := parseSanitizedBriefingSession(raw)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadGateway, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion returned an invalid generated briefing")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, session)
}

func (a *App) getAgentBriefingChapterAudio(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_audio")
	if !ok {
		return
	}
	if _, _, ok := a.requireAnotherMeBriefingOwner(c, auth, "Voice Briefing audio"); !ok {
		return
	}
	if !a.requireAgentBriefingHostOwner(c, auth) {
		return
	}
	briefingID := strings.TrimSpace(c.Query("briefing_id"))
	if !agentBriefingIDPattern.MatchString(briefingID) || strings.Contains(briefingID, "..") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "briefing_id must match [A-Za-z0-9._-] without path traversal")
		return
	}
	rawChapter := strings.TrimSpace(c.Query("chapter_index"))
	chapterIdx, err := strconv.Atoi(rawChapter)
	if err != nil || chapterIdx < 0 || chapterIdx > 100 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "chapter_index must be an integer between 0 and 100")
		return
	}
	upstreamPath := fmt.Sprintf("/v1/voice-companion/briefings/%s/chapters/%d/audio", url.PathEscape(briefingID), chapterIdx)
	status, raw, contentType, err := a.callNodeServicesVoiceCompanion(
		c.Request.Context(),
		http.MethodGet,
		upstreamPath,
		nil,
		"audio/wav",
		localAiProxyTimeout,
		agentBriefingMaxAudioDownloadBytes,
	)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion chapter audio stream is temporarily unavailable")
		return
	}
	if status < 200 || status >= 300 {
		a.writeAgentVoiceCompanionUpstreamError(c, status, raw)
		return
	}
	if contentType == "" {
		contentType = "audio/wav"
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Data(http.StatusOK, contentType, raw)
}

func (a *App) transcribeAgentBriefingAudio(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_transcribe")
	if !ok || !a.requireAgentBriefingHostOwner(c, auth) {
		return
	}
	var req teamhubagentapi.AgentBriefingTranscribeRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, agentBriefingMaxTranscribeBodyBytes)
	if err := decodeStrictJSON(body, &req, "transcription payload must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Audio transcription clip exceeds maximum allowed size")
			return
		}
		if key := agentExecutionClaimFromDecodeError(err); key != "" {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Execution authority claim is forbidden in transcription payload: "+key)
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Audio transcription request is invalid")
		return
	}
	trimmedB64 := strings.TrimSpace(req.AudioWavBase64)
	if len(trimmedB64) < 44 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "audio_wav_base64 must contain valid WAV audio")
		return
	}
	decodedWav, decErr := base64.StdEncoding.DecodeString(trimmedB64)
	if decErr != nil || len(decodedWav) < 44 || string(decodedWav[0:4]) != "RIFF" || string(decodedWav[8:12]) != "WAVE" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "audio_wav_base64 must be standard base64 encoding a RIFF/WAVE audio file")
		return
	}
	payload := map[string]any{"audio_wav_base64": trimmedB64}
	if req.Language != nil {
		lang := strings.TrimSpace(*req.Language)
		if lang != "" {
			if !agentBriefingLanguagePattern.MatchString(lang) {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "language must be a valid BCP-47 tag up to 32 characters")
				return
			}
			payload["language"] = lang
		}
	}
	if req.MimeType != nil {
		mimeType := strings.ToLower(strings.TrimSpace(*req.MimeType))
		if mimeType != "" {
			if !agentBriefingMimePattern.MatchString(mimeType) {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "mime_type must be a valid audio/* media type")
				return
			}
			payload["mime_type"] = mimeType
		}
	}
	status, raw, _, err := a.callNodeServicesVoiceCompanion(
		c.Request.Context(),
		http.MethodPost,
		"/v1/voice-companion/audio/transcribe",
		payload,
		"application/json",
		localAiProxyTimeout,
		agentJuryMaxResponseSize,
	)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion ASR transcription runtime is temporarily unavailable")
		return
	}
	if status < 200 || status >= 300 {
		a.writeAgentVoiceCompanionUpstreamError(c, status, raw)
		return
	}
	var resp teamhubagentapi.AgentBriefingTranscribeResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		a.writeAgentAPIError(c, http.StatusBadGateway, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion returned an unreadable transcription response")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) speakAgentBriefingDjDrop(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "briefing_dj_speak")
	if !ok {
		return
	}
	downloadAudio, validBool := a.parseAgentBriefingDownloadFlag(c)
	if !validBool || !a.requireAgentBriefingHostOwner(c, auth) {
		return
	}
	var req teamhubagentapi.AgentBriefingDjSpeakRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	summary := strings.TrimSpace(req.Summary)
	if summary == "" || utf8.RuneCountInString(summary) > 1000 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "summary must be 1 to 1000 characters")
		return
	}
	switch req.EventKind {
	case teamhubagentapi.AgentBriefingDjEventKindIdle,
		teamhubagentapi.AgentBriefingDjEventKindWorking,
		teamhubagentapi.AgentBriefingDjEventKindLookAround,
		teamhubagentapi.AgentBriefingDjEventKindNeedsYou,
		teamhubagentapi.AgentBriefingDjEventKindError,
		teamhubagentapi.AgentBriefingDjEventKindWaitingQuota,
		teamhubagentapi.AgentBriefingDjEventKindDone,
		teamhubagentapi.AgentBriefingDjEventKindMilestone,
		teamhubagentapi.AgentBriefingDjEventKindBriefingAck:
	default:
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "event_kind is not a supported Bot FM DJ event")
		return
	}
	payload := map[string]any{
		"event_kind": string(req.EventKind),
		"summary":    summary,
	}
	if req.ActorName != nil && strings.TrimSpace(*req.ActorName) != "" {
		payload["actor_name"] = strings.TrimSpace(*req.ActorName)
	}
	if req.Locale != nil && strings.TrimSpace(*req.Locale) != "" {
		payload["locale"] = strings.TrimSpace(*req.Locale)
	}
	if req.RoomName != nil && strings.TrimSpace(*req.RoomName) != "" {
		payload["room_name"] = strings.TrimSpace(*req.RoomName)
	}
	status, raw, _, err := a.callNodeServicesVoiceCompanion(
		c.Request.Context(),
		http.MethodPost,
		"/v1/voice-companion/dj/speak",
		payload,
		"application/json",
		localAiProxyTimeout,
		agentBriefingMaxUpstreamJSONBytes,
	)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion DJ synthesis runtime is temporarily unavailable")
		return
	}
	if status < 200 || status >= 300 {
		a.writeAgentVoiceCompanionUpstreamError(c, status, raw)
		return
	}
	var upstream httpapi.VoiceCompanionDjSpeakResponse
	if err := json.Unmarshal(raw, &upstream); err != nil {
		a.writeAgentAPIError(c, http.StatusBadGateway, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion returned an unreadable DJ drop response")
		return
	}
	var audioBytes []byte
	if upstream.AudioBase64 != nil && strings.TrimSpace(*upstream.AudioBase64) != "" {
		decoded, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(*upstream.AudioBase64))
		if decErr != nil {
			a.writeAgentAPIError(c, http.StatusBadGateway, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice Companion returned malformed DJ audio bytes")
			return
		}
		audioBytes = decoded
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	if downloadAudio && len(audioBytes) > 0 {
		ct := "audio/wav"
		if upstream.ContentType != nil && strings.TrimSpace(*upstream.ContentType) != "" {
			ct = strings.TrimSpace(*upstream.ContentType)
		}
		c.Header("X-TeamHub-Dj-Text", base64.RawURLEncoding.EncodeToString([]byte(upstream.Text)))
		if upstream.DurationMs != nil {
			c.Header("X-TeamHub-Dj-Duration-Ms", strconv.Itoa(*upstream.DurationMs))
		}
		if upstream.SkippedReason != nil {
			c.Header("X-TeamHub-Dj-Skipped-Reason", *upstream.SkippedReason)
		}
		c.Data(http.StatusOK, ct, audioBytes)
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentBriefingDjSpeakResponse{
		Text:          upstream.Text,
		AudioBytes:    len(audioBytes),
		AudioStripped: len(audioBytes) > 0,
		ContentType:   upstream.ContentType,
		DurationMs:    upstream.DurationMs,
		SkippedReason: upstream.SkippedReason,
	})
}

func (a *App) callNodeServicesVoiceCompanion(
	ctx context.Context,
	method, upstreamPath string,
	payload any,
	accept string,
	timeout time.Duration,
	maxBytes int64,
) (int, []byte, string, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return 0, nil, "", errors.New("node services not configured")
	}
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, "", err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	targetURL := baseURL + upstreamPath
	req, err := http.NewRequestWithContext(reqCtx, method, targetURL, bodyReader)
	if err != nil {
		return 0, nil, "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := newLocalAiHTTPClient(timeout).Do(req)
	if err != nil {
		return 0, nil, "", err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return 0, nil, "", err
	}
	if int64(len(raw)) > maxBytes {
		return 0, nil, "", errors.New("voice companion upstream response exceeds maximum size")
	}
	return resp.StatusCode, raw, strings.TrimSpace(resp.Header.Get("Content-Type")), nil
}

func (a *App) writeAgentVoiceCompanionUpstreamError(c *gin.Context, status int, raw []byte) {
	msg := "Voice Companion request failed"
	var env struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &env) == nil && strings.TrimSpace(env.Error.Message) != "" {
		msg = StripHostPaths(strings.TrimSpace(env.Error.Message))
	}
	switch status {
	case http.StatusBadRequest:
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, msg)
	case http.StatusNotFound:
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, msg)
	case http.StatusRequestEntityTooLarge:
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, msg)
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, msg)
	}
}

func (a *App) writeAgentBargeInResolveError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, errVoiceCompanionAnotherMeUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Another Me voice handoff room is not ready")
	case errors.Is(err, errVoiceCompanionServiceUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Voice handoff room service is not ready")
	case errors.Is(err, pgx.ErrNoRows):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Target agent or room was not found")
	case errors.Is(err, roomcreation.ErrDirectRoomDeleting):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Target barge-in room is being deleted")
	case errors.Is(err, roomcreation.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Cannot route barge-in handoff to the requested target")
	default:
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not resolve barge-in handoff room")
	}
}

func (a *App) writeAgentBargeInCommitError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, agentsendmessage.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Barge-in message request is invalid")
	case errors.Is(err, agentauth.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Barge-in message request is invalid")
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		a.writeCliFacadeAuthError(c, "briefing_barge_in", err)
	case errors.Is(err, agentsendmessage.ErrForbidden), errors.Is(err, agentauth.ErrForbidden), errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, agentForbiddenMessage(err, "Room participation is closed for barge-in delivery"))
	case errors.Is(err, collaboration.ErrRoomArchived):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Target room is archived")
	case errors.Is(err, agentsendmessage.ErrInboxUnavailable), errors.Is(err, pgx.ErrNoRows):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Target room was not found")
	case errors.Is(err, agentsendmessage.ErrIdempotencyConflict), errors.Is(err, idempotency.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "Operation ID was reused with different barge-in input")
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Could not commit barge-in message")
	}
}

func (a *App) buildUpstreamBriefingGenerateInput(
	ctx context.Context,
	accountID, tenantID, sponsorActorID string,
	provided *teamhubagentapi.AgentBriefingGenerateInput,
	topLocale *string,
) map[string]any {
	now := voiceCompanionNow().UTC()
	out := map[string]any{
		"dateLabel":        now.Format("2006-01-02"),
		"awayRecap":        []map[string]any{},
		"calendarEvents":   []map[string]any{},
		"meetingFollowUps": []map[string]any{},
		"pocketNotes":      []map[string]any{},
		"highlights":       []map[string]any{},
	}
	if provided == nil {
		if strings.TrimSpace(accountID) != "" && strings.TrimSpace(sponsorActorID) != "" {
			sources := loadVoiceCompanionBriefingSources(ctx, a, accountID, tenantID, sponsorActorID)
			out["awayRecap"] = upstreamAwayRecap(buildBriefingAwayRecap(sources, sponsorActorID, now))
			out["calendarEvents"] = upstreamCalendarEvents(buildBriefingCalendarEvents(sources.TrackingItems, now))
			out["meetingFollowUps"] = upstreamFollowUps(buildBriefingFollowUps(sources.NeedsYou, sources.WorkItems, sponsorActorID))
			out["pocketNotes"] = upstreamPocketNotes(buildBriefingPocketNotes(sources.PocketNotes, now))
			out["highlights"] = upstreamHighlights(buildBriefingHighlights(sources.LookAroundItems))
		}
		if topLocale != nil && strings.TrimSpace(*topLocale) != "" {
			out["locale"] = strings.TrimSpace(*topLocale)
		}
		return out
	}
	if provided.DateLabel != nil && strings.TrimSpace(*provided.DateLabel) != "" {
		out["dateLabel"] = strings.TrimSpace(*provided.DateLabel)
	}
	if provided.ListenerName != nil && strings.TrimSpace(*provided.ListenerName) != "" {
		out["listenerName"] = strings.TrimSpace(*provided.ListenerName)
	}
	if provided.Locale != nil && strings.TrimSpace(*provided.Locale) != "" {
		out["locale"] = strings.TrimSpace(*provided.Locale)
	} else if topLocale != nil && strings.TrimSpace(*topLocale) != "" {
		out["locale"] = strings.TrimSpace(*topLocale)
	}
	if provided.AwayRecap != nil {
		items := make([]map[string]any, 0, len(*provided.AwayRecap))
		for _, item := range *provided.AwayRecap {
			m := map[string]any{"roomName": item.RoomName, "summary": item.Summary}
			if item.UnreadCount != nil {
				m["unreadCount"] = *item.UnreadCount
			}
			if item.HighlightedBy != nil {
				m["highlightedBy"] = *item.HighlightedBy
			}
			items = append(items, m)
		}
		out["awayRecap"] = items
	}
	if provided.CalendarEvents != nil {
		items := make([]map[string]any, 0, len(*provided.CalendarEvents))
		for _, item := range *provided.CalendarEvents {
			m := map[string]any{"title": item.Title, "startTime": item.StartTime}
			if item.EndTime != nil {
				m["endTime"] = *item.EndTime
			}
			if item.Location != nil {
				m["location"] = *item.Location
			}
			if item.Notes != nil {
				m["notes"] = *item.Notes
			}
			items = append(items, m)
		}
		out["calendarEvents"] = items
	}
	if provided.MeetingFollowUps != nil {
		items := make([]map[string]any, 0, len(*provided.MeetingFollowUps))
		for _, item := range *provided.MeetingFollowUps {
			m := map[string]any{"meetingTitle": item.MeetingTitle, "action": item.Action}
			if item.Owner != nil {
				m["owner"] = *item.Owner
			}
			if item.DueAt != nil {
				m["dueAt"] = *item.DueAt
			}
			if item.Status != nil {
				m["status"] = string(*item.Status)
			}
			items = append(items, m)
		}
		out["meetingFollowUps"] = items
	}
	if provided.PocketNotes != nil {
		items := make([]map[string]any, 0, len(*provided.PocketNotes))
		for _, item := range *provided.PocketNotes {
			m := map[string]any{"content": item.Content}
			if item.Id != nil {
				m["id"] = *item.Id
			}
			if item.Title != nil {
				m["title"] = *item.Title
			}
			if item.CreatedAt != nil {
				m["createdAt"] = *item.CreatedAt
			}
			items = append(items, m)
		}
		out["pocketNotes"] = items
	}
	if provided.Highlights != nil {
		items := make([]map[string]any, 0, len(*provided.Highlights))
		for _, item := range *provided.Highlights {
			m := map[string]any{"source": item.Source, "summary": item.Summary}
			if item.Importance != nil {
				m["importance"] = string(*item.Importance)
			}
			items = append(items, m)
		}
		out["highlights"] = items
	}
	return out
}

func parseSanitizedBriefingSession(raw []byte) (teamhubagentapi.AgentBriefingSessionResponse, error) {
	var src struct {
		Manifest struct {
			ID                string `json:"id"`
			Title             string `json:"title"`
			Style             string `json:"style"`
			GeneratedBy       string `json:"generatedBy"`
			CreatedAt         string `json:"createdAt"`
			TotalDurationMs   int    `json:"totalDurationMs"`
			TargetDurationSec int    `json:"targetDurationSec"`
			AudioFormat       string `json:"audioFormat"`
			Chapters          []struct {
				ChapterID      string  `json:"chapterId"`
				Index          int     `json:"index"`
				Title          string  `json:"title"`
				Speaker        string  `json:"speaker"`
				SpeakerRole    string  `json:"speakerRole"`
				VoiceProfileID *string `json:"voiceProfileId"`
				Text           string  `json:"text"`
				StartMs        int     `json:"startMs"`
				EndMs          int     `json:"endMs"`
				DurationMs     int     `json:"durationMs"`
				AudioBase64    string  `json:"audioBase64"`
				ContentType    *string `json:"contentType"`
				SampleRateHz   *int    `json:"sampleRateHz"`
			} `json:"chapters"`
		} `json:"manifest"`
		Playback struct {
			Kind         string  `json:"kind"`
			PositionMs   int     `json:"positionMs"`
			ChapterIndex int     `json:"chapterIndex"`
			PlaybackRate float32 `json:"playbackRate"`
		} `json:"playback"`
	}
	if err := json.Unmarshal(raw, &src); err != nil {
		return teamhubagentapi.AgentBriefingSessionResponse{}, err
	}
	if strings.TrimSpace(src.Manifest.ID) == "" {
		return teamhubagentapi.AgentBriefingSessionResponse{}, errors.New("missing manifest id")
	}
	chapters := make([]teamhubagentapi.AgentBriefingChapterSummary, 0, len(src.Manifest.Chapters))
	for _, ch := range src.Manifest.Chapters {
		hasAudio := strings.TrimSpace(ch.AudioBase64) != "" || src.Manifest.AudioFormat == "audio/wav"
		chapters = append(chapters, teamhubagentapi.AgentBriefingChapterSummary{
			ChapterId:      ch.ChapterID,
			Index:          ch.Index,
			Title:          ch.Title,
			Speaker:        ch.Speaker,
			SpeakerRole:    ch.SpeakerRole,
			VoiceProfileId: ch.VoiceProfileID,
			Text:           ch.Text,
			StartMs:        ch.StartMs,
			EndMs:          ch.EndMs,
			DurationMs:     ch.DurationMs,
			HasAudio:       hasAudio,
			ContentType:    ch.ContentType,
			SampleRateHz:   ch.SampleRateHz,
		})
	}
	style := teamhubagentapi.AgentBriefingStyleSolo
	if src.Manifest.Style == "duo" {
		style = teamhubagentapi.AgentBriefingStyleDuo
	}
	rate := src.Playback.PlaybackRate
	if rate < 0.25 {
		rate = 1.0
	}
	kind := strings.TrimSpace(src.Playback.Kind)
	if kind == "" {
		kind = "idle"
	}
	return teamhubagentapi.AgentBriefingSessionResponse{
		AudioStripped: true,
		Manifest: teamhubagentapi.AgentBriefingManifestSummary{
			Id:                src.Manifest.ID,
			Title:             src.Manifest.Title,
			Style:             style,
			GeneratedBy:       src.Manifest.GeneratedBy,
			CreatedAt:         src.Manifest.CreatedAt,
			TotalDurationMs:   src.Manifest.TotalDurationMs,
			TargetDurationSec: src.Manifest.TargetDurationSec,
			AudioFormat:       src.Manifest.AudioFormat,
			Chapters:          chapters,
		},
		Playback: teamhubagentapi.AgentBriefingPlaybackSummary{
			Kind:         kind,
			PositionMs:   src.Playback.PositionMs,
			ChapterIndex: src.Playback.ChapterIndex,
			PlaybackRate: rate,
		},
	}, nil
}

func convertAgentAwayRecap(src []httpapi.VoiceCompanionBriefingAwayRecapItem) []teamhubagentapi.VoiceCompanionBriefingAwayRecapItem {
	out := make([]teamhubagentapi.VoiceCompanionBriefingAwayRecapItem, 0, len(src))
	for _, item := range src {
		out = append(out, teamhubagentapi.VoiceCompanionBriefingAwayRecapItem{
			RoomName:      item.RoomName,
			Summary:       item.Summary,
			UnreadCount:   item.UnreadCount,
			HighlightedBy: item.HighlightedBy,
		})
	}
	return out
}

func convertAgentCalendarEvents(src []httpapi.VoiceCompanionBriefingCalendarEvent) []teamhubagentapi.VoiceCompanionBriefingCalendarEvent {
	out := make([]teamhubagentapi.VoiceCompanionBriefingCalendarEvent, 0, len(src))
	for _, item := range src {
		out = append(out, teamhubagentapi.VoiceCompanionBriefingCalendarEvent{
			Title:     item.Title,
			StartTime: item.StartTime,
			EndTime:   item.EndTime,
			Location:  item.Location,
			Attendees: item.Attendees,
			Notes:     item.Notes,
		})
	}
	return out
}

func convertAgentFollowUps(src []httpapi.VoiceCompanionBriefingMeetingFollowUp) []teamhubagentapi.VoiceCompanionBriefingMeetingFollowUp {
	out := make([]teamhubagentapi.VoiceCompanionBriefingMeetingFollowUp, 0, len(src))
	for _, item := range src {
		var status *teamhubagentapi.VoiceCompanionBriefingFollowUpStatus
		if item.Status != nil {
			s := teamhubagentapi.VoiceCompanionBriefingFollowUpStatus(*item.Status)
			status = &s
		}
		out = append(out, teamhubagentapi.VoiceCompanionBriefingMeetingFollowUp{
			MeetingTitle: item.MeetingTitle,
			Action:       item.Action,
			Owner:        item.Owner,
			DueAt:        item.DueAt,
			Status:       status,
		})
	}
	return out
}

func convertAgentPocketNotes(src []httpapi.VoiceCompanionBriefingPocketNote) []teamhubagentapi.VoiceCompanionBriefingPocketNote {
	out := make([]teamhubagentapi.VoiceCompanionBriefingPocketNote, 0, len(src))
	for _, item := range src {
		out = append(out, teamhubagentapi.VoiceCompanionBriefingPocketNote{
			Id:        item.Id,
			Title:     item.Title,
			Content:   item.Content,
			CreatedAt: item.CreatedAt,
		})
	}
	return out
}

func convertAgentHighlights(src []httpapi.VoiceCompanionBriefingHighlight) []teamhubagentapi.VoiceCompanionBriefingHighlight {
	out := make([]teamhubagentapi.VoiceCompanionBriefingHighlight, 0, len(src))
	for _, item := range src {
		var imp *teamhubagentapi.VoiceCompanionBriefingHighlightImportance
		if item.Importance != nil {
			v := teamhubagentapi.VoiceCompanionBriefingHighlightImportance(*item.Importance)
			imp = &v
		}
		out = append(out, teamhubagentapi.VoiceCompanionBriefingHighlight{
			Source:     item.Source,
			Summary:    item.Summary,
			Importance: imp,
		})
	}
	return out
}

func upstreamAwayRecap(src []httpapi.VoiceCompanionBriefingAwayRecapItem) []map[string]any {
	out := make([]map[string]any, 0, len(src))
	for _, item := range src {
		m := map[string]any{"roomName": item.RoomName, "summary": item.Summary}
		if item.UnreadCount != nil {
			m["unreadCount"] = *item.UnreadCount
		}
		if item.HighlightedBy != nil {
			m["highlightedBy"] = *item.HighlightedBy
		}
		out = append(out, m)
	}
	return out
}

func upstreamCalendarEvents(src []httpapi.VoiceCompanionBriefingCalendarEvent) []map[string]any {
	out := make([]map[string]any, 0, len(src))
	for _, item := range src {
		m := map[string]any{"title": item.Title, "startTime": item.StartTime}
		if item.EndTime != nil {
			m["endTime"] = *item.EndTime
		}
		if item.Location != nil {
			m["location"] = *item.Location
		}
		if item.Notes != nil {
			m["notes"] = *item.Notes
		}
		out = append(out, m)
	}
	return out
}

func upstreamFollowUps(src []httpapi.VoiceCompanionBriefingMeetingFollowUp) []map[string]any {
	out := make([]map[string]any, 0, len(src))
	for _, item := range src {
		m := map[string]any{"meetingTitle": item.MeetingTitle, "action": item.Action}
		if item.Owner != nil {
			m["owner"] = *item.Owner
		}
		if item.DueAt != nil {
			m["dueAt"] = *item.DueAt
		}
		if item.Status != nil {
			m["status"] = string(*item.Status)
		}
		out = append(out, m)
	}
	return out
}

func upstreamPocketNotes(src []httpapi.VoiceCompanionBriefingPocketNote) []map[string]any {
	out := make([]map[string]any, 0, len(src))
	for _, item := range src {
		m := map[string]any{"content": item.Content}
		if item.Id != nil {
			m["id"] = *item.Id
		}
		if item.Title != nil {
			m["title"] = *item.Title
		}
		if item.CreatedAt != nil {
			m["createdAt"] = *item.CreatedAt
		}
		out = append(out, m)
	}
	return out
}

func upstreamHighlights(src []httpapi.VoiceCompanionBriefingHighlight) []map[string]any {
	out := make([]map[string]any, 0, len(src))
	for _, item := range src {
		m := map[string]any{"source": item.Source, "summary": item.Summary}
		if item.Importance != nil {
			m["importance"] = string(*item.Importance)
		}
		out = append(out, m)
	}
	return out
}
