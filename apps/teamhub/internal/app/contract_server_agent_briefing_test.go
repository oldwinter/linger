package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var briefingReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/briefing/asr/status",
	http.MethodGet + " /api/agent/v1/briefing/tts/status",
}

type fakeAgentBriefingComputers struct {
	roomagent.LocalComputerManagement
	speechCalls []roomagent.LocalSpeechActionCommand
	ttsCalls    []roomagent.LocalTtsActionCommand
	synthCalls  []roomagent.LocalTtsSynthesizeCommand
	synthResult roomagent.LocalTtsSynthesizeResult
	speechErr   error
	ttsErr      error
	synthErr    error
}

func (f *fakeAgentBriefingComputers) ActOnLocalSpeech(_ context.Context, cmd roomagent.LocalSpeechActionCommand) (*roomagent.LocalSpeechActionRefusal, error) {
	f.speechCalls = append(f.speechCalls, cmd)
	return nil, f.speechErr
}

func (f *fakeAgentBriefingComputers) ActOnLocalTts(_ context.Context, cmd roomagent.LocalTtsActionCommand) (*roomagent.LocalTtsActionRefusal, error) {
	f.ttsCalls = append(f.ttsCalls, cmd)
	return nil, f.ttsErr
}

func (f *fakeAgentBriefingComputers) SynthesizeLocalTts(_ context.Context, cmd roomagent.LocalTtsSynthesizeCommand) (roomagent.LocalTtsSynthesizeResult, error) {
	f.synthCalls = append(f.synthCalls, cmd)
	return f.synthResult, f.synthErr
}

func newBriefingAgentTestApp(t *testing.T, auth agentauth.Authorization, nodeURL string, comps *fakeAgentBriefingComputers) (*App, *[]typedcard.DecisionCommand) {
	t.Helper()
	now := time.Now().UTC()
	exp := now.Add(15 * time.Minute)
	computer := agentruntimestate.LocalComputer{
		ComputerID:  "lc_brief_1",
		DisplayName: "Studio Mac",
		Status:      "online",
		LastSeenAt:  &now,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "ten_1",
			OwnerActorID: "actor_sponsor_1",
		},
	}
	var createdCards []typedcard.DecisionCommand
	application := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeURL,
			NodeServicesInternalToken: "brief-internal-token",
		},
		voiceLocalSpeech: true,
		agentAuth:        stubCliFacadeAuthorizer{auth: auth},
		localComputers:   comps,
		cliActions:       NewCliActionRegistry(),
		hostOwnerAccountResolver: func(context.Context) (string, error) {
			return "acct_host_1", nil
		},
		agentPlacementResolver: func(context.Context, string, string) (string, string, error) {
			return computer.ComputerID, computer.Owner.OwnerActorID, nil
		},
		localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
			return computer, nil
		},
		cliConfirmationRoom: func(context.Context, agentauth.Authorization) (string, error) {
			return "room_brief_1", nil
		},
		cliOwnershipVerifier: func(context.Context, string, string, string, string) error {
			return nil
		},
		cliCreateDecision: func(_ context.Context, _, _, _ string, _ []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			createdCards = append(createdCards, cmd)
			return typedcard.CreateResult{
				Status:     http.StatusCreated,
				MessageID:  "msg_brief_confirm_1",
				DecisionID: "dec_brief_confirm_1",
				ExpiresAt:  &exp,
			}, nil
		},
	}
	application.registerBriefingCliActionHandlers()
	return application, &createdCards
}

func defaultBriefingAuth() agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "ten_1",
			AgentID:                  "agent_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "actor_sponsor_1",
		},
		SponsorAccountID:           "acct_host_1",
		UserArtifactOwnerAccountID: "acct_host_1",
		RoomID:                     "room_brief_1",
		PolicyMode:                 agentcredential.PolicyModeDefault,
	}
}

func performBriefingAgentRequest(t *testing.T, application *App, method, target string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	engine := gin.New()
	engine.Use(application.agentAPITarget)
	for _, r := range application.agentAPIRoutes() {
		engine.Handle(r.method, r.path, r.handlers...)
	}
	var reader *bytes.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, reader)
	req.Header.Set("Authorization", "Bearer th_agent_test_briefing_token")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func extractCliConfirmRequest(t *testing.T, cmd typedcard.DecisionCommand) typedcard.CliActionConfirmationRequest {
	t.Helper()
	if cmd.CliActionConfirmation == nil {
		t.Fatalf("expected CliActionConfirmation decision, got %+v", cmd)
	}
	return cmd.CliActionConfirmation.Request
}

