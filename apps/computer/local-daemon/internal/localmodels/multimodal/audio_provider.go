package multimodal

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	// EngineSherpaONNX identifies the cross-platform Sherpa-ONNX audio runtime.
	EngineSherpaONNX = "sherpa-onnx"
	// EngineMLXAudio identifies the Apple Silicon Metal MLX Audio runtime.
	EngineMLXAudio = "mlx-audio"

	// ModelIDKokoroV11 is Kokoro v1.1 bilingual ZH/EN TTS via Sherpa-ONNX.
	ModelIDKokoroV11 = "lx-kokoro-v1.1-multi"
	// ModelIDFunASRNano is FunASR Nano INT8 ASR via Sherpa-ONNX.
	ModelIDFunASRNano = "lx-funasr-nano-int8"
	// ModelIDQwen3ASR8Bit is Qwen3-ASR 1.7B 8-bit MLX ASR on Apple Silicon.
	ModelIDQwen3ASR8Bit = "lx-qwen3-asr-1.7b-8bit"
	// ModelIDQwen3TTSCustomVoice is Qwen3-TTS 0.6B CustomVoice 8-bit MLX TTS on Apple Silicon.
	ModelIDQwen3TTSCustomVoice = "lx-qwen3-tts-0.6b-customvoice"

	audioWorkerReadyTimeout   = 45 * time.Second
	audioHTTPTimeout          = 180 * time.Second
	audioWorkerStopGrace      = 3 * time.Second
	audioDefaultIdleSeconds   = 600
	audioMaxWavResponseBytes  = 2_600_000
	audioMaxStreamChunkBytes  = 32 * 1024
	audioMaxStreamTotalBytes  = 32 << 20
	audioMaxJSONResponseBytes = 4 << 20
	audioConfigFileName       = "audio_voice_config.json"
	audioWorkersDirName       = "audio-workers"
	audioPollProgressInterval = 1200 * time.Millisecond
)

// IsAudioEngineID reports whether engineID is one of the Phase 3 audio engines.
func IsAudioEngineID(engineID string) bool {
	switch strings.TrimSpace(engineID) {
	case EngineSherpaONNX, EngineMLXAudio:
		return true
	default:
		return false
	}
}

// IsAudioModelID reports whether modelID is one of the Phase 3 lx-* voice models.
func IsAudioModelID(modelID string) bool {
	switch strings.TrimSpace(modelID) {
	case ModelIDKokoroV11, ModelIDFunASRNano, ModelIDQwen3ASR8Bit, ModelIDQwen3TTSCustomVoice:
		return true
	default:
		return false
	}
}

// IsAudioSpeechModelID reports whether modelID is one of the Phase 3 lx-* ASR models.
func IsAudioSpeechModelID(modelID string) bool {
	switch strings.TrimSpace(modelID) {
	case ModelIDFunASRNano, ModelIDQwen3ASR8Bit:
		return true
	default:
		return false
	}
}

// IsAudioTtsModelID reports whether modelID is one of the Phase 3 lx-* TTS models.
func IsAudioTtsModelID(modelID string) bool {
	switch strings.TrimSpace(modelID) {
	case ModelIDKokoroV11, ModelIDQwen3TTSCustomVoice:
		return true
	default:
		return false
	}
}

func audioModelStagingSpec(baseDir, modelID string) (parentDir, trustedRoot, prefix string, ok bool) {
	switch modelID {
	case ModelIDKokoroV11:
		return filepath.Join(baseDir, "multimodal", EngineSherpaONNX), baseDir, ".kokoro-multi-lang-v1_1.tmp-", true
	case ModelIDFunASRNano:
		return filepath.Join(baseDir, "multimodal", EngineSherpaONNX), baseDir, ".sherpa-onnx-funasr-nano-int8-2025-12-30.tmp-", true
	case ModelIDQwen3ASR8Bit:
		return filepath.Join(baseDir, "multimodal", EngineMLXAudio), baseDir, ".Qwen3-ASR-1.7B-8bit.tmp-", true
	case ModelIDQwen3TTSCustomVoice:
		return filepath.Join(baseDir, "multimodal", EngineMLXAudio), baseDir, ".Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit.tmp-", true
	default:
		return "", "", "", false
	}
}

func audioManagedBinDirs(toolsDir, binSubdir string) []string {
	return []string{
		filepath.Join(toolsDir, "multimodal", EngineSherpaONNX, "venv", binSubdir),
		filepath.Join(toolsDir, "multimodal", EngineMLXAudio, "venv", binSubdir),
	}
}

type audioModelCatalogEntry struct {
	ID                string
	Name              string
	Engine            string
	Role              string // "asr" or "tts"
	UpstreamRepoID    string
	DirName           string
	License           string
	LicenseURL        string
	Languages         []string
	LanguageCount     uint64
	QualityRating     string
	DiskSizeBytes     uint64
	RamEstimateBytes  uint64
	VramEstimateBytes uint64
	GpuSupported      bool
	AppleSiliconOnly  bool
	SampleRate        uint64
	Streaming         bool
	DefaultVoice      string
	Voices            []wire.LocalTtsVoice
	PlatformHint      string
}

func kokoroV11CatalogVoices() []wire.LocalTtsVoice {
	return []wire.LocalTtsVoice{
		{ID: "lx_kokoro_zf_001", Name: "Xiaomei (ZH/EN Female)", Language: "zh", Gender: "female"},
		{ID: "lx_kokoro_zf_002", Name: "Xiaoxue (ZH/EN Soft)", Language: "zh", Gender: "female"},
		{ID: "lx_kokoro_zf_003", Name: "Xiaolin (ZH/EN Clear)", Language: "zh", Gender: "female"},
		{ID: "lx_kokoro_zm_009", Name: "Yunfei (ZH/EN Male)", Language: "zh", Gender: "male"},
		{ID: "lx_kokoro_zm_010", Name: "Yunyang (ZH/EN News)", Language: "zh", Gender: "male"},
		{ID: "lx_kokoro_af_maple", Name: "Maple (US Female)", Language: "en", Gender: "female"},
		{ID: "lx_kokoro_af_sol", Name: "Sol (US Female Warm)", Language: "en", Gender: "female"},
		{ID: "lx_kokoro_bf_vale", Name: "Vale (UK Female)", Language: "en", Gender: "female"},
	}
}

func qwen3TtsCatalogVoices() []wire.LocalTtsVoice {
	return []wire.LocalTtsVoice{
		{ID: "vivian", Name: "Vivian (ZH Bright Female)", Language: "zh", Gender: "female"},
		{ID: "serena", Name: "Serena (ZH Warm Female)", Language: "zh", Gender: "female"},
		{ID: "uncle_fu", Name: "Uncle Fu (ZH Deep Male)", Language: "zh", Gender: "male"},
		{ID: "dylan", Name: "Dylan (Beijing Male)", Language: "zh", Gender: "male"},
		{ID: "eric", Name: "Eric (Sichuan Male)", Language: "zh", Gender: "male"},
		{ID: "ryan", Name: "Ryan (EN Dynamic Male)", Language: "en", Gender: "male"},
		{ID: "aiden", Name: "Aiden (EN Clear Male)", Language: "en", Gender: "male"},
		{ID: "ono_anna", Name: "Ono Anna (JA Female)", Language: "ja", Gender: "female"},
		{ID: "sohee", Name: "Sohee (KO Female)", Language: "ko", Gender: "female"},
	}
}

var audioModelCatalog = []audioModelCatalogEntry{
	{
		ID:                ModelIDFunASRNano,
		Name:              "FunASR Nano",
		Engine:            EngineSherpaONNX,
		Role:              "asr",
		UpstreamRepoID:    "csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
		DirName:           "sherpa-onnx-funasr-nano-int8-2025-12-30",
		License:           "Apache-2.0",
		LicenseURL:        "https://huggingface.co/csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
		Languages:         []string{"zh", "en", "ja", "ko", "yue"},
		LanguageCount:     5,
		QualityRating:     "fast-cjk",
		DiskSizeBytes:     1_009_700_000,
		RamEstimateBytes:  1_288_490_188,
		VramEstimateBytes: 0,
		GpuSupported:      true,
		AppleSiliconOnly:  false,
	},
	{
		ID:                ModelIDQwen3ASR8Bit,
		Name:              "Qwen3-ASR 1.7B (8-bit)",
		Engine:            EngineMLXAudio,
		Role:              "asr",
		UpstreamRepoID:    "Qwen/Qwen3-ASR-1.7B-hf",
		DirName:           "Qwen3-ASR-1.7B-8bit",
		License:           "Apache-2.0",
		LicenseURL:        "https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf",
		Languages:         []string{"zh", "en", "ja", "ko", "fr", "de", "es", "ru", "ar", "pt", "it"},
		LanguageCount:     30,
		QualityRating:     "high-multilingual",
		DiskSizeBytes:     2_467_900_000,
		RamEstimateBytes:  3_400_000_000,
		VramEstimateBytes: 3_400_000_000,
		GpuSupported:      true,
		AppleSiliconOnly:  true,
		PlatformHint:      "Requires Apple Silicon macOS (darwin/arm64); use FunASR Nano on other platforms.",
	},
	{
		ID:                ModelIDKokoroV11,
		Name:              "Kokoro v1.1 (ZH/EN)",
		Engine:            EngineSherpaONNX,
		Role:              "tts",
		UpstreamRepoID:    "csukuangfj/kokoro-multi-lang-v1_1",
		DirName:           "kokoro-multi-lang-v1_1",
		License:           "Apache-2.0",
		LicenseURL:        "https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_1",
		Languages:         []string{"zh", "en"},
		LanguageCount:     2,
		DiskSizeBytes:     426_600_000,
		RamEstimateBytes:  805_306_368,
		VramEstimateBytes: 0,
		GpuSupported:      true,
		AppleSiliconOnly:  false,
		SampleRate:        24000,
		Streaming:         true,
		DefaultVoice:      "lx_kokoro_zf_001",
		Voices:            kokoroV11CatalogVoices(),
	},
	{
		ID:                ModelIDQwen3TTSCustomVoice,
		Name:              "Qwen3-TTS CustomVoice (8-bit)",
		Engine:            EngineMLXAudio,
		Role:              "tts",
		UpstreamRepoID:    "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
		DirName:           "Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit",
		License:           "Apache-2.0",
		LicenseURL:        "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
		Languages:         []string{"zh", "en", "ja", "ko", "de", "fr", "es", "ru", "it", "pt"},
		LanguageCount:     10,
		DiskSizeBytes:     1_973_600_000,
		RamEstimateBytes:  2_800_000_000,
		VramEstimateBytes: 2_800_000_000,
		GpuSupported:      true,
		AppleSiliconOnly:  true,
		SampleRate:        24000,
		Streaming:         true,
		DefaultVoice:      "vivian",
		Voices:            qwen3TtsCatalogVoices(),
		PlatformHint:      "Requires Apple Silicon macOS (darwin/arm64); use Kokoro v1.1 on other platforms.",
	},
}

