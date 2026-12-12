package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	pocketHandoffMaxGrantLength      = 2048
	pocketHandoffMaxActivityIDLength = 128
	pocketHandoffDefaultAgentLabel   = "Linger"
	pocketHandoffMaxAgentCount       = 99
	pocketHandoffMaxProgress         = 10000

	quickAskMinTimeoutMs     = 1000
	quickAskDefaultTimeoutMs = 15000
	quickAskMaxTimeoutMs     = 20000
	quickAskAudioBudget      = 4 * time.Second
	quickAskMaxAudioRunes    = 400
	quickAskQueuedMsgEN      = "Still working on your Mac. I will push the reply when ready."
	quickAskQueuedMsgZH      = "Mac \u4e0a\u8fd8\u5728\u5904\u7406\u4e2d\uff0c\u5b8c\u6210\u540e\u4f1a\u63a8\u9001\u56de\u590d\u7ed9\u4f60\u3002"
)

var (
	errQuickAskAnotherMeUnavailable = errors.New("another me room is not ready yet")
	errQuickAskServiceUnavailable   = errors.New("collaboration service is unavailable")

	pocketHandoffNow = func() time.Time {
		return time.Now().UTC()
	}
	quickAskPollInterval = 250 * time.Millisecond

	resolveCallingPhoneForLiveActivity = defaultResolveCallingPhoneForLiveActivity
	savePhoneLiveActivityGrant         = defaultSavePhoneLiveActivityGrant
	clearPhoneLiveActivityGrant        = defaultClearPhoneLiveActivityGrant
	dispatchDesktopHandoff             = defaultDispatchDesktopHandoff
	resolveQuickAskRoom                = defaultResolveQuickAskRoom
	commitQuickAskMsg                  = defaultCommitQuickAskMsg
	listQuickAskRoomMessages           = defaultListQuickAskRoomMessages
	lookupQuickAskActiveRunID          = defaultLookupQuickAskActiveRunID
)

type quickAskCommit struct {
	MessageID string
	RoomSeq   int64
	RunID     *string
}