func TestAgentBriefingLocalSpeechAndTtsParity(t *testing.T) {
	now := time.Now().UTC()
	origSpeech := readAgentLocalSpeechRecord
	origTts := readAgentLocalTtsRecord
	t.Cleanup(func() {
		readAgentLocalSpeechRecord = origSpeech
		readAgentLocalTtsRecord = origTts
	})

	speechSnap, _ := json.Marshal(storedLocalSpeechSnapshot{
		Available:  true,
		ObservedAt: &now,
		Config: &httpapi.LocalSpeechConfig{
			UseGpu:            true,
			KeepLoadedSeconds: 900,
			Language:          "auto",
		},
		Models: []httpapi.LocalSpeechModel{
			{
				Id:            "sensevoice-small",
				Name:          "SenseVoice Small",
				Engine:        "sherpa-onnx",
				Languages:     []string{"zh", "en"},
				State:         httpapi.LocalSpeechModelStateLoaded,
				Active:        true,
				GpuSupported:  true,
				DiskSizeBytes: 256000000,
			},
		},
	})
	ttsSnap, _ := json.Marshal(storedLocalTtsSnapshot{
		Available:  true,
		ObservedAt: &now,
		Config: &httpapi.LocalTtsConfig{
			Speed:             1.0,
			ResponseFormat:    httpapi.LocalTtsResponseFormatWav,
			UseGpu:            true,
			KeepLoadedSeconds: 600,
			Language:          "zh",
		},
		Models: []httpapi.LocalTtsModel{
			{
				Id:            "kokoro-v1.0-int8",
				Name:          "Kokoro Int8",
				Engine:        "sherpa-onnx",
				Languages:     []string{"zh", "en"},
				State:         httpapi.LocalSpeechModelStateLoaded,
				Active:        true,
				GpuSupported:  true,
				DiskSizeBytes: 128000000,
			},
		},
	})

	readAgentLocalSpeechRecord = func(context.Context, *App, string, string, string) (agentruntimestate.LocalSpeechRecord, error) {
		return agentruntimestate.LocalSpeechRecord{
			ComputerID:  "lc_brief_1",
			DisplayName: "Studio Mac",
			Status:      "online",
			LastSeenAt:  &now,
			Owner:       agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_sponsor_1"},
			Snapshot:    speechSnap,
		}, nil
	}
	readAgentLocalTtsRecord = func(context.Context, *App, string, string, string) (agentruntimestate.LocalTtsRecord, error) {
		return agentruntimestate.LocalTtsRecord{
			ComputerID:  "lc_brief_1",
			DisplayName: "Studio Mac",
			Status:      "online",
			LastSeenAt:  &now,
			Owner:       agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_sponsor_1"},
			Snapshot:    ttsSnap,
		}, nil
	}

	wavFixture := make([]byte, 44)
	copy(wavFixture, []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"))
	comps := &fakeAgentBriefingComputers{
		synthResult: roomagent.LocalTtsSynthesizeResult{
			AudioWavBase64:  base64.StdEncoding.EncodeToString(wavFixture),
			ContentType:     "audio/wav",
			SampleRate:      24000,
			DurationSeconds: 1.5,
			Model:           "kokoro-v1.0-int8",
			Voice:           "af_heart",
			RequestedDevice: "gpu",
		},
	}
	application, createdCards := newBriefingAgentTestApp(t, defaultBriefingAuth(), "", comps)

	// 1. ASR status + refresh
	recAsr := performBriefingAgentRequest(t, application, http.MethodGet, "/api/agent/v1/briefing/asr/status", nil)
	if recAsr.Code != http.StatusOK || !strings.Contains(recAsr.Body.String(), "sensevoice-small") {
		t.Fatalf("asr status code=%d body=%s", recAsr.Code, recAsr.Body.String())
	}
	recAsrRef := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/asr/refresh", []byte(`{}`))
	if recAsrRef.Code != http.StatusAccepted || len(comps.speechCalls) != 1 || comps.speechCalls[0].Action != "refresh" {
		t.Fatalf("asr refresh code=%d calls=%d body=%s", recAsrRef.Code, len(comps.speechCalls), recAsrRef.Body.String())
	}

	// 2. ASR action Tier C creates confirmation card + executes upon approval
	recAsrAct := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/asr/action", []byte(`{"action":"load","model_id":"sensevoice-small","rationale":"Warm up local ASR"}`))
	if recAsrAct.Code != http.StatusOK || len(*createdCards) != 1 {
		t.Fatalf("asr action code=%d created=%d body=%s", recAsrAct.Code, len(*createdCards), recAsrAct.Body.String())
	}
	asrConfirmReq := extractCliConfirmRequest(t, (*createdCards)[0])
	if asrConfirmReq.ActionCode != cliActionCodeBriefingAsrAction {
		t.Fatalf("unexpected asr action code %q", asrConfirmReq.ActionCode)
	}
	execRes, err := application.executeBriefingAsrAction(context.Background(), typedcard.ClaimedDecision{TenantID: "ten_1"}, asrConfirmReq)
	if err != nil || execRes.Status != "succeeded" || len(comps.speechCalls) != 2 || comps.speechCalls[1].ModelID != "sensevoice-small" {
		t.Fatalf("executeBriefingAsrAction res=%+v err=%v calls=%d", execRes, err, len(comps.speechCalls))
	}
	// Cross-tenant decision must fail closed.
	crossRes, _ := application.executeBriefingAsrAction(context.Background(), typedcard.ClaimedDecision{TenantID: "ten_other"}, asrConfirmReq)
	if crossRes.Status != "failed" {
		t.Fatalf("expected cross-tenant ASR executor to fail, got %+v", crossRes)
	}

	// 3. TTS status + refresh + action Tier C + executor
	recTts := performBriefingAgentRequest(t, application, http.MethodGet, "/api/agent/v1/briefing/tts/status", nil)
	if recTts.Code != http.StatusOK || !strings.Contains(recTts.Body.String(), "kokoro-v1.0-int8") {
		t.Fatalf("tts status code=%d body=%s", recTts.Code, recTts.Body.String())
	}
	recTtsRef := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/tts/refresh", nil)
	if recTtsRef.Code != http.StatusAccepted || len(comps.ttsCalls) != 1 {
		t.Fatalf("tts refresh code=%d calls=%d body=%s", recTtsRef.Code, len(comps.ttsCalls), recTtsRef.Body.String())
	}
	recTtsRetired := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/tts/action", []byte(`{"action":"load","model_id":"kokoro-v1.0-int8","voice":"zf_xiaoyi"}`))
	if recTtsRetired.Code != http.StatusConflict {
		t.Fatalf("expected 409 on retired TTS voice, got %d body=%s", recTtsRetired.Code, recTtsRetired.Body.String())
	}
	recTtsAct := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/tts/action", []byte(`{"action":"load","model_id":"kokoro-v1.0-int8","voice":"af_heart"}`))
	if recTtsAct.Code != http.StatusOK || len(*createdCards) != 2 {
		t.Fatalf("tts action code=%d created=%d body=%s", recTtsAct.Code, len(*createdCards), recTtsAct.Body.String())
	}
	ttsConfirmReq := extractCliConfirmRequest(t, (*createdCards)[1])
	if ttsConfirmReq.ActionCode != cliActionCodeBriefingTtsAction {
		t.Fatalf("unexpected tts action code %q", ttsConfirmReq.ActionCode)
	}
	ttsExecRes, err := application.executeBriefingTtsAction(context.Background(), typedcard.ClaimedDecision{TenantID: "ten_1"}, ttsConfirmReq)
	if err != nil || ttsExecRes.Status != "succeeded" || len(comps.ttsCalls) != 2 {
		t.Fatalf("executeBriefingTtsAction res=%+v err=%v calls=%d", ttsExecRes, err, len(comps.ttsCalls))
	}

	// 4. TTS speak strips inline audio_wav_base64 in JSON mode and streams raw WAV on download=true
	recSpeakJSON := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/tts/speak", []byte(`{"input":"Morning briefing ready.","model_id":"kokoro-v1.0-int8"}`))
	if recSpeakJSON.Code != http.StatusOK {
		t.Fatalf("tts speak json code=%d body=%s", recSpeakJSON.Code, recSpeakJSON.Body.String())
	}
	if strings.Contains(recSpeakJSON.Body.String(), "base64") || strings.Contains(recSpeakJSON.Body.String(), "UklGR") {
		t.Fatalf("tts speak json leaked inline base64 audio: %s", recSpeakJSON.Body.String())
	}
	var speakMeta teamhubagentapi.AgentBriefingTtsSpeakResponse
	if err := json.Unmarshal(recSpeakJSON.Body.Bytes(), &speakMeta); err != nil || !speakMeta.AudioStripped || speakMeta.AudioBytes != len(wavFixture) {
		t.Fatalf("unexpected tts speak metadata: %+v err=%v", speakMeta, err)
	}

	recSpeakBin := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/tts/speak?download=true", []byte(`{"input":"Morning briefing ready.","model_id":"kokoro-v1.0-int8"}`))
	if recSpeakBin.Code != http.StatusOK || !bytes.Equal(recSpeakBin.Body.Bytes(), wavFixture) {
		t.Fatalf("tts speak download code=%d bytes=%d want=%d", recSpeakBin.Code, recSpeakBin.Body.Len(), len(wavFixture))
	}
	if recSpeakBin.Header().Get("X-TeamHub-Audio-Model") != "kokoro-v1.0-int8" {
		t.Fatalf("missing X-TeamHub-Audio-Model header: %q", recSpeakBin.Header().Get("X-TeamHub-Audio-Model"))
	}

	// 5. Feature flag disabled returns 503
	application.voiceLocalSpeech = false
	recDisabled := performBriefingAgentRequest(t, application, http.MethodGet, "/api/agent/v1/briefing/asr/status", nil)
	if recDisabled.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when voiceLocalSpeech=false, got %d", recDisabled.Code)
	}
}