func lookupAudioCatalog(modelID string) (audioModelCatalogEntry, bool) {
	trimmed := strings.TrimSpace(modelID)
	for _, entry := range audioModelCatalog {
		if entry.ID == trimmed {
			return entry, true
		}
	}
	return audioModelCatalogEntry{}, false
}

// AudioVoiceConfig stores persisted user selection for lx-* voice models.
type AudioVoiceConfig struct {
	SpeechModelID        string  `json:"speech_model_id,omitempty"`
	SpeechLanguage       string  `json:"speech_language,omitempty"`
	SpeechKeepLoadedSecs int64   `json:"speech_keep_loaded_seconds,omitempty"`
	TtsModelID           string  `json:"tts_model_id,omitempty"`
	TtsVoice             string  `json:"tts_voice,omitempty"`
	TtsSpeed             float64 `json:"tts_speed,omitempty"`
	TtsLanguage          string  `json:"tts_language,omitempty"`
	TtsKeepLoadedSecs    int64   `json:"tts_keep_loaded_seconds,omitempty"`
	UseGPU               *bool   `json:"use_gpu,omitempty"`
}

// AudioProviderConfig configures an AudioProvider instance.
type AudioProviderConfig struct {
	Manager            *Manager
	StateDirectory     string
	BaseDirectory      string
	ToolsDirectory     string
	PythonPath         string
	PythonResolver     func() string
	Arbiter            *MemoryArbiter
	OnSpeechChanged    func()
	OnTtsChanged       func()
	HTTPClient         *http.Client
	IdleTimeoutSeconds int64
	HostGOOS           string
	HostGOARCH         string
	Now                func() time.Time
	// WorkerStarter overrides subprocess launch in deterministic unit tests.
	WorkerStarter func(ctx context.Context, engine string, useGPU bool) (*managedAudioWorker, error)
}

type managedAudioWorker struct {
	engine          string
	baseURL         string
	bearerToken     string
	tokenFile       string
	useGPU          bool
	effectiveDevice string
	activeModel     string
	cmd             *exec.Cmd
	done            chan struct{}
	stopFn          func()
}

func (w *managedAudioWorker) alive() bool {
	if w == nil {
		return false
	}
	if w.done == nil {
		return w.baseURL != ""
	}
	select {
	case <-w.done:
		return false
	default:
		return true
	}
}

func (w *managedAudioWorker) stop() {
	if w == nil {
		return
	}
	if w.stopFn != nil {
		w.stopFn()
	}
	if w.cmd != nil && w.done != nil {
		_ = process.Signal(w.cmd, syscall.SIGTERM)
		select {
		case <-w.done:
		case <-time.After(audioWorkerStopGrace):
			_ = process.Signal(w.cmd, syscall.SIGKILL)
			select {
			case <-w.done:
			case <-time.After(2 * time.Second):
			}
		}
	}
	if w.tokenFile != "" {
		_ = os.Remove(w.tokenFile)
	}
}

// AudioProvider manages Phase 3 isolated Sherpa-ONNX and MLX Audio loopback
// voice workers, model downloads, MemoryArbiter coordination, and snapshot
// projection into LocalSpeechSnapshot and LocalTtsSnapshot.
type AudioProvider struct {
	manager       *Manager
	stateDir      string
	arbiter       *MemoryArbiter
	httpClient    *http.Client
	idleSeconds   int64
	hostGOOS      string
	hostGOARCH    string
	now           func() time.Time
	workerStarter func(ctx context.Context, engine string, useGPU bool) (*managedAudioWorker, error)

	cbMu            sync.RWMutex
	onSpeechChanged func()
	onTtsChanged    func()

	mu            sync.Mutex
	closed        bool
	cfg           AudioVoiceConfig
	workers       map[string]*managedAudioWorker
	engineSetup   map[string]bool
	lastSpeechDev string
	lastTtsDev    string
	pollStop      map[string]context.CancelFunc
	wg            sync.WaitGroup
}

