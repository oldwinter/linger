package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func seedTestAudioEngineAndModel(t *testing.T, baseDir, toolsDir, modelID string) {
	t.Helper()
	binSub := "bin"
	pyName := "python"
	cliName := "sherpa-onnx-cli"
	if runtime.GOOS == "windows" {
		binSub = "Scripts"
		pyName = "python.exe"
		cliName = "sherpa-onnx-cli.exe"
	}
	for _, name := range []string{pyName, cliName} {
		p := filepath.Join(toolsDir, "multimodal", multimodal.EngineSherpaONNX, "venv", binSub, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var dirName string
	var files []string
	switch modelID {
	case multimodal.ModelIDFunASRNano:
		dirName = "sherpa-onnx-funasr-nano-int8-2025-12-30"
		files = []string{"encoder_adaptor.int8.onnx", "llm.int8.onnx", "embedding.int8.onnx", "Qwen3-0.6B/tokenizer.json"}
	case multimodal.ModelIDKokoroV11:
		dirName = "kokoro-multi-lang-v1_1"
		files = []string{"model.onnx", "voices.bin", "tokens.txt"}
	default:
		t.Fatalf("unexpected modelID %s", modelID)
	}
	modelDir := filepath.Join(baseDir, "multimodal", multimodal.EngineSherpaONNX, dirName)
	for _, rel := range files {
		full := filepath.Join(modelDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("stub-weights"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDaemonAudioProviderMergesSnapshotsAndRoutesLxModels(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/asr/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text":             "funasr result",
				"language":         "zh",
				"duration_ms":      800,
				"latency_ms":       42,
				"provider":         "cpu",
				"effective_device": "cpu",
				"model":            multimodal.ModelIDFunASRNano,
			})
		case "/v1/tts/synthesize":
			w.Header().Set("X-Audio-Sample-Rate", "24000")
			w.Header().Set("X-Audio-Duration-Ms", "400")
			w.Header().Set("X-Audio-Voice", "lx_kokoro_zf_001")
			w.Header().Set("X-Effective-Device", "cpu")
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()
	seedTestAudioEngineAndModel(t, baseDir, toolsDir, multimodal.ModelIDFunASRNano)
	audioProv, err := multimodal.NewAudioProvider(multimodal.AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = audioProv.Close(context.Background()) }()

	speechStream := &captureEventStream{}
	ttsStream := &captureEventStream{}
	upstreamSpeech := &fakeLocalSpeechLibrary{
		actAnswered: true,
		transcribeRes: localmodels.SpeechTranscribeResult{
			Text: "upstream asr", Model: "sensevoice-small", RequestedDevice: "cpu", EffectiveDevice: "cpu",
		},
	}
	upstreamTts := &fakeLocalTtsLibrary{
		actAnswered: true,
		synthesizeRes: localmodels.TtsSynthesizeResult{
			AudioWavBase64: "UklGRg==", ContentType: "audio/wav", SampleRate: 24000,
			Model: "moss-tts-nano-100m", Voice: "claire", RequestedDevice: "cpu", EffectiveDevice: "cpu",
		},
	}

	d := &Daemon{
		protocolVersion:   protocol.Version,
		computerID:        "comp_1",
		owners:            []ComputerOwner{{TenantID: "ten_1", OwnerActorID: "act_1"}},
		localSpeech:       upstreamSpeech,
		localTts:          upstreamTts,
		audioProvider:     audioProv,
		localSpeechStream: speechStream,
		localTtsStream:    ttsStream,
	}
	d.localSpeechForwardCompat.Store(true)

	// 1. Snapshot merge preserves upstream models and appends lx-* models.
	d.PublishLocalSpeech(wire.LocalSpeechSnapshot{
		Available:  true,
		ObservedAt: "2026-12-21T00:00:00Z",
		Models: []wire.LocalSpeechModel{
			{ID: "sensevoice-small", Name: "SenseVoice", Engine: "sherpa-onnx", QualityRating: "fast-cjk", State: "idle", Languages: []string{"zh"}},
		},
	})
	if len(speechStream.events) != 1 {
		t.Fatalf("expected 1 speech snapshot event, got %d", len(speechStream.events))
	}
	var spFrame wire.RunnerLocalSpeech
	if err := json.Unmarshal(speechStream.events[0].Payload, &spFrame); err != nil {
		t.Fatal(err)
	}
	if len(spFrame.LocalSpeech.Models) != 3 {
		t.Fatalf("expected 1 upstream + 2 lx-* ASR models, got %d", len(spFrame.LocalSpeech.Models))
	}

	d.PublishLocalTts(wire.LocalTtsSnapshot{
		Available:  true,
		ObservedAt: "2026-12-21T00:00:00Z",
		Models: []wire.LocalTtsModel{
			{ID: "moss-tts-nano-100m", Name: "MOSS", Engine: "onnxruntime", State: "idle", Languages: []string{"zh", "en"}},
		},
	})
	if len(ttsStream.events) != 1 {
		t.Fatalf("expected 1 tts snapshot event, got %d", len(ttsStream.events))
	}
	var ttsFrame wire.RunnerLocalTts
	if err := json.Unmarshal(ttsStream.events[0].Payload, &ttsFrame); err != nil {
		t.Fatal(err)
	}
	if len(ttsFrame.LocalTts.Models) != 3 {
		t.Fatalf("expected 1 upstream + 2 lx-* TTS models, got %d", len(ttsFrame.LocalTts.Models))
	}

	// 2. lx-* action routes to audioProvider without calling upstream localSpeech/localTts.
	lxSpeechCfg, _ := json.Marshal(wire.CapabilityLocalSpeechActionExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalSpeechAction,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_lx_sp_cfg",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Action:          localmodels.SpeechActionConfigure,
		ModelID:         multimodal.ModelIDFunASRNano,
	})
	if err := d.handleLocalSpeechActionCommand(context.Background(), speechStream, protocol.Command{
		Type: protocol.CommandCapabilityLocalSpeechAction, ProtocolVersion: protocol.Version,
		CommandID: "cmd_lx_sp_cfg", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: lxSpeechCfg,
	}); err != nil {
		t.Fatalf("handleLocalSpeechActionCommand lx configure: %v", err)
	}
	if upstreamSpeech.lastAction.Model != "" {
		t.Fatalf("upstream localSpeech should not receive lx-* model action, got %+v", upstreamSpeech.lastAction)
	}
	if audioProv.ActiveSpeechModelID() != multimodal.ModelIDFunASRNano {
		t.Fatalf("expected audioProvider active speech model %q, got %q", multimodal.ModelIDFunASRNano, audioProv.ActiveSpeechModelID())
	}

	// 3. Upstream non-lx transcribe still hits upstream localSpeech untouched.
	upAsrPayload, _ := json.Marshal(wire.CapabilityLocalAsrTranscribeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalAsrTranscribe,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_up_asr",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		ModelID:         "sensevoice-small",
		AudioWavBase64:  base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVE")),
	})
	if err := d.handleLocalAsrTranscribeCommand(context.Background(), speechStream, protocol.Command{
		Type: protocol.CommandCapabilityLocalAsrTranscribe, ProtocolVersion: protocol.Version,
		CommandID: "cmd_up_asr", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: upAsrPayload,
	}); err != nil {
		t.Fatalf("handleLocalAsrTranscribeCommand upstream: %v", err)
	}
	if upstreamSpeech.lastTranscribe.ModelID != "sensevoice-small" {
		t.Fatalf("expected upstream ASR to handle sensevoice-small, got %+v", upstreamSpeech.lastTranscribe)
	}
}

func TestP1_3_DaemonSharesSingleMemoryArbiterBetweenLocalMediaAndAudioProvider(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp_shared_arb",
		StateDirectory:    stateDir,
		ControlPlane:      fakeControlPlane{},
		IdentityStore:     fakeStore{},
		OperationResolver: fakeOperationResolver{},
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	defer func() {
		if d.audioProvider != nil {
			_ = d.audioProvider.Close(context.Background())
		}
		if d.localMedia != nil {
			_ = d.localMedia.Close(context.Background())
		}
	}()
	if d.localMedia == nil || d.localMedia.arbiter == nil {
		t.Fatal("expected daemon to initialize localMedia with an arbiter")
	}
	if d.audioProvider == nil {
		t.Fatal("expected daemon to initialize audioProvider")
	}
	if d.audioProvider.Arbiter() != d.localMedia.arbiter {
		t.Fatalf("expected daemon to share one MemoryArbiter instance between localMedia (%p) and audioProvider (%p)", d.localMedia.arbiter, d.audioProvider.Arbiter())
	}
	// Verify that acquiring a video ExclusiveLease on localMedia's arbiter is
	// visible on the exact same arbiter instance held by audioProvider.
	lease, err := d.localMedia.arbiter.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            "wan2.1-t2v-1.3b",
		EstimatedPeakBytes: 10 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive on localMedia.arbiter: %v", err)
	}
	defer lease.Release()

	// Verify localMedia's ArbiterStatus reflects the active exclusive lease.
	st, ok := d.localMedia.ArbiterStatus()
	if !ok || !st.ExclusiveActive {
		t.Fatalf("expected ExclusiveActive=true on shared arbiter, got ok=%v status=%+v", ok, st)
	}
}

func TestP1_4_UpstreamConfigureRefusalPreservesLxSelectionAndSnapshotNeverDualActive(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()
	seedTestAudioEngineAndModel(t, baseDir, toolsDir, multimodal.ModelIDKokoroV11)
	audioProv, err := multimodal.NewAudioProvider(multimodal.AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = audioProv.Close(context.Background()) }()

	ttsStream := &captureEventStream{}
	upstreamTts := &fakeLocalTtsLibrary{
		actAnswered: true,
		actRefusal:  &wire.LocalTtsActionRefusal{Code: "INVALID_STATE", Detail: "upstream moss not installed"},
	}

	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp_1",
		owners:          []ComputerOwner{{TenantID: "ten_1", OwnerActorID: "act_1"}},
		localTts:        upstreamTts,
		audioProvider:   audioProv,
		localTtsStream:  ttsStream,
	}

	// 1. Select lx-kokoro-v1.1-multi first.
	lxCfg, _ := json.Marshal(wire.CapabilityLocalTtsActionExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsAction,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_lx_tts_select",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Action:          localmodels.TtsActionConfigure,
		ModelID:         multimodal.ModelIDKokoroV11,
		Voice:           "lx_kokoro_zf_001",
	})
	if err := d.handleLocalTtsActionCommand(context.Background(), ttsStream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsAction, ProtocolVersion: protocol.Version,
		CommandID: "cmd_lx_tts_select", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: lxCfg,
	}); err != nil {
		t.Fatalf("select lx-kokoro: %v", err)
	}
	if audioProv.ActiveTtsModelID() != multimodal.ModelIDKokoroV11 {
		t.Fatalf("expected lx-kokoro selected, got %q", audioProv.ActiveTtsModelID())
	}

	// 2. Attempt switching back to upstream moss while upstream refuses INVALID_STATE -> MUST preserve lx-kokoro!
	upCfg, _ := json.Marshal(wire.CapabilityLocalTtsActionExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsAction,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_up_tts_refused",
		RunnerID:        "comp_1",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Action:          localmodels.TtsActionConfigure,
		ModelID:         "moss-tts-nano-100m",
	})
	if err := d.handleLocalTtsActionCommand(context.Background(), ttsStream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsAction, ProtocolVersion: protocol.Version,
		CommandID: "cmd_up_tts_refused", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: upCfg,
	}); err != nil {
		t.Fatalf("upstream refused configure: %v", err)
	}
	if audioProv.ActiveTtsModelID() != multimodal.ModelIDKokoroV11 {
		t.Fatalf("expected lx-kokoro preserved after upstream refusal, got %q", audioProv.ActiveTtsModelID())
	}

	// 3. Merging a snapshot where upstream base ALSO reports moss Active=true MUST emit at most 1 active row (lx-kokoro).
	d.PublishLocalTts(wire.LocalTtsSnapshot{
		Available:  true,
		ObservedAt: "2026-12-21T00:00:00Z",
		Config:     &wire.LocalTtsConfig{ModelID: "moss-tts-nano-100m"},
		Models: []wire.LocalTtsModel{
			{ID: "moss-tts-nano-100m", Name: "MOSS", Engine: "onnxruntime", State: "idle", Active: true, Languages: []string{"zh", "en"}},
		},
	})
	var snapFrame wire.RunnerLocalTts
	if err := json.Unmarshal(ttsStream.events[len(ttsStream.events)-1].Payload, &snapFrame); err != nil {
		t.Fatal(err)
	}
	activeIDs := []string{}
	for _, m := range snapFrame.LocalTts.Models {
		if m.Active {
			activeIDs = append(activeIDs, m.ID)
		}
	}
	if len(activeIDs) != 1 || activeIDs[0] != multimodal.ModelIDKokoroV11 {
		t.Fatalf("expected single authoritative active model [%s], got %v", multimodal.ModelIDKokoroV11, activeIDs)
	}

	// 4. When upstream configure succeeds, lx-kokoro selection clears and ONLY moss is active.
	upstreamTts.actRefusal = nil
	if err := d.handleLocalTtsActionCommand(context.Background(), ttsStream, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsAction, ProtocolVersion: protocol.Version,
		CommandID: "cmd_up_tts_ok", RunnerID: "comp_1", ConnectionEpoch: 1, Payload: upCfg,
	}); err != nil {
		t.Fatalf("upstream ok configure: %v", err)
	}
	if audioProv.ActiveTtsModelID() != "" {
		t.Fatalf("expected lx-kokoro cleared after upstream configure succeeded, got %q", audioProv.ActiveTtsModelID())
	}
	d.PublishLocalTts(wire.LocalTtsSnapshot{
		Available:  true,
		ObservedAt: "2026-12-21T00:00:00Z",
		Config:     &wire.LocalTtsConfig{ModelID: "moss-tts-nano-100m"},
		Models: []wire.LocalTtsModel{
			{ID: "moss-tts-nano-100m", Name: "MOSS", Engine: "onnxruntime", State: "idle", Active: true, Languages: []string{"zh", "en"}},
		},
	})
	if err := json.Unmarshal(ttsStream.events[len(ttsStream.events)-1].Payload, &snapFrame); err != nil {
		t.Fatal(err)
	}
	activeIDs = nil
	for _, m := range snapFrame.LocalTts.Models {
		if m.Active {
			activeIDs = append(activeIDs, m.ID)
		}
	}
	if len(activeIDs) != 1 || activeIDs[0] != "moss-tts-nano-100m" {
		t.Fatalf("expected single active upstream model [moss-tts-nano-100m], got %v", activeIDs)
	}
}
