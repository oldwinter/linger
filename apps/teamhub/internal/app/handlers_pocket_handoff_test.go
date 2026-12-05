package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestPhoneLiveActivityGrantHandlersValidateAuthzAndPersist(t *testing.T) {
	prevResolve := resolveCallingPhoneForLiveActivity
	prevSave := savePhoneLiveActivityGrant
	prevClear := clearPhoneLiveActivityGrant
	t.Cleanup(func() {
		resolveCallingPhoneForLiveActivity = prevResolve
		savePhoneLiveActivityGrant = prevSave
		clearPhoneLiveActivityGrant = prevClear
	})

	a := &App{mobileEnabled: true, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")

	isPhone := true
	var savedPhoneID string
	var savedInput pairedphone.LiveActivityGrantInput
	var clearedPhoneID string
	var clearedTokenKind string

	resolveCallingPhoneForLiveActivity = func(app *App, c *gin.Context) (string, bool) {
		if !isPhone {
			app.writeError(c, http.StatusForbidden, "PHONE_ONLY", "Only a paired phone can manage its push grant")
			return "", false
		}
		return "phone_1", true
	}
	savePhoneLiveActivityGrant = func(_ context.Context, _ *App, phoneID string, input pairedphone.LiveActivityGrantInput) error {
		savedPhoneID = phoneID
		savedInput = input
		return nil
	}
	clearPhoneLiveActivityGrant = func(_ context.Context, _ *App, phoneID, tokenKind string) error {
		clearedPhoneID = phoneID
		clearedTokenKind = tokenKind
		return nil
	}

	router := gin.New()
	router.Use(func(c *gin.Context) {
		c.Set("request_id", "req_pocket_handoff")
		c.Set(principalKey, principal{Session: session})
		c.Next()
	})
	router.PUT("/v0/me/phone/live-activity-grant", a.requireMobileEnabled, a.putPhoneLiveActivityGrant)
	router.DELETE(
		"/v0/me/phone/live-activity-grant",
		bindContractParams(reflect.TypeOf(httpapi.DeletePhoneLiveActivityGrantParams{}), a.writeContractParamError),
		a.requireMobileEnabled,
		a.deletePhoneLiveActivityGrant,
	)

	// 1. Valid push_to_start grant succeeds with 204.
	enabled := true
	actID := "act_123"
	body, _ := json.Marshal(httpapi.PhoneLiveActivityGrantRequest{
		TokenKind:      httpapi.LiveActivityTokenKindPushToStart,
		Grant:          "sealed_apns_la_grant_1",
		ActivityId:     &actID,
		HandoffEnabled: &enabled,
	})
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v0/me/phone/live-activity-grant", bytes.NewReader(body)))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT push_to_start status=%d want 204 (body=%s)", rec.Code, rec.Body.String())
	}
	if savedPhoneID != "phone_1" || savedInput.TokenKind != "push_to_start" || savedInput.Grant != "sealed_apns_la_grant_1" ||
		savedInput.ActivityID == nil || *savedInput.ActivityID != "act_123" || savedInput.HandoffEnabled == nil || !*savedInput.HandoffEnabled {
		t.Fatalf("unexpected saved input: phone=%q input=%+v", savedPhoneID, savedInput)
	}

	// 2. Browser session gets 403 PHONE_ONLY.
	isPhone = false
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v0/me/phone/live-activity-grant", bytes.NewReader(body)))
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "PHONE_ONLY") {
		t.Fatalf("browser PUT status=%d body=%s want 403 PHONE_ONLY", rec.Code, rec.Body.String())
	}

	// 3. Invalid token_kind or empty grant gets 400 INVALID_REQUEST.
	isPhone = true
	for _, raw := range []string{
		`{"token_kind":"bogus","grant":"abc"}`,
		`{"token_kind":"push_to_start","grant":"   "}`,
		`{"token_kind":"activity_update","grant":"bad\ngrant"}`,
	} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v0/me/phone/live-activity-grant", strings.NewReader(raw)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("PUT %s status=%d want 400 (body=%s)", raw, rec.Code, rec.Body.String())
		}
	}

	// 4. DELETE with token_kind clears only that kind; omitted clears all.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v0/me/phone/live-activity-grant?token_kind=activity_update", nil))
	if rec.Code != http.StatusNoContent || clearedPhoneID != "phone_1" || clearedTokenKind != "activity_update" {
		t.Fatalf("DELETE activity_update status=%d phone=%q kind=%q", rec.Code, clearedPhoneID, clearedTokenKind)
	}

	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v0/me/phone/live-activity-grant", nil))
	if rec.Code != http.StatusNoContent || clearedPhoneID != "phone_1" || clearedTokenKind != "" {
		t.Fatalf("DELETE all status=%d phone=%q kind=%q", rec.Code, clearedPhoneID, clearedTokenKind)
	}

	// 5. Invalid token_kind query param returns 400.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v0/me/phone/live-activity-grant?token_kind=bogus", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("DELETE bogus token_kind status=%d want 400", rec.Code)
	}

	// 6. Mobile disabled returns 503 MOBILE_NOT_AVAILABLE.
	a.mobileEnabled = false
	for _, method := range []string{http.MethodPut, http.MethodDelete} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(method, "/v0/me/phone/live-activity-grant", bytes.NewReader(body)))
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s when mobile disabled status=%d want 503", method, rec.Code)
		}
	}
}