func newLoopbackAudioHTTPClient() *http.Client {
	var transport *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		transport = base.Clone()
		transport.Proxy = nil
	} else {
		transport = &http.Transport{Proxy: nil}
	}
	return &http.Client{
		Timeout:   audioHTTPTimeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// NewAudioProvider creates a Phase 3 voice engine provider backed by multimodal.Manager.
func NewAudioProvider(opts AudioProviderConfig) (*AudioProvider, error) {
	mgr := opts.Manager
	stateDir := strings.TrimSpace(opts.StateDirectory)
	if mgr == nil {
		if stateDir == "" {
			return nil, errors.New("audio provider requires manager or state directory")
		}
		var err error
		mgr, err = NewManager(ManagerConfig{
			StateDirectory: stateDir,
			BaseDirectory:  opts.BaseDirectory,
			ToolsDirectory: opts.ToolsDirectory,
			PythonPath:     opts.PythonPath,
			PythonResolver: opts.PythonResolver,
		})
		if err != nil {
			return nil, err
		}
	}
	if stateDir == "" {
		stateDir = mgr.stateDir
	}
	client := opts.HTTPClient
	if client == nil {
		client = newLoopbackAudioHTTPClient()
	}
	idleSecs := opts.IdleTimeoutSeconds
	if idleSecs <= 0 {
		idleSecs = audioDefaultIdleSeconds
	}
	goos := strings.TrimSpace(opts.HostGOOS)
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := strings.TrimSpace(opts.HostGOARCH)
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	p := &AudioProvider{
		manager:         mgr,
		stateDir:        filepath.Clean(stateDir),
		arbiter:         opts.Arbiter,
		httpClient:      client,
		idleSeconds:     idleSecs,
		hostGOOS:        goos,
		hostGOARCH:      goarch,
		now:             nowFn,
		workerStarter:   opts.WorkerStarter,
		onSpeechChanged: opts.OnSpeechChanged,
		onTtsChanged:    opts.OnTtsChanged,
		cfg: AudioVoiceConfig{
			SpeechLanguage:       "auto",
			SpeechKeepLoadedSecs: 900,
			TtsSpeed:             1.0,
			TtsLanguage:          "auto",
			TtsKeepLoadedSecs:    600,
		},
		workers:     make(map[string]*managedAudioWorker),
		engineSetup: make(map[string]bool),
		pollStop:    make(map[string]context.CancelFunc),
	}
	p.loadConfig()
	return p, nil
}

// SetChangeCallbacks attaches snapshot publish callbacks after Daemon construction.
func (p *AudioProvider) SetChangeCallbacks(onSpeech, onTts func()) {
	if p == nil {
		return
	}
	p.cbMu.Lock()
	p.onSpeechChanged = onSpeech
	p.onTtsChanged = onTts
	p.cbMu.Unlock()
}

func (p *AudioProvider) notifySpeechChanged() {
	if p == nil {
		return
	}
	p.cbMu.RLock()
	fn := p.onSpeechChanged
	p.cbMu.RUnlock()
	if fn != nil {
		fn()
	}
}

func (p *AudioProvider) notifyTtsChanged() {
	if p == nil {
		return
	}
	p.cbMu.RLock()
	fn := p.onTtsChanged
	p.cbMu.RUnlock()
	if fn != nil {
		fn()
	}
}

func (p *AudioProvider) isAppleSiliconHost() bool {
	return strings.EqualFold(p.hostGOOS, "darwin") && strings.EqualFold(p.hostGOARCH, "arm64")
}

func (p *AudioProvider) isModelSupportedOnHost(entry audioModelCatalogEntry) bool {
	if entry.AppleSiliconOnly {
		return p.isAppleSiliconHost()
	}
	switch strings.ToLower(p.hostGOOS) {
	case "darwin":
		return strings.EqualFold(p.hostGOARCH, "arm64") || strings.EqualFold(p.hostGOARCH, "amd64")
	case "linux":
		return strings.EqualFold(p.hostGOARCH, "amd64") || strings.EqualFold(p.hostGOARCH, "arm64")
	case "windows":
		return strings.EqualFold(p.hostGOARCH, "amd64")
	default:
		return false
	}
}

func (p *AudioProvider) effectiveHardwareAccelEnabled() bool {
	if p == nil {
		return true
	}
	accel := GetHardwareAccel(p.stateDir)
	return accel.Enabled
}

// ReloadHardwareAccel restarts Sherpa-ONNX when hardware acceleration preference
// changes so the worker re-initializes ONNX Runtime with CoreML/CUDA or CPU.
// MLX Audio remains pinned on Apple Silicon Metal.
func (p *AudioProvider) ReloadHardwareAccel(enabled bool) {
	if p == nil {
		return
	}
	p.mu.Lock()
	val := enabled
	p.cfg.UseGPU = &val
	w := p.workers[EngineSherpaONNX]
	if w != nil && w.useGPU != enabled {
		delete(p.workers, EngineSherpaONNX)
	} else {
		w = nil
	}
	p.saveConfigLocked()
	p.mu.Unlock()
	if w != nil {
		w.stop()
	}
	p.notifySpeechChanged()
	p.notifyTtsChanged()
}

// ActiveSpeechModelID returns the configured lx-* ASR model ID if one is selected.
func (p *AudioProvider) ActiveSpeechModelID() string {
	if p == nil {
		return ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cfg.SpeechModelID
}

// ActiveTtsModelID returns the configured lx-* TTS model ID if one is selected.
func (p *AudioProvider) ActiveTtsModelID() string {
	if p == nil {
		return ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cfg.TtsModelID
}

// ShouldHandleSpeechTranscribe reports whether a transcribe call should route to AudioProvider.
func (p *AudioProvider) ShouldHandleSpeechTranscribe(modelID string) bool {
	if p == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed != "" {
		return IsAudioSpeechModelID(trimmed)
	}
	return IsAudioSpeechModelID(p.ActiveSpeechModelID())
}

// ShouldHandleTtsSynthesize reports whether a TTS synthesize/stream call should route to AudioProvider.
func (p *AudioProvider) ShouldHandleTtsSynthesize(modelID string) bool {
	if p == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed != "" {
		return IsAudioTtsModelID(trimmed)
	}
	return IsAudioTtsModelID(p.ActiveTtsModelID())
}

func (p *AudioProvider) configPath() string {
	if p == nil || p.stateDir == "" {
		return ""
	}
	return filepath.Join(p.stateDir, hardwareAccelDirName, audioConfigFileName)
}

func (p *AudioProvider) loadConfig() {
	path := p.configPath()
	if path == "" || ensureNoSymlinkPath(p.stateDir, path) != nil {
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 || len(raw) > 64*1024 {
		return
	}
	var loaded AudioVoiceConfig
	if json.Unmarshal(raw, &loaded) != nil {
		return
	}
	if loaded.SpeechModelID != "" && !IsAudioSpeechModelID(loaded.SpeechModelID) {
		loaded.SpeechModelID = ""
	}
	if loaded.TtsModelID != "" && !IsAudioTtsModelID(loaded.TtsModelID) {
		loaded.TtsModelID = ""
	}
	if loaded.SpeechLanguage == "" {
		loaded.SpeechLanguage = "auto"
	}
	if loaded.TtsLanguage == "" {
		loaded.TtsLanguage = "auto"
	}
	if loaded.TtsSpeed < 0.5 || loaded.TtsSpeed > 2.0 {
		loaded.TtsSpeed = 1.0
	}
	if loaded.SpeechKeepLoadedSecs == 0 {
		loaded.SpeechKeepLoadedSecs = 900
	}
	if loaded.TtsKeepLoadedSecs == 0 {
		loaded.TtsKeepLoadedSecs = 600
	}
	p.cfg = loaded
}

func (p *AudioProvider) saveConfigLocked() {
	path := p.configPath()
	if path == "" || ensureNoSymlinkPath(p.stateDir, path) != nil {
		return
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	data, err := json.MarshalIndent(p.cfg, "", "  ")
	if err != nil {
		return
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, ".audio-voice-config-*.tmp")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	if runtime.GOOS != "windows" {
		_ = tmp.Chmod(0o600)
	}
	_, wErr := tmp.Write(data)
	cErr := tmp.Close()
	if wErr != nil || cErr != nil {
		_ = os.Remove(tmpName)
		return
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
	}
}

func (p *AudioProvider) probeStatus(ctx context.Context) (ManagerStatus, bool) {
	if p == nil || p.manager == nil {
		return ManagerStatus{}, false
	}
	status, err := p.manager.Status(ctx)
	if err != nil {
		return ManagerStatus{}, false
	}
	return status, true
}

func mapManagedStateToSpeechState(ms ManagedModelStatus, engineSettingUp, workerLoaded bool) string {
	if engineSettingUp {
		return "downloading"
	}
	switch ms.State {
	case "downloading":
		return "downloading"
	case "installed":
		if workerLoaded {
			return "loaded"
		}
		return "idle"
	case "failed":
		return "failed"
	default:
		return "absent"
	}
}

func buildWireDownloadProgress(job *ManagerJobInfo) *wire.LocalSpeechDownloadProgress {
	if job == nil || job.Status != "running" {
		return nil
	}
	step := "download"
	if strings.EqualFold(job.Phase, "verify") {
		step = "verify"
	}
	done := uint64(0)
	if job.DoneBytes > 0 {
		done = uint64(job.DoneBytes)
	}
	total := uint64(0)
	if job.TotalBytes > 0 {
		total = uint64(job.TotalBytes)
	}
	bps := uint64(0)
	if job.BytesPerSecond > 0 {
		bps = uint64(job.BytesPerSecond)
	}
	return &wire.LocalSpeechDownloadProgress{
		Step:           step,
		DoneBytes:      done,
		TotalBytes:     total,
		BytesPerSecond: bps,
		Source:         job.Source,
	}
}

// MergeSpeechSnapshot injects the Phase 3 lx-* ASR models into an upstream
// LocalSpeechSnapshot without mutating the caller's slice.
func (p *AudioProvider) MergeSpeechSnapshot(ctx context.Context, base wire.LocalSpeechSnapshot) wire.LocalSpeechSnapshot {
	if p == nil {
		return base
	}
	status, hasStatus := p.probeStatus(ctx)
	modelsByID := make(map[string]ManagedModelStatus, len(status.Models))
	enginesByID := make(map[string]ManagedEngineStatus, len(status.Engines))
	if hasStatus {
		for _, m := range status.Models {
			modelsByID[m.ID] = m
		}
		for _, e := range status.Engines {
			enginesByID[e.ID] = e
		}
	}

	p.mu.Lock()
	activeCfgID := p.cfg.SpeechModelID
	lang := p.cfg.SpeechLanguage
	keepSecs := p.cfg.SpeechKeepLoadedSecs
	useGPU := p.effectiveHardwareAccelEnabled()
	setupMap := make(map[string]bool, len(p.engineSetup))
	for k, v := range p.engineSetup {
		setupMap[k] = v
	}
	loadedMap := make(map[string]string, len(p.workers))
	for eng, w := range p.workers {
		if w != nil && w.alive() {
			loadedMap[eng] = w.activeModel
		}
	}
	lastDev := p.lastSpeechDev
	p.mu.Unlock()

	existing := make(map[string]struct{}, len(base.Models))
	merged := make([]wire.LocalSpeechModel, 0, len(base.Models)+2)
	for _, m := range base.Models {
		existing[m.ID] = struct{}{}
		merged = append(merged, m)
	}

	var activeWorkerEngine string
	var activeWorkerLoaded bool
	for _, entry := range audioModelCatalog {
		if entry.Role != "asr" {
			continue
		}
		if _, dup := existing[entry.ID]; dup {
			continue
		}
		ms := modelsByID[entry.ID]
		engStatus := enginesByID[entry.Engine]
		engSettingUp := setupMap[entry.ID] || (engStatus.State == "installing" && ms.State == "downloading")
		workerLoaded := loadedMap[entry.Engine] == entry.ID
		state := mapManagedStateToSpeechState(ms, engSettingUp, workerLoaded)
		diskBytes := entry.DiskSizeBytes
		if ms.Installed && ms.DiskBytes > 0 {
			diskBytes = uint64(ms.DiskBytes)
		}
		notice := entry.UpstreamRepoID
		if !p.isModelSupportedOnHost(entry) && entry.PlatformHint != "" {
			notice = entry.UpstreamRepoID + " — " + entry.PlatformHint
		}
		active := activeCfgID == entry.ID
		if active {
			activeWorkerEngine = entry.Engine
			activeWorkerLoaded = workerLoaded
		}
		row := wire.LocalSpeechModel{
			ID:                entry.ID,
			Name:              entry.Name,
			Engine:            entry.Engine,
			Languages:         append([]string(nil), entry.Languages...),
			LanguageCount:     entry.LanguageCount,
			QualityRating:     entry.QualityRating,
			License:           entry.License,
			LicenseURL:        entry.LicenseURL,
			CommercialNotice:  notice,
			DiskSizeBytes:     diskBytes,
			VramEstimateBytes: entry.VramEstimateBytes,
			RamEstimateBytes:  entry.RamEstimateBytes,
			GpuSupported:      entry.GpuSupported,
			State:             state,
			Active:            active,
			Download:          buildWireDownloadProgress(ms.Job),
		}
		if ms.Error != nil && ms.Error.Code != "" {
			row.Error = &wire.LocalSpeechError{Code: ms.Error.Code, Message: ms.Error.Message}
		}
		merged = append(merged, row)
	}

	out := base
	out.Models = merged
	if !out.Available && len(out.Models) > 0 {
		out.Available = true
		out.Reason = nil
	}
	if strings.TrimSpace(out.ObservedAt) == "" {
		out.ObservedAt = p.now().UTC().Format(time.RFC3339Nano)
	}
	if activeCfgID != "" {
		out.Config = &wire.LocalSpeechConfig{
			ModelID:           activeCfgID,
			UseGpu:            useGPU,
			KeepLoadedSeconds: keepSecs,
			Language:          lang,
		}
		reqDev := "cpu"
		if useGPU || activeWorkerEngine == EngineMLXAudio {
			reqDev = "gpu"
		}
		effDev := lastDev
		if activeWorkerEngine == EngineMLXAudio {
			effDev = "metal"
		} else if effDev == "" {
			if useGPU && p.isAppleSiliconHost() {
				effDev = "metal"
			} else {
				effDev = "cpu"
			}
		}
		rtState := "standby"
		if activeWorkerLoaded {
			rtState = "loaded"
		}
		out.Runtime = &wire.LocalSpeechRuntime{
			Running:           activeWorkerLoaded,
			State:             rtState,
			ActiveModel:       activeCfgID,
			Engine:            activeWorkerEngine,
			RequestedDevice:   reqDev,
			EffectiveDevice:   effDev,
			KeepLoadedSeconds: keepSecs,
		}
	}
	return out
}

// MergeTtsSnapshot injects the Phase 3 lx-* TTS models into an upstream
// LocalTtsSnapshot without mutating the caller's slice.
func (p *AudioProvider) MergeTtsSnapshot(ctx context.Context, base wire.LocalTtsSnapshot) wire.LocalTtsSnapshot {
	if p == nil {
		return base
	}
	status, hasStatus := p.probeStatus(ctx)
	modelsByID := make(map[string]ManagedModelStatus, len(status.Models))
	enginesByID := make(map[string]ManagedEngineStatus, len(status.Engines))
	if hasStatus {
		for _, m := range status.Models {
			modelsByID[m.ID] = m
		}
		for _, e := range status.Engines {
			enginesByID[e.ID] = e
		}
	}

	p.mu.Lock()
	activeCfgID := p.cfg.TtsModelID
	activeVoice := p.cfg.TtsVoice
	speed := p.cfg.TtsSpeed
	lang := p.cfg.TtsLanguage
	keepSecs := p.cfg.TtsKeepLoadedSecs
	useGPU := p.effectiveHardwareAccelEnabled()
	setupMap := make(map[string]bool, len(p.engineSetup))
	for k, v := range p.engineSetup {
		setupMap[k] = v
	}
	loadedMap := make(map[string]string, len(p.workers))
	for eng, w := range p.workers {
		if w != nil && w.alive() {
			loadedMap[eng] = w.activeModel
		}
	}
	lastDev := p.lastTtsDev
	p.mu.Unlock()

	existing := make(map[string]struct{}, len(base.Models))
	merged := make([]wire.LocalTtsModel, 0, len(base.Models)+2)
	for _, m := range base.Models {
		existing[m.ID] = struct{}{}
		merged = append(merged, m)
	}

	var activeWorkerEngine string
	var activeWorkerLoaded bool
	for _, entry := range audioModelCatalog {
		if entry.Role != "tts" {
			continue
		}
		if _, dup := existing[entry.ID]; dup {
			continue
		}
		ms := modelsByID[entry.ID]
		engStatus := enginesByID[entry.Engine]
		engSettingUp := setupMap[entry.ID] || (engStatus.State == "installing" && ms.State == "downloading")
		workerLoaded := loadedMap[entry.Engine] == entry.ID
		state := mapManagedStateToSpeechState(ms, engSettingUp, workerLoaded)
		diskBytes := entry.DiskSizeBytes
		if ms.Installed && ms.DiskBytes > 0 {
			diskBytes = uint64(ms.DiskBytes)
		}
		notice := entry.UpstreamRepoID
		if !p.isModelSupportedOnHost(entry) && entry.PlatformHint != "" {
			notice = entry.UpstreamRepoID + " — " + entry.PlatformHint
		}
		active := activeCfgID == entry.ID
		if active {
			activeWorkerEngine = entry.Engine
			activeWorkerLoaded = workerLoaded
		}
		sr := entry.SampleRate
		vc := uint64(len(entry.Voices))
		streaming := entry.Streaming
		row := wire.LocalTtsModel{
			ID:                entry.ID,
			Name:              entry.Name,
			Engine:            entry.Engine,
			Languages:         append([]string(nil), entry.Languages...),
			LanguageCount:     entry.LanguageCount,
			License:           entry.License,
			LicenseURL:        entry.LicenseURL,
			CommercialNotice:  notice,
			DiskSizeBytes:     diskBytes,
			VramEstimateBytes: entry.VramEstimateBytes,
			RamEstimateBytes:  entry.RamEstimateBytes,
			GpuSupported:      entry.GpuSupported,
			Streaming:         &streaming,
			SampleRate:        &sr,
			DefaultVoice:      entry.DefaultVoice,
			VoiceCount:        &vc,
			Voices:            append([]wire.LocalTtsVoice(nil), entry.Voices...),
			State:             state,
			Active:            active,
			Download:          buildWireDownloadProgress(ms.Job),
		}
		if ms.Error != nil && ms.Error.Code != "" {
			row.Error = &wire.LocalSpeechError{Code: ms.Error.Code, Message: ms.Error.Message}
		}
		merged = append(merged, row)
	}

	out := base
	out.Models = merged
	if !out.Available && len(out.Models) > 0 {
		out.Available = true
		out.Reason = nil
	}
	if strings.TrimSpace(out.ObservedAt) == "" {
		out.ObservedAt = p.now().UTC().Format(time.RFC3339Nano)
	}
	if activeCfgID != "" {
		out.Config = &wire.LocalTtsConfig{
			ModelID:           activeCfgID,
			Voice:             activeVoice,
			Speed:             speed,
			ResponseFormat:    "wav",
			UseGpu:            useGPU,
			KeepLoadedSeconds: keepSecs,
			Language:          lang,
		}
		reqDev := "cpu"
		if useGPU || activeWorkerEngine == EngineMLXAudio {
			reqDev = "gpu"
		}
		effDev := lastDev
		if activeWorkerEngine == EngineMLXAudio {
			effDev = "metal"
		} else if effDev == "" {
			if useGPU && p.isAppleSiliconHost() {
				effDev = "metal"
			} else {
				effDev = "cpu"
			}
		}
		rtState := "standby"
		if activeWorkerLoaded {
			rtState = "loaded"
		}
		out.Runtime = &wire.LocalTtsRuntime{
			Running:           activeWorkerLoaded,
			State:             rtState,
			ActiveModel:       activeCfgID,
			DefaultVoice:      activeVoice,
			Engine:            activeWorkerEngine,
			RequestedDevice:   reqDev,
			EffectiveDevice:   effDev,
			KeepLoadedSeconds: keepSecs,
		}
	}
	return out
}

func mapManagerErrToSpeechRefusal(err error) *wire.LocalSpeechActionRefusal {
	if err == nil {
		return nil
	}
	var actErr *ManagerActionError
	if errors.As(err, &actErr) {
		return &wire.LocalSpeechActionRefusal{
			Code:   normalizeSpeechRefusalCode(actErr.Code),
			Detail: actErr.Message,
		}
	}
	return &wire.LocalSpeechActionRefusal{Code: "TOOL_FAILED", Detail: err.Error()}
}

func mapManagerErrToTtsRefusal(err error) *wire.LocalTtsActionRefusal {
	if err == nil {
		return nil
	}
	var actErr *ManagerActionError
	if errors.As(err, &actErr) {
		return &wire.LocalTtsActionRefusal{
			Code:   normalizeSpeechRefusalCode(actErr.Code),
			Detail: actErr.Message,
		}
	}
	return &wire.LocalTtsActionRefusal{Code: "TOOL_FAILED", Detail: err.Error()}
}

func normalizeSpeechRefusalCode(code string) string {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "MODEL_UNKNOWN", "INVALID_STATE", "JOB_RUNNING", "DISK_INSUFFICIENT",
		"MEMORY_INSUFFICIENT", "PLATFORM_UNSUPPORTED", "DOWNLOAD_FAILED",
		"CHECKSUM_MISMATCH", "NETWORK_UNAVAILABLE", "CANCELLED", "VOICE_UNKNOWN":
		return strings.ToUpper(strings.TrimSpace(code))
	case airgap.ErrorCodeBlocked:
		return "NETWORK_UNAVAILABLE"
	default:
		return "TOOL_FAILED"
	}
}

// ActSpeech handles local_speech_action commands targeting lx-* ASR models
// (and global configure/unload/refresh hooks).
func (p *AudioProvider) ActSpeech(ctx context.Context, action localmodels.SpeechAction, deadline time.Time) (*wire.LocalSpeechActionRefusal, bool) {
	if p == nil {
		return &wire.LocalSpeechActionRefusal{Code: localmodels.CodeToolNotInstalled}, true
	}
	runCtx := ctx
	var cancel context.CancelFunc
	if !deadline.IsZero() {
		runCtx, cancel = context.WithDeadline(ctx, deadline)
		defer cancel()
	}

	switch action.Name {
	case localmodels.SpeechActionRefresh:
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionUnload:
		p.UnloadAll()
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionConfigure:
		p.mu.Lock()
		if IsAudioSpeechModelID(action.Model) {
			p.cfg.SpeechModelID = action.Model
		} else if action.Model != "" {
			// User selected a non-lx upstream model; clear our active lx selection.
			p.cfg.SpeechModelID = ""
		}
		if action.Language != "" {
			p.cfg.SpeechLanguage = action.Language
		}
		if action.KeepLoadedSeconds != nil {
			p.cfg.SpeechKeepLoadedSecs = *action.KeepLoadedSeconds
		}
		if action.UseGPU != nil {
			v := *action.UseGPU
			p.cfg.UseGPU = &v
		}
		p.saveConfigLocked()
		p.mu.Unlock()
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionDownload:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "asr" {
			return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if !p.isModelSupportedOnHost(entry) {
			return &wire.LocalSpeechActionRefusal{
				Code:   "PLATFORM_UNSUPPORTED",
				Detail: entry.PlatformHint,
			}, true
		}
		if err := p.startModelDownloadWithEngine(runCtx, entry, true); err != nil {
			return mapManagerErrToSpeechRefusal(err), true
		}
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionCancel:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "asr" {
			return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		p.stopProgressPoll(entry.ID)
		_, _ = p.manager.Act(runCtx, ManagerActionRequest{TargetType: "model", TargetID: entry.ID, Action: "cancel"})
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionRemove:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "asr" {
			return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		p.stopWorkerForEngine(entry.Engine)
		if _, err := p.manager.Act(runCtx, ManagerActionRequest{TargetType: "model", TargetID: entry.ID, Action: "remove"}); err != nil {
			return mapManagerErrToSpeechRefusal(err), true
		}
		p.mu.Lock()
		if p.cfg.SpeechModelID == entry.ID {
			p.cfg.SpeechModelID = ""
			p.saveConfigLocked()
		}
		p.mu.Unlock()
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionLoad:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "asr" {
			return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if !p.isModelSupportedOnHost(entry) {
			return &wire.LocalSpeechActionRefusal{Code: "PLATFORM_UNSUPPORTED", Detail: entry.PlatformHint}, true
		}
		if _, err := p.ensureWorker(runCtx, entry); err != nil {
			return mapManagerErrToSpeechRefusal(err), true
		}
		p.mu.Lock()
		p.cfg.SpeechModelID = entry.ID
		p.saveConfigLocked()
		p.mu.Unlock()
		p.notifySpeechChanged()
		return nil, true

	default:
		return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
	}
}

// ActTts handles local_tts_action commands targeting lx-* TTS models
// (and global configure/unload/refresh hooks).
func (p *AudioProvider) ActTts(ctx context.Context, action localmodels.TtsAction, deadline time.Time) (*wire.LocalTtsActionRefusal, bool) {
	if p == nil {
		return &wire.LocalTtsActionRefusal{Code: localmodels.CodeToolNotInstalled}, true
	}
	runCtx := ctx
	var cancel context.CancelFunc
	if !deadline.IsZero() {
		runCtx, cancel = context.WithDeadline(ctx, deadline)
		defer cancel()
	}

	switch action.Name {
	case localmodels.TtsActionRefresh:
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionUnload:
		p.UnloadAll()
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionConfigure:
		p.mu.Lock()
		if IsAudioTtsModelID(action.Model) {
			p.cfg.TtsModelID = action.Model
		} else if action.Model != "" {
			p.cfg.TtsModelID = ""
		}
		if action.Voice != "" {
			p.cfg.TtsVoice = action.Voice
		}
		if action.Speed != nil && *action.Speed >= 0.5 && *action.Speed <= 2.0 {
			p.cfg.TtsSpeed = *action.Speed
		}
		if action.Language != "" {
			p.cfg.TtsLanguage = action.Language
		}
		if action.KeepLoadedSeconds != nil {
			p.cfg.TtsKeepLoadedSecs = *action.KeepLoadedSeconds
		}
		if action.UseGPU != nil {
			v := *action.UseGPU
			p.cfg.UseGPU = &v
		}
		p.saveConfigLocked()
		p.mu.Unlock()
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionDownload:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "tts" {
			return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if !p.isModelSupportedOnHost(entry) {
			return &wire.LocalTtsActionRefusal{
				Code:   "PLATFORM_UNSUPPORTED",
				Detail: entry.PlatformHint,
			}, true
		}
		if err := p.startModelDownloadWithEngine(runCtx, entry, false); err != nil {
			return mapManagerErrToTtsRefusal(err), true
		}
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionCancel:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "tts" {
			return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		p.stopProgressPoll(entry.ID)
		_, _ = p.manager.Act(runCtx, ManagerActionRequest{TargetType: "model", TargetID: entry.ID, Action: "cancel"})
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionRemove:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "tts" {
			return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		p.stopWorkerForEngine(entry.Engine)
		if _, err := p.manager.Act(runCtx, ManagerActionRequest{TargetType: "model", TargetID: entry.ID, Action: "remove"}); err != nil {
			return mapManagerErrToTtsRefusal(err), true
		}
		p.mu.Lock()
		if p.cfg.TtsModelID == entry.ID {
			p.cfg.TtsModelID = ""
			p.cfg.TtsVoice = ""
			p.saveConfigLocked()
		}
		p.mu.Unlock()
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionLoad:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "tts" {
			return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if !p.isModelSupportedOnHost(entry) {
			return &wire.LocalTtsActionRefusal{Code: "PLATFORM_UNSUPPORTED", Detail: entry.PlatformHint}, true
		}
		if _, err := p.ensureWorker(runCtx, entry); err != nil {
			return mapManagerErrToTtsRefusal(err), true
		}
		p.mu.Lock()
		p.cfg.TtsModelID = entry.ID
		p.saveConfigLocked()
		p.mu.Unlock()
		p.notifyTtsChanged()
		return nil, true

	default:
		return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
	}
}

func (p *AudioProvider) startModelDownloadWithEngine(ctx context.Context, entry audioModelCatalogEntry, isSpeech bool) error {
	if airgap.Enabled() {
		return &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: downloading local voice engines or models is blocked.",
		}
	}
	// Ensure isolated engine venv is triggered asynchronously if absent while
	// starting the model download so the user only clicks Download once.
	if st, ok := p.probeStatus(ctx); ok {
		for _, eng := range st.Engines {
			if eng.ID == entry.Engine && !eng.Installed && eng.CanInstall {
				p.mu.Lock()
				p.engineSetup[entry.ID] = true
				p.mu.Unlock()
				if _, engErr := p.manager.Act(ctx, ManagerActionRequest{
					TargetType: "engine",
					TargetID:   entry.Engine,
					Action:     "install",
				}); engErr != nil {
					p.mu.Lock()
					delete(p.engineSetup, entry.ID)
					p.mu.Unlock()
					var actErr *ManagerActionError
					if !errors.As(engErr, &actErr) || actErr.Code != "JOB_RUNNING" {
						return engErr
					}
				}
				break
			}
		}
	}
	if _, err := p.manager.Act(ctx, ManagerActionRequest{
		TargetType: "model",
		TargetID:   entry.ID,
		Action:     "download",
	}); err != nil {
		p.mu.Lock()
		delete(p.engineSetup, entry.ID)
		p.mu.Unlock()
		return err
	}
	p.startProgressPoll(entry.ID, isSpeech)
	return nil
}

func (p *AudioProvider) startProgressPoll(modelID string, isSpeech bool) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	if prev, ok := p.pollStop[modelID]; ok && prev != nil {
		prev()
	}
	pollCtx, cancel := context.WithCancel(context.Background())
	p.pollStop[modelID] = cancel
	p.mu.Unlock()

	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		defer func() {
			p.mu.Lock()
			delete(p.engineSetup, modelID)
			delete(p.pollStop, modelID)
			p.mu.Unlock()
		}()
		ticker := time.NewTicker(audioPollProgressInterval)
		defer ticker.Stop()
		for {
			select {
			case <-pollCtx.Done():
				return
			case <-ticker.C:
				if isSpeech {
					p.notifySpeechChanged()
				} else {
					p.notifyTtsChanged()
				}
				st, ok := p.probeStatus(pollCtx)
				if !ok {
					continue
				}
				stillBusy := false
				for _, m := range st.Models {
					if m.ID == modelID && (m.State == "downloading" || m.State == "removing") {
						stillBusy = true
						break
					}
				}
				if !stillBusy {
					return
				}
			}
		}
	}()
}

func (p *AudioProvider) stopProgressPoll(modelID string) {
	p.mu.Lock()
	cancel := p.pollStop[modelID]
	delete(p.pollStop, modelID)
	delete(p.engineSetup, modelID)
	p.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (p *AudioProvider) engineVenvPython(engineID string) string {
	venvDir := filepath.Join(p.manager.ToolsDirectory(), "multimodal", engineID, "venv")
	if runtime.GOOS == "windows" {
		return filepath.Join(venvDir, "Scripts", "python.exe")
	}
	return filepath.Join(venvDir, "bin", "python")
}

func (p *AudioProvider) modelInstallDir(entry audioModelCatalogEntry) string {
	return filepath.Join(p.manager.BaseDirectory(), "multimodal", entry.Engine, entry.DirName)
}

func (p *AudioProvider) writeWorkerTokenFile(engine string) (token, tokenPath string, err error) {
	var raw [32]byte
	if _, err = rand.Read(raw[:]); err != nil {
		return "", "", fmt.Errorf("generate worker bearer token: %w", err)
	}
	token = hex.EncodeToString(raw[:])
	workersDir := filepath.Join(p.stateDir, hardwareAccelDirName, audioWorkersDirName)
	if err = ensureNoSymlinkPath(p.stateDir, workersDir); err != nil {
		return "", "", err
	}
	if err = os.MkdirAll(workersDir, 0o700); err != nil {
		return "", "", fmt.Errorf("create audio workers dir: %w", err)
	}
	var suffix [6]byte
	_, _ = rand.Read(suffix[:])
	tokenPath = filepath.Join(workersDir, fmt.Sprintf("%s-%s.token", engine, hex.EncodeToString(suffix[:])))
	if err = ensureNoSymlinkPath(p.stateDir, tokenPath); err != nil {
		return "", "", err
	}
	if err = os.WriteFile(tokenPath, []byte(token+"\n"), 0o600); err != nil {
		return "", "", fmt.Errorf("write audio worker token file: %w", err)
	}
	return token, tokenPath, nil
}

func (p *AudioProvider) ensureWorker(ctx context.Context, entry audioModelCatalogEntry) (*managedAudioWorker, error) {
	if !p.isModelSupportedOnHost(entry) {
		return nil, &ManagerActionError{Code: "PLATFORM_UNSUPPORTED", Message: entry.PlatformHint}
	}
	useGPU := p.effectiveHardwareAccelEnabled()
	if entry.Engine == EngineMLXAudio {
		useGPU = true
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Audio provider is closed."}
	}
	if existing := p.workers[entry.Engine]; existing != nil && existing.alive() {
		if entry.Engine != EngineSherpaONNX || existing.useGPU == useGPU {
			p.mu.Unlock()
			return existing, nil
		}
		delete(p.workers, entry.Engine)
		p.mu.Unlock()
		existing.stop()
	} else {
		p.mu.Unlock()
	}

	var (
		worker *managedAudioWorker
		err    error
	)
	if p.workerStarter != nil {
		worker, err = p.workerStarter(ctx, entry.Engine, useGPU)
	} else {
		worker, err = p.spawnWorker(ctx, entry.Engine, useGPU)
	}
	if err != nil {
		return nil, err
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		worker.stop()
		return nil, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Audio provider is closed."}
	}
	if prev := p.workers[entry.Engine]; prev != nil && prev.alive() {
		p.mu.Unlock()
		worker.stop()
		return prev, nil
	}
	p.workers[entry.Engine] = worker
	p.mu.Unlock()
	return worker, nil
}

func (p *AudioProvider) spawnWorker(ctx context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
	venvPy := p.engineVenvPython(engine)
	if !isExecutableFile(venvPy) {
		return nil, &ManagerActionError{
			Code:    "ENGINE_NOT_INSTALLED",
			Message: fmt.Sprintf("Voice engine %s is not installed locally.", engine),
		}
	}
	modDir, err := p.manager.resolveModuleDir()
	if err != nil {
		return nil, &ManagerActionError{Code: "TOOL_FAILED", Message: err.Error()}
	}
	token, tokenPath, err := p.writeWorkerTokenFile(engine)
	if err != nil {
		return nil, &ManagerActionError{Code: "TOOL_FAILED", Message: err.Error()}
	}

	var argv []string
	switch engine {
	case EngineSherpaONNX:
		kokoroEntry, _ := lookupAudioCatalog(ModelIDKokoroV11)
		funasrEntry, _ := lookupAudioCatalog(ModelIDFunASRNano)
		argv = []string{
			"-P", "-m", "localmodels_multimodal.workers.sherpa_audio_server",
			"--token-file", tokenPath,
			"--kokoro-dir", p.modelInstallDir(kokoroEntry),
			"--funasr-dir", p.modelInstallDir(funasrEntry),
			"--state-dir", p.stateDir,
			"--use-gpu", strconv.FormatBool(useGPU),
			"--idle-seconds", strconv.FormatInt(p.idleSeconds, 10),
		}
	case EngineMLXAudio:
		asrEntry, _ := lookupAudioCatalog(ModelIDQwen3ASR8Bit)
		ttsEntry, _ := lookupAudioCatalog(ModelIDQwen3TTSCustomVoice)
		argv = []string{
			"-P", "-m", "localmodels_multimodal.workers.mlx_audio_server",
			"--token-file", tokenPath,
			"--asr-dir", p.modelInstallDir(asrEntry),
			"--tts-dir", p.modelInstallDir(ttsEntry),
			"--idle-seconds", strconv.FormatInt(p.idleSeconds, 10),
		}
	default:
		_ = os.Remove(tokenPath)
		return nil, &ManagerActionError{Code: "ENGINE_UNKNOWN", Message: fmt.Sprintf("Unsupported audio engine: %s", engine)}
	}

	cmd := exec.Command(venvPy, argv...)
	cmd.Dir = modDir
	extraEnv := []string{
		"PYTHONNOUSERSITE=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
		"HF_HUB_OFFLINE=1",
		"TRANSFORMERS_OFFLINE=1",
		"DIFFUSERS_OFFLINE=1",
		"HF_HUB_DISABLE_TELEMETRY=1",
		"NO_PROXY=127.0.0.1,localhost",
		"no_proxy=127.0.0.1,localhost",
	}
	env := buildIsolatedCLIEnv(os.Environ(), extraEnv, venvPy, p.manager.extraPathDirs)
	env = append(
		env,
		"PYTHONPATH="+modDir,
		process.EnvManaged+"=1",
		process.EnvDaemonInstance+"="+process.CurrentDaemonInstanceID(),
		process.EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		process.EnvOperationID+"="+randomMultimodalOpID(),
	)
	cmd.Env = env
	process.Prepare(cmd)

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = os.Remove(tokenPath)
		return nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		_ = os.Remove(tokenPath)
		return nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}

	done := make(chan struct{})
	readyCh := make(chan struct {
		url string
		dev string
		err error
	}, 1)

	go func() {
		defer close(done)
		defer func() { _ = os.Remove(tokenPath) }()
		scanner := bufio.NewScanner(stdoutPipe)
		scanner.Buffer(make([]byte, 4096), 64*1024)
		sentReady := false
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var msg struct {
				Event           string `json:"event"`
				URL             string `json:"url"`
				EffectiveDevice string `json:"effective_device"`
			}
			if json.Unmarshal(line, &msg) == nil && msg.Event == "ready" && strings.HasPrefix(msg.URL, "http://127.0.0.1:") {
				if !sentReady {
					sentReady = true
					readyCh <- struct {
						url string
						dev string
						err error
					}{url: msg.URL, dev: msg.EffectiveDevice}
				}
			}
		}
		_, _ = io.Copy(io.Discard, stdoutPipe)
		waitErr := process.Wait(cmd)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)
		if !sentReady {
			detail := strings.TrimSpace(stderr.String())
			if detail == "" && waitErr != nil {
				detail = waitErr.Error()
			}
			readyCh <- struct {
				url string
				dev string
				err error
			}{err: fmt.Errorf("audio worker %s exited before ready: %s", engine, detail)}
		}
		p.mu.Lock()
		if cur := p.workers[engine]; cur != nil && cur.cmd == cmd {
			delete(p.workers, engine)
		}
		p.mu.Unlock()
	}()

	readyTimer := time.NewTimer(audioWorkerReadyTimeout)
	defer readyTimer.Stop()

	select {
	case res := <-readyCh:
		if res.err != nil {
			_ = process.Signal(cmd, syscall.SIGKILL)
			return nil, &ManagerActionError{Code: "ENGINE_START_FAILED", Message: res.err.Error()}
		}
		return &managedAudioWorker{
			engine:          engine,
			baseURL:         res.url,
			bearerToken:     token,
			tokenFile:       tokenPath,
			useGPU:          useGPU,
			effectiveDevice: res.dev,
			cmd:             cmd,
			done:            done,
		}, nil
	case <-ctx.Done():
		_ = process.Signal(cmd, syscall.SIGKILL)
		return nil, ctx.Err()
	case <-readyTimer.C:
		_ = process.Signal(cmd, syscall.SIGKILL)
		return nil, &ManagerActionError{
			Code:    "ENGINE_START_FAILED",
			Message: fmt.Sprintf("Timed out waiting for %s audio worker to become ready.", engine),
		}
	}
}

func (p *AudioProvider) withArbiterIfNeeded(ctx context.Context, entry audioModelCatalogEntry, fn func(context.Context) error) error {
	if p.arbiter == nil || entry.Engine != EngineMLXAudio {
		return fn(ctx)
	}
	return p.arbiter.WithLease(ctx, LeaseRequest{
		Modality:           ModalityAudio,
		ModelID:            entry.ID,
		EstimatedPeakBytes: entry.RamEstimateBytes,
	}, func(leaseCtx context.Context, _ *Lease) error {
		return fn(leaseCtx)
	})
}

// Transcribe runs local ASR on an lx-* voice model via its loopback worker.
func (p *AudioProvider) Transcribe(ctx context.Context, req localmodels.SpeechTranscribeRequest) (localmodels.SpeechTranscribeResult, error) {
	if p == nil {
		return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
			Code:      localmodels.CodeToolNotInstalled,
			Message:   "Audio provider is unavailable.",
			Retryable: false,
		}
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		modelID = p.ActiveSpeechModelID()
	}
	entry, ok := lookupAudioCatalog(modelID)
	if !ok || entry.Role != "asr" {
		return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
			Code:      "MODEL_UNKNOWN",
			Message:   fmt.Sprintf("Unknown local audio ASR model: %q", modelID),
			Retryable: false,
		}
	}
	wavBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(req.AudioWavBase64))
	if err != nil || len(wavBytes) == 0 {
		return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
			Code:      "INVALID_AUDIO",
			Message:   "Invalid base64 WAV audio payload.",
			Retryable: false,
		}
	}

	var out localmodels.SpeechTranscribeResult
	runErr := p.withArbiterIfNeeded(ctx, entry, func(leaseCtx context.Context) error {
		worker, wErr := p.ensureWorker(leaseCtx, entry)
		if wErr != nil {
			return wErr
		}
		q := url.Values{}
		q.Set("model", entry.ID)
		if strings.TrimSpace(req.Language) != "" {
			q.Set("language", strings.TrimSpace(req.Language))
		}
		endpoint := worker.baseURL + "/v1/asr/transcribe?" + q.Encode()
		httpReq, reqErr := http.NewRequestWithContext(leaseCtx, http.MethodPost, endpoint, bytes.NewReader(wavBytes))
		if reqErr != nil {
			return reqErr
		}
		httpReq.Header.Set("Authorization", "Bearer "+worker.bearerToken)
		httpReq.Header.Set("Content-Type", "audio/wav")

		resp, doErr := p.httpClient.Do(httpReq)
		if doErr != nil {
			return doErr
		}
		defer resp.Body.Close()
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, audioMaxJSONResponseBytes))
		if readErr != nil {
			return readErr
		}
		if resp.StatusCode != http.StatusOK {
			var errPayload struct {
				Code  string `json:"code"`
				Error string `json:"error"`
			}
			_ = json.Unmarshal(body, &errPayload)
			code := strings.TrimSpace(errPayload.Code)
			if code == "" {
				code = "TRANSCRIBE_FAILED"
			}
			msg := strings.TrimSpace(errPayload.Error)
			if msg == "" {
				msg = fmt.Sprintf("audio worker HTTP %d", resp.StatusCode)
			}
			return &localmodels.SpeechTranscribeError{Code: code, Message: msg, Retryable: resp.StatusCode >= 500}
		}
		var payload struct {
			Text            string `json:"text"`
			Language        string `json:"language"`
			DurationMs      int64  `json:"duration_ms"`
			Model           string `json:"model"`
			Provider        string `json:"provider"`
			EffectiveDevice string `json:"effective_device"`
			FallbackReason  string `json:"fallback_reason"`
		}
		if decErr := json.Unmarshal(body, &payload); decErr != nil {
			return fmt.Errorf("decode audio ASR response: %w", decErr)
		}
		durSec := float64(payload.DurationMs) / 1000.0
		reqDev := "cpu"
		if worker.useGPU || entry.Engine == EngineMLXAudio {
			reqDev = "gpu"
		}
		effDev := strings.TrimSpace(payload.EffectiveDevice)
		if effDev == "" {
			effDev = "cpu"
		}
		p.mu.Lock()
		worker.activeModel = entry.ID
		worker.effectiveDevice = effDev
		p.lastSpeechDev = effDev
		p.mu.Unlock()

		out = localmodels.SpeechTranscribeResult{
			Text:            payload.Text,
			Language:        payload.Language,
			Duration:        &durSec,
			Model:           entry.ID,
			RequestedDevice: reqDev,
			EffectiveDevice: effDev,
			FallbackReason:  payload.FallbackReason,
		}
		return nil
	})
	if runErr != nil {
		var spErr *localmodels.SpeechTranscribeError
		if errors.As(runErr, &spErr) {
			return localmodels.SpeechTranscribeResult{}, spErr
		}
		var actErr *ManagerActionError
		if errors.As(runErr, &actErr) {
			return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
				Code:      actErr.Code,
				Message:   actErr.Message,
				Retryable: false,
			}
		}
		return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
			Code:      "TRANSCRIBE_FAILED",
			Message:   runErr.Error(),
			Retryable: true,
		}
	}
	return out, nil
}

