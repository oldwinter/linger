package multimodal

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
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
	t.Parallel()
	stateDir := t.TempDir()
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		PythonPath:     resolveArbiterTestPython3(t),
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
	var gotASRLang atomic.Value
	var gotASRQuery atomic.Value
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
			gotASRLang.Store(r.URL.Query().Get("language"))
			gotASRQuery.Store(r.URL.RawQuery)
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
			_, _ = w.Write(makeValidTestPCM16WAV())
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

	baseDir := t.TempDir()
	toolsDir := t.TempDir()
	seedInstalledAudioModelForTest(t, baseDir, toolsDir, ModelIDFunASRNano)
	seedInstalledAudioModelForTest(t, baseDir, toolsDir, ModelIDKokoroV11)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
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
		AudioWavBase64: base64.StdEncoding.EncodeToString(makeValidTestPCM16WAV()),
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
	// 2b. Single/multi SpokenLanguages and CustomVocabulary (graceful no-op on AudioProvider).
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:          ModelIDQwen3ASR8Bit,
		SpokenLanguages:  []string{"ja"},
		CustomVocabulary: []string{"SECRET_VOCAB_NOOP"},
		AudioWavBase64:   base64.StdEncoding.EncodeToString(makeValidTestPCM16WAV()),
	}); err != nil {
		t.Fatalf("Transcribe single spoken language + vocab no-op failed: %v", err)
	}
	if gotASRLang.Load() != "ja" {
		t.Fatalf("expected language=ja for single spoken language, got %v", gotASRLang.Load())
	}
	if gotQuery, _ := gotASRQuery.Load().(string); strings.Contains(gotQuery, "SECRET_VOCAB_NOOP") {
		t.Fatalf("AudioProvider must not leak unsupported custom_vocabulary into query: %q", gotQuery)
	}
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:          ModelIDQwen3ASR8Bit,
		SpokenLanguages:  []string{"zh", "en"},
		CustomVocabulary: []string{"oMLX", "LingerX"},
		AudioWavBase64:   base64.StdEncoding.EncodeToString(makeValidTestPCM16WAV()),
	}); err != nil {
		t.Fatalf("Transcribe multi spoken languages + vocab no-op failed: %v", err)
	}
	if gotASRLang.Load() != "auto" {
		t.Fatalf("expected language=auto for multi spoken languages on AudioProvider, got %v", gotASRLang.Load())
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

	prov2, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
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

func makeExecutableTestFile(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func seedInstalledAudioModelForTest(t *testing.T, baseDir, toolsDir, modelID string) {
	t.Helper()
	entry, ok := lookupAudioCatalog(modelID)
	if !ok {
		t.Fatalf("unknown test model %s", modelID)
	}
	binSub := "bin"
	pyName := "python"
	if runtime.GOOS == "windows" {
		binSub = "Scripts"
		pyName = "python.exe"
	}
	makeExecutableTestFile(t, filepath.Join(toolsDir, "multimodal", entry.Engine, "venv", binSub, pyName))
	for _, exe := range audioEngineExecutables(entry.Engine) {
		name := exe
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
		makeExecutableTestFile(t, filepath.Join(toolsDir, "multimodal", entry.Engine, "venv", binSub, name))
	}
	modelDir := filepath.Join(baseDir, "multimodal", entry.Engine, entry.DirName)
	for _, rel := range requiredAudioModelFiles(modelID) {
		full := filepath.Join(modelDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("stub-weight-data"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if entry.Engine == EngineMLXAudio {
		if err := os.WriteFile(filepath.Join(modelDir, "model.safetensors"), []byte("root-mlx-weights"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestP1_1_PreflightBlocksEmptyWeightsAndMissingEngineWithoutEvictingLLMOrSpawningOrphans(t *testing.T) {
	// Subtest A: Flight mode + bare Python (no engine exe) and empty model dir
	// must refuse Load and Synthesize BEFORE spawning any worker or persisting selection.
	stateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()

	_, _ = airgap.SetEnabled(true, "p1-1-test", false)
	defer func() { _, _ = airgap.SetEnabled(false, "p1-1-test", false) }()

	// Only bare python exists in venv — sherpa-onnx package is NOT installed.
	binSub := "bin"
	pyName := "python"
	cliName := "sherpa-onnx-cli"
	if runtime.GOOS == "windows" {
		binSub = "Scripts"
		pyName = "python.exe"
		cliName = "sherpa-onnx-cli.exe"
	}
	makeExecutableTestFile(t, filepath.Join(toolsDir, "multimodal", EngineSherpaONNX, "venv", binSub, pyName))
	if err := os.MkdirAll(filepath.Join(baseDir, "multimodal", EngineSherpaONNX, "kokoro-multi-lang-v1_1"), 0o700); err != nil {
		t.Fatal(err)
	}

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	refusal, answered := prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionLoad,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "TOOL_NOT_INSTALLED" {
		t.Fatalf("expected TOOL_NOT_INSTALLED for bare python venv, got answered=%v refusal=%+v", answered, refusal)
	}
	if prov.ActiveTtsModelID() != "" {
		t.Fatalf("expected ActiveTtsModelID to remain empty after failed load, got %q", prov.ActiveTtsModelID())
	}

	// Now add sherpa-onnx-cli so engine is present, but model directory stays empty.
	makeExecutableTestFile(t, filepath.Join(toolsDir, "multimodal", EngineSherpaONNX, "venv", binSub, cliName))
	refusal, answered = prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionLoad,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "MODEL_FILES_MISSING" {
		t.Fatalf("expected MODEL_FILES_MISSING for empty model dir, got answered=%v refusal=%+v", answered, refusal)
	}
	if prov.ActiveTtsModelID() != "" {
		t.Fatalf("expected ActiveTtsModelID empty when weights missing, got %q", prov.ActiveTtsModelID())
	}
	if _, synthErr := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "hello",
	}); synthErr == nil {
		t.Fatal("expected cold Synthesize to fail on empty model dir")
	} else {
		var ttsErr *localmodels.TtsSynthesizeError
		if !errors.As(synthErr, &ttsErr) || ttsErr.Code != "MODEL_FILES_MISSING" {
			t.Fatalf("expected MODEL_FILES_MISSING, got %v", synthErr)
		}
	}
	prov.mu.Lock()
	workerCount := len(prov.workers)
	prov.mu.Unlock()
	if workerCount != 0 {
		t.Fatalf("expected 0 workers spawned on preflight failure, got %d", workerCount)
	}

	// Subtest B: Missing MLX Audio engine under 24 GiB arbiter with 14 GiB loaded LLM
	// must NOT evict the LLM before reporting ENGINE_NOT_INSTALLED.
	llm := &stubArbiterLLM{
		loaded: []LoadedModelInfo{{ID: "qwen3-14b-4bit", Engine: "omlx", MemoryBytes: 14 << 30, State: "loaded"}},
	}
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llm,
	})
	defer arb.Close()

	provMLX, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		Arbiter:        arb,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatalf("NewAudioProvider MLX: %v", err)
	}
	defer func() { _ = provMLX.Close(context.Background()) }()

	_, asrErr := provMLX.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: base64.StdEncoding.EncodeToString(makeValidTestPCM16WAV()),
	})
	var spErr *localmodels.SpeechTranscribeError
	if !errors.As(asrErr, &spErr) || spErr.Code != "ENGINE_NOT_INSTALLED" {
		t.Fatalf("expected ENGINE_NOT_INSTALLED without MLX engine, got %v", asrErr)
	}
	llm.mu.Lock()
	evicted := len(llm.unloaded)
	llm.mu.Unlock()
	if evicted != 0 {
		t.Fatalf("expected 0 LLM evictions when MLX engine is missing, got %d (%v)", evicted, llm.unloaded)
	}

	// Subtest C: Load RPC failure cleans up freshly spawned worker and does not persist selection.
	var stops atomic.Int32
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"code":"MODEL_FILES_MISSING","error":"weights missing"}`))
	}))
	defer failSrv.Close()

	provCold, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     failSrv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     failSrv.URL,
				bearerToken: "tok-1234567890123456",
				useGPU:      useGPU,
				stopFn:      func() { stops.Add(1) },
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = provCold.Close(context.Background()) }()

	ref, ans := provCold.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionLoad,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if !ans || ref == nil || ref.Code != "MODEL_FILES_MISSING" {
		t.Fatalf("expected MODEL_FILES_MISSING from failed /v1/load, got ans=%v ref=%+v", ans, ref)
	}
	if provCold.ActiveTtsModelID() != "" {
		t.Fatalf("expected ActiveTtsModelID empty after failed load RPC, got %q", provCold.ActiveTtsModelID())
	}
	if stops.Load() != 1 {
		t.Fatalf("expected freshly spawned worker stopped after cold load failure, stops=%d", stops.Load())
	}
}

func TestP1_2_EngineInstallFailureAfterModelDownloadEmitsTerminalFailedStateAndAllowsRetry(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell shim test uses POSIX sh")
	}
	stateDir := t.TempDir()
	shimDir := t.TempDir()
	counterFile := filepath.Join(shimDir, "attempt.txt")
	shimPy := filepath.Join(shimDir, "fake-python.sh")
	// Fake CLI: on attempt 1, model finishes installed while engine fails with INSTALL_FAILED;
	// on attempt 2 (retry), both engine and model finish installed.
	script := `#!/bin/sh
# Arguments: -P -m localmodels_multimodal <cmd> ...
CMD=""
SUB=""
TARGET=""
for arg in "$@"; do
  if [ "$arg" = "status" ] || [ "$arg" = "engine" ] || [ "$arg" = "model" ]; then
    CMD="$arg"
    shift
    break
  fi
  shift
done
if [ "$CMD" = "engine" ] || [ "$CMD" = "model" ]; then
  SUB="$1"
  TARGET="$2"
fi
ATTEMPT=$(cat "` + counterFile + `" 2>/dev/null || echo 0)
if [ "$CMD" = "model" ] && [ "$SUB" = "download" ]; then
  ATTEMPT=$((ATTEMPT + 1))
  echo "$ATTEMPT" > "` + counterFile + `"
  echo '{"schema":"linger.localmodels.multimodal.event.v1","event":"done","status":"completed"}'
  exit 0
fi
if [ "$CMD" = "engine" ] && [ "$SUB" = "install" ]; then
  echo '{"schema":"linger.localmodels.multimodal.event.v1","event":"done","status":"failed"}'
  exit 0
fi
if [ "$CMD" = "model" ] && [ "$SUB" = "cancel" ]; then
  echo '{"schema":"linger.localmodels.multimodal.action.v1","ok":false,"code":"INVALID_STATE","message":"no running job"}'
  exit 1
fi
if [ "$CMD" = "status" ]; then
  if [ "$ATTEMPT" = "1" ]; then
    echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"failed","installed":false,"can_install":true,"error":{"code":"DOWNLOAD_FAILED","message":"pip wheel mirror unreachable"}}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"installed","installed":true,"can_download":true,"can_remove":true}]}'
  elif [ "$ATTEMPT" = "2" ]; then
    echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"installed","installed":true,"can_install":false}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"installed","installed":true,"can_download":true,"can_remove":true}]}'
  else
    echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"absent","installed":false,"can_install":true}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"absent","installed":false,"can_download":true,"can_remove":false}]}'
  fi
  exit 0
