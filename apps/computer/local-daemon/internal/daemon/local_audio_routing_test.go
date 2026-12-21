package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestDaemonAudioProviderMergesSnapshotsAndRoutesLxModels(t *testing.T) {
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
	audioProv, err := multimodal.NewAudioProvider(multimodal.AudioProviderConfig{
		StateDirectory: stateDir,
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