// Synthesize runs batch WAV synthesis on an lx-* TTS model via its loopback worker.
func (p *AudioProvider) Synthesize(ctx context.Context, req localmodels.TtsSynthesizeRequest) (localmodels.TtsSynthesizeResult, error) {
	if p == nil {
		return localmodels.TtsSynthesizeResult{}, &localmodels.TtsSynthesizeError{
			Code:      localmodels.CodeToolNotInstalled,
			Message:   "Audio provider is unavailable.",
			Retryable: false,
		}
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		modelID = p.ActiveTtsModelID()
	}
	entry, ok := lookupAudioCatalog(modelID)
	if !ok || entry.Role != "tts" {
		return localmodels.TtsSynthesizeResult{}, &localmodels.TtsSynthesizeError{
			Code:      "MODEL_UNKNOWN",
			Message:   fmt.Sprintf("Unknown local audio TTS model: %q", modelID),
			Retryable: false,
		}
	}
	speed := 1.0
	if req.Speed != nil && *req.Speed >= 0.5 && *req.Speed <= 2.0 {
		speed = *req.Speed
	}
	voice := strings.TrimSpace(req.Voice)
	if voice == "" {
		voice = entry.DefaultVoice
	}

	var out localmodels.TtsSynthesizeResult
	runErr := p.withArbiterIfNeeded(ctx, entry, func(leaseCtx context.Context) error {
		worker, wErr := p.ensureWorker(leaseCtx, entry)
		if wErr != nil {
			return wErr
		}
		reqBody, _ := json.Marshal(map[string]any{
			"model":    entry.ID,
			"text":     req.Input,
			"voice":    voice,
			"speed":    speed,
			"instruct": req.Instructions,
			"stream":   false,
		})
		httpReq, reqErr := http.NewRequestWithContext(leaseCtx, http.MethodPost, worker.baseURL+"/v1/tts/synthesize", bytes.NewReader(reqBody))
		if reqErr != nil {
			return reqErr
		}
		httpReq.Header.Set("Authorization", "Bearer "+worker.bearerToken)
		httpReq.Header.Set("Content-Type", "application/json")

		resp, doErr := p.httpClient.Do(httpReq)
		if doErr != nil {
			return doErr
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			var errPayload struct {
				Code  string `json:"code"`
				Error string `json:"error"`
			}
			_ = json.Unmarshal(raw, &errPayload)
			code := strings.TrimSpace(errPayload.Code)
			if code == "" {
				code = "SYNTHESIZE_FAILED"
			}
			msg := strings.TrimSpace(errPayload.Error)
			if msg == "" {
				msg = fmt.Sprintf("audio worker HTTP %d", resp.StatusCode)
			}
			return &localmodels.TtsSynthesizeError{Code: code, Message: msg, Retryable: resp.StatusCode >= 500}
		}

		wavBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, audioMaxWavResponseBytes+1))
		if readErr != nil {
			return readErr
		}
		if len(wavBytes) == 0 {
			return &localmodels.TtsSynthesizeError{Code: "SYNTHESIZE_FAILED", Message: "Empty WAV response from audio worker.", Retryable: true}
		}
		if len(wavBytes) > audioMaxWavResponseBytes {
			return &localmodels.TtsSynthesizeError{Code: "AUDIO_TOO_LARGE", Message: "Synthesized WAV exceeds frame limit.", Retryable: false}
		}

		sampleRate := entry.SampleRate
		if sr, parseErr := strconv.ParseUint(strings.TrimSpace(resp.Header.Get("X-Audio-Sample-Rate")), 10, 64); parseErr == nil && sr >= 8000 {
			sampleRate = sr
		}
		durSec := 0.0
		if dms, parseErr := strconv.ParseFloat(strings.TrimSpace(resp.Header.Get("X-Audio-Duration-Ms")), 64); parseErr == nil && dms > 0 {
			durSec = dms / 1000.0
		}
		resVoice := strings.TrimSpace(resp.Header.Get("X-Audio-Voice"))
		if resVoice == "" {
			resVoice = voice
		}
		effDev := strings.TrimSpace(resp.Header.Get("X-Effective-Device"))
		if effDev == "" {
			if entry.Engine == EngineMLXAudio {
				effDev = "metal"
			} else {
				effDev = "cpu"
			}
		}
		reqDev := "cpu"
		if worker.useGPU || entry.Engine == EngineMLXAudio {
			reqDev = "gpu"
		}
		p.mu.Lock()
		worker.activeModel = entry.ID
		worker.effectiveDevice = effDev
		p.lastTtsDev = effDev
		p.mu.Unlock()

		out = localmodels.TtsSynthesizeResult{
			AudioWavBase64:  base64.StdEncoding.EncodeToString(wavBytes),
			ContentType:     "audio/wav",
			SampleRate:      sampleRate,
			DurationSeconds: durSec,
			Model:           entry.ID,
			Voice:           resVoice,
			RequestedDevice: reqDev,
			EffectiveDevice: effDev,
			FallbackReason:  strings.TrimSpace(resp.Header.Get("X-Fallback-Reason")),
		}
		return nil
	})
	if runErr != nil {
		var ttsErr *localmodels.TtsSynthesizeError
		if errors.As(runErr, &ttsErr) {
			return localmodels.TtsSynthesizeResult{}, ttsErr
		}
		var actErr *ManagerActionError
		if errors.As(runErr, &actErr) {
			return localmodels.TtsSynthesizeResult{}, &localmodels.TtsSynthesizeError{
				Code:      actErr.Code,
				Message:   actErr.Message,
				Retryable: false,
			}
		}
		return localmodels.TtsSynthesizeResult{}, &localmodels.TtsSynthesizeError{
			Code:      "SYNTHESIZE_FAILED",
			Message:   runErr.Error(),
			Retryable: true,
		}
	}
	return out, nil
}