fi
echo '{"schema":"linger.localmodels.multimodal.action.v1","ok":true}'
`
	if err := os.WriteFile(shimPy, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		PythonPath:               shimPy,
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	var mu sync.Mutex
	var states []string
	var lastErrCode string
	doneCh := make(chan struct{}, 4)

	var prov *AudioProvider
	prov, err = NewAudioProvider(AudioProviderConfig{
		Manager:        mgr,
		StateDirectory: stateDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		OnTtsChanged: func() {
			snap := prov.MergeTtsSnapshot(context.Background(), wire.LocalTtsSnapshot{})
			for _, m := range snap.Models {
				if m.ID == ModelIDKokoroV11 {
					mu.Lock()
					states = append(states, m.State)
					if m.Error != nil {
						lastErrCode = m.Error.Code
					} else {
						lastErrCode = ""
					}
					mu.Unlock()
					if m.State == "failed" || m.State == "idle" {
						select {
						case doneCh <- struct{}{}:
						default:
						}
					}
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	// Attempt 1: model downloads, engine fails -> MUST notify terminal "failed" with error!
	ref, ans := prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionDownload,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if !ans || ref != nil {
		t.Fatalf("expected download accepted, got ans=%v ref=%+v", ans, ref)
	}

	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		mu.Lock()
		t.Fatalf("timed out waiting for terminal failed state; observed states=%v", states)
		mu.Unlock()
	}

	mu.Lock()
	gotStates := append([]string(nil), states...)
	gotErr := lastErrCode
	mu.Unlock()
	if len(gotStates) == 0 || gotStates[len(gotStates)-1] != "failed" || gotErr != "DOWNLOAD_FAILED" {
		t.Fatalf("expected final terminal failed state with DOWNLOAD_FAILED, got states=%v err=%q", gotStates, gotErr)
	}

	// Cancel when nothing is running must propagate refusal instead of silently succeeding.
	cancelRef, cancelAns := prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionCancel,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if !cancelAns || cancelRef == nil || cancelRef.Code != "INVALID_STATE" {
		t.Fatalf("expected cancel refusal INVALID_STATE, got ans=%v ref=%+v", cancelAns, cancelRef)
	}

	// Attempt 2 (retry): succeeds and transitions cleanly to "idle" with cleared error!
	ref2, ans2 := prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionDownload,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if !ans2 || ref2 != nil {
		t.Fatalf("expected retry download accepted, got ans=%v ref=%+v", ans2, ref2)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		latest := states[len(states)-1]
		latestErr := lastErrCode
		mu.Unlock()
		if latest == "idle" && latestErr == "" {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	mu.Lock()
	t.Fatalf("expected retry to settle at idle with no error, got states=%v err=%q", states, lastErrCode)
	mu.Unlock()
}

func TestP1_3_SharedArbiterBlocksMLXAudioDuringVideoExclusiveLeaseAndEvictsResidentMLX(t *testing.T) {
	t.Parallel()
	var unloadCalls atomic.Int32
	var workerStops atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/load":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "model": ModelIDQwen3ASR8Bit, "effective_device": "metal"})
		case "/v1/unload":
			unloadCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/v1/asr/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text": "ok", "language": "en", "duration_ms": 500, "provider": "metal", "effective_device": "metal", "model": ModelIDQwen3ASR8Bit,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	sharedArbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
	})
	defer sharedArbiter.Close()

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		Arbiter:        sharedArbiter,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     srv.URL,
				bearerToken: "tok-1234567890123456",
				useGPU:      useGPU,
				stopFn:      func() { workerStops.Add(1) },
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	// 1. Load Qwen3-ASR so MLX audio is resident in unified memory.
	ref, ans := prov.ActSpeech(context.Background(), localmodels.SpeechAction{
		Name:  localmodels.SpeechActionLoad,
		Model: ModelIDQwen3ASR8Bit,
	}, time.Now().Add(5*time.Second))
	if !ans || ref != nil {
		t.Fatalf("expected MLX ASR load ok, got ans=%v ref=%+v", ans, ref)
	}
	if _, memBytes := prov.residentMLXMemoryBytes(); memBytes == 0 {
		t.Fatal("expected non-zero resident MLX audio memory bytes after load")
	}

	// 2. Acquiring a 10 GiB video ExclusiveLease on the shared arbiter MUST evict resident MLX audio.
	videoLease, err := sharedArbiter.AcquireExclusive(context.Background(), LeaseRequest{
		Modality:           ModalityVideo,
		ModelID:            "wan2.1-t2v-1.3b",
		EstimatedPeakBytes: 10 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive video: %v", err)
	}
	if unloadCalls.Load() < 1 || workerStops.Load() < 1 {
		t.Fatalf("expected resident MLX audio evicted before video exclusive lease: unloads=%d stops=%d", unloadCalls.Load(), workerStops.Load())
	}
	foundEvicted := false
	for _, id := range videoLease.YieldedModels {
		if id == ModelIDQwen3ASR8Bit {
			foundEvicted = true
		}
	}
	if !foundEvicted {
		t.Fatalf("expected %s in videoLease.YieldedModels, got %v", ModelIDQwen3ASR8Bit, videoLease.YieldedModels)
	}

	// 3. While video ExclusiveLease is held, MLX audio Transcribe must be blocked by the shared arbiter.
	shortCtx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	_, blockedErr := prov.Transcribe(shortCtx, localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: base64.StdEncoding.EncodeToString(makeValidTestPCM16WAV()),
	})
	cancel()
	if blockedErr == nil {
		t.Fatal("expected MLX audio request to block/fail while 10 GiB video exclusive lease is active")
	}

	// 4. Releasing the video lease allows MLX audio to proceed normally.
	videoLease.Release()
	res, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: base64.StdEncoding.EncodeToString(makeValidTestPCM16WAV()),
	})
	if err != nil || res.Text != "ok" {
		t.Fatalf("expected MLX audio to succeed after video lease release, got res=%+v err=%v", res, err)
	}
}

func TestP1_5_UnloadSpeechNeverInterruptsActiveTtsStreamAndRemoveValidatesFirst(t *testing.T) {
	t.Parallel()
	firstChunkSent := make(chan struct{})
	releaseSecondChunk := make(chan struct{})
	var workerStops atomic.Int32
	var unloadedModels []string
	var unloadMu sync.Mutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/tts/synthesize":
			w.Header().Set("Content-Type", "audio/pcm")
			w.Header().Set("X-Audio-Sample-Rate", "24000")
			w.Header().Set("X-Audio-Voice", "lx_kokoro_zf_001")
			w.Header().Set("X-Effective-Device", "cpu")
			flusher, _ := w.(http.Flusher)
			_, _ = w.Write([]byte{0x01, 0x00, 0x02, 0x00})
			if flusher != nil {
				flusher.Flush()
			}
			close(firstChunkSent)
			<-releaseSecondChunk
			_, _ = w.Write([]byte{0x03, 0x00, 0x04, 0x00})
			if flusher != nil {
				flusher.Flush()
			}
		case "/v1/unload":
			unloadMu.Lock()
			unloadedModels = append(unloadedModels, r.URL.Query().Get("model"))
			unloadMu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	var releaseOnce sync.Once
	releaseSecond := func() { releaseOnce.Do(func() { close(releaseSecondChunk) }) }
	defer releaseSecond()

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		PythonPath:     resolveArbiterTestPython3(t),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     srv.URL,
				bearerToken: "tok-1234567890123456",
				useGPU:      useGPU,
				stopFn:      func() { workerStops.Add(1) },
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	streamDone := make(chan error, 1)
	var gotPCM []byte
	go func() {
		res, sErr := prov.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "Stream under ASR unload",
		}, func(_ localmodels.TtsStreamMeta, pcm []byte) error {
			gotPCM = append(gotPCM, pcm...)
			return nil
		})
		if sErr == nil && res.TotalBytes != 8 {
			sErr = errors.New("short PCM stream")
		}
		streamDone <- sErr
	}()

	<-firstChunkSent

	// Concurrently unload ASR (global, specific lx-funasr, and upstream model) + attempt remove of uninstalled FunASR.
	_, _ = prov.ActSpeech(context.Background(), localmodels.SpeechAction{Name: localmodels.SpeechActionUnload}, time.Now().Add(5*time.Second))
	_, _ = prov.ActSpeech(context.Background(), localmodels.SpeechAction{Name: localmodels.SpeechActionUnload, Model: ModelIDFunASRNano}, time.Now().Add(5*time.Second))
	_, _ = prov.ActSpeech(context.Background(), localmodels.SpeechAction{Name: localmodels.SpeechActionUnload, Model: "sensevoice-small"}, time.Now().Add(5*time.Second))
	remRef, _ := prov.ActSpeech(context.Background(), localmodels.SpeechAction{Name: localmodels.SpeechActionRemove, Model: ModelIDFunASRNano}, time.Now().Add(5*time.Second))
	if remRef == nil || remRef.Code != "INVALID_STATE" {
		t.Fatalf("expected remove of absent FunASR to refuse with INVALID_STATE before touching worker, got %+v", remRef)
	}

	if workerStops.Load() != 0 {
		t.Fatalf("expected active shared Sherpa worker NOT stopped during TTS stream, stops=%d", workerStops.Load())
	}

	releaseSecond()
	if sErr := <-streamDone; sErr != nil {
		t.Fatalf("expected TTS stream to finish cleanly without unexpected EOF, got %v", sErr)
	}
	if len(gotPCM) != 8 {
		t.Fatalf("expected 8 PCM bytes, got %d", len(gotPCM))
	}
}

func TestP1_6_ColdStartRechecksHardwareAccelGenAndDiscardsStaleWorker(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	if _, err := SetHardwareAccel(stateDir, true); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Audio-Sample-Rate", "24000")
		w.Header().Set("X-Audio-Duration-Ms", "300")
		w.Header().Set("X-Audio-Voice", "lx_kokoro_zf_001")
		w.Header().Set("X-Effective-Device", "cpu")
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(makeValidTestPCM16WAV())
	}))
	defer srv.Close()

	firstStartEntered := make(chan struct{})
	releaseFirstStart := make(chan struct{})
	var staleWorkerStopped atomic.Bool
	var startGPUFlags []bool
	var startMu sync.Mutex

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			startMu.Lock()
			startGPUFlags = append(startGPUFlags, useGPU)
			attempt := len(startGPUFlags)
			startMu.Unlock()
			if attempt == 1 {
				close(firstStartEntered)
				<-releaseFirstStart
				return &managedAudioWorker{
					engine:      engine,
					baseURL:     srv.URL,
					bearerToken: "tok-stale-1234567890",
					useGPU:      true,
					stopFn:      func() { staleWorkerStopped.Store(true) },
				}, nil
			}
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     srv.URL,
				bearerToken: "tok-fresh-1234567890",
				useGPU:      useGPU,
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	synthDone := make(chan localmodels.TtsSynthesizeResult, 1)
	synthErrCh := make(chan error, 1)
	go func() {
		res, sErr := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "race test",
		})
		if sErr != nil {
			synthErrCh <- sErr
			return
		}
		synthDone <- res
	}()

	<-firstStartEntered
	// Toggle hardware acceleration off and reload while cold start #1 is paused.
	if _, err := SetHardwareAccel(stateDir, false); err != nil {
		t.Fatal(err)
	}
	prov.ReloadHardwareAccel(false)
	close(releaseFirstStart)

	select {
	case sErr := <-synthErrCh:
		t.Fatalf("Synthesize failed: %v", sErr)
	case res := <-synthDone:
		if res.RequestedDevice != "cpu" {
			t.Fatalf("expected request to complete on CPU after toggle, got requested=%q effective=%q", res.RequestedDevice, res.EffectiveDevice)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Synthesize")
	}

	if !staleWorkerStopped.Load() {
		t.Fatal("expected stale useGPU=true worker to be destroyed and never registered")
	}
	startMu.Lock()
	flags := append([]bool(nil), startGPUFlags...)
	startMu.Unlock()
	if len(flags) != 2 || !flags[0] || flags[1] {
		t.Fatalf("expected start sequence [true, false], got %v", flags)
	}
}

func TestP2_PlatformConsistencyDefaultsAndAirgapLedger(t *testing.T) {
	// 1. Windows rejects Configure for Apple-Silicon-only MLX models.
	winProv, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "windows",
		HostGOARCH:     "amd64",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = winProv.Close(context.Background()) }()

	spRef, _ := winProv.ActSpeech(context.Background(), localmodels.SpeechAction{
		Name:  localmodels.SpeechActionConfigure,
		Model: ModelIDQwen3ASR8Bit,
	}, time.Now().Add(5*time.Second))
	if spRef == nil || spRef.Code != "PLATFORM_UNSUPPORTED" {
		t.Fatalf("expected Windows Configure Qwen3-ASR refused with PLATFORM_UNSUPPORTED, got %+v", spRef)
	}
	ttsRef, _ := winProv.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionConfigure,
		Model: ModelIDQwen3TTSCustomVoice,
	}, time.Now().Add(5*time.Second))
	if ttsRef == nil || ttsRef.Code != "PLATFORM_UNSUPPORTED" {
		t.Fatalf("expected Windows Configure Qwen3-TTS refused with PLATFORM_UNSUPPORTED, got %+v", ttsRef)
	}

	// 2. Saved default voice & speed apply to both batch and stream requests omitting them,
	// and cold FunASR on Apple Silicon reports cpu/cpu_optimal_for_int8 honestly.
	var seenBatchVoice, seenStreamVoice string
	var seenBatchSpeed, seenStreamSpeed float64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Voice  string  `json:"voice"`
			Speed  float64 `json:"speed"`
			Stream bool    `json:"stream"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Stream {
			seenStreamVoice = body.Voice
			seenStreamSpeed = body.Speed
			w.Header().Set("Content-Type", "audio/pcm")
			w.Header().Set("X-Audio-Sample-Rate", "24000")
			w.Header().Set("X-Audio-Voice", body.Voice)
			_, _ = w.Write([]byte{0x01, 0x00, 0x02, 0x00})
			return
		}
		seenBatchVoice = body.Voice
		seenBatchSpeed = body.Speed
		w.Header().Set("Content-Type", "audio/wav")
		w.Header().Set("X-Audio-Sample-Rate", "24000")
		w.Header().Set("X-Audio-Voice", body.Voice)
		_, _ = w.Write(makeValidTestPCM16WAV())
	}))
	defer srv.Close()

	macProv, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		PythonPath:     resolveArbiterTestPython3(t),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{engine: engine, baseURL: srv.URL, bearerToken: "tok-1234567890123456", useGPU: useGPU}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = macProv.Close(context.Background()) }()

	_, _ = macProv.ActSpeech(context.Background(), localmodels.SpeechAction{
		Name:  localmodels.SpeechActionConfigure,
		Model: ModelIDFunASRNano,
	}, time.Now().Add(5*time.Second))
	coldSnap := macProv.MergeSpeechSnapshot(context.Background(), wire.LocalSpeechSnapshot{})
	if coldSnap.Runtime == nil || coldSnap.Runtime.EffectiveDevice != "cpu" || coldSnap.Runtime.FallbackReason != "cpu_optimal_for_int8" {
		t.Fatalf("expected cold FunASR on macOS to report cpu/cpu_optimal_for_int8, got %+v", coldSnap.Runtime)
	}

	spd := 1.3
	_, _ = macProv.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionConfigure,
		Model: ModelIDKokoroV11,
		Voice: "lx_kokoro_af_maple",
		Speed: &spd,
	}, time.Now().Add(5*time.Second))

	if _, err := macProv.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "inherit defaults",
	}); err != nil {
		t.Fatalf("Synthesize: %v", err)
	}
	if _, err := macProv.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "inherit stream defaults",
	}, func(_ localmodels.TtsStreamMeta, _ []byte) error { return nil }); err != nil {
		t.Fatalf("SynthesizeStream: %v", err)
	}
	if seenBatchVoice != "lx_kokoro_af_maple" || seenBatchSpeed != 1.3 || seenStreamVoice != "lx_kokoro_af_maple" || seenStreamSpeed != 1.3 {
		t.Fatalf("expected saved voice/speed inherited, got batch=(%q,%.2f) stream=(%q,%.2f)", seenBatchVoice, seenBatchSpeed, seenStreamVoice, seenStreamSpeed)
	}

	// 3. Air-Gapped Mode download refusal records a blocked ledger event.
	countAirgapModelBlocks := func() int {
		n := 0
		for _, ev := range networkactivity.Device.Snapshot("") {
			if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Source == networkactivity.SourceModel {
				n++
			}
		}
		return n
	}
	beforeBlocked := countAirgapModelBlocks()
	_, _ = airgap.SetEnabled(true, "p2-airgap-ledger", false)
	defer func() { _, _ = airgap.SetEnabled(false, "p2-airgap-ledger", false) }()
	agRef, _ := macProv.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionDownload,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if agRef == nil || agRef.Code != "NETWORK_UNAVAILABLE" {
		t.Fatalf("expected NETWORK_UNAVAILABLE airgap refusal, got %+v", agRef)
	}
	afterBlocked := countAirgapModelBlocks()
	if afterBlocked <= beforeBlocked {
		t.Fatalf("expected airgap.RecordBlocked to record blocked_by_airgap model event: before=%d after=%d", beforeBlocked, afterBlocked)
	}
}

