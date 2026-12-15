package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestGetVoiceCompanionBriefingContextAggregatesRealCategoriesAndAuthz(t *testing.T) {
	fixedNow := time.Date(2026, 12, 5, 8, 30, 0, 0, time.UTC)
	prevNow := voiceCompanionNow
	prevLoader := loadVoiceCompanionBriefingSources
	voiceCompanionNow = func() time.Time { return fixedNow }
	t.Cleanup(func() {
		voiceCompanionNow = prevNow
		loadVoiceCompanionBriefingSources = prevLoader
	})

	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")
	session.HumanDisplayName = "Alex"

	// 1. Cross-tenant request returns 404.
	cOther, recOther := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_other/voice-companion/briefing-context",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_other"}},
		session,
	)
	a.getVoiceCompanionBriefingContext(cOther)
	if recOther.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404", recOther.Code)
	}

	// 2. Empty sources return non-null JSON arrays and zero counts.
	loadVoiceCompanionBriefingSources = func(context.Context, *App, string, string, string) voiceCompanionBriefingSources {
		return voiceCompanionBriefingSources{}
	}
	cEmpty, recEmpty := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/voice-companion/briefing-context",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.getVoiceCompanionBriefingContext(cEmpty)
	if recEmpty.Code != http.StatusOK {
		t.Fatalf("empty briefing context status=%d want 200 (body=%s)", recEmpty.Code, recEmpty.Body.String())
	}
	if strings.Contains(recEmpty.Body.String(), ":null") {
		t.Fatalf("response must use empty arrays instead of null: %s", recEmpty.Body.String())
	}

	// 3. Populated sources aggregate every category cleanly without leaking local paths.
	decisionCardJSON, _ := json.Marshal(httpapi.DecisionRequestedMessageCard{
		Title:     "Approve release tag",
		Requester: httpapi.MessageCardActorRef{DisplayName: "Release Bot"},
	})
	originRoom := "Core Platform"
	resolution := "All checks green"
	dueTime := fixedNow.Add(3 * time.Hour)
	loadVoiceCompanionBriefingSources = func(context.Context, *App, string, string, string) voiceCompanionBriefingSources {
		return voiceCompanionBriefingSources{
			Rooms: []httpapi.RoomListItem{
				{
					Id:                 "room_1",
					Name:               "Core Platform",
					UnreadMessageCount: 4,
					UpdatedAt:          fixedNow.Add(-1 * time.Hour),
					LatestMessage: &httpapi.LatestMessageSummary{
						Author:     httpapi.ActorRef{Id: "actor_agent", DisplayName: "Build Bot"},
						CreatedAt:  fixedNow.Add(-1 * time.Hour),
						RawMessage: "Checked /Users/dev/secret/main.go and passed nightly suite.",
					},
				},
			},
			WorkItems: []workitem.Item{
				{
					ID:             "wi_done",
					Title:          "Rebase release branch",
					State:          string(httpapi.WorkItemStateResolved),
					Resolution:     &resolution,
					OriginRoomName: &originRoom,
					UpdatedAt:      fixedNow.Add(-2 * time.Hour),
					UpdatedBy:      workitem.Actor{DisplayName: "Release Bot"},
				},
				{
					ID:        "wi_open",
					Title:     "Review API budget",
					State:     string(httpapi.WorkItemStateOpen),
					Assignees: []workitem.Assignment{{Actor: workitem.Actor{ID: "actor_human", DisplayName: "Alex"}}},
				},
			},
			NeedsYou: needsyouinbox.Inbox{
				Decisions: []needsyouinbox.DecisionItem{
					{
						DecisionID: "dec_1",
						RoomName:   "Deploy Room",
						CardJSON:   decisionCardJSON,
					},
				},
				HerdrTerminals: []needsyouinbox.HerdrTerminalItem{
					{
						ID:           "term_1",
						ComputerName: "Mac Studio",
						Cwd:          "/Users/dev/private-repo",
						Title:        "Migration worker",
						BlockReason:  "Waiting for confirmation on /Users/dev/private-repo/db.sql",
					},
				},
			},
			LookAroundItems: []voiceCompanionLookAroundHighlight{
				{
					AgentName: "Architecture Bot",
					Suggestion: httpapi.AgentLookAroundSuggestion{
						Title:     "Stale cache lock",
						Summary:   "Two workers contended on cache rebuild overnight.",
						Priority:  httpapi.LookAroundSuggestionPriorityHigh,
						UpdatedAt: fixedNow.Add(-30 * time.Minute),
					},
				},
			},
			PocketNotes: []httpapi.PocketNote{
				{
					Date:      "2026-12-04",
					Text:      "Check TTS latency on local speaker.",
					UpdatedAt: fixedNow.Add(-12 * time.Hour),
				},
				{
					Date:      "2026-11-10",
					Text:      "Too old to include.",
					UpdatedAt: fixedNow.AddDate(0, 0, -25),
				},
			},
			TrackingItems: []reminder.TrackingItem{
				{
					ID:     "ti_1",
					Status: "open",
					TrackingFields: reminder.TrackingFields{
						Kind:       "meeting",
						Content:    "Architecture Sync",
						DueAt:      &dueTime,
						SourceDate: "2026-12-05",
					},
				},
			},
		}
	}

	cFull, recFull := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/voice-companion/briefing-context",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.getVoiceCompanionBriefingContext(cFull)
	if recFull.Code != http.StatusOK {
		t.Fatalf("populated briefing context status=%d want 200 (body=%s)", recFull.Code, recFull.Body.String())
	}

	var resp httpapi.VoiceCompanionBriefingContextResponse
	if err := json.Unmarshal(recFull.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.DateLabel != "2026-12-05" {
		t.Fatalf("date_label=%q want 2026-12-05", resp.DateLabel)
	}
	if resp.ListenerName == nil || *resp.ListenerName != "Alex" {
		t.Fatalf("listener_name=%v want Alex", resp.ListenerName)
	}
	if resp.Counts.AwayRecap != 2 || len(resp.AwayRecap) != 2 {
		t.Fatalf("away_recap count=%d len=%d want 2", resp.Counts.AwayRecap, len(resp.AwayRecap))
	}
	if strings.Contains(resp.AwayRecap[0].Summary, "/Users/") {
		t.Fatalf("away recap leaked local path: %q", resp.AwayRecap[0].Summary)
	}
	if resp.Counts.MeetingFollowUps != 3 {
		t.Fatalf("meeting_follow_ups count=%d want 3", resp.Counts.MeetingFollowUps)
	}
	for _, fu := range resp.MeetingFollowUps {
		if strings.Contains(fu.Action, "/Users/") {
			t.Fatalf("follow-up leaked local path: %q", fu.Action)
		}
	}
	if resp.Counts.Highlights != 1 || resp.Highlights[0].Importance == nil || *resp.Highlights[0].Importance != httpapi.VoiceCompanionBriefingHighlightImportanceHigh {
		t.Fatalf("highlights=%+v want 1 high-importance highlight", resp.Highlights)
	}
	if resp.Counts.PocketNotes != 1 || resp.PocketNotes[0].Content != "Check TTS latency on local speaker." {
		t.Fatalf("pocket_notes=%+v want 1 recent pocket note", resp.PocketNotes)
	}
	if resp.Counts.CalendarEvents != 1 || resp.CalendarEvents[0].Title != "Architecture Sync" {
		t.Fatalf("calendar_events=%+v want 1 upcoming calendar event", resp.CalendarEvents)
	}
}