// SynthesizeStream streams mono PCM16 chunks from an lx-* TTS loopback worker.
func (p *AudioProvider) SynthesizeStream(
	ctx context.Context,
	req localmodels.TtsSynthesizeRequest,
	onChunk func(meta localmodels.TtsStreamMeta, pcm []byte) error,
) (localmodels.TtsStreamResult, error) {
	if p == nil {
		return localmodels.TtsStreamResult{}, &localmodels.TtsSynthesizeError{
			Code:      localmodels.CodeToolNotInstalled,
			Message:   "Audio provider is unavailable.",
			Retryable: false,
		}
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		modelID = p.ActiveTtsModelID()
	}
	entry, ok := lookupAudioCatalog(modelID)
	if !ok || entry.Role != "tts" {
		return localmodels.TtsStreamResult{}, &localmodels.TtsSynthesizeError{
			Code:      "MODEL_UNKNOWN",
			Message:   fmt.Sprintf("Unknown local audio TTS model: %q", modelID),
			Retryable: false,
		}
	}
	speed := 1.0
	if req.Speed != nil && *req.Speed >= 0.5 && *req.Speed <= 2.0 {
		speed = *req.Speed
	}
	voice := strings.TrimSpace(req.Voice)
	if voice == "" {
		voice = entry.DefaultVoice
	}

	var out localmodels.TtsStreamResult
	runErr := p.withArbiterIfNeeded(ctx, entry, func(leaseCtx context.Context) error {
		worker, wErr := p.ensureWorker(leaseCtx, entry)
		if wErr != nil {
			return wErr
		}
		reqBody, _ := json.Marshal(map[string]any{
			"model":    entry.ID,
			"text":     req.Input,
			"voice":    voice,
			"speed":    speed,
			"instruct": req.Instructions,
			"stream":   true,
		})
		httpReq, reqErr := http.NewRequestWithContext(leaseCtx, http.MethodPost, worker.baseURL+"/v1/tts/synthesize", bytes.NewReader(reqBody))
		if reqErr != nil {
			return reqErr
		}
		httpReq.Header.Set("Authorization", "Bearer "+worker.bearerToken)
		httpReq.Header.Set("Content-Type", "application/json")

		resp, doErr := p.httpClient.Do(httpReq)
		if doErr != nil {
			return doErr
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			var errPayload struct {
				Code  string `json:"code"`
				Error string `json:"error"`
			}
			_ = json.Unmarshal(raw, &errPayload)
			code := strings.TrimSpace(errPayload.Code)
			if code == "" {
				code = "SYNTHESIZE_FAILED"
			}
			msg := strings.TrimSpace(errPayload.Error)
			if msg == "" {
				msg = fmt.Sprintf("audio worker HTTP %d", resp.StatusCode)
			}
			return &localmodels.TtsSynthesizeError{Code: code, Message: msg, Retryable: resp.StatusCode >= 500}
		}

		sampleRate := entry.SampleRate
		if sr, parseErr := strconv.ParseUint(strings.TrimSpace(resp.Header.Get("X-Audio-Sample-Rate")), 10, 64); parseErr == nil && sr >= 8000 {
			sampleRate = sr
		}
		resVoice := strings.TrimSpace(resp.Header.Get("X-Audio-Voice"))
		if resVoice == "" {
			resVoice = voice
		}
		effDev := strings.TrimSpace(resp.Header.Get("X-Effective-Device"))
		if effDev == "" {
			if entry.Engine == EngineMLXAudio {
				effDev = "metal"
			} else {
				effDev = "cpu"
			}
		}
		reqDev := "cpu"
		if worker.useGPU || entry.Engine == EngineMLXAudio {
			reqDev = "gpu"
		}
		meta := localmodels.TtsStreamMeta{
			SampleRate:      sampleRate,
			Model:           entry.ID,
			Voice:           resVoice,
			RequestedDevice: reqDev,
			EffectiveDevice: effDev,
			FallbackReason:  strings.TrimSpace(resp.Header.Get("X-Fallback-Reason")),
		}

		buf := make([]byte, audioMaxStreamChunkBytes)
		var pending []byte
		var totalBytes uint64
		var chunkCount uint64
		for {
			n, rErr := resp.Body.Read(buf)
			if n > 0 {
				chunk := buf[:n]
				if len(pending) > 0 {
					chunk = append(pending, chunk...)
					pending = nil
				}
				// Ensure every emitted PCM16 chunk has an even byte count.
				if len(chunk)%2 == 1 {
					pending = []byte{chunk[len(chunk)-1]}
					chunk = chunk[:len(chunk)-1]
				}
				if len(chunk) > 0 {
					totalBytes += uint64(len(chunk))
					if totalBytes > audioMaxStreamTotalBytes {
						return &localmodels.TtsSynthesizeError{Code: "AUDIO_TOO_LARGE", Message: "Streamed PCM exceeded maximum byte cap.", Retryable: false}
					}
					chunkCount++
					emitCopy := append([]byte(nil), chunk...)
					if cbErr := onChunk(meta, emitCopy); cbErr != nil {
						return cbErr
					}
				}
			}
			if rErr != nil {
				if errors.Is(rErr, io.EOF) {
					break
				}
				return rErr
			}
		}

		p.mu.Lock()
		worker.activeModel = entry.ID
		worker.effectiveDevice = effDev
		p.lastTtsDev = effDev
		p.mu.Unlock()

		durSec := float64(totalBytes/2) / float64(sampleRate)
		out = localmodels.TtsStreamResult{
			SampleRate:      sampleRate,
			TotalBytes:      totalBytes,
			ChunkCount:      chunkCount,
			DurationSeconds: durSec,
			Model:           entry.ID,
			Voice:           resVoice,
			RequestedDevice: reqDev,
			EffectiveDevice: effDev,
			FallbackReason:  meta.FallbackReason,
		}
		return nil
	})
	if runErr != nil {
		if errors.Is(runErr, context.Canceled) || errors.Is(runErr, context.DeadlineExceeded) {
			return localmodels.TtsStreamResult{}, runErr
		}
		var ttsErr *localmodels.TtsSynthesizeError
		if errors.As(runErr, &ttsErr) {
			return localmodels.TtsStreamResult{}, ttsErr
		}
		var actErr *ManagerActionError
		if errors.As(runErr, &actErr) {
			return localmodels.TtsStreamResult{}, &localmodels.TtsSynthesizeError{
				Code:      actErr.Code,
				Message:   actErr.Message,
				Retryable: false,
			}
		}
		return localmodels.TtsStreamResult{}, &localmodels.TtsSynthesizeError{
			Code:      "SYNTHESIZE_FAILED",
			Message:   runErr.Error(),
			Retryable: true,
		}
	}
	return out, nil
}