func TestReportDesktopHandoffStateLockIdleActiveAndUnlockSemantics(t *testing.T) {
	fixedNow := time.Date(2026, 12, 5, 16, 0, 0, 0, time.UTC)
	prevNow := pocketHandoffNow
	prevDispatch := dispatchDesktopHandoff
	pocketHandoffNow = func() time.Time { return fixedNow }
	t.Cleanup(func() {
		pocketHandoffNow = prevNow
		dispatchDesktopHandoff = prevDispatch
	})

	a := &App{mobileEnabled: true, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")

	var dispatched []pairedphone.DesktopHandoffDispatchInput
	hasRegisteredPhone := true
	dispatchDesktopHandoff = func(_ context.Context, _ *App, input pairedphone.DesktopHandoffDispatchInput) (pairedphone.DesktopHandoffDispatchResult, error) {
		dispatched = append(dispatched, input)
		if input.LockState == "locked" && input.ContentState.ActiveCount == 0 && input.ContentState.NeedsYouCount == 0 {
			return pairedphone.DesktopHandoffDispatchResult{
				HandoffTriggered: false,
				Action:           "noop",
				Reason:           "idle",
			}, nil
		}
		if !hasRegisteredPhone {
			return pairedphone.DesktopHandoffDispatchResult{
				HandoffTriggered: false,
				Action:           "noop",
				Reason:           "no_registered_phone",
			}, nil
		}
		if input.LockState == "unlocked" {
			return pairedphone.DesktopHandoffDispatchResult{HandoffTriggered: true, Action: "end"}, nil
		}
		return pairedphone.DesktopHandoffDispatchResult{HandoffTriggered: true, Action: "start"}, nil
	}

	// 1. Locked while idle -> noop with reason=idle, never starts Live Activity.
	zero := 0
	cIdle, recIdle := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/me/desktop/handoff-state",
		httpapi.DesktopHandoffStateRequest{
			State:         httpapi.DesktopLockStateLocked,
			ActiveCount:   &zero,
			NeedsYouCount: &zero,
		},
		nil,
		session,
	)
	a.reportDesktopHandoffState(cIdle)
	if recIdle.Code != http.StatusOK {
		t.Fatalf("locked idle status=%d want 200 (body=%s)", recIdle.Code, recIdle.Body.String())
	}
	var idleResp httpapi.DesktopHandoffStateResponse
	if err := json.Unmarshal(recIdle.Body.Bytes(), &idleResp); err != nil {
		t.Fatalf("decode idle resp: %v", err)
	}
	if idleResp.HandoffTriggered || idleResp.Action != httpapi.DesktopHandoffActionNoop ||
		idleResp.Reason == nil || *idleResp.Reason != "idle" || idleResp.ContentState != nil {
		t.Fatalf("unexpected idle resp: %+v", idleResp)
	}

	// 2. Locked while active + needs_you -> triggers start with sanitized content_state.
	active := 2
	needsYou := 1
	progCur := 3
	progTot := 5
	rawLabel := "Deploy Bot https://secret.local/1 /Users/dev/repo.go with very long extra description"
	avatarKey := "fox"
	risk := httpapi.LiveActivityRiskTierHigh
	compID := "comp_mac_1"
	cStart, recStart := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/me/desktop/handoff-state",
		httpapi.DesktopHandoffStateRequest{
			State:             httpapi.DesktopLockStateLocked,
			ComputerId:        &compID,
			ActiveCount:       &active,
			NeedsYouCount:     &needsYou,
			PrimaryAgentLabel: &rawLabel,
			PrimaryAvatarKey:  &avatarKey,
			ProgressCurrent:   &progCur,
			ProgressTotal:     &progTot,
			RiskTier:          &risk,
		},
		nil,
		session,
	)
	a.reportDesktopHandoffState(cStart)
	if recStart.Code != http.StatusOK {
		t.Fatalf("locked active status=%d want 200 (body=%s)", recStart.Code, recStart.Body.String())
	}
	var startResp httpapi.DesktopHandoffStateResponse
	if err := json.Unmarshal(recStart.Body.Bytes(), &startResp); err != nil {
		t.Fatalf("decode start resp: %v", err)
	}
	if !startResp.HandoffTriggered || startResp.Action != httpapi.DesktopHandoffActionStart || startResp.ContentState == nil {
		t.Fatalf("unexpected start resp: %+v", startResp)
	}
	cs := startResp.ContentState
	if cs.State != httpapi.StudioAgentStateNeedsYou || cs.ActiveCount != 2 || cs.NeedsYouCount != 1 || cs.RiskTier != httpapi.LiveActivityRiskTierHigh {
		t.Fatalf("unexpected content_state: %+v", cs)
	}
	if utf8.RuneCountInString(cs.PrimaryAgentLabel) > 32 ||
		strings.Contains(cs.PrimaryAgentLabel, "https://") ||
		strings.Contains(cs.PrimaryAgentLabel, "/Users/") {
		t.Fatalf("content_state primary_agent_label not sanitized: %q", cs.PrimaryAgentLabel)
	}
	if cs.Handle.HostId == "" || cs.Handle.EventId == nil || *cs.Handle.EventId == "" {
		t.Fatalf("expected non-empty handle fields: %+v", cs.Handle)
	}

	// 2b. Locked while active (needs_you_count == 0) -> derives state=working.
	cWorking, recWorking := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/me/desktop/handoff-state",
		httpapi.DesktopHandoffStateRequest{
			State:         httpapi.DesktopLockStateLocked,
			ActiveCount:   &active,
			NeedsYouCount: &zero,
		},
		nil,
		session,
	)
	a.reportDesktopHandoffState(cWorking)
	var workingResp httpapi.DesktopHandoffStateResponse
	if err := json.Unmarshal(recWorking.Body.Bytes(), &workingResp); err != nil {
		t.Fatalf("decode working resp: %v", err)
	}
	if !workingResp.HandoffTriggered || workingResp.ContentState == nil ||
		workingResp.ContentState.State != httpapi.StudioAgentStateWorking ||
		workingResp.ContentState.PrimaryAgentLabel != pocketHandoffDefaultAgentLabel {
		t.Fatalf("unexpected working resp: %+v", workingResp)
	}

	// 3. Locked while active with no registered phone -> noop + reason=no_registered_phone.
	hasRegisteredPhone = false
	cNoPhone, recNoPhone := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/me/desktop/handoff-state",
		httpapi.DesktopHandoffStateRequest{
			State:       httpapi.DesktopLockStateLocked,
			ActiveCount: &active,
		},
		nil,
		session,
	)
	a.reportDesktopHandoffState(cNoPhone)
	var noPhoneResp httpapi.DesktopHandoffStateResponse
	if err := json.Unmarshal(recNoPhone.Body.Bytes(), &noPhoneResp); err != nil {
		t.Fatalf("decode no-phone resp: %v", err)
	}
	if noPhoneResp.HandoffTriggered || noPhoneResp.Action != httpapi.DesktopHandoffActionNoop ||
		noPhoneResp.Reason == nil || *noPhoneResp.Reason != "no_registered_phone" {
		t.Fatalf("unexpected no-phone resp: %+v", noPhoneResp)
	}

	// 4. Unlocked -> immediately triggers action=end to clear zombie bars.
	hasRegisteredPhone = true
	cEnd, recEnd := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/me/desktop/handoff-state",
		httpapi.DesktopHandoffStateRequest{
			State:      httpapi.DesktopLockStateUnlocked,
			ComputerId: &compID,
		},
		nil,
		session,
	)
	a.reportDesktopHandoffState(cEnd)
	if recEnd.Code != http.StatusOK {
		t.Fatalf("unlocked status=%d want 200 (body=%s)", recEnd.Code, recEnd.Body.String())
	}
	var endResp httpapi.DesktopHandoffStateResponse
	if err := json.Unmarshal(recEnd.Body.Bytes(), &endResp); err != nil {
		t.Fatalf("decode end resp: %v", err)
	}
	if !endResp.HandoffTriggered || endResp.Action != httpapi.DesktopHandoffActionEnd {
		t.Fatalf("unexpected unlock resp: %+v", endResp)
	}

	// 5. Invalid state or negative count -> 400 INVALID_REQUEST.
	neg := -1
	cBad, recBad := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/me/desktop/handoff-state",
		httpapi.DesktopHandoffStateRequest{
			State:       httpapi.DesktopLockStateLocked,
			ActiveCount: &neg,
		},
		nil,
		session,
	)
	a.reportDesktopHandoffState(cBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("negative active_count status=%d want 400", recBad.Code)
	}
}