func TestSubmitVoiceCompanionBargeInCommitsMessageAndOptionalAudio(t *testing.T) {
	prevResolve := resolveVoiceCompanionBargeInRoom
	prevCommit := commitVoiceCompanionBargeInMsg
	t.Cleanup(func() {
		resolveVoiceCompanionBargeInRoom = prevResolve
		commitVoiceCompanionBargeInMsg = prevCommit
	})

	var djSpeakCalls int
	var lastDjPayload map[string]any
	nodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/voice-companion/dj/speak" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer svc-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		djSpeakCalls++
		_ = json.NewDecoder(r.Body).Decode(&lastDjPayload)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text":         lastDjPayload["summary"],
			"audio_base64": "UklGRg==",
			"content_type": "audio/wav",
			"duration_ms":  1100,
		})
	}))
	defer nodeServices.Close()

	a := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeServices.URL,
			NodeServicesInternalToken: "svc-token",
		},
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	stubLocalAiLabAccess(t, nil, "acc_owner")
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")

	var capturedTargetActor string
	var capturedRawMsg string
	runID := "run_abc123"
	resolveVoiceCompanionBargeInRoom = func(_ context.Context, _ *App, _, _, targetActorID string) (string, error) {
		capturedTargetActor = targetActorID
		if targetActorID == "actor_missing" {
			return "", pgx.ErrNoRows
		}
		if targetActorID == "actor_custom" {
			return "room_direct_custom", nil
		}
		return "room_another_me", nil
	}
	commitVoiceCompanionBargeInMsg = func(_ context.Context, _ *App, _, _, rawMessage, _ string) (voiceCompanionBargeInCommit, error) {
		capturedRawMsg = rawMessage
		return voiceCompanionBargeInCommit{
			MessageID: "msg_handoff_1",
			RunID:     &runID,
		}, nil
	}

	// 1. English barge-in to Another Me with include_audio=true.
	includeAudio := true
	cEn, recEn := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/voice-companion/barge-in",
		httpapi.VoiceCompanionBargeInRequest{
			BriefingId:   "brief_1",
			ChapterTitle: "Opening & While You Were Away",
			Utterance:    "Draft a follow-up asking Sam about the benchmark.",
			IncludeAudio: &includeAudio,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.submitVoiceCompanionBargeIn(cEn)
	if recEn.Code != http.StatusOK {
		t.Fatalf("EN barge-in status=%d want 200 (body=%s)", recEn.Code, recEn.Body.String())
	}
	var enResp httpapi.VoiceCompanionBargeInResponse
	if err := json.Unmarshal(recEn.Body.Bytes(), &enResp); err != nil {
		t.Fatalf("decode EN response: %v", err)
	}
	if enResp.RoomId != "room_another_me" || enResp.MessageId != "msg_handoff_1" {
		t.Fatalf("unexpected receipt: %+v", enResp)
	}
	if enResp.RunId == nil || *enResp.RunId != "run_abc123" {
		t.Fatalf("run_id=%v want run_abc123", enResp.RunId)
	}
	if enResp.AcknowledgementText != voiceCompanionBargeInAckEN {
		t.Fatalf("ack=%q want %q", enResp.AcknowledgementText, voiceCompanionBargeInAckEN)
	}
	if strings.Contains(enResp.AcknowledgementText, "!") {
		t.Fatalf("ack must never contain exclamation marks")
	}
	if enResp.AcknowledgementAudioBase64 == nil || *enResp.AcknowledgementAudioBase64 != "UklGRg==" {
		t.Fatalf("expected synthesized audio base64, got %+v", enResp)
	}
	if enResp.ContentType == nil || *enResp.ContentType != "audio/wav" {
		t.Fatalf("expected audio/wav content_type, got %+v", enResp.ContentType)
	}
	if capturedTargetActor != "" {
		t.Fatalf("expected empty targetActorID for Another Me default, got %q", capturedTargetActor)
	}
	if capturedRawMsg != "[Voice Briefing \u00b7 Opening & While You Were Away] Draft a follow-up asking Sam about the benchmark." {
		t.Fatalf("unexpected committed message: %q", capturedRawMsg)
	}
	if djSpeakCalls != 1 || lastDjPayload["event_kind"] != "briefing_ack" || lastDjPayload["locale"] != "en" {
		t.Fatalf("unexpected dj/speak call count=%d payload=%+v", djSpeakCalls, lastDjPayload)
	}

	// 1b. Non-host-owner with include_audio=true degrades to text-only and never calls dj/speak.
	memberSession := localAiTestSessionFor("acc_member", "actor_member", "ten_1")
	cMember, recMember := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/voice-companion/barge-in",
		httpapi.VoiceCompanionBargeInRequest{
			BriefingId:   "brief_1",
			ChapterTitle: "Opening & While You Were Away",
			Utterance:    "Draft a follow-up asking Sam about the benchmark.",
			IncludeAudio: &includeAudio,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		memberSession,
	)
	a.submitVoiceCompanionBargeIn(cMember)
	if recMember.Code != http.StatusOK {
		t.Fatalf("non-host barge-in status=%d want 200 (body=%s)", recMember.Code, recMember.Body.String())
	}
	var memberResp httpapi.VoiceCompanionBargeInResponse
	if err := json.Unmarshal(recMember.Body.Bytes(), &memberResp); err != nil {
		t.Fatalf("decode non-host response: %v", err)
	}
	if memberResp.AcknowledgementText != voiceCompanionBargeInAckEN {
		t.Fatalf("non-host ack=%q want %q", memberResp.AcknowledgementText, voiceCompanionBargeInAckEN)
	}
	if memberResp.AcknowledgementAudioBase64 != nil || memberResp.ContentType != nil {
		t.Fatalf("non-host must not receive host voice audio, got %+v", memberResp)
	}
	if djSpeakCalls != 1 {
		t.Fatalf("non-host triggered extra dj/speak calls: got %d want 1", djSpeakCalls)
	}

	// 2. Chinese barge-in to an explicit target_actor_id, with local TTS offline -> still returns 200 without audio.
	aOffline := &App{
		cfg: config.Config{
			NodeServicesURL:           "http://127.0.0.1:1",
			NodeServicesInternalToken: "svc-token",
		},
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	customActor := "actor_custom"
	cZh, recZh := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/voice-companion/barge-in",
		httpapi.VoiceCompanionBargeInRequest{
			BriefingId:    "brief_1",
			ChapterTitle:  "\u4eca\u65e5\u65e5\u7a0b",
			Utterance:     "\u5e2e\u6211\u8ddf\u8fdb\u4e00\u4e0b\u660e\u5929\u7684\u8bc4\u5ba1\u4f1a",
			TargetActorId: &customActor,
			IncludeAudio:  &includeAudio,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	aOffline.submitVoiceCompanionBargeIn(cZh)
	if recZh.Code != http.StatusOK {
		t.Fatalf("ZH barge-in offline TTS status=%d want 200 (body=%s)", recZh.Code, recZh.Body.String())
	}
	var zhResp httpapi.VoiceCompanionBargeInResponse
	if err := json.Unmarshal(recZh.Body.Bytes(), &zhResp); err != nil {
		t.Fatalf("decode ZH response: %v", err)
	}
	if zhResp.RoomId != "room_direct_custom" {
		t.Fatalf("room_id=%q want room_direct_custom", zhResp.RoomId)
	}
	if zhResp.AcknowledgementText != voiceCompanionBargeInAckZH {
		t.Fatalf("zh ack=%q want %q", zhResp.AcknowledgementText, voiceCompanionBargeInAckZH)
	}
	if strings.Contains(zhResp.AcknowledgementText, "!") || strings.Contains(zhResp.AcknowledgementText, "\uFF01") {
		t.Fatalf("zh ack must never contain exclamation marks")
	}
	if zhResp.AcknowledgementAudioBase64 != nil {
		t.Fatalf("expected omitted audio when local TTS is unreachable")
	}

	// 3. Blank utterance returns 400 INVALID_REQUEST.
	cBad, recBad := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/voice-companion/barge-in",
		httpapi.VoiceCompanionBargeInRequest{
			BriefingId:   "brief_1",
			ChapterTitle: "Opening",
			Utterance:    "   ",
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.submitVoiceCompanionBargeIn(cBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("blank utterance status=%d want 400", recBad.Code)
	}

	// 4. Unknown target_actor_id returns 404.
	missingActor := "actor_missing"
	cMissing, recMissing := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/voice-companion/barge-in",
		httpapi.VoiceCompanionBargeInRequest{
			BriefingId:    "brief_1",
			ChapterTitle:  "Opening",
			Utterance:     "Ping them.",
			TargetActorId: &missingActor,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.submitVoiceCompanionBargeIn(cMissing)
	if recMissing.Code != http.StatusNotFound {
		t.Fatalf("missing target actor status=%d want 404", recMissing.Code)
	}
}

func TestVoiceCompanionBriefingSourcesParallelFetchSingleBatchLookAroundAndDegradation(t *testing.T) {
	t.Parallel()

	t.Run("executes all 7 source fetches concurrently with a single batch Look Around call", func(t *testing.T) {
		t.Parallel()

		const totalFetchers = 7
		var started atomic.Int32
		allStarted := make(chan struct{})
		var closeOnce sync.Once
		enterBarrier := func() {
			if started.Add(1) == totalFetchers {
				closeOnce.Do(func() { close(allStarted) })
			}
			select {
			case <-allStarted:
			case <-time.After(3 * time.Second):
			}
		}

		var lookAroundCalls atomic.Int32
		var lookAroundLimit atomic.Int32
		now := time.Date(2026, 12, 6, 9, 0, 0, 0, time.UTC)

		fetchers := voiceCompanionBriefingFetchers{
			listRooms: func(context.Context, string, string) ([]httpapi.RoomListItem, error) {
				enterBarrier()
				return []httpapi.RoomListItem{{Id: "room_1", Name: "Ops"}}, nil
			},
			roomActivity: func(context.Context, string, string) (httpapi.TenantRoomActivity, error) {
				enterBarrier()
				return httpapi.TenantRoomActivity{RunningRoomIds: []string{"room_1"}}, nil
			},
			listWorkItems: func(context.Context, string, string) ([]workitem.Item, error) {
				enterBarrier()
				return []workitem.Item{{ID: "wi_1", Title: "Ship fix"}}, nil
			},
			getNeedsYou: func(context.Context, string, string) (needsyouinbox.Inbox, error) {
				enterBarrier()
				return needsyouinbox.Inbox{Decisions: []needsyouinbox.DecisionItem{{DecisionID: "dec_1"}}}, nil
			},
			listLookAround: func(_ context.Context, _, _ string, limit int) ([]lookaround.HumanOpenSuggestion, error) {
				lookAroundCalls.Add(1)
				lookAroundLimit.Store(int32(limit))
				enterBarrier()
				return []lookaround.HumanOpenSuggestion{
					{
						AgentDisplayName: "Infra Bot",
						Suggestion: httpapi.AgentLookAroundSuggestion{
							Id:        "sugg_1",
							Title:     "Cache hit drop",
							Priority:  httpapi.LookAroundSuggestionPriorityUrgent,
							UpdatedAt: now,
						},
					},
					{
						AgentDisplayName: "   ",
						Suggestion: httpapi.AgentLookAroundSuggestion{
							Id:        "sugg_2",
							Title:     "Fallback name check",
							Priority:  httpapi.LookAroundSuggestionPriorityMedium,
							UpdatedAt: now.Add(-time.Minute),
						},
					},
				}, nil
			},
			listPocketNotes: func(context.Context, string, string) ([]httpapi.PocketNote, error) {
				enterBarrier()
				return []httpapi.PocketNote{{Date: "2026-12-06", Text: "Note"}}, nil
			},
			listTracking: func(context.Context, string, string) ([]reminder.TrackingItem, error) {
				enterBarrier()
				return []reminder.TrackingItem{{ID: "tr_1", Status: "open"}}, nil
			},
		}

		a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
		sources := loadVoiceCompanionBriefingSourcesWithFetchers(
			t.Context(),
			a,
			"acc_alice",
			"ten_1",
			"actor_alice",
			fetchers,
		)

		if got := started.Load(); got != totalFetchers {
			t.Fatalf("concurrent fetchers started = %d, want %d", got, totalFetchers)
		}
		select {
		case <-allStarted:
		default:
			t.Fatal("fetchers did not reach parallel barrier simultaneously")
		}
		if got := lookAroundCalls.Load(); got != 1 {
			t.Fatalf("Look Around batch calls = %d, want 1", got)
		}
		if got := lookAroundLimit.Load(); got != voiceCompanionMaxHighlights*2 {
			t.Fatalf("Look Around batch limit = %d, want %d", got, voiceCompanionMaxHighlights*2)
		}
		if len(sources.Rooms) != 1 || len(sources.Activity.RunningRoomIds) != 1 ||
			len(sources.WorkItems) != 1 || len(sources.NeedsYou.Decisions) != 1 ||
			len(sources.PocketNotes) != 1 || len(sources.TrackingItems) != 1 {
			t.Fatalf("expected all 7 source fields populated, got %+v", sources)
		}
		if len(sources.LookAroundItems) != 2 ||
			sources.LookAroundItems[0].AgentName != "Infra Bot" ||
			sources.LookAroundItems[1].AgentName != "Look Around" {
			t.Fatalf("unexpected LookAroundItems: %+v", sources.LookAroundItems)
		}
	})

	t.Run("partial source failures degrade gracefully without racing", func(t *testing.T) {
		t.Parallel()

		fetchers := voiceCompanionBriefingFetchers{
			listRooms: func(context.Context, string, string) ([]httpapi.RoomListItem, error) {
				return nil, errors.New("rooms unavailable")
			},
			roomActivity: func(context.Context, string, string) (httpapi.TenantRoomActivity, error) {
				return httpapi.TenantRoomActivity{}, errors.New("activity unavailable")
			},
			listWorkItems: func(context.Context, string, string) ([]workitem.Item, error) {
				return []workitem.Item{{ID: "wi_ok"}}, nil
			},
			getNeedsYou: func(context.Context, string, string) (needsyouinbox.Inbox, error) {
				return needsyouinbox.Inbox{}, errors.New("inbox unavailable")
			},
			listLookAround: func(context.Context, string, string, int) ([]lookaround.HumanOpenSuggestion, error) {
				return nil, errors.New("look around unavailable")
			},
			listPocketNotes: func(context.Context, string, string) ([]httpapi.PocketNote, error) {
				return []httpapi.PocketNote{{Date: "2026-12-06", Text: "Keep going"}}, nil
			},
			listTracking: func(context.Context, string, string) ([]reminder.TrackingItem, error) {
				return nil, errors.New("tracking unavailable")
			},
		}

		a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
		sources := loadVoiceCompanionBriefingSourcesWithFetchers(
			t.Context(),
			a,
			"acc_alice",
			"ten_1",
			"actor_alice",
			fetchers,
		)
		if len(sources.WorkItems) != 1 || len(sources.PocketNotes) != 1 {
			t.Fatalf("surviving sources should still populate on partial failures: %+v", sources)
		}
		if len(sources.Rooms) != 0 || len(sources.LookAroundItems) != 0 || len(sources.TrackingItems) != 0 {
			t.Fatalf("failed sources should remain empty: %+v", sources)
		}

		// Calling defaultLoadVoiceCompanionBriefingSources with nil services is a clean no-op.
		empty := defaultLoadVoiceCompanionBriefingSources(t.Context(), a, "acc_alice", "ten_1", "actor_alice")
		if len(empty.Rooms) != 0 || len(empty.LookAroundItems) != 0 {
			t.Fatalf("expected empty sources when services are nil, got %+v", empty)
		}
	})
}

func TestVoiceCompanionBargeInSegmentsAndNULRejection(t *testing.T) {
	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	stubLocalAiLabAccess(t, nil, "acc_owner")
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")

	// 1. defaultCommitVoiceCompanionBargeInMsg must populate Segments so NormalizeMessageCreateRequest succeeds
	// (reaches errVoiceCompanionServiceUnavailable on nil collaboration instead of "segments are required").
	_, err := defaultCommitVoiceCompanionBargeInMsg(
		t.Context(),
		a,
		"acc_owner",
		"room_another_me",
		"[Voice Briefing \u00b7 Intro] Please check status",
		"idem_1",
	)
	if !errors.Is(err, errVoiceCompanionServiceUnavailable) {
		t.Fatalf("defaultCommitVoiceCompanionBargeInMsg err=%v want errVoiceCompanionServiceUnavailable (proving Segments normalized cleanly)", err)
	}

	// 2. target_actor_id containing NUL byte returns HTTP 400 INVALID_REQUEST.
	nulActor := "actor_\x00evil"
	c, rec := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/voice-companion/barge-in",
		httpapi.VoiceCompanionBargeInRequest{
			BriefingId:    "brief_1",
			ChapterTitle:  "Intro",
			Utterance:     "Hello",
			TargetActorId: &nulActor,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.submitVoiceCompanionBargeIn(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("NUL target_actor_id status=%d want 400 body=%s", rec.Code, rec.Body.String())
	}
}