func (p *AudioProvider) stopWorkerForEngine(engine string) {
	if p == nil {
		return
	}
	p.mu.Lock()
	w := p.workers[engine]
	delete(p.workers, engine)
	p.mu.Unlock()
	if w != nil {
		w.stop()
	}
}

// UnloadAll stops all running loopback audio workers to release RAM/VRAM.
func (p *AudioProvider) UnloadAll() {
	if p == nil {
		return
	}
	p.mu.Lock()
	workers := make([]*managedAudioWorker, 0, len(p.workers))
	for eng, w := range p.workers {
		if w != nil {
			workers = append(workers, w)
		}
		delete(p.workers, eng)
	}
	p.mu.Unlock()
	for _, w := range workers {
		w.stop()
	}
}

// Close shuts down all audio workers, progress pollers, and owned manager state.
func (p *AudioProvider) Close(ctx context.Context) error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	cancels := make([]context.CancelFunc, 0, len(p.pollStop))
	for id, fn := range p.pollStop {
		if fn != nil {
			cancels = append(cancels, fn)
		}
		delete(p.pollStop, id)
	}
	workers := make([]*managedAudioWorker, 0, len(p.workers))
	for eng, w := range p.workers {
		if w != nil {
			workers = append(workers, w)
		}
		delete(p.workers, eng)
	}
	p.mu.Unlock()

	for _, fn := range cancels {
		fn()
	}
	for _, w := range workers {
		w.stop()
	}
	p.wg.Wait()
	if p.manager != nil {
		if err := p.manager.Close(ctx); err != nil {
			slog.Debug("audio_provider.manager_close_error", "error", err)
		}
	}
	return nil
}