func TestRound2_P1_1_PartialMLXSubdirWeightsAndEmptyConfigureRejected(t *testing.T) {
	// Subtest A: MLX engine ready + half-populated TTS dir containing only config.json
	// and speech_tokenizer/model.safetensors (missing root-level main weights) must
	// fail preflight BEFORE MemoryArbiter (0 LLM evictions, 0 workers spawned).
	stateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()

	binSub := "bin"
	pyName := "python"
	exeName := "mlx_audio.tts.generate"
	if runtime.GOOS == "windows" {
		binSub = "Scripts"
		pyName = "python.exe"
		exeName = "mlx_audio.tts.generate.exe"
	}
	makeExecutableTestFile(t, filepath.Join(toolsDir, "multimodal", EngineMLXAudio, "venv", binSub, pyName))
	makeExecutableTestFile(t, filepath.Join(toolsDir, "multimodal", EngineMLXAudio, "venv", binSub, exeName))

	ttsEntry, _ := lookupAudioCatalog(ModelIDQwen3TTSCustomVoice)
	partialDir := filepath.Join(baseDir, "multimodal", EngineMLXAudio, ttsEntry.DirName)
	if err := os.MkdirAll(filepath.Join(partialDir, "speech_tokenizer"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(partialDir, "config.json"), []byte(`{"model_type":"qwen3_tts"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(partialDir, "speech_tokenizer", "model.safetensors"), []byte("sub-tokenizer-only"), 0o600); err != nil {
		t.Fatal(err)
	}

	llm := &stubArbiterLLM{
		loaded: []LoadedModelInfo{{ID: "qwen3-14b-4bit", Engine: "omlx", MemoryBytes: 14 << 30, State: "loaded"}},
	}
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llm,
	})
	defer arb.Close()

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		Arbiter:        arb,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	_, synthErr := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDQwen3TTSCustomVoice,
		Input:   "half-installed test",
	})
	var ttsErr *localmodels.TtsSynthesizeError
	if !errors.As(synthErr, &ttsErr) || ttsErr.Code != "MODEL_FILES_MISSING" {
		t.Fatalf("expected MODEL_FILES_MISSING for partial MLX subdir-only weights, got %v", synthErr)
	}
	llm.mu.Lock()
	evicted := len(llm.unloaded)
	llm.mu.Unlock()
	if evicted != 0 {
		t.Fatalf("expected 0 LLM evictions on partial MLX dir, got %d (%v)", evicted, llm.unloaded)
	}
	prov.mu.Lock()
	workersCount := len(prov.workers)
	prov.mu.Unlock()
	if workersCount != 0 {
		t.Fatalf("expected 0 workers spawned on partial MLX dir, got %d", workersCount)
	}

	// Adding root-level main weights makes verifyAudioModelDir pass.
	if err := os.WriteFile(filepath.Join(partialDir, "model.safetensors"), []byte("main-mlx-weights"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !prov.verifyAudioModelDir(ttsEntry) {
		t.Fatal("expected verifyAudioModelDir to pass once root-level model.safetensors exists")
	}

	// Subtest B: Empty install dir rejects Configure for both ASR and TTS without persisting,
	// and restarting over a stale persisted config pointing to uninstalled models prunes it.
	emptyState := t.TempDir()
	emptyBase := t.TempDir()
	emptyTools := t.TempDir()
	emptyProv, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: emptyState,
		BaseDirectory:  emptyBase,
		ToolsDirectory: emptyTools,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = emptyProv.Close(context.Background()) }()

	spRef, spAns := emptyProv.ActSpeech(context.Background(), localmodels.SpeechAction{
		Name:  localmodels.SpeechActionConfigure,
		Model: ModelIDFunASRNano,
	}, time.Now().Add(5*time.Second))
	if !spAns || spRef == nil || (spRef.Code != "TOOL_NOT_INSTALLED" && spRef.Code != "MODEL_FILES_MISSING") {
		t.Fatalf("expected empty Configure ASR refused, got ans=%v ref=%+v", spAns, spRef)
	}
	ttsRef, ttsAns := emptyProv.ActTts(context.Background(), localmodels.TtsAction{
		Name:  localmodels.TtsActionConfigure,
		Model: ModelIDKokoroV11,
	}, time.Now().Add(5*time.Second))
	if !ttsAns || ttsRef == nil || (ttsRef.Code != "TOOL_NOT_INSTALLED" && ttsRef.Code != "MODEL_FILES_MISSING") {
		t.Fatalf("expected empty Configure TTS refused, got ans=%v ref=%+v", ttsAns, ttsRef)
	}
	if emptyProv.ActiveSpeechModelID() != "" || emptyProv.ActiveTtsModelID() != "" {
		t.Fatalf("expected empty active selections after refused Configure, got speech=%q tts=%q",
			emptyProv.ActiveSpeechModelID(), emptyProv.ActiveTtsModelID())
	}

	// Simulate pre-existing stale config file referencing uninstalled models; restart must prune.
	cfgPath := filepath.Join(emptyState, hardwareAccelDirName, audioConfigFileName)
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, []byte(`{"speech_model_id":"lx-funasr-nano-int8","tts_model_id":"lx-kokoro-v1.1-multi"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: emptyState,
		BaseDirectory:  emptyBase,
		ToolsDirectory: emptyTools,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = restarted.Close(context.Background()) }()
	if restarted.ActiveSpeechModelID() != "" || restarted.ActiveTtsModelID() != "" {
		t.Fatalf("expected restart over empty install dir to prune stale selections, got speech=%q tts=%q",
			restarted.ActiveSpeechModelID(), restarted.ActiveTtsModelID())
	}
}

func TestRound2_P1_2_PartialCancelFailurePreservesTrackerAndRebuildPreservesEngineFailed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell shim test uses POSIX sh")
	}

	// Part A: Bidirectional cancel failure when both engine and model are running.
	for _, failSide := range []string{"model", "engine"} {
		t.Run("cancel_fail_"+failSide, func(t *testing.T) {
			stateDir := t.TempDir()
			shimDir := t.TempDir()
			shimPy := filepath.Join(shimDir, "fake-python.sh")
			script := `#!/bin/sh
CMD=""
SUB=""
for arg in "$@"; do
  if [ "$arg" = "status" ] || [ "$arg" = "engine" ] || [ "$arg" = "model" ]; then
    CMD="$arg"
    shift
    break
  fi
  shift
done
SUB="$1"
if [ "$CMD" = "status" ]; then
  echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"installing","installed":false,"can_install":true}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"downloading","installed":false,"can_download":true,"can_remove":false}]}'
  exit 0
fi
if [ "$SUB" = "cancel" ] && [ "$CMD" = "` + failSide + `" ]; then
  echo '{"schema":"linger.localmodels.multimodal.action.v1","ok":false,"code":"ACTION_FAILED","message":"cannot terminate running job"}'
  exit 1
fi
echo '{"schema":"linger.localmodels.multimodal.action.v1","ok":true}'
`
			if err := os.WriteFile(shimPy, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			mgr, err := NewManager(ManagerConfig{
				StateDirectory:           stateDir,
				PythonPath:               shimPy,
				AllowUnsupportedPlatform: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			prov, err := NewAudioProvider(AudioProviderConfig{
				Manager:        mgr,
				StateDirectory: stateDir,
				HostGOOS:       "darwin",
				HostGOARCH:     "arm64",
			})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = prov.Close(context.Background()) }()

			if ref, ans := prov.ActTts(context.Background(), localmodels.TtsAction{
				Name:  localmodels.TtsActionDownload,
				Model: ModelIDKokoroV11,
			}, time.Now().Add(5*time.Second)); !ans || ref != nil {
				t.Fatalf("download start failed: ans=%v ref=%+v", ans, ref)
			}

			cancelRef, cancelAns := prov.ActTts(context.Background(), localmodels.TtsAction{
				Name:  localmodels.TtsActionCancel,
				Model: ModelIDKokoroV11,
			}, time.Now().Add(5*time.Second))
			if !cancelAns || cancelRef == nil {
				t.Fatalf("expected cancel refusal when %s cancel returned ACTION_FAILED, got ans=%v ref=%+v", failSide, cancelAns, cancelRef)
			}
			prov.mu.Lock()
			tr := prov.downloads[ModelIDKokoroV11]
			trackerAlive := tr != nil && tr.active
			prov.mu.Unlock()
			if !trackerAlive {
				t.Fatalf("expected download tracker preserved when %s cancel returned ACTION_FAILED, got %+v", failSide, tr)
			}
		})
	}

	// Part B: Rebuilding AudioProvider when model=installed and engine=failed MUST keep
	// state="failed" and preserve engine error details instead of reporting "idle".
	stateDir := t.TempDir()
	shimDir := t.TempDir()
	shimPy := filepath.Join(shimDir, "fake-python-failed-engine.sh")
	script := `#!/bin/sh
echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"failed","installed":false,"can_install":true,"error":{"code":"DOWNLOAD_FAILED","message":"wheel mirror timeout"}}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"installed","installed":true,"can_download":true,"can_remove":true},{"id":"lx-funasr-nano-int8","engine":"sherpa-onnx","state":"installed","installed":true,"can_download":true,"can_remove":true}]}'
`
	if err := os.WriteFile(shimPy, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		PythonPath:               shimPy,
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rebuilt, err := NewAudioProvider(AudioProviderConfig{
		Manager:        mgr,
		StateDirectory: stateDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rebuilt.Close(context.Background()) }()

	ttsSnap := rebuilt.MergeTtsSnapshot(context.Background(), wire.LocalTtsSnapshot{})
	var kokoroRow *wire.LocalTtsModel
	for i := range ttsSnap.Models {
		if ttsSnap.Models[i].ID == ModelIDKokoroV11 {
			kokoroRow = &ttsSnap.Models[i]
		}
	}
	if kokoroRow == nil || kokoroRow.State != "failed" || kokoroRow.Error == nil ||
		kokoroRow.Error.Code != "DOWNLOAD_FAILED" || !strings.Contains(kokoroRow.Error.Message, "wheel mirror timeout") {
		t.Fatalf("expected rebuilt TTS snapshot to preserve failed state and engine error, got %+v", kokoroRow)
	}

	speechSnap := rebuilt.MergeSpeechSnapshot(context.Background(), wire.LocalSpeechSnapshot{})
	var funasrRow *wire.LocalSpeechModel
	for i := range speechSnap.Models {
		if speechSnap.Models[i].ID == ModelIDFunASRNano {
			funasrRow = &speechSnap.Models[i]
		}
	}
	if funasrRow == nil || funasrRow.State != "failed" || funasrRow.Error == nil ||
		funasrRow.Error.Code != "DOWNLOAD_FAILED" || !strings.Contains(funasrRow.Error.Message, "wheel mirror timeout") {
		t.Fatalf("expected rebuilt Speech snapshot to preserve failed state and engine error, got %+v", funasrRow)
	}
}

func TestRound2_P1_3_MLXInterruptedSwitchAfterUnloadSpeechStillEvictedByVideoExclusiveLease(t *testing.T) {
	t.Parallel()
	for _, healthAvailable := range []bool{true, false} {
		name := "with_health"
		if !healthAvailable {
			name = "without_health"
		}
		t.Run(name, func(t *testing.T) {
			var activeModel atomic.Value
			activeModel.Store("")
			var unloadAllCalls atomic.Int32
			var workerStops atomic.Int32

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/load":
					var req struct {
						Model string `json:"model"`
					}
					_ = json.NewDecoder(r.Body).Decode(&req)
					activeModel.Store(req.Model)
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "model": req.Model, "effective_device": "metal"})
				case "/v1/tts/synthesize":
					// Single-resident MLX worker evicts ASR and loads TTS before emitting first chunk.
					activeModel.Store(ModelIDQwen3TTSCustomVoice)
					w.Header().Set("Content-Type", "audio/pcm")
					w.Header().Set("X-Audio-Sample-Rate", "24000")
					w.Header().Set("X-Audio-Voice", "vivian")
					w.Header().Set("X-Effective-Device", "metal")
					_, _ = w.Write([]byte{0x01, 0x00, 0x02, 0x00})
					if f, ok := w.(http.Flusher); ok {
						f.Flush()
					}
				case "/v1/unload":
					target := r.URL.Query().Get("model")
					if target == "" {
						unloadAllCalls.Add(1)
						activeModel.Store("")
					} else if cur, _ := activeModel.Load().(string); cur == target {
						activeModel.Store("")
					}
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"ok":true}`))
				case "/health":
					if !healthAvailable {
						w.WriteHeader(http.StatusNotFound)
						return
					}
					cur, _ := activeModel.Load().(string)
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "active_model": cur})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 << 30,
				SafeBudgetBytes:      Default24GBSafeBudgetBytes,
				PinnedBytes:          DefaultPinnedReserveBytes,
			})
			defer arb.Close()

			prov, err := NewAudioProvider(AudioProviderConfig{
				StateDirectory: t.TempDir(),
				Arbiter:        arb,
				HostGOOS:       "darwin",
				HostGOARCH:     "arm64",
				HTTPClient:     srv.Client(),
				WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
					return &managedAudioWorker{
						engine:      engine,
						baseURL:     srv.URL,
						bearerToken: "tok-mlx-p1-3-123456",
						useGPU:      useGPU,
						stopFn:      func() { workerStops.Add(1) },
					}, nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = prov.Close(context.Background()) }()

			// 1. Preload MLX ASR.
			if ref, ans := prov.ActSpeech(context.Background(), localmodels.SpeechAction{
				Name:  localmodels.SpeechActionLoad,
				Model: ModelIDQwen3ASR8Bit,
			}, time.Now().Add(5*time.Second)); !ans || ref != nil {
				t.Fatalf("preload MLX ASR failed: ans=%v ref=%+v", ans, ref)
			}

			// 2. Switch to MLX TTS streaming; onChunk calls UnloadSpeech and cancels stream.
			_, streamErr := prov.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDQwen3TTSCustomVoice,
				Input:   "interrupt after first chunk",
			}, func(_ localmodels.TtsStreamMeta, _ []byte) error {
				prov.UnloadSpeech(context.Background())
				return context.Canceled
			})
			if !errors.Is(streamErr, context.Canceled) {
				t.Fatalf("expected context.Canceled from aborted TTS stream, got %v", streamErr)
			}

			// 3. MLX worker is still alive with TTS loaded; resident memory MUST stay non-zero
			// and a 10 GiB video ExclusiveLease MUST evict and stop it with non-empty YieldedModels.
			resModel, resBytes := prov.residentMLXMemoryBytes()
			if resBytes == 0 || resModel == "" {
				t.Fatalf("expected non-zero resident MLX accounting after interrupted switch, got model=%q bytes=%d", resModel, resBytes)
			}

			videoLease, err := arb.AcquireExclusive(context.Background(), LeaseRequest{
				Modality:           ModalityVideo,
				ModelID:            "wan2.1-t2v-1.3b",
				EstimatedPeakBytes: 10 << 30,
			})
			if err != nil {
				t.Fatalf("AcquireExclusive video failed: %v", err)
			}
			defer videoLease.Release()

			if len(videoLease.YieldedModels) == 0 {
				t.Fatalf("expected non-empty YieldedModels evicting resident MLX TTS, got %v", videoLease.YieldedModels)
			}
			if unloadAllCalls.Load() < 1 || workerStops.Load() < 1 {
				t.Fatalf("expected MLX worker unloaded and stopped during video exclusive lease: unloads=%d stops=%d",
					unloadAllCalls.Load(), workerStops.Load())
			}
			if _, afterBytes := prov.residentMLXMemoryBytes(); afterBytes != 0 {
				t.Fatalf("expected 0 resident MLX bytes after eviction, got %d", afterBytes)
			}
		})
	}
}

func TestRound2_P1_4_AtomicHardwareAccelSamplingPreventsStaleGenMismatch(t *testing.T) {
	prevProcs := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(prevProcs)

	stateDir := t.TempDir()
	if _, err := SetHardwareAccel(stateDir, true); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Audio-Sample-Rate", "24000")
		w.Header().Set("X-Audio-Voice", "lx_kokoro_zf_001")
		w.Header().Set("X-Effective-Device", "cpu")
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(makeValidTestPCM16WAV())
	}))
	defer srv.Close()

	var startedUseGPU []bool
	var mu sync.Mutex
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			mu.Lock()
			startedUseGPU = append(startedUseGPU, useGPU)
			mu.Unlock()
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     srv.URL,
				bearerToken: "tok-p1-4-123456",
				useGPU:      useGPU,
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	// Hold prov.mu to block ensureWorker right at its critical section entry
	// (reproducing the single-core preemption window before sampling hwAccelGen).
	kokoroEntry, _ := lookupAudioCatalog(ModelIDKokoroV11)
	prov.mu.Lock()
	ensureDone := make(chan error, 1)
	go func() {
		_, _, wErr := prov.ensureWorker(context.Background(), kokoroEntry)
		ensureDone <- wErr
	}()
	// Yield briefly so ensureWorker enters and blocks on prov.mu.
	time.Sleep(30 * time.Millisecond)

	// Persist hardware_accel=false and advance authoritative state atomically before releasing lock.
	if _, err := SetHardwareAccel(stateDir, false); err != nil {
		prov.mu.Unlock()
		t.Fatal(err)
	}
	prov.hwAccelGen++
	prov.hwAccelKnown = true
	prov.hwAccelVal = false
	prov.mu.Unlock()

	if wErr := <-ensureDone; wErr != nil {
		t.Fatalf("ensureWorker failed: %v", wErr)
	}

	mu.Lock()
	flags := append([]bool(nil), startedUseGPU...)
	mu.Unlock()
	if len(flags) != 1 || flags[0] {
		t.Fatalf("expected ensureWorker to sample atomic (useGPU=false, gen=1), got startedUseGPU=%v", flags)
	}
	prov.mu.Lock()
	w := prov.workers[EngineSherpaONNX]
	prov.mu.Unlock()
	if w == nil || w.useGPU {
		t.Fatalf("expected registered Sherpa worker to have useGPU=false, got %+v", w)
	}
}

func TestRound2_P2_1_TtsOnlyKeepLoaded15sNotOverriddenByDefaultSpeech900s(t *testing.T) {
	stateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()
	seedInstalledAudioModelForTest(t, baseDir, toolsDir, ModelIDKokoroV11)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	keep15 := int64(15)
	ref, ans := prov.ActTts(context.Background(), localmodels.TtsAction{
		Name:              localmodels.TtsActionConfigure,
		Model:             ModelIDKokoroV11,
		KeepLoadedSeconds: &keep15,
	}, time.Now().Add(5*time.Second))
	if !ans || ref != nil {
		t.Fatalf("configure TTS keep-loaded 15s failed: ans=%v ref=%+v", ans, ref)
	}

	kokoroEntry, _ := lookupAudioCatalog(ModelIDKokoroV11)
	prov.mu.Lock()
	idleSecs := prov.effectiveIdleSecondsLocked(kokoroEntry)
	prov.mu.Unlock()
	if idleSecs != 15 {
		t.Fatalf("expected TTS-only worker idle timeout 15s (not default ASR 900s), got %d", idleSecs)
	}
}

func TestRound3_StaleTrackerlessCancelDoesNotDeleteNewDownloadTrackerOrSkipEngineCancel(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell shim test uses POSIX sh")
	}

	// Run both interleaved scenarios:
	// 1) Stale trackerless cancel finishes during active gen=1 download -> gen=1
	//    tracker stays intact and delivers its terminal notification when settled.
	// 2) Stale trackerless cancel finishes during active gen=1 download -> a
	//    subsequent cancel still sees engineStarted=true and cancels the engine.
	for _, scenario := range []string{"terminal_notify", "subsequent_engine_cancel"} {
		t.Run(scenario, func(t *testing.T) {
			stateDir := t.TempDir()
			shimDir := t.TempDir()
			shimPy := filepath.Join(shimDir, "fake-python-r3.sh")
			holdOldCancelFlag := filepath.Join(shimDir, "hold_old_cancel")
			oldCancelInStatusFlag := filepath.Join(shimDir, "old_cancel_in_status")
			releaseOldCancelFlag := filepath.Join(shimDir, "release_old_cancel")
			settleDownloadFlag := filepath.Join(shimDir, "settle_download")
			engineCancelCalledFlag := filepath.Join(shimDir, "engine_cancel_called")
			downloadStartedFlag := filepath.Join(shimDir, "download_started")

			script := `#!/bin/sh
CMD=""
SUB=""
for arg in "$@"; do
  if [ "$arg" = "status" ] || [ "$arg" = "engine" ] || [ "$arg" = "model" ]; then
    CMD="$arg"
    shift
    break
  fi
  shift
done
SUB="$1"

if [ "$CMD" = "model" ] && [ "$SUB" = "cancel" ]; then
  if [ ! -f "` + downloadStartedFlag + `" ]; then
    # Arm the Status pause specifically for the old trackerless cancel's post-cancel Status call.
    touch "` + holdOldCancelFlag + `"
  fi
  echo '{"schema":"linger.localmodels.multimodal.action.v1","ok":true}'
  exit 0
fi

if [ "$CMD" = "engine" ] && [ "$SUB" = "cancel" ]; then
  touch "` + engineCancelCalledFlag + `"
  echo '{"schema":"linger.localmodels.multimodal.action.v1","ok":true}'
  exit 0
fi

if [ "$CMD" = "model" ] && [ "$SUB" = "download" ]; then
  touch "` + downloadStartedFlag + `"
  echo '{"schema":"linger.localmodels.multimodal.event.v1","event":"done","status":"running"}'
  exit 0
fi

if [ "$CMD" = "engine" ] && [ "$SUB" = "install" ]; then
  echo '{"schema":"linger.localmodels.multimodal.event.v1","event":"done","status":"running"}'
  exit 0
fi

if [ "$CMD" = "status" ]; then
  # Only the first Status call triggered by the old trackerless cancel pauses here.
  if [ -f "` + holdOldCancelFlag + `" ] && [ ! -f "` + oldCancelInStatusFlag + `" ]; then
    if mkdir "` + oldCancelInStatusFlag + `" 2>/dev/null; then
      while [ ! -f "` + releaseOldCancelFlag + `" ]; do
        sleep 0.02
      done
    fi
  fi
  if [ -f "` + settleDownloadFlag + `" ]; then
    echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"installed","installed":true,"can_install":false}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"installed","installed":true,"can_download":true,"can_remove":true}]}'
    exit 0
  fi
  if [ -f "` + downloadStartedFlag + `" ]; then
    echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"installing","installed":false,"can_install":true}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"downloading","installed":false,"can_download":true,"can_remove":false}]}'
    exit 0
  fi
  echo '{"schema":"linger.localmodels.multimodal.status.v1","version":"1","engines":[{"id":"sherpa-onnx","state":"absent","installed":false,"can_install":true}],"models":[{"id":"lx-kokoro-v1.1-multi","engine":"sherpa-onnx","state":"absent","installed":false,"can_download":true,"can_remove":false}]}'
  exit 0
