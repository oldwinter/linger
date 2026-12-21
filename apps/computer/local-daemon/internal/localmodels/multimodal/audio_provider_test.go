package multimodal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

type stubArbiterLLM struct {
	mu       sync.Mutex
	loaded   []LoadedModelInfo
	unloaded []string
}

func (s *stubArbiterLLM) LoadedModels(_ context.Context) ([]LoadedModelInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]LoadedModelInfo(nil), s.loaded...), nil
}

func (s *stubArbiterLLM) UnloadModel(_ context.Context, modelID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.unloaded = append(s.unloaded, modelID)
	next := s.loaded[:0]
	for _, m := range s.loaded {
		if m.ID != modelID {
			next = append(next, m)
		}
	}
	s.loaded = next
	return nil
}

func TestAudioProviderSnapshotMergeAndPlatformNotes(t *testing.T) {
	stateDir := t.TempDir()
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		HostGOOS:       "windows",
		HostGOARCH:     "amd64",
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	baseSpeech := wire.LocalSpeechSnapshot{
		Available: false,
		Reason:    &wire.LocalSpeechUnavailableReason{Code: "TOOL_NOT_INSTALLED"},
		Models:    []wire.LocalSpeechModel{},
	}
	mergedSpeech := prov.MergeSpeechSnapshot(context.Background(), baseSpeech)
	if !mergedSpeech.Available || mergedSpeech.Reason != nil {
		t.Fatalf("expected merged speech snapshot available, got %+v", mergedSpeech)
	}
	if len(mergedSpeech.Models) != 2 {
		t.Fatalf("expected 2 merged ASR models, got %d", len(mergedSpeech.Models))
	}
	var foundFunASR, foundQwenASR bool
	for _, m := range mergedSpeech.Models {
		if m.ID == ModelIDFunASRNano {
			foundFunASR = true
			if m.Engine != EngineSherpaONNX || m.QualityRating != "fast-cjk" {
				t.Fatalf("unexpected FunASR model metadata: %+v", m)
			}
		}
		if m.ID == ModelIDQwen3ASR8Bit {
			foundQwenASR = true
			if !strings.Contains(m.CommercialNotice, "Apple Silicon") {
				t.Fatalf("expected Apple Silicon platform hint on Windows, got %q", m.CommercialNotice)
			}
		}
	}
	if !foundFunASR || !foundQwenASR {
		t.Fatalf("missing expected lx-* ASR models: funasr=%v qwen=%v", foundFunASR, foundQwenASR)
	}

	// Downloading MLX ASR on Windows must return PLATFORM_UNSUPPORTED with guidance.
	refusal, answered := prov.ActSpeech(context.Background(), localmodels.SpeechAction{
		Name:  localmodels.SpeechActionDownload,
		Model: ModelIDQwen3ASR8Bit,
	}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "PLATFORM_UNSUPPORTED" {
		t.Fatalf("expected PLATFORM_UNSUPPORTED refusal on Windows, got answered=%v refusal=%+v", answered, refusal)
	}

	// Merging TTS snapshot exposes Kokoro v1.1 (8 lx_kokoro_* voices) and Qwen3-TTS (9 preset voices).
	mergedTts := prov.MergeTtsSnapshot(context.Background(), wire.LocalTtsSnapshot{Available: false})
	if !mergedTts.Available || len(mergedTts.Models) != 2 {
		t.Fatalf("expected 2 merged TTS models, got available=%v len=%d", mergedTts.Available, len(mergedTts.Models))
	}
	for _, m := range mergedTts.Models {
		if m.ID == ModelIDKokoroV11 {
			if len(m.Voices) < 8 || !strings.HasPrefix(m.DefaultVoice, "lx_kokoro_") {
				t.Fatalf("unexpected Kokoro v1.1 voices: default=%q count=%d", m.DefaultVoice, len(m.Voices))
			}
		}
		if m.ID == ModelIDQwen3TTSCustomVoice {
			if len(m.Voices) != 9 || m.DefaultVoice != "vivian" {
				t.Fatalf("unexpected Qwen3-TTS voices: default=%q count=%d", m.DefaultVoice, len(m.Voices))
			}
		}
	}
}

func TestAudioProviderAirgapBlocksDownloadAndInferenceUsesLoopbackAuthAndArbiter(t *testing.T) {
	stateDir := t.TempDir()
	const expectedToken = "secret-audio-worker-token-1234567890"
	var gotAuth atomic.Value
	var workerStarts atomic.Int32
	var workerStops atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth.Store(r.Header.Get("Authorization"))
		if r.Header.Get("Authorization") != "Bearer "+expectedToken {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"UNAUTHORIZED","error":"unauthorized"}`))
			return
		}
		switch r.URL.Path {
		case "/v1/asr/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text":             "Hello LingerX",
				"language":         "zh",
				"duration_ms":      1200,
				"latency_ms":       85,
				"provider":         "metal",
				"effective_device": "metal",
				"model":            r.URL.Query().Get("model"),
			})
		case "/v1/tts/synthesize":
			var req struct {
				Model  string `json:"model"`
				Voice  string `json:"voice"`
				Stream bool   `json:"stream"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			w.Header().Set("X-Audio-Sample-Rate", "24000")
			w.Header().Set("X-Audio-Duration-Ms", "500")
			w.Header().Set("X-Audio-Voice", req.Voice)
			w.Header().Set("X-Effective-Device", "metal")
			if req.Stream {
				w.Header().Set("Content-Type", "audio/pcm")
				// Write an odd-length chunk followed by another odd chunk to test even-byte PCM alignment.
				_, _ = w.Write([]byte{1, 2, 3})
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				_, _ = w.Write([]byte{4, 5, 6})
				return
			}
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// Seed a loaded 14 GiB LLM on a 15.5 GiB safe budget so mlx-audio 3.4 GiB
	// must trigger MemoryArbiter SoftYield before invoking Qwen3-ASR 1.7B.
	llm := &stubArbiterLLM{
		loaded: []LoadedModelInfo{{ID: "qwen3-14b-q4", Engine: "omlx", MemoryBytes: 14 << 30, State: "loaded"}},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		SafeBudgetBytes: Default24GBSafeBudgetBytes,
		PinnedBytes:     1 << 30,
		LLM:             llm,
	})
	defer arbiter.Close()

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		Arbiter:        arbiter,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			workerStarts.Add(1)
			return &managedAudioWorker{
				engine:          engine,
				baseURL:         srv.URL,
				bearerToken:     expectedToken,
				useGPU:          useGPU,
				effectiveDevice: "metal",
				stopFn:          func() { workerStops.Add(1) },
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	// 1. Air-Gapped Mode blocks downloads cleanly.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "audio-provider-test", false); err != nil {
		t.Fatalf("airgap.SetEnabled: %v", err)
	}
	defer func() { _, _ = airgap.SetEnabled(prevAirgap, "audio-provider-restore", false) }()
	refusal, answered := prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionDownload,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	_, _ = airgap.SetEnabled(prevAirgap, "audio-provider-restore", false)
	if !answered || refusal == nil || refusal.Code != "NETWORK_UNAVAILABLE" {
		t.Fatalf("expected NETWORK_UNAVAILABLE under airgap, got answered=%v refusal=%+v", answered, refusal)
	}

	// 2. Transcribe with Qwen3-ASR 1.7B triggers Bearer auth + MemoryArbiter SoftYield.
	asrRes, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		Language:       "zh",
		AudioWavBase64: base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt ")),
	})
	if err != nil {
		t.Fatalf("Transcribe failed: %v", err)
	}
	if asrRes.Text != "Hello LingerX" || asrRes.EffectiveDevice != "metal" {
		t.Fatalf("unexpected ASR result: %+v", asrRes)
	}
	if gotAuth.Load() != "Bearer "+expectedToken {
		t.Fatalf("expected Bearer auth header, got %v", gotAuth.Load())
	}
	llm.mu.Lock()
	unloadedCount := len(llm.unloaded)
	llm.mu.Unlock()
	if unloadedCount != 1 {
		t.Fatalf("expected MemoryArbiter to soft-yield 1 loaded LLM for mlx-audio, got %d", unloadedCount)
	}

	// 3. Batch WAV synthesis + streaming PCM synthesis on Kokoro v1.1.
	ttsRes, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Voice:   "lx_kokoro_zf_001",
		Input:   "Hello LingerX",
	})
	if err != nil {
		t.Fatalf("Synthesize failed: %v", err)
	}
	if ttsRes.SampleRate != 24000 || ttsRes.Voice != "lx_kokoro_zf_001" || ttsRes.AudioWavBase64 == "" {
		t.Fatalf("unexpected TTS batch result: %+v", ttsRes)
	}

	var streamedBytes []byte
	streamRes, err := prov.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Voice:   "lx_kokoro_af_maple",
		Input:   "Stream hello",
	}, func(_ localmodels.TtsStreamMeta, pcm []byte) error {
		if len(pcm)%2 != 0 {
			t.Fatalf("expected even-byte PCM16 chunk, got len=%d", len(pcm))
		}
		streamedBytes = append(streamedBytes, pcm...)
		return nil
	})
	if err != nil {
		t.Fatalf("SynthesizeStream failed: %v", err)
	}
	if streamRes.TotalBytes != 6 || len(streamedBytes) != 6 {
		t.Fatalf("unexpected streamed bytes: total=%d buf=%v", streamRes.TotalBytes, streamedBytes)
	}

	// 4. ReloadHardwareAccel restarts Sherpa-ONNX worker while keeping MLX Audio running.
	stopsBefore := workerStops.Load()
	prov.ReloadHardwareAccel(false)
	if workerStops.Load() != stopsBefore+1 {
		t.Fatalf("expected ReloadHardwareAccel to stop Sherpa-ONNX worker once, stops=%d->%d", stopsBefore, workerStops.Load())
	}

	// 5. Configure persists lx-* selection across reload.
	_, _ = prov.ActSpeech(context.Background(), localmodels.SpeechAction{
		Name:  localmodels.SpeechActionConfigure,
		Model: ModelIDFunASRNano,
	}, time.Now().Add(5*time.Second))
	_, _ = prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionConfigure,
		Model: ModelIDKokoroV11,
		Voice: "lx_kokoro_zm_009",
	}, time.Now().Add(5*time.Second))

	prov2, err := NewAudioProvider(AudioProviderConfig{StateDirectory: stateDir})
	if err != nil {
		t.Fatalf("NewAudioProvider reload: %v", err)
	}
	defer func() { _ = prov2.Close(context.Background()) }()
	if prov2.ActiveSpeechModelID() != ModelIDFunASRNano || prov2.ActiveTtsModelID() != ModelIDKokoroV11 {
		t.Fatalf("expected persisted config reload, got speech=%q tts=%q", prov2.ActiveSpeechModelID(), prov2.ActiveTtsModelID())
	}
}

func TestAudioProviderValidateManagerAllowlist(t *testing.T) {
	for _, eng := range []string{EngineSherpaONNX, EngineMLXAudio} {
		if _, err := ValidateActionRequest(ManagerActionRequest{TargetType: "engine", TargetID: eng, Action: "install"}); err != nil {
			t.Fatalf("expected engine %s allowed: %v", eng, err)
		}
	}
	for _, mdl := range []string{ModelIDKokoroV11, ModelIDFunASRNano, ModelIDQwen3ASR8Bit, ModelIDQwen3TTSCustomVoice} {
		if _, err := ValidateActionRequest(ManagerActionRequest{TargetType: "model", TargetID: mdl, Action: "download"}); err != nil {
			t.Fatalf("expected model %s allowed: %v", mdl, err)
		}
	}
}