func TestSubmitTenantQuickAskAnsweredWithAudioAndTimeoutQueuedFallback(t *testing.T) {
	prevResolve := resolveQuickAskRoom
	prevCommit := commitQuickAskMsg
	prevList := listQuickAskRoomMessages
	prevRun := lookupQuickAskActiveRunID
	prevPoll := quickAskPollInterval
	quickAskPollInterval = 15 * time.Millisecond
	t.Cleanup(func() {
		resolveQuickAskRoom = prevResolve
		commitQuickAskMsg = prevCommit
		listQuickAskRoomMessages = prevList
		lookupQuickAskActiveRunID = prevRun
		quickAskPollInterval = prevPoll
	})

	var djCalls atomic.Int32
	nodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/voice-companion/dj/speak" {
			http.NotFound(w, r)
			return
		}
		djCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text":         "All three builds are green.",
			"audio_base64": "UklGRg==",
			"content_type": "audio/wav",
		})
	}))
	defer nodeServices.Close()

	broker := realtime.NewBroker(16)
	a := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeServices.URL,
			NodeServicesInternalToken: "svc-token",
		},
		broker: broker,
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	stubLocalAiLabAccess(t, nil, "acc_owner")
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")
	runID := "run_qa_1"

	resolveQuickAskRoom = func(context.Context, *App, string, string) (string, error) {
		return "room_another_me", nil
	}
	commitQuickAskMsg = func(_ context.Context, _ *App, _, _, _, _ string) (quickAskCommit, error) {
		return quickAskCommit{MessageID: "msg_user_1", RoomSeq: 10, RunID: &runID}, nil
	}
	lookupQuickAskActiveRunID = func(context.Context, *App, string, string) *string {
		return &runID
	}

	// 1. Answered fast via realtime broker wakeup + optional TTS audio.
	var replyReady atomic.Bool
	seq10 := int64(10)
	seq11 := int64(11)
	seq12 := int64(12)
	listQuickAskRoomMessages = func(context.Context, *App, string, string) ([]httpapi.Message, error) {
		items := []httpapi.Message{
			{
				Id:          "msg_user_1",
				RoomSeq:     &seq10,
				MessageKind: httpapi.Conversation,
				Author:      httpapi.ActorRef{Id: "actor_human", Kind: httpapi.ActorKindHuman},
				RawMessage:  "How are the nightly builds looking?",
			},
		}
		if replyReady.Load() {
			items = append(items,
				// Non-conversation agent_runtime message must be ignored.
				httpapi.Message{
					Id:          "msg_runtime_11",
					RoomSeq:     &seq11,
					MessageKind: httpapi.AgentRuntime,
					Author:      httpapi.ActorRef{Id: "actor_another_me", Kind: httpapi.ActorKindAgent},
					RawMessage:  "internal tool output",
				},
				httpapi.Message{
					Id:          "msg_reply_12",
					RoomSeq:     &seq12,
					MessageKind: httpapi.Conversation,
					Author:      httpapi.ActorRef{Id: "actor_another_me", Kind: httpapi.ActorKindAgent},
					RawMessage:  "All three builds are green.",
				},
			)
		}
		return items, nil
	}

	go func() {
		time.Sleep(35 * time.Millisecond)
		replyReady.Store(true)
		broker.Publish(realtime.Event{Topic: "room:room_another_me", Kind: "room.event", ResourceID: "evt_12", Sequence: 12})
	}()

	includeAudio := true
	source := httpapi.QuickAskSourceActionButton
	timeoutMs := 2000
	cAns, recAns := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/quick-ask",
		httpapi.TenantQuickAskRequest{
			Utterance:    "How are the nightly builds looking?",
			Source:       &source,
			IncludeAudio: &includeAudio,
			TimeoutMs:    &timeoutMs,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.submitTenantQuickAsk(cAns)
	if recAns.Code != http.StatusOK {
		t.Fatalf("answered quick-ask status=%d want 200 (body=%s)", recAns.Code, recAns.Body.String())
	}
	var ansResp httpapi.TenantQuickAskResponse
	if err := json.Unmarshal(recAns.Body.Bytes(), &ansResp); err != nil {
		t.Fatalf("decode answered resp: %v", err)
	}
	if ansResp.Status != httpapi.QuickAskStatusAnswered ||
		ansResp.RoomId != "room_another_me" ||
		ansResp.MessageId != "msg_user_1" ||
		ansResp.ReplyText == nil || *ansResp.ReplyText != "All three builds are green." {
		t.Fatalf("unexpected answered resp: %+v", ansResp)
	}
	if ansResp.ReplyAudioBase64 == nil || *ansResp.ReplyAudioBase64 != "UklGRg==" ||
		ansResp.ContentType == nil || *ansResp.ContentType != "audio/wav" {
		t.Fatalf("expected WAV audio in response, got %+v", ansResp)
	}
	if djCalls.Load() != 1 {
		t.Fatalf("expected 1 dj/speak call, got %d", djCalls.Load())
	}

	// 2. Timeout returns status=queued with restrained zero-exclamation Chinese message when utterance has Han runes.
	replyReady.Store(false)
	shortTimeout := 50 // clamped to quickAskMinTimeoutMs (1000ms) -> verify clamping cleanly
	start := time.Now()
	cQueued, recQueued := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/quick-ask",
		httpapi.TenantQuickAskRequest{
			Utterance: "\u5e2e\u6211\u770b\u4e0b\u6628\u665a\u7684\u4efb\u52a1\u8fdb\u5ea6",
			TimeoutMs: &shortTimeout,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.submitTenantQuickAsk(cQueued)
	elapsed := time.Since(start)
	if elapsed < 900*time.Millisecond {
		t.Fatalf("expected timeout_ms=50 to clamp to 1000ms, returned in %v", elapsed)
	}
	if recQueued.Code != http.StatusOK {
		t.Fatalf("queued quick-ask status=%d want 200 (body=%s)", recQueued.Code, recQueued.Body.String())
	}
	var queuedResp httpapi.TenantQuickAskResponse
	if err := json.Unmarshal(recQueued.Body.Bytes(), &queuedResp); err != nil {
		t.Fatalf("decode queued resp: %v", err)
	}
	if queuedResp.Status != httpapi.QuickAskStatusQueued ||
		queuedResp.FriendlyStatusMessage == nil ||
		*queuedResp.FriendlyStatusMessage != quickAskQueuedMsgZH {
		t.Fatalf("unexpected queued ZH resp: %+v", queuedResp)
	}
	if strings.Contains(*queuedResp.FriendlyStatusMessage, "!") || strings.Contains(*queuedResp.FriendlyStatusMessage, "\uff01") {
		t.Fatalf("friendly_status_message must never contain exclamation marks: %q", *queuedResp.FriendlyStatusMessage)
	}

	// 2b. English queued fallback message has no exclamation marks.
	if got := selectQuickAskQueuedMessage("Check the deploy logs"); got != quickAskQueuedMsgEN || strings.Contains(got, "!") {
		t.Fatalf("EN queued message=%q want %q", got, quickAskQueuedMsgEN)
	}

	// 3. Cross-tenant access returns 404.
	cOther, recOther := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_other/quick-ask",
		httpapi.TenantQuickAskRequest{Utterance: "hello"},
		gin.Params{{Key: "tenantId", Value: "ten_other"}},
		session,
	)
	a.submitTenantQuickAsk(cOther)
	if recOther.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant quick-ask status=%d want 404", recOther.Code)
	}

	// 4. Blank utterance returns 400.
	cBad, recBad := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/quick-ask",
		httpapi.TenantQuickAskRequest{Utterance: "   "},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.submitTenantQuickAsk(cBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("blank utterance status=%d want 400", recBad.Code)
	}

	// 5. Non-host-owner requesting include_audio=true gets text-only 200 with zero dj/speak calls.
	replyReady.Store(true)
	djCalls.Store(0)
	memberSession := localAiTestSessionFor("acc_member", "actor_member", "ten_1")
	cMember, recMember := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/quick-ask",
		httpapi.TenantQuickAskRequest{
			Utterance:    "How are the nightly builds looking?",
			Source:       &source,
			IncludeAudio: &includeAudio,
			TimeoutMs:    &timeoutMs,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		memberSession,
	)
	a.submitTenantQuickAsk(cMember)
	if recMember.Code != http.StatusOK {
		t.Fatalf("non-host quick-ask status=%d want 200 (body=%s)", recMember.Code, recMember.Body.String())
	}
	var memberResp httpapi.TenantQuickAskResponse
	if err := json.Unmarshal(recMember.Body.Bytes(), &memberResp); err != nil {
		t.Fatalf("decode member resp: %v", err)
	}
	if memberResp.Status != httpapi.QuickAskStatusAnswered || memberResp.ReplyText == nil {
		t.Fatalf("expected answered text-only response for non-host, got %+v", memberResp)
	}
	if memberResp.ReplyAudioBase64 != nil || memberResp.ContentType != nil {
		t.Fatalf("non-host must not receive host cloned audio, got %+v", memberResp)
	}
	if djCalls.Load() != 0 {
		t.Fatalf("non-host triggered %d dj/speak calls, want 0", djCalls.Load())
	}
}