fi

echo '{"schema":"linger.localmodels.multimodal.action.v1","ok":true}'
`
			if err := os.WriteFile(shimPy, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}

			mgr, err := NewManager(ManagerConfig{
				StateDirectory:           stateDir,
				PythonPath:               shimPy,
				AllowUnsupportedPlatform: true,
			})
			if err != nil {
				t.Fatal(err)
			}

			terminalReady := make(chan struct{}, 2)
			var prov *AudioProvider
			prov, err = NewAudioProvider(AudioProviderConfig{
				Manager:        mgr,
				StateDirectory: stateDir,
				HostGOOS:       "darwin",
				HostGOARCH:     "arm64",
				OnTtsChanged: func() {
					if _, err := os.Stat(settleDownloadFlag); err != nil {
						return
					}
					snap := prov.MergeTtsSnapshot(context.Background(), wire.LocalTtsSnapshot{})
					for _, m := range snap.Models {
						if m.ID == ModelIDKokoroV11 && m.State == "idle" {
							select {
							case terminalReady <- struct{}{}:
							default:
							}
						}
					}
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = prov.Close(context.Background()) }()

			// 1. Start old cancel with NO active tracker (tr == nil, hadTracker == false).
			oldCancelDone := make(chan *wire.LocalTtsActionRefusal, 1)
			go func() {
				ref, _ := prov.ActTts(context.Background(), localmodels.TtsAction{
					Name:  localmodels.TtsActionCancel,
					Model: ModelIDKokoroV11,
				}, time.Now().Add(10*time.Second))
				oldCancelDone <- ref
			}()

			// Wait until old cancel has finished model cancel and is paused inside Status.
			deadline := time.Now().Add(5 * time.Second)
			for {
				if _, err := os.Stat(oldCancelInStatusFlag); err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("timed out waiting for old trackerless cancel to block in Status")
				}
				time.Sleep(15 * time.Millisecond)
			}

			// 2. While old cancel is paused, start a brand-new download (registers gen=1 tracker + poller).
			dlRef, dlAns := prov.ActTts(context.Background(), localmodels.TtsAction{
				Name:  localmodels.TtsActionDownload,
				Model: ModelIDKokoroV11,
			}, time.Now().Add(5*time.Second))
			if !dlAns || dlRef != nil {
				t.Fatalf("new download failed: ans=%v ref=%+v", dlAns, dlRef)
			}

			prov.mu.Lock()
			newTracker := prov.downloads[ModelIDKokoroV11]
			prov.mu.Unlock()
			if newTracker == nil || newTracker.gen != 1 || !newTracker.active || !newTracker.engineStarted {
				t.Fatalf("expected active gen=1 tracker with engineStarted=true, got %+v", newTracker)
			}

			// 3. Release old trackerless cancel and wait for it to finish.
			if err := os.WriteFile(releaseOldCancelFlag, []byte("go"), 0o600); err != nil {
				t.Fatal(err)
			}
			select {
			case ref := <-oldCancelDone:
				if ref != nil {
					t.Fatalf("expected old trackerless cancel to return nil refusal, got %+v", ref)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for old cancel to return")
			}

			// 4. Verify the new gen=1 tracker was NOT deleted or deactivated by old cancel!
			prov.mu.Lock()
			afterTracker := prov.downloads[ModelIDKokoroV11]
			stillIntact := afterTracker == newTracker && afterTracker.gen == 1 && afterTracker.active && afterTracker.engineStarted && afterTracker.cancel != nil
			prov.mu.Unlock()
			if !stillIntact {
				t.Fatalf("old trackerless cancel clobbered new gen=1 tracker: got %+v", afterTracker)
			}

			if scenario == "terminal_notify" {
				// 5a. Mark engine+model settled and verify gen=1 poller still delivers terminal notification.
				if err := os.WriteFile(settleDownloadFlag, []byte("done"), 0o600); err != nil {
					t.Fatal(err)
				}
				select {
				case <-terminalReady:
				case <-time.After(5 * time.Second):
					t.Fatal("gen=1 download poller failed to emit terminal idle notification after stale cancel")
				}
			} else {
				// 5b. Subsequent cancel MUST still cancel the engine because gen=1 tracker survived.
				ref2, ans2 := prov.ActTts(context.Background(), localmodels.TtsAction{
					Name:  localmodels.TtsActionCancel,
					Model: ModelIDKokoroV11,
				}, time.Now().Add(5*time.Second))
				if !ans2 || ref2 != nil {
					t.Fatalf("subsequent cancel failed: ans=%v ref=%+v", ans2, ref2)
				}
				if _, err := os.Stat(engineCancelCalledFlag); err != nil {
					t.Fatalf("expected subsequent cancel to invoke engine cancel, flag missing: %v", err)
				}
			}
		})
	}
}

func buildTestRIFFWAV(
	audioFormat uint16,
	numChannels uint16,
	sampleRate uint32,
	bitsPerSample uint16,
	blockAlignOverride *uint16,
	declaredDataSize uint32,
	actualData []byte,
	riffSizeOverride *uint32,
	trailing []byte,
) []byte {
	sampWidth := uint16(0)
	if bitsPerSample > 0 {
		sampWidth = bitsPerSample / 8
	}
	blockAlign := numChannels * sampWidth
	if blockAlignOverride != nil {
		blockAlign = *blockAlignOverride
	}
	byteRate := sampleRate * uint32(blockAlign)

	riffSize := uint32(36) + declaredDataSize
	if riffSizeOverride != nil {
		riffSize = *riffSizeOverride
	}

	out := make([]byte, 0, 44+len(actualData)+len(trailing))
	putU16 := func(v uint16) {
		out = append(out, byte(v), byte(v>>8))
	}
	putU32 := func(v uint32) {
		out = append(out, byte(v), byte(v>>8), byte(v>>16), byte(v>>24))
	}

	out = append(out, 'R', 'I', 'F', 'F')
	putU32(riffSize)
	out = append(out, 'W', 'A', 'V', 'E')
	out = append(out, 'f', 'm', 't', ' ')
	putU32(16)
	putU16(audioFormat)
	putU16(numChannels)
	putU32(sampleRate)
	putU32(byteRate)
	putU16(blockAlign)
	putU16(bitsPerSample)
	out = append(out, 'd', 'a', 't', 'a')
	putU32(declaredDataSize)
	out = append(out, actualData...)
	out = append(out, trailing...)
	return out
}

func makeValidTestPCM16WAV() []byte {
	return buildTestRIFFWAV(1, 1, 16000, 16, nil, 4, []byte{1, 0, 2, 0}, nil, nil)
}

func TestPostP05_TranscribeRejectsTruncatedUnalignedInvalidAndZeroFrameWAVBeforeArbiter(t *testing.T) {
	t.Parallel()

	var workerStarts atomic.Int32
	var httpCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		httpCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"should-not-be-called","language":"en","duration_ms":100,"effective_device":"metal"}`))
	}))
	defer srv.Close()

	llm := &stubArbiterLLM{
		loaded: []LoadedModelInfo{{ID: "qwen3-14b-q4", Engine: "omlx", MemoryBytes: 14 << 30, State: "loaded"}},
	}
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          1 << 30,
		LLM:                  llm,
	})
	defer arb.Close()

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		Arbiter:        arb,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			workerStarts.Add(1)
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     srv.URL,
				bearerToken: "tok-wav-validation-1234",
				useGPU:      useGPU,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	badAlign := uint16(2)
	forgedRiff := uint32(36 + 20)
	cases := []struct {
		name string
		wav  []byte
	}{
		{
			name: "truncated_header_only_declares_32000_bytes",
			wav:  buildTestRIFFWAV(1, 1, 16000, 16, nil, 32000, nil, nil, nil),
		},
		{
			name: "truncated_20_of_32000_bytes",
			wav:  buildTestRIFFWAV(1, 1, 16000, 16, nil, 32000, make([]byte, 20), nil, nil),
		},
		{
			name: "forged_riff_size_with_truncated_data_chunk",
			wav:  buildTestRIFFWAV(1, 1, 16000, 16, nil, 32000, make([]byte, 20), &forgedRiff, nil),
		},
		{
			name: "non_frame_aligned_mono_pcm16_odd_5_bytes",
			wav:  buildTestRIFFWAV(1, 1, 16000, 16, nil, 5, make([]byte, 5), nil, nil),
		},
		{
			name: "non_frame_aligned_stereo_pcm16_6_bytes",
			wav:  buildTestRIFFWAV(1, 2, 16000, 16, nil, 6, make([]byte, 6), nil, nil),
		},
		{
			name: "trailing_unaligned_bytes_after_riff",
			wav:  buildTestRIFFWAV(1, 1, 16000, 16, nil, 4, []byte{1, 0, 2, 0}, nil, []byte{0xaa, 0xbb, 0xcc}),
		},
		{
			name: "zero_audio_frames",
			wav:  buildTestRIFFWAV(1, 1, 16000, 16, nil, 0, nil, nil, nil),
		},
		{
			name: "channels_zero",
			wav:  buildTestRIFFWAV(1, 0, 16000, 16, &badAlign, 4, make([]byte, 4), nil, nil),
		},
		{
			name: "bits_per_sample_zero",
			wav:  buildTestRIFFWAV(1, 1, 16000, 0, &badAlign, 4, make([]byte, 4), nil, nil),
		},
		{
			name: "sample_rate_zero",
			wav:  buildTestRIFFWAV(1, 1, 0, 16, nil, 4, make([]byte, 4), nil, nil),
		},
		{
			name: "block_align_mismatch",
			wav:  buildTestRIFFWAV(1, 2, 16000, 16, &badAlign, 8, make([]byte, 8), nil, nil),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, trErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDQwen3ASR8Bit,
				AudioWavBase64: base64.StdEncoding.EncodeToString(tc.wav),
			})
			var spErr *localmodels.SpeechTranscribeError
			if !errors.As(trErr, &spErr) || spErr.Code != "INVALID_AUDIO" || spErr.Retryable {
				t.Fatalf("%s: Transcribe err = %v (spErr=%+v), want non-retryable INVALID_AUDIO", tc.name, trErr, spErr)
			}
		})
	}

	llm.mu.Lock()
	evictions := len(llm.unloaded)
	llm.mu.Unlock()
	if evictions != 0 {
		t.Fatalf("corrupt WAV must not trigger MemoryArbiter LLM eviction, got %d evictions", evictions)
	}
	if workerStarts.Load() != 0 || httpCalls.Load() != 0 {
		t.Fatalf("corrupt WAV must fail before worker spawn/HTTP: starts=%d httpCalls=%d", workerStarts.Load(), httpCalls.Load())
	}
}