func (a *App) putPhoneLiveActivityGrant(c *gin.Context) {
	var req httpapi.PhoneLiveActivityGrantRequest
	if decodeJSON(c, &req) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Live Activity grant payload is invalid")
		return
	}
	if !req.TokenKind.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "token_kind must be push_to_start or activity_update")
		return
	}
	grant := strings.TrimSpace(req.Grant)
	if grant == "" || len(grant) > pocketHandoffMaxGrantLength || strings.ContainsAny(grant, "\r\n\x00") {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "grant must be 1 to 2048 characters without control characters")
		return
	}
	var activityID *string
	if req.ActivityId != nil {
		trimmed := strings.TrimSpace(*req.ActivityId)
		if trimmed == "" || len(trimmed) > pocketHandoffMaxActivityIDLength || strings.ContainsAny(trimmed, "\r\n\x00") {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "activity_id must be 1 to 128 characters when provided")
			return
		}
		activityID = &trimmed
	}

	phoneID, ok := resolveCallingPhoneForLiveActivity(a, c)
	if !ok {
		return
	}
	err := savePhoneLiveActivityGrant(c.Request.Context(), a, phoneID, pairedphone.LiveActivityGrantInput{
		TokenKind:      string(req.TokenKind),
		Grant:          grant,
		ActivityID:     activityID,
		HandoffEnabled: req.HandoffEnabled,
	})
	if errors.Is(err, mobilegateway.ErrUnknownPhone) || errors.Is(err, pairedphone.ErrNotFound) {
		a.writeError(c, http.StatusForbidden, "PHONE_ONLY", "Only an active paired phone can manage its Live Activity grant")
		return
	}
	if err != nil {
		a.internalError(c, "save live activity grant", err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) deletePhoneLiveActivityGrant(c *gin.Context) {
	params := contractParams[httpapi.DeletePhoneLiveActivityGrantParams](c)
	tokenKind := ""
	if params.TokenKind != nil {
		if !params.TokenKind.Valid() {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "token_kind must be push_to_start or activity_update")
			return
		}
		tokenKind = string(*params.TokenKind)
	}

	phoneID, ok := resolveCallingPhoneForLiveActivity(a, c)
	if !ok {
		return
	}
	if err := clearPhoneLiveActivityGrant(c.Request.Context(), a, phoneID, tokenKind); err != nil {
		a.internalError(c, "clear live activity grant", err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) reportDesktopHandoffState(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}

	var req httpapi.DesktopHandoffStateRequest
	if decodeJSON(c, &req) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Desktop handoff state payload is invalid")
		return
	}
	if !req.State.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "state must be locked or unlocked")
		return
	}
	if req.ActiveCount != nil && *req.ActiveCount < 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "active_count must be non-negative")
		return
	}
	if req.NeedsYouCount != nil && *req.NeedsYouCount < 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "needs_you_count must be non-negative")
		return
	}
	if req.ProgressCurrent != nil && *req.ProgressCurrent < 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "progress_current must be non-negative")
		return
	}
	if req.ProgressTotal != nil && *req.ProgressTotal < 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "progress_total must be non-negative")
		return
	}
	if req.RiskTier != nil && !req.RiskTier.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "risk_tier must be none, low, medium, or high")
		return
	}

	computerID := ""
	if req.ComputerId != nil {
		computerID = strings.TrimSpace(*req.ComputerId)
		if computerID == "" || len(computerID) > 128 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "computer_id must be 1 to 128 characters when provided")
			return
		}
	}

	now := pocketHandoffNow().UTC()
	hostID, hostName := a.desktopHandoffHostIdentity(computerID)

	if req.State == httpapi.DesktopLockStateUnlocked {
		eventID := fmt.Sprintf("handoff_end_%d", now.Unix())
		result, err := dispatchDesktopHandoff(c.Request.Context(), a, pairedphone.DesktopHandoffDispatchInput{
			AccountID:             session.AccountID,
			ComputerID:            computerID,
			LockState:             string(httpapi.DesktopLockStateUnlocked),
			DefaultPushServiceURL: a.mobilePushServiceURL,
			HostName:              hostName,
			EventID:               eventID,
		})
		if err != nil {
			a.internalError(c, "dispatch desktop unlock handoff", err)
			return
		}
		resp := httpapi.DesktopHandoffStateResponse{
			HandoffTriggered: result.HandoffTriggered,
			Action:           httpapi.DesktopHandoffAction(result.Action),
			Reason:           optionalNonEmptyString(result.Reason),
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, resp)
		return
	}

	activeCount := 0
	if req.ActiveCount != nil {
		activeCount = clampPocketHandoffInt(*req.ActiveCount, 0, pocketHandoffMaxAgentCount)
	}
	needsYouCount := 0
	if req.NeedsYouCount != nil {
		needsYouCount = clampPocketHandoffInt(*req.NeedsYouCount, 0, pocketHandoffMaxAgentCount)
	}

	// Strict zero-noise rule: locking while idle must never push to the phone.
	if activeCount == 0 && needsYouCount == 0 {
		result, err := dispatchDesktopHandoff(c.Request.Context(), a, pairedphone.DesktopHandoffDispatchInput{
			AccountID:             session.AccountID,
			ComputerID:            computerID,
			LockState:             string(httpapi.DesktopLockStateLocked),
			DefaultPushServiceURL: a.mobilePushServiceURL,
			HostName:              hostName,
		})
		if err != nil {
			a.internalError(c, "record idle desktop handoff state", err)
			return
		}
		reason := nonEmptyOrDefault(result.Reason, "idle")
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, httpapi.DesktopHandoffStateResponse{
			HandoffTriggered: false,
			Action:           httpapi.DesktopHandoffActionNoop,
			Reason:           &reason,
		})
		return
	}

	rawLabel := ""
	if req.PrimaryAgentLabel != nil {
		rawLabel = *req.PrimaryAgentLabel
	}
	label := mobilepush.SanitizeLiveActivityLabel(rawLabel)
	if label == "" {
		label = pocketHandoffDefaultAgentLabel
	}

	avatarKey := ""
	if req.PrimaryAvatarKey != nil {
		avatarKey = mobilepush.SanitizeLiveActivityAvatarKey(*req.PrimaryAvatarKey)
	}

	derivedState := httpapi.StudioAgentStateWorking
	if needsYouCount > 0 {
		derivedState = httpapi.StudioAgentStateNeedsYou
	}

	riskTier := httpapi.LiveActivityRiskTierNone
	if req.RiskTier != nil {
		riskTier = *req.RiskTier
	}

	progressCurrent := 0
	if req.ProgressCurrent != nil {
		progressCurrent = clampPocketHandoffInt(*req.ProgressCurrent, 0, pocketHandoffMaxProgress)
	}
	progressTotal := 0
	if req.ProgressTotal != nil {
		progressTotal = clampPocketHandoffInt(*req.ProgressTotal, 0, pocketHandoffMaxProgress)
	}
	if progressTotal > 0 && progressCurrent > progressTotal {
		progressCurrent = progressTotal
	}

	eventID := fmt.Sprintf("handoff_start_%d", now.Unix())
	apiContentState := httpapi.LiveActivityContentState{
		ActiveCount:       activeCount,
		NeedsYouCount:     needsYouCount,
		PrimaryAgentLabel: label,
		State:             derivedState,
		RiskTier:          riskTier,
		Handle: httpapi.LiveActivityHandle{
			HostId:  hostID,
			EventId: &eventID,
		},
	}
	if avatarKey != "" {
		apiContentState.PrimaryAvatarKey = &avatarKey
	}
	if req.ProgressCurrent != nil {
		v := progressCurrent
		apiContentState.ProgressCurrent = &v
	}
	if req.ProgressTotal != nil {
		v := progressTotal
		apiContentState.ProgressTotal = &v
	}

	contentJSON, err := json.Marshal(apiContentState)
	if err != nil {
		a.internalError(c, "encode live activity content state", err)
		return
	}

	pushState := mobilepush.LiveActivityContentState{
		ActiveCount:       activeCount,
		PrimaryAgentLabel: label,
		PrimaryAvatarKey:  avatarKey,
		State:             string(derivedState),
		ProgressCurrent:   progressCurrent,
		ProgressTotal:     progressTotal,
		NeedsYouCount:     needsYouCount,
		RiskTier:          string(riskTier),
	}

	result, err := dispatchDesktopHandoff(c.Request.Context(), a, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             session.AccountID,
		ComputerID:            computerID,
		LockState:             string(httpapi.DesktopLockStateLocked),
		DefaultPushServiceURL: a.mobilePushServiceURL,
		HostName:              hostName,
		EventID:               eventID,
		ContentState:          pushState,
		ContentStateJSON:      contentJSON,
	})
	if err != nil {
		a.internalError(c, "dispatch desktop lock handoff", err)
		return
	}

	resp := httpapi.DesktopHandoffStateResponse{
		HandoffTriggered: result.HandoffTriggered,
		Action:           httpapi.DesktopHandoffAction(result.Action),
		Reason:           optionalNonEmptyString(result.Reason),
	}
	if result.HandoffTriggered {
		resp.ContentState = &apiContentState
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) submitTenantQuickAsk(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}

	var req httpapi.TenantQuickAskRequest
	if decodeJSON(c, &req) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Quick-Ask request payload is invalid")
		return
	}
	utterance := strings.TrimSpace(req.Utterance)
	if utterance == "" || utf8.RuneCountInString(utterance) > 4000 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "utterance must be between 1 and 4000 characters")
		return
	}
	if req.Source != nil && !req.Source.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "source must be action_button, desktop_hud, or mobile")
		return
	}

	timeoutMs := quickAskDefaultTimeoutMs
	if req.TimeoutMs != nil {
		if *req.TimeoutMs < 0 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "timeout_ms must be non-negative")
			return
		}
		if *req.TimeoutMs > 0 {
			timeoutMs = clampPocketHandoffInt(*req.TimeoutMs, quickAskMinTimeoutMs, quickAskMaxTimeoutMs)
		}
	}

	ctx := c.Request.Context()
	roomID, err := resolveQuickAskRoom(ctx, a, session.AccountID, tenantID)
	switch {
	case errors.Is(err, errQuickAskAnotherMeUnavailable), errors.Is(err, errQuickAskServiceUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "ANOTHER_ME_UNAVAILABLE", "Another Me room is not ready yet")
		return
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Another Me room was not found")
		return
	case errors.Is(err, roomcreation.ErrDirectRoomDeleting), errors.Is(err, roomcreation.ErrInvalid):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Cannot send Quick-Ask to the Another Me room")
		return
	case err != nil:
		a.internalError(c, "resolve quick-ask room", err)
		return
	}

	// Subscribe to the room topic before committing so an immediate reply is
	// never missed between CreateMessage and waiting.
	var sub *realtime.Subscription
	if a.broker != nil {
		sub = a.broker.Subscribe("room:" + roomID)
		defer sub.Close()
	}

	idempotencyKey := strings.TrimSpace(c.GetHeader("Idempotency-Key"))
	if !idempotencyKeyPattern.MatchString(idempotencyKey) {
		idempotencyKey = idgen.New("quick_ask")
	}

	commit, err := commitQuickAskMsg(ctx, a, session.AccountID, roomID, utterance, idempotencyKey)
	switch {
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusForbidden, "ROOM_LEFT", "Rejoin this Room before sending messages.")
		return
	case errors.Is(err, collaboration.ErrRoomArchived):
		a.writeError(c, http.StatusConflict, "ROOM_ARCHIVED", "Restore this Room before sending messages.")
		return
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Target room was not found")
		return
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive), errors.Is(err, errQuickAskServiceUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Another Me is currently unavailable")
		return
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusBadRequest, "IDEMPOTENCY_KEY_REUSED", "Idempotency key was used with different input")
		return
	case err != nil:
		a.internalError(c, "commit quick-ask message", err)
		return
	}

	waitCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	replyText, found := a.waitForQuickAskReply(waitCtx, session.AccountID, roomID, humanActorID, commit, sub)
	if ctx.Err() != nil {
		return
	}

	runID := commit.RunID
	if runID == nil {
		runID = lookupQuickAskActiveRunID(ctx, a, session.AccountID, roomID)
	}

	if !found {
		friendlyMsg := selectQuickAskQueuedMessage(utterance)
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, httpapi.TenantQuickAskResponse{
			Status:                httpapi.QuickAskStatusQueued,
			RoomId:                roomID,
			MessageId:             commit.MessageID,
			RunId:                 runID,
			FriendlyStatusMessage: &friendlyMsg,
		})
		return
	}

	resp := httpapi.TenantQuickAskResponse{
		Status:    httpapi.QuickAskStatusAnswered,
		RoomId:    roomID,
		MessageId: commit.MessageID,
		RunId:     runID,
		ReplyText: &replyText,
	}

	if req.IncludeAudio != nil && *req.IncludeAudio &&
		strings.TrimSpace(a.cfg.NodeServicesURL) != "" &&
		strings.TrimSpace(a.cfg.NodeServicesInternalToken) != "" {
		hostOwner, ownerErr := a.isLocalAiLabHostOwner(c)
		if ownerErr != nil {
			if !errors.Is(ownerErr, errLocalAiHostOwnerUnavailable) && !errors.Is(ownerErr, pgx.ErrNoRows) && a.logger != nil {
				a.logger.Warn("quick_ask.host_owner_check_failed", "room_id", roomID, "message_id", commit.MessageID, "error", ownerErr)
			}
		} else if hostOwner {
			locale := selectQuickAskLocale(replyText, utterance)
			audioPayload, audioErr := a.fetchNodeServicesJSON(
				ctx,
				http.MethodPost,
				"/v1/voice-companion/dj/speak",
				map[string]any{
					"event_kind": "briefing_ack",
					"summary":    truncateBriefingRunes(replyText, quickAskMaxAudioRunes),
					"locale":     locale,
				},
				quickAskAudioBudget,
			)
			if audioErr != nil {
				if a.logger != nil {
					a.logger.Warn("quick_ask.reply_audio_unavailable", "room_id", roomID, "message_id", commit.MessageID, "error", audioErr)
				}
			} else if audioBase64, ok := audioPayload["audio_base64"].(string); ok && strings.TrimSpace(audioBase64) != "" {
				encoded := strings.TrimSpace(audioBase64)
				contentType := "audio/wav"
				if ct, ok := audioPayload["content_type"].(string); ok && strings.TrimSpace(ct) != "" {
					contentType = strings.TrimSpace(ct)
				}
				resp.ReplyAudioBase64 = &encoded
				resp.ContentType = &contentType
			}
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) waitForQuickAskReply(
	waitCtx context.Context,
	accountID, roomID, humanActorID string,
	commit quickAskCommit,
	sub *realtime.Subscription,
) (string, bool) {
	check := func() (string, bool) {
		messages, err := listQuickAskRoomMessages(waitCtx, a, accountID, roomID)
		if err != nil {
			if waitCtx.Err() == nil && a.logger != nil {
				a.logger.Warn("quick_ask.poll_messages_failed", "room_id", roomID, "error", err)
			}
			return "", false
		}
		return findQuickAskReplyInMessages(messages, humanActorID, commit.MessageID, commit.RoomSeq)
	}

	if reply, ok := check(); ok {
		return reply, true
	}

	pollInterval := quickAskPollInterval
	if pollInterval <= 0 {
		pollInterval = 250 * time.Millisecond
	}
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	for {
		var (
			events <-chan realtime.Event
			done   <-chan struct{}
		)
		if sub != nil {
			events = sub.Events()
			done = sub.Done()
		}
		select {
		case <-waitCtx.Done():
			return "", false
		case first := <-events:
			_ = sub.Drain(first)
			if reply, ok := check(); ok {
				return reply, true
			}
		case <-done:
			sub = nil
			if reply, ok := check(); ok {
				return reply, true
			}
		case <-ticker.C:
			if reply, ok := check(); ok {
				return reply, true
			}
		}
	}
}

func (a *App) desktopHandoffHostIdentity(computerID string) (hostID, hostName string) {
	if a.mobileGateway != nil {
		hostID = strings.TrimSpace(a.mobileGateway.HostID())
		hostName = strings.TrimSpace(a.mobileGateway.ComputerName())
	}
	if hostID == "" {
		hostID = nonEmptyOrDefault(computerID, "local")
	}
	return hostID, hostName
}

func defaultResolveCallingPhoneForLiveActivity(a *App, c *gin.Context) (string, bool) {
	if a.pairedPhones == nil {
		a.writeError(c, http.StatusServiceUnavailable, "MOBILE_NOT_AVAILABLE", "Mobile app support is not enabled on this deployment")
		return "", false
	}
	return a.callingPhone(c)
}

func defaultSavePhoneLiveActivityGrant(
	ctx context.Context,
	a *App,
	phoneID string,
	input pairedphone.LiveActivityGrantInput,
) error {
	if a.pairedPhones == nil {
		return mobilegateway.ErrUnknownPhone
	}
	return a.pairedPhones.SetLiveActivityGrant(ctx, phoneID, input)
}

func defaultClearPhoneLiveActivityGrant(ctx context.Context, a *App, phoneID, tokenKind string) error {
	if a.pairedPhones == nil {
		return nil
	}
	return a.pairedPhones.ClearLiveActivityGrant(ctx, phoneID, tokenKind)
}

func defaultDispatchDesktopHandoff(
	ctx context.Context,
	a *App,
	input pairedphone.DesktopHandoffDispatchInput,
) (pairedphone.DesktopHandoffDispatchResult, error) {
	if input.LockState == string(httpapi.DesktopLockStateLocked) &&
		input.ContentState.ActiveCount <= 0 &&
		input.ContentState.NeedsYouCount <= 0 {
		if a.pairedPhones == nil {
			return pairedphone.DesktopHandoffDispatchResult{
				HandoffTriggered: false,
				Action:           string(httpapi.DesktopHandoffActionNoop),
				Reason:           "idle",
			}, nil
		}
		return a.pairedPhones.RecordAndDispatchDesktopHandoff(ctx, input)
	}
	if a.mobileGateway == nil || a.pairedPhones == nil {
		return pairedphone.DesktopHandoffDispatchResult{
			HandoffTriggered: false,
			Action:           string(httpapi.DesktopHandoffActionNoop),
			Reason:           "no_registered_phone",
		}, nil
	}
	return a.pairedPhones.RecordAndDispatchDesktopHandoff(ctx, input)
}

func defaultResolveQuickAskRoom(ctx context.Context, a *App, accountID, tenantID string) (string, error) {
	if a.agents == nil {
		return "", errQuickAskAnotherMeUnavailable
	}
	anotherMe, err := a.agents.AnotherMe(ctx, accountID, tenantID)
	if err != nil {
		return "", err
	}
	if anotherMe.RoomId != nil && strings.TrimSpace(*anotherMe.RoomId) != "" {
		return strings.TrimSpace(*anotherMe.RoomId), nil
	}
	if anotherMe.AgentActorId != nil && strings.TrimSpace(*anotherMe.AgentActorId) != "" && a.collaboration != nil {
		direct, openErr := a.collaboration.OpenDirectRoom(ctx, accountID, tenantID, strings.TrimSpace(*anotherMe.AgentActorId))
		if openErr != nil {
			return "", openErr
		}
		return direct.Room.Id, nil
	}
	return "", errQuickAskAnotherMeUnavailable
}

func defaultCommitQuickAskMsg(
	ctx context.Context,
	a *App,
	accountID, roomID, rawMessage, idempotencyKey string,
) (quickAskCommit, error) {
	if a.collaboration == nil {
		return quickAskCommit{}, errQuickAskServiceUnavailable
	}
	var segment httpapi.MessageSegment
	if err := segment.FromTextSegment(httpapi.TextSegment{Type: "text", Content: rawMessage}); err != nil {
		return quickAskCommit{}, err
	}
	msgReq := httpapi.MessageCreateRequest{RawMessage: rawMessage, Segments: []httpapi.MessageSegment{segment}}
	content, err := collaboration.NormalizeMessageCreateRequest(msgReq)
	if err != nil {
		return quickAskCommit{}, err
	}
	result, err := a.collaboration.CreateMessage(ctx, accountID, roomID, msgReq, content, idempotencyKey)
	if err != nil {
		return quickAskCommit{}, err
	}
	var message httpapi.Message
	if err := json.Unmarshal(result.Body, &message); err != nil {
		return quickAskCommit{}, err
	}
	var roomSeq int64
	if message.RoomSeq != nil {
		roomSeq = *message.RoomSeq
	}
	return quickAskCommit{
		MessageID: message.Id,
		RoomSeq:   roomSeq,
		RunID:     defaultLookupQuickAskActiveRunID(ctx, a, accountID, roomID),
	}, nil
}

func defaultListQuickAskRoomMessages(ctx context.Context, a *App, accountID, roomID string) ([]httpapi.Message, error) {
	if a.collaboration == nil {
		return nil, errQuickAskServiceUnavailable
	}
	page, err := a.collaboration.ListMessages(ctx, accountID, roomID, collaboration.Page{Limit: 20}, nil)
	if err != nil {
		return nil, err
	}
	return page.Items, nil
}

func defaultLookupQuickAskActiveRunID(ctx context.Context, a *App, accountID, roomID string) *string {
	if a.collaboration == nil {
		return nil
	}
	statuses, err := a.collaboration.RoomRunStatuses(ctx, accountID, roomID)
	if err != nil {
		return nil
	}
	for _, status := range statuses {
		if status.Status == httpapi.RoomRunStatusStateActive && strings.TrimSpace(status.RunId) != "" {
			id := strings.TrimSpace(status.RunId)
			return &id
		}
	}
	return nil
}

func findQuickAskReplyInMessages(
	messages []httpapi.Message,
	humanActorID, committedMsgID string,
	committedRoomSeq int64,
) (string, bool) {
	seenCommitted := false
	for _, msg := range messages {
		if msg.Id == committedMsgID {
			seenCommitted = true
			continue
		}
		var after bool
		if committedRoomSeq > 0 && msg.RoomSeq != nil {
			after = *msg.RoomSeq > committedRoomSeq
		} else {
			after = seenCommitted
		}
		if !after {
			continue
		}
		if msg.Author.Kind != httpapi.ActorKindAgent || msg.Author.Id == humanActorID {
			continue
		}
		if msg.MessageKind != httpapi.Conversation {
			continue
		}
		if text := extractQuickAskReplyText(msg); text != "" {
			return text, true
		}
	}
	return "", false
}

func extractQuickAskReplyText(msg httpapi.Message) string {
	text := strings.TrimSpace(msg.RawMessage)
	if text == "" && msg.CardTitle != nil {
		text = strings.TrimSpace(*msg.CardTitle)
	}
	if text == "" && msg.Card != nil {
		text = strings.TrimSpace(nonEmptyOrDefault(msg.Card.Title, msg.Card.Intent))
	}
	return text
}

func selectQuickAskQueuedMessage(utterance string) string {
	if containsHanRune(utterance) {
		return quickAskQueuedMsgZH
	}
	return quickAskQueuedMsgEN
}

func selectQuickAskLocale(replyText, utterance string) string {
	if strings.TrimSpace(replyText) != "" {
		if containsHanRune(replyText) {
			return "zh"
		}
		return "en"
	}
	if containsHanRune(utterance) {
		return "zh"
	}
	return "en"
}

func containsHanRune(s string) bool {
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			return true
		}
	}
	return false
}

func clampPocketHandoffInt(v, low, high int) int {
	if v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
}
