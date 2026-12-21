package multimodal

import (
	"context"
	"encoding/base64"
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

func makeExecutableTestFile(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write %s: %v", path, err)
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
		AudioWavBase64: base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVE")),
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
		AudioWavBase64: base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVE")),
	})
	cancel()
	if blockedErr == nil {
		t.Fatal("expected MLX audio request to block/fail while 10 GiB video exclusive lease is active")
	}

	// 4. Releasing the video lease allows MLX audio to proceed normally.
	videoLease.Release()
	res, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVE")),
	})
	if err != nil || res.Text != "ok" {
		t.Fatalf("expected MLX audio to succeed after video lease release, got res=%+v err=%v", res, err)
	}
}

func TestP1_5_UnloadSpeechNeverInterruptsActiveTtsStreamAndRemoveValidatesFirst(t *testing.T) {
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

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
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

	close(releaseSecondChunk)
	if sErr := <-streamDone; sErr != nil {
		t.Fatalf("expected TTS stream to finish cleanly without unexpected EOF, got %v", sErr)
	}
	if len(gotPCM) != 8 {
		t.Fatalf("expected 8 PCM bytes, got %d", len(gotPCM))
	}
}

func TestP1_6_ColdStartRechecksHardwareAccelGenAndDiscardsStaleWorker(t *testing.T) {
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
		_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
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
		_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	}))
	defer srv.Close()

	macProv, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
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