func TestPostP05_TtsRejectsOddByteStreamEOFAndZeroSampleResponses(t *testing.T) {
	t.Parallel()

	var mode atomic.Value
	mode.Store("odd_5_bytes_stream")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/tts/synthesize" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		curMode, _ := mode.Load().(string)
		w.Header().Set("X-Audio-Sample-Rate", "24000")
		w.Header().Set("X-Audio-Voice", "lx_kokoro_zf_001")
		w.Header().Set("X-Effective-Device", "cpu")
		switch curMode {
		case "odd_5_bytes_stream":
			w.Header().Set("Content-Type", "audio/pcm")
			_, _ = w.Write([]byte{1, 2, 3, 4, 5})
		case "odd_1_byte_stream":
			w.Header().Set("Content-Type", "audio/pcm")
			_, _ = w.Write([]byte{0x7f})
		case "zero_sample_stream":
			w.Header().Set("Content-Type", "audio/pcm")
			w.WriteHeader(http.StatusOK)
		case "zero_frame_header_only_wav":
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write(buildTestRIFFWAV(1, 1, 24000, 16, nil, 0, nil, nil, nil))
		case "truncated_wav_batch":
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write(buildTestRIFFWAV(1, 1, 24000, 16, nil, 100, []byte{1, 0, 2, 0}, nil, nil))
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer srv.Close()

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     srv.URL,
				bearerToken: "tok-tts-eof-guard-1234",
				useGPU:      useGPU,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	// 1a. Streaming PCM16 ending on 5 bytes (2 samples + 1 hanging byte) MUST fail (non-retryable after chunk emitted).
	mode.Store("odd_5_bytes_stream")
	var chunks5 int
	_, err = prov.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "odd 5 bytes",
	}, func(_ localmodels.TtsStreamMeta, pcm []byte) error {
		if len(pcm)%2 != 0 {
			t.Fatalf("emitted chunk must be even-length, got %d", len(pcm))
		}
		chunks5++
		return nil
	})
	var ttsErr *localmodels.TtsSynthesizeError
	if !errors.As(err, &ttsErr) || ttsErr.Retryable {
		t.Fatalf("odd 5-byte PCM16 stream err = %v (ttsErr=%+v), want non-retryable TtsSynthesizeError", err, ttsErr)
	}
	if chunks5 != 1 {
		t.Fatalf("expected 1 even chunk before odd-EOF rejection, got %d", chunks5)
	}

	// 1b. Streaming PCM16 ending on 1 byte (0 complete samples + 1 hanging byte) MUST fail (retryable=true, 0 chunks).
	mode.Store("odd_1_byte_stream")
	var chunks1 int
	_, err = prov.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "odd 1 byte",
	}, func(_ localmodels.TtsStreamMeta, _ []byte) error {
		chunks1++
		return nil
	})
	ttsErr = nil
	if !errors.As(err, &ttsErr) || !ttsErr.Retryable {
		t.Fatalf("odd 1-byte PCM16 stream err = %v (ttsErr=%+v), want retryable TtsSynthesizeError", err, ttsErr)
	}
	if chunks1 != 0 {
		t.Fatalf("expected 0 chunks for 1-byte odd PCM16 stream, got %d", chunks1)
	}

	// 2a. Streaming PCM16 reaching EOF with 0 audio samples MUST fail with SYNTHESIZE_EMPTY_AUDIO.
	mode.Store("zero_sample_stream")
	_, err = prov.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "empty stream",
	}, func(_ localmodels.TtsStreamMeta, _ []byte) error {
		t.Fatal("unexpected chunk on empty stream")
		return nil
	})
	ttsErr = nil
	if !errors.As(err, &ttsErr) || ttsErr.Code != "SYNTHESIZE_EMPTY_AUDIO" || !ttsErr.Retryable {
		t.Fatalf("zero-sample PCM16 stream err = %v (ttsErr=%+v), want retryable SYNTHESIZE_EMPTY_AUDIO", err, ttsErr)
	}

	// 2b. Batch WAV synthesis returning 44-byte header-only WAV (0 frames) MUST fail with SYNTHESIZE_EMPTY_AUDIO.
	mode.Store("zero_frame_header_only_wav")
	_, err = prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "zero frame wav",
	})
	ttsErr = nil
	if !errors.As(err, &ttsErr) || ttsErr.Code != "SYNTHESIZE_EMPTY_AUDIO" || !ttsErr.Retryable {
		t.Fatalf("header-only 0-frame WAV err = %v (ttsErr=%+v), want retryable SYNTHESIZE_EMPTY_AUDIO", err, ttsErr)
	}

	// 2c. Batch WAV synthesis returning truncated WAV (declares 100 bytes, only 4 bytes present) MUST fail.
	mode.Store("truncated_wav_batch")
	_, err = prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "truncated wav",
	})
	ttsErr = nil
	if !errors.As(err, &ttsErr) {
		t.Fatalf("truncated batch WAV err = %v, want TtsSynthesizeError", err)
	}
}