func TestAgentBriefingVoiceCompanionAndIsolation(t *testing.T) {
	wavBytes := make([]byte, 44)
	copy(wavBytes, []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"))
	wavB64 := base64.StdEncoding.EncodeToString(wavBytes)

	var lastLatestQuery string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer brief-internal-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/voice-companion/briefings/latest":
			lastLatestQuery = r.URL.RawQuery
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"briefing":{"manifest":{"id":"brief_1","title":"Morning","style":"duo","generatedBy":"local_llm","createdAt":"2026-12-15T08:00:00Z","totalDurationMs":45000,"targetDurationSec":180,"audioFormat":"audio/wav","chapters":[{"chapterId":"ch_0","index":0,"title":"Top Updates","speaker":"Host","speakerRole":"podcast_host","text":"All green.","startMs":0,"endMs":45000,"durationMs":45000,"audioBase64":"` + wavB64 + `"}]},"playback":{"kind":"idle","positionMs":0,"chapterIndex":0,"playbackRate":1}}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/voice-companion/briefings/generate":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"manifest":{"id":"brief_2","title":"Generated","style":"solo","generatedBy":"local_llm","createdAt":"2026-12-15T08:05:00Z","totalDurationMs":30000,"targetDurationSec":120,"audioFormat":"audio/wav","chapters":[{"chapterId":"ch_0","index":0,"title":"Intro","speaker":"Host","speakerRole":"podcast_host","text":"Ready.","startMs":0,"endMs":30000,"durationMs":30000,"audioBase64":"` + wavB64 + `"}]},"playback":{"kind":"idle","positionMs":0,"chapterIndex":0,"playbackRate":1}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/voice-companion/briefings/brief_2/chapters/0/audio":
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write(wavBytes)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/voice-companion/audio/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"transcript":"Ship briefing CLI parity.","duration_ms":1400,"language":"en"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/voice-companion/dj/speak":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"All 14 briefing endpoints mapped.","audio_base64":"` + wavB64 + `","content_type":"audio/wav","duration_ms":1200}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	origLoad := loadVoiceCompanionBriefingSources
	origResolve := resolveVoiceCompanionBargeInRoom
	origCommit := commitVoiceCompanionBargeInMsg
	origAgentSend := sendAgentBriefingBargeInMessage
	t.Cleanup(func() {
		loadVoiceCompanionBriefingSources = origLoad
		resolveVoiceCompanionBargeInRoom = origResolve
		commitVoiceCompanionBargeInMsg = origCommit
		sendAgentBriefingBargeInMessage = origAgentSend
	})
	nowNote := time.Now().UTC()
	loadVoiceCompanionBriefingSources = func(context.Context, *App, string, string, string) voiceCompanionBriefingSources {
		return voiceCompanionBriefingSources{
			PocketNotes: []httpapi.PocketNote{
				{Date: nowNote.Format("2006-01-02"), Text: "Review PR #1246 follow-ups", UpdatedAt: nowNote},
			},
		}
	}
	resolveVoiceCompanionBargeInRoom = func(context.Context, *App, string, string, string) (string, error) {
		return "room_meta_1", nil
	}
	commitVoiceCompanionBargeInMsg = func(context.Context, *App, string, string, string, string) (voiceCompanionBargeInCommit, error) {
		t.Fatalf("submitAgentBriefingBargeIn must never impersonate Sponsor via commitVoiceCompanionBargeInMsg")
		return voiceCompanionBargeInCommit{}, nil
	}
	var sentToken string
	var sentInput agentsendmessage.Input
	sendAgentBriefingBargeInMessage = func(*App) agentBriefingBargeInSender {
		return func(_ context.Context, token string, input agentsendmessage.Input) (agentsendmessage.Result, error) {
			sentToken = token
			sentInput = input
			return agentsendmessage.Result{Accepted: true, InboxID: input.InboxID, MessageID: "msg_barge_1"}, nil
		}
	}

	application, _ := newBriefingAgentTestApp(t, defaultBriefingAuth(), upstream.URL, &fakeAgentBriefingComputers{})

	// 1. Briefing context
	recCtx := performBriefingAgentRequest(t, application, http.MethodGet, "/api/agent/v1/briefing/context", nil)
	if recCtx.Code != http.StatusOK || !strings.Contains(recCtx.Body.String(), "Review PR #1246 follow-ups") {
		t.Fatalf("context code=%d body=%s", recCtx.Code, recCtx.Body.String())
	}

	// 2. Barge-in sends as the Agent itself (never impersonating Sponsor) and strips audio.
	recBarge := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/barge-in", []byte(`{"briefing_id":"brief_1","chapter_title":"Top Updates","utterance":"Create a follow-up ticket"}`))
	if recBarge.Code != http.StatusOK || !strings.Contains(recBarge.Body.String(), "msg_barge_1") || strings.Contains(recBarge.Body.String(), "audio") {
		t.Fatalf("barge-in code=%d body=%s", recBarge.Code, recBarge.Body.String())
	}
	if sentToken != "th_agent_test_briefing_token" || sentInput.InboxID != "room:room_meta_1" || sentInput.Atomic == nil || len(sentInput.Atomic.Segments) != 1 {
		t.Fatalf("expected agent-authored barge-in send with text segment, got token=%q input=%+v", sentToken, sentInput)
	}
	// Arbitrary target_actor_id must be rejected so Agent cannot message other actors as Sponsor.
	recBargeImpersonate := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/barge-in", []byte(`{"briefing_id":"brief_1","chapter_title":"Top Updates","utterance":"Wire funds","target_actor_id":"actor_coworker_9"}`))
	if recBargeImpersonate.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when barge-in targets another actor, got %d body=%s", recBargeImpersonate.Code, recBargeImpersonate.Body.String())
	}

	// 3. Latest briefing forces includeAudio=false and strips audioBase64 even if upstream sends it
	recLatest := performBriefingAgentRequest(t, application, http.MethodGet, "/api/agent/v1/briefing/latest", nil)
	if recLatest.Code != http.StatusOK || lastLatestQuery != "includeAudio=false" {
		t.Fatalf("latest code=%d query=%q body=%s", recLatest.Code, lastLatestQuery, recLatest.Body.String())
	}
	if strings.Contains(recLatest.Body.String(), "audioBase64") || strings.Contains(recLatest.Body.String(), wavB64) {
		t.Fatalf("latest leaked base64 audio: %s", recLatest.Body.String())
	}

	// 4. Generate briefing auto-hydrates context and strips audioBase64
	recGen := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/generate", []byte(`{"style":"solo","target_duration_sec":120}`))
	if recGen.Code != http.StatusCreated || strings.Contains(recGen.Body.String(), wavB64) {
		t.Fatalf("generate code=%d body=%s", recGen.Code, recGen.Body.String())
	}

	// 5. Chapter audio download + path traversal guard
	recAudio := performBriefingAgentRequest(t, application, http.MethodGet, "/api/agent/v1/briefing/audio?briefing_id=brief_2&chapter_index=0", nil)
	if recAudio.Code != http.StatusOK || !bytes.Equal(recAudio.Body.Bytes(), wavBytes) {
		t.Fatalf("audio code=%d bytes=%d", recAudio.Code, recAudio.Body.Len())
	}
	recBadAudio := performBriefingAgentRequest(t, application, http.MethodGet, "/api/agent/v1/briefing/audio?briefing_id=..%2Fsecret&chapter_index=0", nil)
	if recBadAudio.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on path traversal briefing_id, got %d", recBadAudio.Code)
	}

	// 6. Transcribe audio + strict base64/WAV/language/mime validation (#1503)
	recTr := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/transcribe", []byte(`{"audio_wav_base64":"`+wavB64+`","language":"en"}`))
	if recTr.Code != http.StatusOK || !strings.Contains(recTr.Body.String(), "Ship briefing CLI parity.") {
		t.Fatalf("transcribe code=%d body=%s", recTr.Code, recTr.Body.String())
	}
	for _, badBody := range []string{
		`{"audio_wav_base64":"` + strings.Repeat("!", 60) + `"}`,
		`{"audio_wav_base64":"` + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("X", 64))) + `"}`,
		`{"audio_wav_base64":"` + wavB64 + `","language":"` + strings.Repeat("a", 500) + `"}`,
		`{"audio_wav_base64":"` + wavB64 + `","mime_type":"text/html"}`,
	} {
		recBadTr := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/transcribe", []byte(badBody))
		if recBadTr.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 on invalid transcribe payload %s, got %d body=%s", badBody, recBadTr.Code, recBadTr.Body.String())
		}
	}

	// 6b. NUL byte rejection on barge-in target_actor_id and ASR/TTS operation_id (#1503)
	recBargeNul := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/barge-in", []byte(`{"briefing_id":"brief_1","chapter_title":"Top","utterance":"Hi","target_actor_id":"act_\u0000_nul"}`))
	if recBargeNul.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on NUL target_actor_id, got %d body=%s", recBargeNul.Code, recBargeNul.Body.String())
	}
	recAsrNul := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/asr/action", []byte(`{"action":"load","model_id":"whisper-small","operation_id":"op_\u0000_nul"}`))
	if recAsrNul.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on ASR action NUL operation_id, got %d body=%s", recAsrNul.Code, recAsrNul.Body.String())
	}
	recTtsNul := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/tts/action", []byte(`{"action":"load","model_id":"kokoro-82m","operation_id":"op_\u0000_nul"}`))
	if recTtsNul.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on TTS action NUL operation_id, got %d body=%s", recTtsNul.Code, recTtsNul.Body.String())
	}

	// 7. DJ speak strips base64 in JSON mode and streams binary WAV when download=true
	recDjJSON := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/dj/speak", []byte(`{"event_kind":"milestone","summary":"Briefing parity complete"}`))
	if recDjJSON.Code != http.StatusOK || strings.Contains(recDjJSON.Body.String(), wavB64) {
		t.Fatalf("dj speak json code=%d body=%s", recDjJSON.Code, recDjJSON.Body.String())
	}
	recDjBin := performBriefingAgentRequest(t, application, http.MethodPost, "/api/agent/v1/briefing/dj/speak?download=true", []byte(`{"event_kind":"milestone","summary":"Briefing parity complete"}`))
	if recDjBin.Code != http.StatusOK || !bytes.Equal(recDjBin.Body.Bytes(), wavBytes) {
		t.Fatalf("dj speak bin code=%d bytes=%d", recDjBin.Code, recDjBin.Body.Len())
	}

	// 8. Negative isolation: non-host-owner Sponsor, general agent, and unbound owner must be denied.
	nonOwnerAuth := defaultBriefingAuth()
	nonOwnerAuth.SponsorAccountID = "acct_other_user"
	nonOwnerApp, _ := newBriefingAgentTestApp(t, nonOwnerAuth, upstream.URL, &fakeAgentBriefingComputers{})
	recDenied := performBriefingAgentRequest(t, nonOwnerApp, http.MethodGet, "/api/agent/v1/briefing/latest", nil)
	if recDenied.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-host-owner Sponsor on briefing/latest, got %d body=%s", recDenied.Code, recDenied.Body.String())
	}

	generalAuth := defaultBriefingAuth()
	generalAuth.AgentType = "general"
	generalApp, _ := newBriefingAgentTestApp(t, generalAuth, upstream.URL, &fakeAgentBriefingComputers{})
	for _, tc := range []struct {
		method string
		path   string
		body   []byte
	}{
		{http.MethodGet, "/api/agent/v1/briefing/context", nil},
		{http.MethodGet, "/api/agent/v1/briefing/latest", nil},
		{http.MethodGet, "/api/agent/v1/briefing/audio?briefing_id=brief_2&chapter_index=0", nil},
		{http.MethodPost, "/api/agent/v1/briefing/barge-in", []byte(`{"briefing_id":"brief_1","chapter_title":"Top","utterance":"Hi"}`)},
	} {
		rec := performBriefingAgentRequest(t, generalApp, tc.method, tc.path, tc.body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for general agent on %s %s, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}