var (
	testGUIDSubFormatPCM = []byte{
		0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
		0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
	}
	testGUIDSubFormatIEEEFloat = []byte{
		0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
		0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
	}
)

type extensibleWAVTestSpec struct {
	audioFormat        uint16
	numChannels        uint16
	sampleRate         uint32
	bitsPerSample      uint16
	blockAlignOverride *uint16
	cbSize             uint16
	validBitsPerSample *uint16
	channelMask        uint32
	subFormatGUID      []byte
	extraFmtBytes      []byte
	rawFmtOverride     []byte
	preDataChunks      []byte
	declaredDataSize   uint32
	actualData         []byte
	riffSizeOverride   *uint32
}

func buildExtensibleOrStreamingWAV(spec extensibleWAVTestSpec) []byte {
	sampWidth := uint16(0)
	if spec.bitsPerSample > 0 {
		sampWidth = spec.bitsPerSample / 8
	}
	blockAlign := spec.numChannels * sampWidth
	if spec.blockAlignOverride != nil {
		blockAlign = *spec.blockAlignOverride
	}
	byteRate := spec.sampleRate * uint32(blockAlign)

	putU16 := func(buf []byte, v uint16) []byte {
		return append(buf, byte(v), byte(v>>8))
	}
	putU32 := func(buf []byte, v uint32) []byte {
		return append(buf, byte(v), byte(v>>8), byte(v>>16), byte(v>>24))
	}

	var fmtPayload []byte
	switch {
	case spec.rawFmtOverride != nil:
		fmtPayload = append(fmtPayload, spec.rawFmtOverride...)
	case spec.audioFormat == 1:
		fmtPayload = putU16(fmtPayload, spec.audioFormat)
		fmtPayload = putU16(fmtPayload, spec.numChannels)
		fmtPayload = putU32(fmtPayload, spec.sampleRate)
		fmtPayload = putU32(fmtPayload, byteRate)
		fmtPayload = putU16(fmtPayload, blockAlign)
		fmtPayload = putU16(fmtPayload, spec.bitsPerSample)
	default:
		validBits := spec.bitsPerSample
		if spec.validBitsPerSample != nil {
			validBits = *spec.validBitsPerSample
		}
		guid := spec.subFormatGUID
		if guid == nil {
			guid = testGUIDSubFormatPCM
		}
		fmtPayload = putU16(fmtPayload, spec.audioFormat)
		fmtPayload = putU16(fmtPayload, spec.numChannels)
		fmtPayload = putU32(fmtPayload, spec.sampleRate)
		fmtPayload = putU32(fmtPayload, byteRate)
		fmtPayload = putU16(fmtPayload, blockAlign)
		fmtPayload = putU16(fmtPayload, spec.bitsPerSample)
		fmtPayload = putU16(fmtPayload, spec.cbSize)
		fmtPayload = putU16(fmtPayload, validBits)
		fmtPayload = putU32(fmtPayload, spec.channelMask)
		fmtPayload = append(fmtPayload, guid...)
		fmtPayload = append(fmtPayload, spec.extraFmtBytes...)
	}

	var body []byte
	body = append(body, 'W', 'A', 'V', 'E')
	body = append(body, 'f', 'm', 't', ' ')
	body = putU32(body, uint32(len(fmtPayload)))
	body = append(body, fmtPayload...)
	if len(fmtPayload)%2 == 1 {
		body = append(body, 0)
	}
	body = append(body, spec.preDataChunks...)
	body = append(body, 'd', 'a', 't', 'a')
	body = putU32(body, spec.declaredDataSize)
	body = append(body, spec.actualData...)

	riffSize := uint32(len(body))
	if spec.riffSizeOverride != nil {
		riffSize = *spec.riffSizeOverride
	}

	out := make([]byte, 0, 8+len(body))
	out = append(out, 'R', 'I', 'F', 'F')
	out = putU32(out, riffSize)
	out = append(out, body...)
	return out
}

func TestPostP05_R2_WaveFormatExtensibleAndUnknownSizeWAVMatrix(t *testing.T) {
	t.Parallel()

	u16Ptr := func(v uint16) *uint16 { return &v }
	u32Ptr := func(v uint32) *uint32 { return &v }

	listChunk := []byte{'L', 'I', 'S', 'T', 4, 0, 0, 0, 'I', 'N', 'F', 'O'}
	junkUnknown := []byte{'J', 'U', 'N', 'K', 0xff, 0xff, 0xff, 0xff}

	validCases := []struct {
		name       string
		wav        []byte
		wantFrames uint64
	}{
		{
			name: "extensible_pcm16_mono",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:        0xFFFE,
				numChannels:        1,
				sampleRate:         16000,
				bitsPerSample:      16,
				cbSize:             22,
				validBitsPerSample: u16Ptr(16),
				declaredDataSize:   8,
				actualData:         []byte{0, 0x40, 0, 0xc0, 0, 0x20, 0, 0xe0},
			}),
			wantFrames: 4,
		},
		{
			name: "extensible_pcm24_stereo_valid_20_bits",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:        0xFFFE,
				numChannels:        2,
				sampleRate:         16000,
				bitsPerSample:      24,
				cbSize:             22,
				validBitsPerSample: u16Ptr(20),
				channelMask:        0x3,
				declaredDataSize:   12,
				actualData:         make([]byte, 12),
			}),
			wantFrames: 2,
		},
		{
			name: "extensible_pcm24_valid_bits_zero_default",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:        0xFFFE,
				numChannels:        1,
				sampleRate:         16000,
				bitsPerSample:      24,
				cbSize:             22,
				validBitsPerSample: u16Ptr(0),
				declaredDataSize:   6,
				actualData:         make([]byte, 6),
			}),
			wantFrames: 2,
		},
		{
			name: "extensible_pcm32_mono_valid_24_bits",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:        0xFFFE,
				numChannels:        1,
				sampleRate:         16000,
				bitsPerSample:      32,
				cbSize:             22,
				validBitsPerSample: u16Ptr(24),
				declaredDataSize:   8,
				actualData:         make([]byte, 8),
			}),
			wantFrames: 2,
		},
		{
			name: "extensible_pcm8_mono_extra_cb_bytes",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:        0xFFFE,
				numChannels:        1,
				sampleRate:         16000,
				bitsPerSample:      8,
				cbSize:             30,
				validBitsPerSample: u16Ptr(8),
				extraFmtBytes:      make([]byte, 8),
				declaredDataSize:   4,
				actualData:         []byte{0xc0, 0x40, 0xa0, 0x60},
			}),
			wantFrames: 4,
		},
		{
			name: "streaming_both_riff_and_data_0xffffffff_with_list_chunk",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				preDataChunks:    listChunk,
				declaredDataSize: 0xFFFFFFFF,
				actualData:       make([]byte, 8),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
			wantFrames: 4,
		},
		{
			name: "streaming_riff_0xffffffff_known_data_size",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      2,
				sampleRate:       16000,
				bitsPerSample:    16,
				declaredDataSize: 8,
				actualData:       make([]byte, 8),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
			wantFrames: 2,
		},
		{
			name: "streaming_known_riff_data_0xffffffff",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				declaredDataSize: 0xFFFFFFFF,
				actualData:       make([]byte, 4),
			}),
			wantFrames: 2,
		},
		{
			name: "streaming_extensible_pcm24_both_0xffffffff",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      0xFFFE,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    24,
				cbSize:           22,
				declaredDataSize: 0xFFFFFFFF,
				actualData:       make([]byte, 6),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
			wantFrames: 2,
		},
	}

	for _, tc := range validCases {
		t.Run("valid_"+tc.name, func(t *testing.T) {
			meta, err := validateWAVPayload(tc.wav, audioMaxASRRequestBytes, audioMaxASRDurationSeconds)
			if err != nil {
				t.Fatalf("validateWAVPayload(%s) unexpected error: %v", tc.name, err)
			}
			if meta.numFrames != tc.wantFrames {
				t.Fatalf("validateWAVPayload(%s) numFrames = %d, want %d", tc.name, meta.numFrames, tc.wantFrames)
			}
		})
	}

	truncExt16 := buildTestRIFFWAV(0xFFFE, 1, 16000, 16, nil, 4, []byte{1, 0, 2, 0}, nil, nil)
	truncExt38Fmt := make([]byte, 38)
	binary.LittleEndian.PutUint16(truncExt38Fmt[0:2], 0xFFFE)
	binary.LittleEndian.PutUint16(truncExt38Fmt[2:4], 1)
	binary.LittleEndian.PutUint32(truncExt38Fmt[4:8], 16000)
	binary.LittleEndian.PutUint32(truncExt38Fmt[8:12], 32000)
	binary.LittleEndian.PutUint16(truncExt38Fmt[12:14], 2)
	binary.LittleEndian.PutUint16(truncExt38Fmt[14:16], 16)
	binary.LittleEndian.PutUint16(truncExt38Fmt[16:18], 22)
	binary.LittleEndian.PutUint16(truncExt38Fmt[18:20], 16)
	copy(truncExt38Fmt[24:38], testGUIDSubFormatPCM[:14])

	invalidCases := []struct {
		name string
		wav  []byte
	}{
		{
			name: "extensible_ieee_float_guid_rejected",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      0xFFFE,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    32,
				cbSize:           22,
				subFormatGUID:    testGUIDSubFormatIEEEFloat,
				declaredDataSize: 8,
				actualData:       make([]byte, 8),
			}),
		},
		{
			name: "extensible_unknown_guid_rejected",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      0xFFFE,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				cbSize:           22,
				subFormatGUID:    bytes.Repeat([]byte{0x99}, 16),
				declaredDataSize: 4,
				actualData:       make([]byte, 4),
			}),
		},
		{
			name: "extensible_truncated_fmt_16_bytes",
			wav:  truncExt16,
		},
		{
			name: "extensible_truncated_fmt_38_bytes",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				rawFmtOverride:   truncExt38Fmt,
				declaredDataSize: 4,
				actualData:       make([]byte, 4),
			}),
		},
		{
			name: "extensible_cb_size_under_22",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      0xFFFE,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				cbSize:           20,
				declaredDataSize: 4,
				actualData:       make([]byte, 4),
			}),
		},
		{
			name: "extensible_cb_size_exceeds_fmt_chunk",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      0xFFFE,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				cbSize:           26,
				declaredDataSize: 4,
				actualData:       make([]byte, 4),
			}),
		},
		{
			name: "extensible_valid_bits_exceeds_container_bits",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:        0xFFFE,
				numChannels:        1,
				sampleRate:         16000,
				bitsPerSample:      16,
				cbSize:             22,
				validBitsPerSample: u16Ptr(24),
				declaredDataSize:   4,
				actualData:         make([]byte, 4),
			}),
		},
		{
			name: "extensible_pcm24_block_align_mismatch",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:        0xFFFE,
				numChannels:        2,
				sampleRate:         16000,
				bitsPerSample:      24,
				blockAlignOverride: u16Ptr(4),
				cbSize:             22,
				declaredDataSize:   12,
				actualData:         make([]byte, 12),
			}),
		},
		{
			name: "unknown_data_zero_bytes",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				declaredDataSize: 0xFFFFFFFF,
				actualData:       nil,
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
		},
		{
			name: "unknown_data_odd_bytes_pcm16",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				declaredDataSize: 0xFFFFFFFF,
				actualData:       make([]byte, 5),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
		},
		{
			name: "unknown_data_partial_frame_stereo_pcm16",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      2,
				sampleRate:       16000,
				bitsPerSample:    16,
				declaredDataSize: 0xFFFFFFFF,
				actualData:       make([]byte, 6),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
		},
		{
			name: "unknown_data_partial_frame_mono_pcm24",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      0xFFFE,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    24,
				cbSize:           22,
				declaredDataSize: 0xFFFFFFFF,
				actualData:       make([]byte, 5),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
		},
		{
			name: "unknown_riff_truncated_known_data",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				declaredDataSize: 16,
				actualData:       make([]byte, 4),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
		},
		{
			name: "non_data_chunk_0xffffffff_rejected",
			wav: buildExtensibleOrStreamingWAV(extensibleWAVTestSpec{
				audioFormat:      1,
				numChannels:      1,
				sampleRate:       16000,
				bitsPerSample:    16,
				preDataChunks:    junkUnknown,
				declaredDataSize: 4,
				actualData:       make([]byte, 4),
				riffSizeOverride: u32Ptr(0xFFFFFFFF),
			}),
		},
	}

	for _, tc := range invalidCases {
		t.Run("invalid_"+tc.name, func(t *testing.T) {
			if _, err := validateWAVPayload(tc.wav, audioMaxASRRequestBytes, audioMaxASRDurationSeconds); err == nil {
				t.Fatalf("validateWAVPayload(%s) succeeded, want error", tc.name)
			}
		})
	}

	// End-to-end AudioProvider.Transcribe verification: valid extensible + 0xFFFFFFFF WAVs
	// reach the worker, while invalid extensible + partial-frame 0xFFFFFFFF WAVs fail fast
	// with non-retryable INVALID_AUDIO before MemoryArbiter eviction.
	var httpHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/asr/transcribe" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		httpHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":250,"effective_device":"cpu"}`))
	}))
	defer srv.Close()

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:      engine,
				baseURL:     srv.URL,
				bearerToken: "tok-r2-wav-matrix-1234",
				useGPU:      useGPU,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	defer func() { _ = prov.Close(context.Background()) }()

	for _, tc := range validCases {
		res, trErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDFunASRNano,
			AudioWavBase64: base64.StdEncoding.EncodeToString(tc.wav),
		})
		if trErr != nil || res.Text != "ok" {
			t.Fatalf("Transcribe(%s) = (%+v, %v), want ok", tc.name, res, trErr)
		}
	}
	if got := int(httpHits.Load()); got != len(validCases) {
		t.Fatalf("worker HTTP hits = %d, want %d", got, len(validCases))
	}

	for _, tc := range invalidCases {
		_, trErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDFunASRNano,
			AudioWavBase64: base64.StdEncoding.EncodeToString(tc.wav),
		})
		var spErr *localmodels.SpeechTranscribeError
		if !errors.As(trErr, &spErr) || spErr.Code != "INVALID_AUDIO" || spErr.Retryable {
			t.Fatalf("Transcribe(%s) err = %v (spErr=%+v), want non-retryable INVALID_AUDIO", tc.name, trErr, spErr)
		}
	}
	if got := int(httpHits.Load()); got != len(validCases) {
		t.Fatalf("invalid WAVs must not reach worker HTTP: hits=%d, want %d", got, len(validCases))
	}
}
