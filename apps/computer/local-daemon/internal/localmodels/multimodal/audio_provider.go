package multimodal

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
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
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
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

	audioWorkerReadyTimeout        = 45 * time.Second
	audioHTTPTimeout               = 180 * time.Second
	audioHealthProbeTimeout        = 2 * time.Second
	audioPreEvictHealthTimeout     = 350 * time.Millisecond
	audioWorkerStopGrace           = 3 * time.Second
	audioDefaultIdleSeconds        = 600
	audioMaxASRRequestBytes        = 32 << 20
	audioMaxASRDurationSeconds     = 600.0
	audioMaxWavResponseBytes       = 2_600_000
	audioMaxStreamChunkBytes       = 32 * 1024
	audioMaxStreamTotalBytes       = 32 << 20
	audioMaxJSONResponseBytes      = 4 << 20
	audioConfigFileName            = "audio_voice_config.json"
	audioWorkersDirName            = "audio-workers"
	audioPollProgressInterval      = 1200 * time.Millisecond
	sherpaConservativeWorkerFloorB = uint64(256 << 20)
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
	Manager        *Manager
	StateDirectory string
	// ModelSourceDirectory optionally specifies the active model-source state
	// directory (kept separate from StateDirectory, which stores local audio
	// selection and multimodal assets) when RemoteAudioSelector is nil.
	ModelSourceDirectory string
	// RemoteAudioSelector optionally returns the authoritative active remote Kit
	// audio selector from localmodels.Library (empty when local audio is active).
	RemoteAudioSelector func() string
	BaseDirectory       string
	ToolsDirectory      string
	PythonPath          string
	PythonResolver      func() string
	Arbiter             *MemoryArbiter
	OnSpeechChanged     func()
	OnTtsChanged        func()
	HTTPClient          *http.Client
	IdleTimeoutSeconds  int64
	HostGOOS            string
	HostGOARCH          string
	Now                 func() time.Time
	// WorkerStarter overrides subprocess launch in deterministic unit tests.
	WorkerStarter func(ctx context.Context, engine string, useGPU bool) (*managedAudioWorker, error)
}

type managedAudioWorker struct {
	engine               string
	gen                  uint64
	baseURL              string
	bearerToken          string
	tokenFile            string
	useGPU               bool
	hwAccelGen           uint64
	stale                bool
	stopping             bool
	stopRegistered       bool
	reaped               bool
	forceKill            bool
	effectiveDevice      string
	loadedModels         map[string]bool
	modelLoadGen         map[string]uint64
	workerEpoch          uint64
	uncertainModels      map[string]struct{}
	reconcileModels      map[string]bool
	reconcileNeeded      bool
	reconcileEpoch       uint64
	reconcileRetryActive bool
	lastModelID          string
	inFlightTotal        int
	inFlightUnloads      int
	inFlightByModel      map[string]int
	cmd                  *exec.Cmd
	done                 chan struct{}
	stopped              chan struct{}
	stoppedOnce          sync.Once
	reapedCh             chan struct{}
	reapedOnce           sync.Once
	stopOnce             sync.Once
	stopFn               func()
}

func (w *managedAudioWorker) closeStopped() {
	if w == nil || w.stopped == nil {
		return
	}
	w.stoppedOnce.Do(func() {
		close(w.stopped)
	})
}

func (w *managedAudioWorker) closeReaped() {
	if w == nil || w.reapedCh == nil {
		return
	}
	w.reapedOnce.Do(func() {
		close(w.reapedCh)
	})
}

type mlxLeaseCtxKey struct{}

type mlxLeaseMeta struct {
	usedReusableOverlap bool
	disallowOverlap     bool
}

var errMLXColdSpawnNeedsReadmit = errors.New("mlx audio cold spawn requires non-overlapping arbiter readmission")

var errWAVZeroFrames = errors.New("empty WAV audio: zero audio frames")

const (
	wavFormatPCM        uint16 = 0x0001
	wavFormatExtensible uint16 = 0xFFFE
	wavUnknownChunkSize uint64 = 0xFFFFFFFF
)

var wavKSDATAFORMATSubtypePCM = [16]byte{
	0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
	0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
}

type parsedWAVMeta struct {
	numChannels     uint16
	sampleWidth     uint16
	sampleRate      uint32
	numFrames       uint64
	durationSeconds float64
}

func validateWAVPayload(wavBytes []byte, maxBytes int, maxDurationSeconds float64) (parsedWAVMeta, error) {
	totalLen := uint64(len(wavBytes))
	if totalLen < 44 {
		return parsedWAVMeta{}, errors.New("invalid WAV payload: shorter than 44-byte RIFF/WAVE header")
	}
	if maxBytes > 0 && len(wavBytes) > maxBytes {
		return parsedWAVMeta{}, fmt.Errorf("WAV payload exceeds %d-byte limit", maxBytes)
	}
	if !bytes.Equal(wavBytes[:4], []byte("RIFF")) || !bytes.Equal(wavBytes[8:12], []byte("WAVE")) {
		return parsedWAVMeta{}, errors.New("invalid RIFF/WAVE header")
	}

	riffSize := uint64(binary.LittleEndian.Uint32(wavBytes[4:8]))
	var riffEnd uint64
	if riffSize == wavUnknownChunkSize {
		riffEnd = totalLen
	} else {
		if riffSize < 36 {
			return parsedWAVMeta{}, errors.New("invalid WAV RIFF chunk size")
		}
		riffEnd = uint64(8) + riffSize
		if riffEnd > totalLen {
			return parsedWAVMeta{}, fmt.Errorf("truncated WAV container: RIFF declares %d bytes, got %d", riffEnd, totalLen)
		}
		paddedRiffEnd := riffEnd + (riffSize & 1)
		if totalLen > paddedRiffEnd {
			return parsedWAVMeta{}, fmt.Errorf("corrupt WAV container: %d unexpected trailing bytes after RIFF", totalLen-paddedRiffEnd)
		}
	}

	offset := uint64(12)
	seenFmt := false
	seenData := false
	var meta parsedWAVMeta
	var frameSize uint32

	for offset < riffEnd {
		if offset+8 > riffEnd {
			return parsedWAVMeta{}, errors.New("truncated WAV chunk header")
		}
		chunkID := wavBytes[offset : offset+4]
		rawChunkSize := uint64(binary.LittleEndian.Uint32(wavBytes[offset+4 : offset+8]))
		payloadStart := offset + 8
		isDataChunk := bytes.Equal(chunkID, []byte("data"))

		var chunkSize uint64
		var payloadEnd uint64
		if isDataChunk && rawChunkSize == wavUnknownChunkSize {
			if riffEnd != totalLen {
				return parsedWAVMeta{}, errors.New("corrupt WAV container: unknown-size data chunk conflicts with RIFF size")
			}
			chunkSize = totalLen - payloadStart
			payloadEnd = totalLen
		} else {
			chunkSize = rawChunkSize
			payloadEnd = payloadStart + rawChunkSize
			if payloadEnd > riffEnd {
				return parsedWAVMeta{}, fmt.Errorf("truncated WAV chunk %q: declares %d bytes, only %d remain", string(chunkID), rawChunkSize, riffEnd-payloadStart)
			}
		}

		switch {
		case bytes.Equal(chunkID, []byte("fmt ")):
			if seenFmt {
				return parsedWAVMeta{}, errors.New("corrupt WAV audio: duplicate fmt chunk")
			}
			if chunkSize < 16 {
				return parsedWAVMeta{}, fmt.Errorf("invalid WAV fmt chunk size: %d", chunkSize)
			}
			fmtBuf := wavBytes[payloadStart : payloadStart+chunkSize]
			audioFormat := binary.LittleEndian.Uint16(fmtBuf[0:2])
			numChannels := binary.LittleEndian.Uint16(fmtBuf[2:4])
			sampleRate := binary.LittleEndian.Uint32(fmtBuf[4:8])
			blockAlign := binary.LittleEndian.Uint16(fmtBuf[12:14])
			bitsPerSample := binary.LittleEndian.Uint16(fmtBuf[14:16])

			var validBitsPerSample uint16
			switch audioFormat {
			case wavFormatPCM:
			case wavFormatExtensible:
				if chunkSize < 40 {
					return parsedWAVMeta{}, fmt.Errorf("invalid WAV extensible fmt chunk size: %d", chunkSize)
				}
				cbSize := binary.LittleEndian.Uint16(fmtBuf[16:18])
				if cbSize < 22 || uint64(18)+uint64(cbSize) > chunkSize {
					return parsedWAVMeta{}, fmt.Errorf("invalid WAV extensible fmt cbSize: %d", cbSize)
				}
				validBitsPerSample = binary.LittleEndian.Uint16(fmtBuf[18:20])
				if !bytes.Equal(fmtBuf[24:40], wavKSDATAFORMATSubtypePCM[:]) {
					return parsedWAVMeta{}, errors.New("unsupported WAV extensible SubFormat GUID")
				}
			default:
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV audio format tag: %d", audioFormat)
			}

			if numChannels < 1 {
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV channel count: %d", numChannels)
			}
			if sampleRate < 1 {
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV sample rate: %d", sampleRate)
			}
			if bitsPerSample != 8 && bitsPerSample != 16 && bitsPerSample != 24 && bitsPerSample != 32 {
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV bits per sample: %d", bitsPerSample)
			}
			if audioFormat == wavFormatExtensible && validBitsPerSample > bitsPerSample {
				return parsedWAVMeta{}, fmt.Errorf("invalid WAV extensible valid bits per sample: %d exceeds %d", validBitsPerSample, bitsPerSample)
			}
			sampleWidth := bitsPerSample / 8
			expectedBlockAlign := uint32(numChannels) * uint32(sampleWidth)
			if expectedBlockAlign == 0 || expectedBlockAlign > 0xFFFF || uint32(blockAlign) != expectedBlockAlign {
				return parsedWAVMeta{}, fmt.Errorf("invalid WAV block align: %d (expected %d)", blockAlign, expectedBlockAlign)
			}
			meta.numChannels = numChannels
			meta.sampleWidth = sampleWidth
			meta.sampleRate = sampleRate
			frameSize = expectedBlockAlign
			seenFmt = true

		case isDataChunk:
			if !seenFmt {
				return parsedWAVMeta{}, errors.New("corrupt WAV audio: data chunk precedes fmt chunk")
			}
			if seenData {
				return parsedWAVMeta{}, errors.New("corrupt WAV audio: duplicate data chunk")
			}
			if chunkSize == 0 {
				return parsedWAVMeta{}, errWAVZeroFrames
			}
			if chunkSize%uint64(frameSize) != 0 {
				return parsedWAVMeta{}, fmt.Errorf("corrupt WAV audio: data size %d is not aligned to frame size %d", chunkSize, frameSize)
			}
			numFrames := chunkSize / uint64(frameSize)
			if numFrames == 0 {
				return parsedWAVMeta{}, errWAVZeroFrames
			}
			durSec := float64(numFrames) / float64(meta.sampleRate)
			if durSec <= 0 {
				return parsedWAVMeta{}, errWAVZeroFrames
			}
			if maxDurationSeconds > 0 && durSec > maxDurationSeconds {
				return parsedWAVMeta{}, fmt.Errorf("WAV audio duration %.1fs exceeds %.0fs limit", durSec, maxDurationSeconds)
			}
			meta.numFrames = numFrames
			meta.durationSeconds = durSec
			seenData = true
		}

		offset = payloadEnd
		if !(isDataChunk && rawChunkSize == wavUnknownChunkSize) && (rawChunkSize&1) == 1 && offset < riffEnd {
			offset++
		}
	}

	if !seenFmt || !seenData {
		return parsedWAVMeta{}, errors.New("invalid WAV audio: missing fmt or data chunk")
	}
	return meta, nil
}

type audioInFlightStartup struct {
	engine  string
	modelID string
	useGPU  bool
	hwGen   uint64
	epoch   uint64
	cancel  context.CancelFunc
	done    chan struct{}
}

type audioDownloadTracker struct {
	gen           uint64
	engine        string
	engineStarted bool
	audioDownloadView
	cancel context.CancelFunc
}

func (w *managedAudioWorker) bumpWorkerEpoch() {
	if w == nil {
		return
	}
	w.workerEpoch++
}

func (w *managedAudioWorker) bumpModelLoadGen(modelID string) {
	if w == nil {
		return
	}
	w.workerEpoch++
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return
	}
	if w.modelLoadGen == nil {
		w.modelLoadGen = make(map[string]uint64)
	}
	w.modelLoadGen[trimmed]++
}

func (w *managedAudioWorker) markModelUncertain(modelID string) {
	trimmed := strings.TrimSpace(modelID)
	if w == nil || trimmed == "" {
		return
	}
	if w.uncertainModels == nil {
		w.uncertainModels = make(map[string]struct{})
	}
	w.uncertainModels[trimmed] = struct{}{}
}

func (w *managedAudioWorker) isModelUncertain(modelID string) bool {
	trimmed := strings.TrimSpace(modelID)
	if w == nil || trimmed == "" || len(w.uncertainModels) == 0 {
		return false
	}
	_, ok := w.uncertainModels[trimmed]
	return ok
}

func (w *managedAudioWorker) hasUncertainModels() bool {
	return w != nil && len(w.uncertainModels) > 0
}

func (w *managedAudioWorker) hasOtherUncertainModel(modelID string) bool {
	if w == nil || len(w.uncertainModels) == 0 {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	for id := range w.uncertainModels {
		if id != trimmed {
			return true
		}
	}
	return false
}

func (w *managedAudioWorker) markModelLoaded(modelID string) {
	trimmed := strings.TrimSpace(modelID)
	if w == nil || trimmed == "" {
		return
	}
	if w.loadedModels == nil {
		w.loadedModels = make(map[string]bool)
	}
	w.loadedModels[trimmed] = true
	w.bumpModelLoadGen(trimmed)
}

func (w *managedAudioWorker) markExclusiveModelLoaded(modelID string) {
	trimmed := strings.TrimSpace(modelID)
	if w == nil || trimmed == "" {
		return
	}
	next := make(map[string]bool, 1+len(w.uncertainModels))
	next[trimmed] = true
	// Retain all uncertainModels alongside the newly succeeded model so a
	// normal RPC success never drops a larger uncertain model whose cancelled
	// pre-lock dispatch may still execute in the worker.
	for uncertainID := range w.uncertainModels {
		if id := strings.TrimSpace(uncertainID); id != "" {
			next[id] = true
		}
	}
	w.loadedModels = next
	w.bumpModelLoadGen(trimmed)
}

func (w *managedAudioWorker) unmarkModelLoaded(modelID string) {
	if w == nil || w.loadedModels == nil {
		return
	}
	if _, exists := w.loadedModels[modelID]; exists {
		delete(w.loadedModels, modelID)
		w.bumpWorkerEpoch()
	}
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

func (w *managedAudioWorker) triggerStopAndWaitReap() {
	if w == nil {
		return
	}
	w.stopOnce.Do(func() {
		if w.stopFn != nil {
			w.stopFn()
		}
		if w.cmd != nil {
			sig := syscall.SIGTERM
			if w.forceKill {
				sig = syscall.SIGKILL
			}
			_ = process.Signal(w.cmd, sig)
		}
	})
	if w.done != nil {
		if w.cmd != nil && !w.forceKill {
			timer := time.NewTimer(audioWorkerStopGrace)
			select {
			case <-w.done:
				timer.Stop()
			case <-timer.C:
				_ = process.Signal(w.cmd, syscall.SIGKILL)
				<-w.done
			}
		} else {
			<-w.done
		}
	}
	if w.tokenFile != "" {
		_ = os.Remove(w.tokenFile)
	}
	w.closeStopped()
}

// audioStartGate is a zero-value-safe, context-cancellable mutual-exclusion
// gate backed by a 1-buffered channel. It serializes per-engine worker startup
// and teardown while allowing waiting callers to return ctx.Err() promptly when
// their context is canceled or reaches its deadline.
type audioStartGate struct {
	initOnce sync.Once
	ch       chan struct{}
}

func newAudioStartGate() *audioStartGate {
	g := &audioStartGate{}
	g.ensureChan()
	return g
}

func (g *audioStartGate) ensureChan() chan struct{} {
	g.initOnce.Do(func() {
		g.ch = make(chan struct{}, 1)
	})
	return g.ch
}

func (g *audioStartGate) acquire(ctx context.Context) (func(), error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if g == nil {
		return func() {}, nil
	}
	ch := g.ensureChan()
	select {
	case ch <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-ch
			return nil, err
		}
		var releaseOnce sync.Once
		return func() {
			releaseOnce.Do(func() {
				<-ch
			})
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// AudioProvider manages Phase 3 isolated Sherpa-ONNX and MLX Audio loopback
// voice workers, model downloads, MemoryArbiter coordination, and snapshot
// projection into LocalSpeechSnapshot and LocalTtsSnapshot.
type AudioProvider struct {
	manager                 *Manager
	stateDir                string
	modelSourceDir          string
	arbiter                 *MemoryArbiter
	unregisterArbiter       func()
	unregisterSherpaArbiter func()
	httpClient              *http.Client
	idleSeconds             int64
	hostGOOS                string
	hostGOARCH              string
	now                     func() time.Time
	workerStarter           func(ctx context.Context, engine string, useGPU bool) (*managedAudioWorker, error)

	cbMu                sync.RWMutex
	onSpeechChanged     func()
	onTtsChanged        func()
	remoteAudioSelector func() string

	// Lock hierarchy:
	//   engineStartGate lookup takes and releases mu before gate.acquire(ctx).
	//   engineStartGate -> mu (mu is never held across gate.acquire(ctx)).
	engineStartGates map[string]*audioStartGate

	mu               sync.Mutex
	closed           bool
	closeCtx         context.Context
	closeCancel      context.CancelFunc
	closeDone        chan struct{}
	cfg              AudioVoiceConfig
	hwAccelGen       uint64
	hwAccelKnown     bool
	hwAccelVal       bool
	workerGen        uint64
	downloadGen      uint64
	mlxEvictEpoch    uint64
	sherpaEvictEpoch uint64
	inFlightStartups map[*audioInFlightStartup]struct{}
	workers          map[string]*managedAudioWorker
	stoppingWorkers  map[*managedAudioWorker]struct{}
	downloads        map[string]*audioDownloadTracker
	lastSpeechDev    string
	lastTtsDev       string
	startupWg        sync.WaitGroup
	wg               sync.WaitGroup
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
	modelSourceDir := strings.TrimSpace(opts.ModelSourceDirectory)
	if modelSourceDir != "" {
		modelSourceDir = filepath.Clean(modelSourceDir)
	}

	closeCtx, closeCancel := context.WithCancel(context.Background())
	p := &AudioProvider{
		manager:             mgr,
		stateDir:            filepath.Clean(stateDir),
		modelSourceDir:      modelSourceDir,
		arbiter:             opts.Arbiter,
		httpClient:          client,
		idleSeconds:         idleSecs,
		hostGOOS:            goos,
		hostGOARCH:          goarch,
		now:                 nowFn,
		workerStarter:       opts.WorkerStarter,
		onSpeechChanged:     opts.OnSpeechChanged,
		onTtsChanged:        opts.OnTtsChanged,
		remoteAudioSelector: opts.RemoteAudioSelector,
		closeCtx:            closeCtx,
		closeCancel:         closeCancel,
		engineStartGates: map[string]*audioStartGate{
			EngineSherpaONNX: newAudioStartGate(),
			EngineMLXAudio:   newAudioStartGate(),
		},
		cfg: AudioVoiceConfig{
			SpeechLanguage:       "auto",
			SpeechKeepLoadedSecs: 900,
			TtsSpeed:             1.0,
			TtsLanguage:          "auto",
			TtsKeepLoadedSecs:    600,
		},
		inFlightStartups: make(map[*audioInFlightStartup]struct{}),
		workers:          make(map[string]*managedAudioWorker),
		stoppingWorkers:  make(map[*managedAudioWorker]struct{}),
		downloads:        make(map[string]*audioDownloadTracker),
	}
	p.loadConfig()
	if p.arbiter != nil {
		p.unregisterArbiter = p.arbiter.RegisterResidentProvider(AudioMLXResidentProviderName, ResidentProvider{
			Modality:       ModalityAudio,
			SnapshotDetail: p.residentMLXSnapshotDetail,
			Snapshot:       p.residentMLXSnapshot,
			MemoryBytes:    p.residentMLXMemoryBytes,
			Reconcile:      p.reconcileResidentMLX,
			Evict:          p.evictResidentMLX,
		})
		p.unregisterSherpaArbiter = p.arbiter.RegisterResidentProvider(AudioSherpaResidentProviderName, ResidentProvider{
			Modality:       ModalityAudio,
			SnapshotDetail: p.residentSherpaSnapshotDetail,
			Snapshot:       p.residentSherpaSnapshot,
			MemoryBytes:    p.residentSherpaMemoryBytes,
			Reconcile:      p.reconcileResidentSherpa,
			Evict:          p.evictResidentSherpa,
		})
	}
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

// SetRemoteAudioSelector binds an authoritative callback reporting the active
// remote Kit audio selector (empty when local audio is active).
func (p *AudioProvider) SetRemoteAudioSelector(fn func() string) {
	if p == nil {
		return
	}
	p.cbMu.Lock()
	p.remoteAudioSelector = fn
	p.cbMu.Unlock()
}

// HasRemoteAudioSelector reports whether an authoritative remote-audio
// selector callback is configured.
func (p *AudioProvider) HasRemoteAudioSelector() bool {
	if p == nil {
		return false
	}
	p.cbMu.RLock()
	ok := p.remoteAudioSelector != nil
	p.cbMu.RUnlock()
	return ok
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

func (p *AudioProvider) readHardwareAccelLocked() (bool, uint64) {
	if p == nil {
		return true, 0
	}
	if p.hwAccelKnown {
		return p.hwAccelVal, p.hwAccelGen
	}
	accel := GetHardwareAccel(p.stateDir)
	return accel.Enabled, p.hwAccelGen
}

func sherpaResidentGeneration(useGPU bool, hwAccelGen, evictEpoch uint64) string {
	return fmt.Sprintf("gpu=%t:hw=%d:epoch=%d", useGPU, hwAccelGen, evictEpoch)
}

// EstimateAudioLeaseOverlapBytes estimates the subset of probeBytes returned by
// a legacy AudioProvider.ResidentMemory probe that belongs to MLX Audio (and
// therefore overlaps an active MLX Audio arbiter lease), excluding distinct
// Sherpa-ONNX worker models so they are never collapsed into max().
func EstimateAudioLeaseOverlapBytes(probeBytes uint64, probeModels []string) uint64 {
	if probeBytes == 0 {
		return 0
	}
	if len(probeModels) == 0 {
		return probeBytes
	}
	var nonMLXBytes uint64
	hasMLX := false
	for _, id := range probeModels {
		entry, ok := lookupAudioCatalog(id)
		if !ok {
			continue
		}
		if entry.Engine == EngineMLXAudio {
			hasMLX = true
		} else {
			nonMLXBytes = saturatingAddUint64(nonMLXBytes, entry.RamEstimateBytes)
		}
	}
	if !hasMLX && nonMLXBytes > 0 {
		return 0
	}
	if nonMLXBytes >= probeBytes {
		return 0
	}
	return probeBytes - nonMLXBytes
}

func (p *AudioProvider) residentMLXSnapshotDetail() ResidentProviderSnapshot {
	if p == nil {
		return ResidentProviderSnapshot{}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	var total uint64
	var reusableBytes uint64
	var topModel string
	var reusableGen string
	seen := make(map[string]struct{})
	var models []string
	reusableSeen := make(map[string]struct{})
	var reusableModels []string
	recordReusable := func(id string) {
		if id == "" {
			return
		}
		if _, dup := reusableSeen[id]; dup {
			return
		}
		reusableSeen[id] = struct{}{}
		reusableModels = append(reusableModels, id)
	}
	collectWorker := func(w *managedAudioWorker, fromPrimarySlot bool) {
		if w == nil || (!fromPrimarySlot && w.engine != EngineMLXAudio) || (!w.alive() && !w.stopping) {
			return
		}
		// Only a live, non-stale, non-stopping primary worker can serve a new
		// MLX request without spawning a second resident process.
		isReusable := fromPrimarySlot && !w.stale && !w.stopping && w.alive()
		var wMax uint64
		var wTop string
		for id, loaded := range w.loadedModels {
			if !loaded {
				continue
			}
			if _, ok := seen[id]; !ok {
				seen[id] = struct{}{}
				models = append(models, id)
			}
			if isReusable {
				recordReusable(id)
			}
			if entry, ok := lookupAudioCatalog(id); ok && entry.RamEstimateBytes >= wMax {
				wMax = entry.RamEstimateBytes
				wTop = id
			}
		}
		for id, count := range w.inFlightByModel {
			if count <= 0 {
				continue
			}
			if _, ok := seen[id]; !ok {
				seen[id] = struct{}{}
				models = append(models, id)
			}
			if isReusable {
				recordReusable(id)
			}
			if entry, ok := lookupAudioCatalog(id); ok && entry.RamEstimateBytes >= wMax {
				wMax = entry.RamEstimateBytes
				wTop = id
			}
		}
		// Conservative floor: as long as the MLX Audio worker subprocess is alive
		// or still stopping, never report 0 bytes so MemoryArbiter always sees
		// and evicts/waits on it before an exclusive video lease.
		if wMax == 0 {
			if entry, ok := lookupAudioCatalog(w.lastModelID); ok {
				wMax = entry.RamEstimateBytes
				wTop = entry.ID
				if isReusable {
					recordReusable(entry.ID)
				}
			} else if entry, ok := lookupAudioCatalog(ModelIDQwen3ASR8Bit); ok {
				wMax = entry.RamEstimateBytes
				wTop = EngineMLXAudio
			} else {
				wMax = 2 << 30
				wTop = EngineMLXAudio
			}
		}
		total = saturatingAddUint64(total, wMax)
		if isReusable {
			reusableBytes = saturatingAddUint64(reusableBytes, wMax)
			reusableGen = fmt.Sprintf("mlx:gen=%d:epoch=%d", w.gen, p.mlxEvictEpoch)
		}
		if topModel == "" {
			topModel = wTop
		}
	}
	primary := p.workers[EngineMLXAudio]
	collectWorker(primary, true)
	for sw := range p.stoppingWorkers {
		if sw != nil && sw != primary {
			collectWorker(sw, false)
		}
	}
	sort.Strings(models)
	sort.Strings(reusableModels)
	if total == 0 {
		return ResidentProviderSnapshot{}
	}
	return ResidentProviderSnapshot{
		ModelID:            topModel,
		Bytes:              total,
		ReusableBytes:      min(reusableBytes, total),
		Active:             true,
		ActiveModels:       models,
		ReusableGeneration: reusableGen,
		ReusableModels:     reusableModels,
	}
}

func (p *AudioProvider) residentMLXSnapshot() (string, uint64, []string) {
	detail := p.residentMLXSnapshotDetail()
	return detail.ModelID, detail.Bytes, detail.ActiveModels
}

func (p *AudioProvider) residentMLXMemoryBytes() (string, uint64) {
	modelID, bytes, _ := p.residentMLXSnapshot()
	return modelID, bytes
}

func (p *AudioProvider) evictResidentMLX(ctx context.Context) error {
	if p == nil {
		return nil
	}
	return p.unloadEngineWithWait(ctx, EngineMLXAudio)
}

func (p *AudioProvider) reconcileResidentMLX(ctx context.Context) bool {
	return p.reconcileResidentEngineIfNeeded(ctx, EngineMLXAudio)
}

func (p *AudioProvider) residentSherpaSnapshotDetail() ResidentProviderSnapshot {
	if p == nil {
		return ResidentProviderSnapshot{}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	var total uint64
	var reusableBytes uint64
	seen := make(map[string]struct{})
	var models []string
	var reusableGen string
	reusableSeen := make(map[string]struct{})
	var reusableModels []string
	recordReusable := func(id string) {
		if id == "" {
			return
		}
		if _, dup := reusableSeen[id]; dup {
			return
		}
		reusableSeen[id] = struct{}{}
		reusableModels = append(reusableModels, id)
	}
	collectWorker := func(w *managedAudioWorker, fromPrimarySlot bool) {
		if w == nil || (!fromPrimarySlot && w.engine != EngineSherpaONNX) || (!w.alive() && !w.stopping) {
			return
		}
		isReusable := fromPrimarySlot && !w.stale && !w.stopping && w.alive()
		if isReusable {
			reusableGen = sherpaResidentGeneration(w.useGPU, w.hwAccelGen, p.sherpaEvictEpoch)
		}
		counted := make(map[string]struct{})
		var workerBytes uint64
		for id, loaded := range w.loadedModels {
			if !loaded {
				continue
			}
			if _, ok := counted[id]; ok {
				continue
			}
			counted[id] = struct{}{}
			if _, ok := seen[id]; !ok {
				seen[id] = struct{}{}
				models = append(models, id)
			}
			if isReusable {
				recordReusable(id)
			}
			if entry, ok := lookupAudioCatalog(id); ok {
				workerBytes = saturatingAddUint64(workerBytes, entry.RamEstimateBytes)
			}
		}
		for id, count := range w.inFlightByModel {
			if count <= 0 {
				continue
			}
			if _, ok := counted[id]; ok {
				continue
			}
			counted[id] = struct{}{}
			if _, ok := seen[id]; !ok {
				seen[id] = struct{}{}
				models = append(models, id)
			}
			if isReusable {
				recordReusable(id)
			}
			if entry, ok := lookupAudioCatalog(id); ok {
				workerBytes = saturatingAddUint64(workerBytes, entry.RamEstimateBytes)
			}
		}
		if workerBytes == 0 {
			if entry, ok := lookupAudioCatalog(w.lastModelID); ok && entry.RamEstimateBytes > 0 {
				workerBytes = entry.RamEstimateBytes
				if _, dup := seen[entry.ID]; !dup {
					seen[entry.ID] = struct{}{}
					models = append(models, entry.ID)
				}
				if isReusable {
					recordReusable(entry.ID)
				}
			} else {
				workerBytes = sherpaConservativeWorkerFloorB
			}
		}
		total = saturatingAddUint64(total, workerBytes)
		if isReusable {
			reusableBytes = saturatingAddUint64(reusableBytes, workerBytes)
		}
	}
	primary := p.workers[EngineSherpaONNX]
	collectWorker(primary, true)
	for sw := range p.stoppingWorkers {
		if sw != nil && sw != primary {
			collectWorker(sw, false)
		}
	}
	// Starting Sherpa workers represent in-flight process launches: count their
	// conservative byte footprint in Bytes (never ReusableBytes) from before
	// WorkerStarter runs until the worker is live or fully reaped.
	for st := range p.inFlightStartups {
		if st == nil || st.engine != EngineSherpaONNX {
			continue
		}
		id := strings.TrimSpace(st.modelID)
		if id != "" {
			if _, dup := seen[id]; !dup {
				seen[id] = struct{}{}
				models = append(models, id)
			}
		}
		// Match generation only for non-evicted startups so pending AdmitResident
		// does not double-count the same startup while evicted startups stay
		// conservatively non-reusable.
		if st.epoch == p.sherpaEvictEpoch {
			if reusableGen == "" {
				reusableGen = sherpaResidentGeneration(st.useGPU, st.hwGen, st.epoch)
			}
			if id != "" {
				recordReusable(id)
			}
		}
		if entry, ok := lookupAudioCatalog(id); ok && entry.RamEstimateBytes > 0 {
			total = saturatingAddUint64(total, entry.RamEstimateBytes)
		} else {
			total = saturatingAddUint64(total, sherpaConservativeWorkerFloorB)
		}
	}
	sort.Strings(models)
	sort.Strings(reusableModels)
	if total == 0 {
		return ResidentProviderSnapshot{}
	}
	modelID := EngineSherpaONNX
	if len(models) == 1 {
		modelID = models[0]
	}
	return ResidentProviderSnapshot{
		ModelID:            modelID,
		Bytes:              total,
		ReusableBytes:      min(reusableBytes, total),
		Active:             true,
		ActiveModels:       models,
		ReusableGeneration: reusableGen,
		ReusableModels:     reusableModels,
	}
}

func (p *AudioProvider) residentSherpaSnapshot() (string, uint64, []string) {
	detail := p.residentSherpaSnapshotDetail()
	return detail.ModelID, detail.Bytes, detail.ActiveModels
}

func (p *AudioProvider) residentSherpaMemoryBytes() (string, uint64) {
	modelID, bytes, _ := p.residentSherpaSnapshot()
	return modelID, bytes
}

func (p *AudioProvider) evictResidentSherpa(ctx context.Context) error {
	if p == nil {
		return nil
	}
	return p.unloadEngineWithWait(ctx, EngineSherpaONNX)
}

func (p *AudioProvider) reconcileResidentSherpa(ctx context.Context) bool {
	return p.reconcileResidentEngineIfNeeded(ctx, EngineSherpaONNX)
}

// ResidentMemory returns the combined live resident memory footprint across
// active Sherpa-ONNX and MLX Audio workers, or 0 when no audio worker is loaded.
func (p *AudioProvider) ResidentMemory() (uint64, []string) {
	if p == nil {
		return 0, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	var total uint64
	seen := make(map[string]struct{})
	active := make([]string, 0, 4)
	addModel := func(id string) {
		if id == "" {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		active = append(active, id)
	}

	collectMLX := func(w *managedAudioWorker, fromPrimarySlot bool) {
		if w == nil || (!fromPrimarySlot && w.engine != EngineMLXAudio) || (!w.alive() && !w.stopping) {
			return
		}
		var mlxBytes uint64
		for id, loaded := range w.loadedModels {
			if !loaded {
				continue
			}
			addModel(id)
			if entry, ok := lookupAudioCatalog(id); ok && entry.RamEstimateBytes > mlxBytes {
				mlxBytes = entry.RamEstimateBytes
			}
		}
		for id, count := range w.inFlightByModel {
			if count <= 0 {
				continue
			}
			addModel(id)
			if entry, ok := lookupAudioCatalog(id); ok && entry.RamEstimateBytes > mlxBytes {
				mlxBytes = entry.RamEstimateBytes
			}
		}
		total = saturatingAddUint64(total, mlxBytes)
	}
	collectMLX(p.workers[EngineMLXAudio], true)
	for sw := range p.stoppingWorkers {
		if sw != nil && sw != p.workers[EngineMLXAudio] {
			collectMLX(sw, false)
		}
	}

	collectSherpa := func(w *managedAudioWorker, fromPrimarySlot bool) {
		if w == nil || (!fromPrimarySlot && w.engine != EngineSherpaONNX) || (!w.alive() && !w.stopping) {
			return
		}
		counted := make(map[string]struct{})
		for id, loaded := range w.loadedModels {
			if !loaded {
				continue
			}
			if _, ok := counted[id]; ok {
				continue
			}
			counted[id] = struct{}{}
			addModel(id)
			if entry, ok := lookupAudioCatalog(id); ok {
				total = saturatingAddUint64(total, entry.RamEstimateBytes)
			}
		}
		for id, count := range w.inFlightByModel {
			if count <= 0 {
				continue
			}
			if _, ok := counted[id]; ok {
				continue
			}
			counted[id] = struct{}{}
			addModel(id)
			if entry, ok := lookupAudioCatalog(id); ok {
				total = saturatingAddUint64(total, entry.RamEstimateBytes)
			}
		}
	}
	collectSherpa(p.workers[EngineSherpaONNX], true)
	for sw := range p.stoppingWorkers {
		if sw != nil && sw != p.workers[EngineSherpaONNX] {
			collectSherpa(sw, false)
		}
	}

	sort.Strings(active)
	return total, active
}

// ReloadHardwareAccel advances hwAccelGen synchronously and invalidates any
// Sherpa-ONNX worker whose execution mode disagrees with enabled so concurrent
// cold starts can never register a stale worker. MLX Audio stays on Metal.
func (p *AudioProvider) ReloadHardwareAccel(enabled bool) {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.hwAccelGen++
	p.hwAccelKnown = true
	p.hwAccelVal = enabled
	val := enabled
	p.cfg.UseGPU = &val
	p.lastSpeechDev = ""
	p.lastTtsDev = ""
	var toStop *managedAudioWorker
	var stopReapedCh chan struct{}
	if w := p.workers[EngineSherpaONNX]; w != nil && w.useGPU != enabled {
		delete(p.workers, EngineSherpaONNX)
		w.stale = true
		if w.inFlightTotal == 0 && !w.stopping {
			stopReapedCh = p.registerStopLocked(w)
			toStop = w
		} else {
			p.trackDrainingWorkerLocked(w)
		}
	}
	p.saveConfigLocked()
	p.mu.Unlock()
	if toStop != nil {
		_ = p.waitReaped(context.Background(), toStop, stopReapedCh)
	}
	p.notifySpeechChanged()
	p.notifyTtsChanged()
}

// Arbiter returns the MemoryArbiter coordinating unified memory for MLX Audio.
func (p *AudioProvider) Arbiter() *MemoryArbiter {
	if p == nil {
		return nil
	}
	return p.arbiter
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

func (p *AudioProvider) isRemoteAudioActive() bool {
	if p == nil {
		return false
	}
	p.cbMu.RLock()
	selectorFn := p.remoteAudioSelector
	p.cbMu.RUnlock()
	if selectorFn != nil {
		return strings.TrimSpace(selectorFn()) != ""
	}
	if strings.TrimSpace(p.modelSourceDir) == "" {
		return false
	}
	if source := localmodels.ReadOverlay(p.modelSourceDir); source != nil && source.RemoteAudio {
		return strings.TrimSpace(localmodels.NormalizeLocalPiModel(source.RuntimeModel)) != ""
	}
	return false
}

// ShouldHandleSpeechTranscribe reports whether a transcribe call should route to AudioProvider.
func (p *AudioProvider) ShouldHandleSpeechTranscribe(modelID string) bool {
	if p == nil || p.isRemoteAudioActive() {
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
	if p == nil || p.isRemoteAudioActive() {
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
	pruned := false
	if loaded.SpeechModelID != "" {
		entry, ok := lookupAudioCatalog(loaded.SpeechModelID)
		if !ok || entry.Role != "asr" || p.preflightReady(entry) != nil {
			loaded.SpeechModelID = ""
			pruned = true
		}
	}
	if loaded.TtsModelID != "" {
		entry, ok := lookupAudioCatalog(loaded.TtsModelID)
		if !ok || entry.Role != "tts" || p.preflightReady(entry) != nil {
			loaded.TtsModelID = ""
			pruned = true
		}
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
	if pruned {
		p.saveConfigLocked()
	}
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

type audioDownloadView struct {
	active       bool
	failed       bool
	engineFailed bool
	errCode      string
	errMsg       string
}

func deriveAudioModelSnapshotState(
	ms ManagedModelStatus,
	eng ManagedEngineStatus,
	hasEngine bool,
	dl audioDownloadView,
	workerLoaded bool,
) (string, *wire.LocalSpeechError) {
	if dl.active {
		return "downloading", nil
	}
	// The shared engine can be repaired independently of a voice download.
	// Never hide a failed model transfer or infer recovery from a missing probe.
	repaired := dl.engineFailed && hasEngine && eng.Installed && eng.State == "installed" &&
		eng.Error == nil && ms.Installed && ms.State == "installed" && ms.Error == nil
	if dl.failed && !repaired {
		if dl.errCode != "" {
			return "failed", &wire.LocalSpeechError{Code: dl.errCode, Message: dl.errMsg}
		}
		return "failed", &wire.LocalSpeechError{Code: "DOWNLOAD_FAILED", Message: dl.errMsg}
	}
	switch ms.State {
	case "downloading", "removing":
		return "downloading", nil
	case "installed":
		if hasEngine && !eng.Installed {
			if eng.State == "installing" {
				return "downloading", nil
			}
			if eng.State == "failed" || (eng.Error != nil && eng.Error.Code != "") {
				if eng.Error != nil && eng.Error.Code != "" {
					return "failed", &wire.LocalSpeechError{
						Code:    normalizeSpeechRefusalCode(eng.Error.Code),
						Message: eng.Error.Message,
					}
				}
				return "failed", &wire.LocalSpeechError{
					Code:    "TOOL_FAILED",
					Message: fmt.Sprintf("Voice engine %s installation failed.", eng.ID),
				}
			}
			return "failed", &wire.LocalSpeechError{
				Code:    "TOOL_NOT_INSTALLED",
				Message: fmt.Sprintf("Voice engine %s is not installed locally.", eng.ID),
			}
		}
		if workerLoaded {
			return "loaded", nil
		}
		return "idle", nil
	case "failed":
		if ms.Error != nil && ms.Error.Code != "" {
			return "failed", &wire.LocalSpeechError{
				Code:    normalizeSpeechRefusalCode(ms.Error.Code),
				Message: ms.Error.Message,
			}
		}
		return "failed", &wire.LocalSpeechError{Code: "DOWNLOAD_FAILED", Message: fmt.Sprintf("Failed to download %s.", ms.ID)}
	default:
		if ms.Error != nil && ms.Error.Code != "" {
			return "absent", &wire.LocalSpeechError{
				Code:    normalizeSpeechRefusalCode(ms.Error.Code),
				Message: ms.Error.Message,
			}
		}
		return "absent", nil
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
// LocalSpeechSnapshot without mutating the caller's slice and enforces at most
// one authoritative active model across upstream and lx-* rows.
func (p *AudioProvider) MergeSpeechSnapshot(ctx context.Context, base wire.LocalSpeechSnapshot) wire.LocalSpeechSnapshot {
	if p == nil || (base.Remote != nil && *base.Remote) || p.isRemoteAudioActive() {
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
	useGPU, _ := p.readHardwareAccelLocked()
	dlViews := make(map[string]audioDownloadView, len(p.downloads))
	for k, tr := range p.downloads {
		if tr != nil {
			dlViews[k] = tr.audioDownloadView
		}
	}
	loadedModels := make(map[string]bool)
	for _, w := range p.workers {
		if w != nil && w.alive() {
			for mid, ok := range w.loadedModels {
				if ok {
					loadedModels[mid] = true
				}
			}
		}
	}
	lastDev := p.lastSpeechDev
	p.mu.Unlock()

	authoritativeActiveID := activeCfgID
	if authoritativeActiveID == "" {
		if base.Config != nil && strings.TrimSpace(base.Config.ModelID) != "" && !IsAudioSpeechModelID(base.Config.ModelID) {
			authoritativeActiveID = strings.TrimSpace(base.Config.ModelID)
		} else {
			for _, m := range base.Models {
				if m.Active {
					authoritativeActiveID = m.ID
					break
				}
			}
		}
	}

	existing := make(map[string]struct{}, len(base.Models))
	merged := make([]wire.LocalSpeechModel, 0, len(base.Models)+2)
	for _, m := range base.Models {
		existing[m.ID] = struct{}{}
		m.Active = authoritativeActiveID != "" && m.ID == authoritativeActiveID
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
		engStatus, hasEngine := enginesByID[entry.Engine]
		dl := dlViews[entry.ID]
		if !dl.active && hasEngine && engStatus.State == "installing" && (ms.State == "downloading" || ms.State == "installed") {
			dl.active = true
		}
		workerLoaded := loadedModels[entry.ID]
		state, rowErr := deriveAudioModelSnapshotState(ms, engStatus, hasEngine, dl, workerLoaded)
		diskBytes := entry.DiskSizeBytes
		if ms.Installed && ms.DiskBytes > 0 {
			diskBytes = uint64(ms.DiskBytes)
		}
		notice := entry.UpstreamRepoID
		if !p.isModelSupportedOnHost(entry) && entry.PlatformHint != "" {
			notice = entry.UpstreamRepoID + " — " + entry.PlatformHint
		}
		active := authoritativeActiveID != "" && entry.ID == authoritativeActiveID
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
			Error:             rowErr,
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
		fallbackReason := ""
		if activeWorkerEngine == EngineMLXAudio {
			effDev = "metal"
		} else if effDev == "" {
			if activeCfgID == ModelIDFunASRNano && p.isAppleSiliconHost() {
				effDev = "cpu"
				if useGPU {
					fallbackReason = "cpu_optimal_for_int8"
				}
			} else if useGPU && p.isAppleSiliconHost() {
				effDev = "metal"
			} else {
				effDev = "cpu"
			}
		}
		rtState := "standby"
		if activeWorkerLoaded {
			rtState = "loaded"
		}
		vadDetector := "unknown"
		if base.Runtime != nil {
			switch strings.ToLower(strings.TrimSpace(base.Runtime.VadDetector)) {
			case "silero", "rms_fallback":
				vadDetector = strings.ToLower(strings.TrimSpace(base.Runtime.VadDetector))
			}
		}
		out.Runtime = &wire.LocalSpeechRuntime{
			Running:           activeWorkerLoaded,
			State:             rtState,
			ActiveModel:       activeCfgID,
			Engine:            activeWorkerEngine,
			RequestedDevice:   reqDev,
			EffectiveDevice:   effDev,
			FallbackReason:    fallbackReason,
			KeepLoadedSeconds: keepSecs,
			VadDetector:       vadDetector,
		}
	}
	return out
}

// MergeTtsSnapshot injects the Phase 3 lx-* TTS models into an upstream
// LocalTtsSnapshot without mutating the caller's slice and enforces at most
// one authoritative active model across upstream and lx-* rows.
func (p *AudioProvider) MergeTtsSnapshot(ctx context.Context, base wire.LocalTtsSnapshot) wire.LocalTtsSnapshot {
	if p == nil || (base.Remote != nil && *base.Remote) || p.isRemoteAudioActive() {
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
	useGPU, _ := p.readHardwareAccelLocked()
	dlViews := make(map[string]audioDownloadView, len(p.downloads))
	for k, tr := range p.downloads {
		if tr != nil {
			dlViews[k] = tr.audioDownloadView
		}
	}
	loadedModels := make(map[string]bool)
	for _, w := range p.workers {
		if w != nil && w.alive() {
			for mid, ok := range w.loadedModels {
				if ok {
					loadedModels[mid] = true
				}
			}
		}
	}
	lastDev := p.lastTtsDev
	p.mu.Unlock()

	authoritativeActiveID := activeCfgID
	if authoritativeActiveID == "" {
		if base.Config != nil && strings.TrimSpace(base.Config.ModelID) != "" && !IsAudioTtsModelID(base.Config.ModelID) {
			authoritativeActiveID = strings.TrimSpace(base.Config.ModelID)
		} else {
			for _, m := range base.Models {
				if m.Active {
					authoritativeActiveID = m.ID
					break
				}
			}
		}
	}

	existing := make(map[string]struct{}, len(base.Models))
	merged := make([]wire.LocalTtsModel, 0, len(base.Models)+2)
	for _, m := range base.Models {
		existing[m.ID] = struct{}{}
		m.Active = authoritativeActiveID != "" && m.ID == authoritativeActiveID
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
		engStatus, hasEngine := enginesByID[entry.Engine]
		dl := dlViews[entry.ID]
		if !dl.active && hasEngine && engStatus.State == "installing" && (ms.State == "downloading" || ms.State == "installed") {
			dl.active = true
		}
		workerLoaded := loadedModels[entry.ID]
		state, rowErr := deriveAudioModelSnapshotState(ms, engStatus, hasEngine, dl, workerLoaded)
		diskBytes := entry.DiskSizeBytes
		if ms.Installed && ms.DiskBytes > 0 {
			diskBytes = uint64(ms.DiskBytes)
		}
		notice := entry.UpstreamRepoID
		if !p.isModelSupportedOnHost(entry) && entry.PlatformHint != "" {
			notice = entry.UpstreamRepoID + " — " + entry.PlatformHint
		}
		active := authoritativeActiveID != "" && entry.ID == authoritativeActiveID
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
			Error:             rowErr,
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
	if arbCode, _, isArb := ArbiterErrorCode(err); isArb {
		return &wire.LocalSpeechActionRefusal{
			Code:   "MEMORY_INSUFFICIENT",
			Detail: localmodels.MemoryArbiterSafeMessage(arbCode),
		}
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
	if arbCode, _, isArb := ArbiterErrorCode(err); isArb {
		return &wire.LocalTtsActionRefusal{
			Code:   "MEMORY_INSUFFICIENT",
			Detail: localmodels.MemoryArbiterSafeMessage(arbCode),
		}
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
		"CHECKSUM_MISMATCH", "NETWORK_UNAVAILABLE", "CANCELLED", "VOICE_UNKNOWN",
		"MODEL_FILES_MISSING", "ENGINE_START_FAILED", "TOOL_NOT_INSTALLED":
		return strings.ToUpper(strings.TrimSpace(code))
	case "ENGINE_NOT_INSTALLED":
		return "TOOL_NOT_INSTALLED"
	case airgap.ErrorCodeBlocked:
		return "NETWORK_UNAVAILABLE"
	default:
		return "TOOL_FAILED"
	}
}

func isVoiceValidForEntry(entry audioModelCatalogEntry, voice string) bool {
	trimmed := strings.TrimSpace(voice)
	if trimmed == "" {
		return false
	}
	for _, v := range entry.Voices {
		if strings.EqualFold(v.ID, trimmed) {
			return true
		}
	}
	return false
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
		target := strings.TrimSpace(action.Model)
		if target != "" {
			if !IsAudioSpeechModelID(target) {
				// Upstream model unload must never touch lx-* workers.
				return nil, true
			}
			p.UnloadModel(runCtx, target)
		} else {
			p.UnloadSpeech(runCtx)
		}
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionConfigure:
		if IsAudioSpeechModelID(action.Model) {
			entry, ok := lookupAudioCatalog(action.Model)
			if !ok || entry.Role != "asr" {
				return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
			}
			if preErr := p.preflightReady(entry); preErr != nil {
				return mapManagerErrToSpeechRefusal(preErr), true
			}
		}
		p.mu.Lock()
		if IsAudioSpeechModelID(action.Model) {
			p.cfg.SpeechModelID = action.Model
		} else if action.Model != "" {
			// Caller verified upstream model configure succeeded; clear our lx-* selection.
			p.cfg.SpeechModelID = ""
		}
		if action.Language != "" {
			p.cfg.SpeechLanguage = action.Language
		}
		if action.KeepLoadedSeconds != nil && *action.KeepLoadedSeconds >= 0 {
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
			p.notifySpeechChanged()
			return mapManagerErrToSpeechRefusal(err), true
		}
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionCancel:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "asr" {
			return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if err := p.cancelModelDownloadWithEngine(runCtx, entry); err != nil {
			return mapManagerErrToSpeechRefusal(err), true
		}
		p.notifySpeechChanged()
		return nil, true

	case localmodels.SpeechActionRemove:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "asr" {
			return &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if err := p.validateRemovable(runCtx, entry); err != nil {
			return mapManagerErrToSpeechRefusal(err), true
		}
		p.UnloadModel(runCtx, entry.ID)
		if _, err := p.manager.Act(runCtx, ManagerActionRequest{TargetType: "model", TargetID: entry.ID, Action: "remove"}); err != nil {
			return mapManagerErrToSpeechRefusal(err), true
		}
		p.mu.Lock()
		delete(p.downloads, entry.ID)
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
		if err := p.loadModelForAction(runCtx, entry); err != nil {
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
		target := strings.TrimSpace(action.Model)
		if target != "" {
			if !IsAudioTtsModelID(target) {
				// Upstream model unload must never touch lx-* workers.
				return nil, true
			}
			p.UnloadModel(runCtx, target)
		} else {
			p.UnloadTts(runCtx)
		}
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionConfigure:
		if IsAudioTtsModelID(action.Model) {
			entry, ok := lookupAudioCatalog(action.Model)
			if !ok || entry.Role != "tts" {
				return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
			}
			if preErr := p.preflightReady(entry); preErr != nil {
				return mapManagerErrToTtsRefusal(preErr), true
			}
			if action.Voice != "" && !isVoiceValidForEntry(entry, action.Voice) {
				return &wire.LocalTtsActionRefusal{
					Code:   "VOICE_UNKNOWN",
					Detail: fmt.Sprintf("Voice %q is not supported by %s.", action.Voice, entry.ID),
				}, true
			}
		}
		p.mu.Lock()
		if IsAudioTtsModelID(action.Model) {
			p.cfg.TtsModelID = action.Model
		} else if action.Model != "" {
			// Caller verified upstream model configure succeeded; clear our lx-* selection.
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
		if action.KeepLoadedSeconds != nil && *action.KeepLoadedSeconds >= 0 {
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
			p.notifyTtsChanged()
			return mapManagerErrToTtsRefusal(err), true
		}
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionCancel:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "tts" {
			return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if err := p.cancelModelDownloadWithEngine(runCtx, entry); err != nil {
			return mapManagerErrToTtsRefusal(err), true
		}
		p.notifyTtsChanged()
		return nil, true

	case localmodels.TtsActionRemove:
		entry, ok := lookupAudioCatalog(action.Model)
		if !ok || entry.Role != "tts" {
			return &wire.LocalTtsActionRefusal{Code: "MODEL_UNKNOWN"}, true
		}
		if err := p.validateRemovable(runCtx, entry); err != nil {
			return mapManagerErrToTtsRefusal(err), true
		}
		p.UnloadModel(runCtx, entry.ID)
		if _, err := p.manager.Act(runCtx, ManagerActionRequest{TargetType: "model", TargetID: entry.ID, Action: "remove"}); err != nil {
			return mapManagerErrToTtsRefusal(err), true
		}
		p.mu.Lock()
		delete(p.downloads, entry.ID)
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
		if err := p.loadModelForAction(runCtx, entry); err != nil {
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

func (p *AudioProvider) validateRemovable(ctx context.Context, entry audioModelCatalogEntry) error {
	p.mu.Lock()
	if w := p.workers[entry.Engine]; w != nil && w.inFlightByModel[entry.ID] > 0 {
		p.mu.Unlock()
		return &ManagerActionError{
			Code:    "INVALID_STATE",
			Message: fmt.Sprintf("Model %s is currently handling an active request.", entry.ID),
		}
	}
	if tr := p.downloads[entry.ID]; tr != nil && tr.active {
		p.mu.Unlock()
		return &ManagerActionError{
			Code:    "JOB_RUNNING",
			Message: fmt.Sprintf("Model %s is currently downloading.", entry.ID),
		}
	}
	p.mu.Unlock()

	if st, ok := p.probeStatus(ctx); ok {
		for _, m := range st.Models {
			if m.ID != entry.ID {
				continue
			}
			if m.State == "downloading" || m.State == "removing" {
				return &ManagerActionError{
					Code:    "JOB_RUNNING",
					Message: fmt.Sprintf("Model %s has an active job in progress.", entry.ID),
				}
			}
			if !m.Installed {
				return &ManagerActionError{
					Code:    "INVALID_STATE",
					Message: fmt.Sprintf("Model %s is not installed.", entry.ID),
				}
			}
			if !m.CanRemove {
				return &ManagerActionError{
					Code:    "INVALID_STATE",
					Message: fmt.Sprintf("Model %s is externally managed and cannot be removed here.", entry.ID),
				}
			}
			break
		}
	}
	return nil
}

func (p *AudioProvider) hasOtherActiveDownloadOnEngineLocked(engine, excludeModelID string) bool {
	for mid, tr := range p.downloads {
		if mid != excludeModelID && tr != nil && tr.active && tr.engine == engine {
			return true
		}
	}
	return false
}

func (p *AudioProvider) startModelDownloadWithEngine(ctx context.Context, entry audioModelCatalogEntry, isSpeech bool) error {
	if airgap.Enabled() {
		req := ManagerActionRequest{TargetType: "model", TargetID: entry.ID, Action: "download"}
		kind, host := p.manager.outboundTargetForAction(req)
		airgap.RecordBlocked(p.manager.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, kind, host)
		return &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: downloading local voice engines or models is blocked.",
		}
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Audio provider is closed."}
	}
	if prev := p.downloads[entry.ID]; prev != nil && prev.cancel != nil {
		prev.cancel()
	}
	p.downloadGen++
	gen := p.downloadGen
	tracker := &audioDownloadTracker{
		gen:               gen,
		engine:            entry.Engine,
		audioDownloadView: audioDownloadView{active: true},
	}
	p.downloads[entry.ID] = tracker
	p.mu.Unlock()

	markFailed := func(err error, engineFailed bool) {
		code := "DOWNLOAD_FAILED"
		msg := err.Error()
		var actErr *ManagerActionError
		if errors.As(err, &actErr) {
			code = normalizeSpeechRefusalCode(actErr.Code)
			if strings.TrimSpace(actErr.Message) != "" {
				msg = actErr.Message
			}
		}
		p.mu.Lock()
		if cur := p.downloads[entry.ID]; cur != nil && cur.gen == gen {
			cur.active = false
			cur.failed = true
			cur.engineFailed = engineFailed
			cur.errCode = code
			cur.errMsg = msg
			cur.cancel = nil
		}
		p.mu.Unlock()
	}

	// Ensure isolated engine venv is triggered asynchronously if absent while
	// starting the model download so the user only clicks Download once.
	engineStarted := false
	if st, ok := p.probeStatus(ctx); ok {
		for _, eng := range st.Engines {
			if eng.ID == entry.Engine && !eng.Installed {
				if eng.State == "installing" {
					engineStarted = true
					break
				}
				if eng.CanInstall {
					if _, engErr := p.manager.Act(ctx, ManagerActionRequest{
						TargetType: "engine",
						TargetID:   entry.Engine,
						Action:     "install",
					}); engErr != nil {
						var actErr *ManagerActionError
						if errors.As(engErr, &actErr) && actErr.Code == "JOB_RUNNING" {
							engineStarted = true
						} else {
							markFailed(engErr, true)
							return engErr
						}
					} else {
						engineStarted = true
					}
				}
				break
			}
		}
	}

	p.mu.Lock()
	if cur := p.downloads[entry.ID]; cur != nil && cur.gen == gen {
		cur.engineStarted = engineStarted
	}
	p.mu.Unlock()

	if _, err := p.manager.Act(ctx, ManagerActionRequest{
		TargetType: "model",
		TargetID:   entry.ID,
		Action:     "download",
	}); err != nil {
		var actErr *ManagerActionError
		if !errors.As(err, &actErr) || actErr.Code != "JOB_RUNNING" {
			if engineStarted {
				p.mu.Lock()
				otherUsing := p.hasOtherActiveDownloadOnEngineLocked(entry.Engine, entry.ID)
				p.mu.Unlock()
				if !otherUsing {
					_, _ = p.manager.Act(ctx, ManagerActionRequest{
						TargetType: "engine",
						TargetID:   entry.Engine,
						Action:     "cancel",
					})
				}
			}
			markFailed(err, false)
			return err
		}
	}

	p.startProgressPoll(entry.ID, entry.Engine, gen, isSpeech)
	return nil
}

func isCancelAlreadySettledErr(err error) bool {
	if err == nil {
		return false
	}
	var actErr *ManagerActionError
	if errors.As(err, &actErr) {
		code := strings.ToUpper(strings.TrimSpace(actErr.Code))
		return code == "INVALID_STATE" || code == "JOB_NOT_FOUND" || code == "NOT_RUNNING"
	}
	return false
}

func (p *AudioProvider) cancelModelDownloadWithEngine(ctx context.Context, entry audioModelCatalogEntry) error {
	p.mu.Lock()
	tr := p.downloads[entry.ID]
	hadTracker := tr != nil && tr.active
	var trackerGen uint64
	var engineStarted bool
	if tr != nil {
		trackerGen = tr.gen
		engineStarted = tr.engineStarted
	}
	otherUsingEngine := p.hasOtherActiveDownloadOnEngineLocked(entry.Engine, entry.ID)
	p.mu.Unlock()

	shouldCancelEngine := hadTracker && engineStarted && !otherUsingEngine

	_, modelCancelErr := p.manager.Act(ctx, ManagerActionRequest{
		TargetType: "model",
		TargetID:   entry.ID,
		Action:     "cancel",
	})

	var engineCancelErr error
	if shouldCancelEngine {
		_, engineCancelErr = p.manager.Act(ctx, ManagerActionRequest{
			TargetType: "engine",
			TargetID:   entry.Engine,
			Action:     "cancel",
		})
	}

	modelFailedUnexpected := modelCancelErr != nil && !isCancelAlreadySettledErr(modelCancelErr)
	engineFailedUnexpected := shouldCancelEngine && engineCancelErr != nil && !isCancelAlreadySettledErr(engineCancelErr)
	modelSucceeded := modelCancelErr == nil
	engineSucceeded := shouldCancelEngine && engineCancelErr == nil

	if modelFailedUnexpected || engineFailedUnexpected {
		// Keep the tracker and poller alive for the side that failed to cancel so
		// progress/failure notifications are never dropped.
		if engineSucceeded && modelFailedUnexpected {
			p.mu.Lock()
			if cur := p.downloads[entry.ID]; tr != nil && cur == tr && cur.gen == trackerGen {
				cur.engineStarted = false
			}
			p.mu.Unlock()
		}
		if modelFailedUnexpected {
			return modelCancelErr
		}
		return engineCancelErr
	}

	if modelSucceeded || engineSucceeded {
		var prevCancel context.CancelFunc
		p.mu.Lock()
		if cur := p.downloads[entry.ID]; tr != nil && cur == tr && cur.gen == trackerGen {
			prevCancel = cur.cancel
			cur.active = false
			cur.cancel = nil
			delete(p.downloads, entry.ID)
		}
		p.mu.Unlock()
		if prevCancel != nil {
			prevCancel()
		}
		return nil
	}

	return modelCancelErr
}

func (p *AudioProvider) startProgressPoll(modelID, engineID string, gen uint64, isSpeech bool) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	cur := p.downloads[modelID]
	if cur == nil || cur.gen != gen {
		p.mu.Unlock()
		return
	}
	pollCtx, cancel := context.WithCancel(context.Background())
	cur.cancel = cancel
	p.mu.Unlock()

	notify := func() {
		if isSpeech {
			p.notifySpeechChanged()
		} else {
			p.notifyTtsChanged()
		}
	}

	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		ticker := time.NewTicker(audioPollProgressInterval)
		defer ticker.Stop()
		for {
			select {
			case <-pollCtx.Done():
				return
			case <-ticker.C:
				st, ok := p.probeStatus(pollCtx)
				if !ok {
					notify()
					continue
				}
				var ms ManagedModelStatus
				var hasModel bool
				for _, m := range st.Models {
					if m.ID == modelID {
						ms = m
						hasModel = true
						break
					}
				}
				var es ManagedEngineStatus
				var hasEngine bool
				for _, e := range st.Engines {
					if e.ID == engineID {
						es = e
						hasEngine = true
						break
					}
				}

				modelBusy := hasModel && (ms.State == "downloading" || ms.State == "removing")
				engineBusy := hasEngine && es.State == "installing"
				if modelBusy || engineBusy {
					notify()
					continue
				}

				// Both engine install and model download have settled. Commit the
				// terminal state BEFORE emitting the final notification so listeners
				// always observe the settled ready/failed/cancelled snapshot.
				p.mu.Lock()
				tracker := p.downloads[modelID]
				if tracker != nil && tracker.gen == gen {
					tracker.active = false
					tracker.cancel = nil
					switch {
					case hasModel && (ms.State == "failed" || (ms.Error != nil && ms.Error.Code != "")):
						tracker.failed = true
						if ms.Error != nil && ms.Error.Code != "" {
							tracker.errCode = normalizeSpeechRefusalCode(ms.Error.Code)
							tracker.errMsg = ms.Error.Message
						} else {
							tracker.errCode = "DOWNLOAD_FAILED"
							tracker.errMsg = fmt.Sprintf("Failed to download %s.", modelID)
						}
					case hasEngine && !es.Installed && (es.State == "failed" || (es.Error != nil && es.Error.Code != "") || tracker.engineStarted):
						tracker.failed = true
						tracker.engineFailed = true
						if es.Error != nil && es.Error.Code != "" {
							tracker.errCode = normalizeSpeechRefusalCode(es.Error.Code)
							tracker.errMsg = es.Error.Message
						} else {
							tracker.errCode = "TOOL_FAILED"
							tracker.errMsg = fmt.Sprintf("Voice engine %s installation failed.", engineID)
						}
					default:
						delete(p.downloads, modelID)
					}
				}
				p.mu.Unlock()

				notify()
				return
			}
		}
	}()
}

func (p *AudioProvider) engineVenvBinDir(engineID string) string {
	venvDir := filepath.Join(p.manager.ToolsDirectory(), "multimodal", engineID, "venv")
	if runtime.GOOS == "windows" {
		return filepath.Join(venvDir, "Scripts")
	}
	return filepath.Join(venvDir, "bin")
}

func (p *AudioProvider) engineVenvPython(engineID string) string {
	binDir := p.engineVenvBinDir(engineID)
	if runtime.GOOS == "windows" {
		return filepath.Join(binDir, "python.exe")
	}
	return filepath.Join(binDir, "python")
}

func audioEngineExecutables(engineID string) []string {
	switch engineID {
	case EngineSherpaONNX:
		return []string{"sherpa-onnx-cli"}
	case EngineMLXAudio:
		return []string{"mlx_audio.stt.generate", "mlx_audio.tts.generate"}
	default:
		return nil
	}
}

// verifyManagedAudioEngine confirms that engineID's isolated venv contains both
// a real non-symlink Python interpreter AND an installed engine executable
// (not just a bare python binary).
func (p *AudioProvider) verifyManagedAudioEngine(engineID string) bool {
	if p == nil || p.manager == nil {
		return false
	}
	toolsDir := p.manager.ToolsDirectory()
	binDir := p.engineVenvBinDir(engineID)
	if ensureNoSymlinkPath(toolsDir, binDir) != nil {
		return false
	}
	venvPy := p.engineVenvPython(engineID)
	if !isExecutableFile(venvPy) {
		return false
	}
	exes := audioEngineExecutables(engineID)
	if len(exes) == 0 {
		return false
	}
	for _, name := range exes {
		candidates := []string{name}
		if runtime.GOOS == "windows" {
			candidates = []string{name + ".exe", name + ".cmd", name}
		}
		for _, cand := range candidates {
			full := filepath.Join(binDir, cand)
			if ensureNoSymlinkPath(toolsDir, full) == nil && isExecutableFile(full) {
				return true
			}
		}
	}
	return false
}

func requiredAudioModelFiles(modelID string) []string {
	switch modelID {
	case ModelIDKokoroV11:
		return []string{"model.onnx", "voices.bin", "tokens.txt"}
	case ModelIDFunASRNano:
		return []string{
			"encoder_adaptor.int8.onnx",
			"llm.int8.onnx",
			"embedding.int8.onnx",
			"Qwen3-0.6B/tokenizer.json",
		}
	case ModelIDQwen3ASR8Bit, ModelIDQwen3TTSCustomVoice:
		return []string{"config.json"}
	default:
		return nil
	}
}

func isMLXWeightFilename(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	return strings.HasSuffix(lower, ".safetensors") || strings.HasSuffix(lower, ".npz")
}

// hasRootLevelMLXWeights ensures MLX checkpoints have at least one non-empty
// root-level main weight file (*.safetensors / *.npz directly under modelDir)
// rather than accepting a half-populated directory that only has a nested
// speech_tokenizer/model.safetensors file. If model.safetensors.index.json is
// present, every referenced shard must also exist and be non-empty.
func hasRootLevelMLXWeights(modelDir string) bool {
	entries, err := os.ReadDir(modelDir)
	if err != nil {
		return false
	}
	foundRootWeight := false
	for _, d := range entries {
		if d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			continue
		}
		if !isMLXWeightFilename(d.Name()) {
			continue
		}
		full := filepath.Join(modelDir, d.Name())
		if ensureNoSymlinkPath(modelDir, full) != nil {
			return false
		}
		info, lErr := os.Lstat(full)
		if lErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 {
			continue
		}
		foundRootWeight = true
		break
	}
	if !foundRootWeight {
		return false
	}
	indexPath := filepath.Join(modelDir, "model.safetensors.index.json")
	if idxInfo, idxErr := os.Lstat(indexPath); idxErr == nil {
		if idxInfo.Mode()&os.ModeSymlink != 0 || !idxInfo.Mode().IsRegular() || idxInfo.Size() <= 0 || idxInfo.Size() > 4<<20 {
			return false
		}
		raw, rErr := os.ReadFile(indexPath)
		if rErr != nil {
			return false
		}
		var idx struct {
			WeightMap map[string]string `json:"weight_map"`
		}
		if json.Unmarshal(raw, &idx) != nil || len(idx.WeightMap) == 0 {
			return false
		}
		seen := make(map[string]struct{}, 8)
		for _, rel := range idx.WeightMap {
			if _, dup := seen[rel]; dup {
				continue
			}
			seen[rel] = struct{}{}
			if !isSafeRelModelPath(rel) {
				return false
			}
			shardPath := filepath.Join(modelDir, filepath.FromSlash(rel))
			if ensureNoSymlinkPath(modelDir, shardPath) != nil {
				return false
			}
			sInfo, sErr := os.Lstat(shardPath)
			if sErr != nil || sInfo.Mode()&os.ModeSymlink != 0 || !sInfo.Mode().IsRegular() || sInfo.Size() <= 0 {
				return false
			}
		}
	}
	return true
}

// verifyAudioModelDir checks that entry's managed weights directory passes
// verifyLocalModelWeightsDir (non-symlink tree, valid manifest if present, no
// .part files, non-empty weight file) and contains every required file.
func (p *AudioProvider) verifyAudioModelDir(entry audioModelCatalogEntry) bool {
	if p == nil || p.manager == nil {
		return false
	}
	baseDir := p.manager.BaseDirectory()
	modelDir := p.modelInstallDir(entry)
	if !verifyLocalModelWeightsDir(baseDir, modelDir) {
		return false
	}
	for _, rel := range requiredAudioModelFiles(entry.ID) {
		full := filepath.Join(modelDir, filepath.FromSlash(rel))
		if ensureNoSymlinkPath(modelDir, full) != nil {
			return false
		}
		info, err := os.Lstat(full)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 {
			return false
		}
	}
	if entry.Engine == EngineMLXAudio && !hasRootLevelMLXWeights(modelDir) {
		return false
	}
	return true
}

// preflightReady validates platform support, managed engine readiness, and
// local weight integrity BEFORE acquiring MemoryArbiter (evicting LLMs),
// spawning any worker subprocess, or persisting user selection.
func (p *AudioProvider) preflightReady(entry audioModelCatalogEntry) error {
	if !p.isModelSupportedOnHost(entry) {
		return &ManagerActionError{Code: "PLATFORM_UNSUPPORTED", Message: entry.PlatformHint}
	}
	if p.workerStarter != nil {
		return nil
	}
	if !p.verifyManagedAudioEngine(entry.Engine) {
		return &ManagerActionError{
			Code:    "ENGINE_NOT_INSTALLED",
			Message: fmt.Sprintf("Voice engine %s is not installed locally.", entry.Engine),
		}
	}
	if !p.verifyAudioModelDir(entry) {
		return &ManagerActionError{
			Code:    "MODEL_FILES_MISSING",
			Message: fmt.Sprintf("Model weights for %s are missing or incomplete.", entry.ID),
		}
	}
	return nil
}

func (p *AudioProvider) modelInstallDir(entry audioModelCatalogEntry) string {
	return filepath.Join(p.manager.BaseDirectory(), "multimodal", entry.Engine, entry.DirName)
}

func (p *AudioProvider) effectiveIdleSecondsLocked(entry audioModelCatalogEntry) int64 {
	if p.idleSeconds != audioDefaultIdleSeconds {
		if p.idleSeconds > 0 {
			return p.idleSeconds
		}
		return audioDefaultIdleSeconds
	}
	asrConfiguredOnEngine := false
	if p.cfg.SpeechModelID != "" {
		if spEntry, ok := lookupAudioCatalog(p.cfg.SpeechModelID); ok && spEntry.Engine == entry.Engine {
			asrConfiguredOnEngine = true
		}
	}
	ttsConfiguredOnEngine := false
	if p.cfg.TtsModelID != "" {
		if ttsEntry, ok := lookupAudioCatalog(p.cfg.TtsModelID); ok && ttsEntry.Engine == entry.Engine {
			ttsConfiguredOnEngine = true
		}
	}
	var chosen int64
	switch entry.Role {
	case "tts":
		chosen = p.cfg.TtsKeepLoadedSecs
		if asrConfiguredOnEngine && p.cfg.SpeechKeepLoadedSecs > chosen {
			chosen = p.cfg.SpeechKeepLoadedSecs
		}
	case "asr":
		chosen = p.cfg.SpeechKeepLoadedSecs
		if ttsConfiguredOnEngine && p.cfg.TtsKeepLoadedSecs > chosen {
			chosen = p.cfg.TtsKeepLoadedSecs
		}
	default:
		chosen = p.idleSeconds
	}
	if chosen <= 0 {
		chosen = audioDefaultIdleSeconds
	}
	return chosen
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

func (p *AudioProvider) engineStartGate(engine string) *audioStartGate {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.engineStartGates == nil {
		p.engineStartGates = make(map[string]*audioStartGate)
	}
	if gate, ok := p.engineStartGates[engine]; ok && gate != nil {
		return gate
	}
	gate := newAudioStartGate()
	p.engineStartGates[engine] = gate
	return gate
}

func (p *AudioProvider) ensureCloseContextLocked() (context.Context, context.CancelFunc) {
	if p.closeCtx == nil {
		p.closeCtx, p.closeCancel = context.WithCancel(context.Background())
		if p.closed {
			p.closeCancel()
		}
	}
	return p.closeCtx, p.closeCancel
}

func (p *AudioProvider) ensureWorkerChannelsLocked(w *managedAudioWorker) chan struct{} {
	if w == nil {
		return nil
	}
	if w.stopped == nil {
		w.stopped = make(chan struct{})
	}
	if w.reapedCh == nil {
		w.reapedCh = make(chan struct{})
	}
	return w.reapedCh
}

func (p *AudioProvider) hasStoppingEngineWorkerLocked(engine string) bool {
	for sw := range p.stoppingWorkers {
		if sw != nil && sw.engine == engine && (sw.alive() || sw.stopping) {
			return true
		}
	}
	return false
}

func (p *AudioProvider) trackDrainingWorkerLocked(w *managedAudioWorker) {
	if w == nil || w.reaped {
		return
	}
	p.ensureWorkerChannelsLocked(w)
	if p.stoppingWorkers == nil {
		p.stoppingWorkers = make(map[*managedAudioWorker]struct{})
	}
	p.stoppingWorkers[w] = struct{}{}
}

// registerStopLocked schedules termination and unconditional reap of w at most
// once under p.mu. Already-reaped workers are never reinserted into
// p.stoppingWorkers, and at most one reaper goroutine runs per worker.
func (p *AudioProvider) registerStopLocked(w *managedAudioWorker) chan struct{} {
	if w == nil {
		return nil
	}
	reapedCh := p.ensureWorkerChannelsLocked(w)
	if w.reaped || w.stopRegistered {
		return reapedCh
	}
	w.stale = true
	w.stopping = true
	w.stopRegistered = true
	if p.stoppingWorkers == nil {
		p.stoppingWorkers = make(map[*managedAudioWorker]struct{})
	}
	p.stoppingWorkers[w] = struct{}{}
	go func() {
		w.triggerStopAndWaitReap()
		p.mu.Lock()
		w.loadedModels = make(map[string]bool)
		w.uncertainModels = nil
		w.reconcileModels = nil
		w.reconcileNeeded = false
		w.stopping = false
		w.reaped = true
		delete(p.stoppingWorkers, w)
		p.mu.Unlock()
		w.closeReaped()
		if p.arbiter != nil {
			p.arbiter.NotifyResidentChanged()
		}
	}()
	return reapedCh
}

func (p *AudioProvider) waitReaped(ctx context.Context, w *managedAudioWorker, reapedCh chan struct{}) error {
	if w == nil || reapedCh == nil {
		return nil
	}
	select {
	case <-reapedCh:
		return nil
	default:
	}
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-reapedCh:
		return nil
	case <-ctx.Done():
		if w.cmd != nil {
			_ = process.Signal(w.cmd, syscall.SIGKILL)
		}
		return ctx.Err()
	}
}

func (p *AudioProvider) stopTrackedWorker(ctx context.Context, w *managedAudioWorker) error {
	if w == nil {
		return nil
	}
	p.mu.Lock()
	reapedCh := p.registerStopLocked(w)
	p.mu.Unlock()
	return p.waitReaped(ctx, w, reapedCh)
}

func (p *AudioProvider) recordWorkerUseLocked(w *managedAudioWorker, modelID string) {
	w.inFlightTotal++
	if w.inFlightByModel == nil {
		w.inFlightByModel = make(map[string]int)
	}
	w.inFlightByModel[modelID]++
	w.bumpModelLoadGen(modelID)
	if strings.TrimSpace(modelID) != "" {
		w.lastModelID = modelID
	}
}

func (p *AudioProvider) tryBeginWorkerUseLocked(w *managedAudioWorker, expectedGen uint64, modelID string) bool {
	if p.closed || w == nil || p.workers[w.engine] != w || w.gen != expectedGen || w.stale || w.stopping || !w.alive() {
		return false
	}
	p.recordWorkerUseLocked(w, modelID)
	return true
}

type audioWorkerHealth struct {
	hasActiveModel  bool
	activeModel     string
	hasLoadedModels bool
	loadedModels    map[string]bool
	activeRequests  *int
}

func equalLoadedModelSets(a, b map[string]bool) bool {
	countA := 0
	for id, ok := range a {
		if ok {
			countA++
			if !b[id] {
				return false
			}
		}
	}
	countB := 0
	for _, ok := range b {
		if ok {
			countB++
		}
	}
	return countA == countB
}

func (p *AudioProvider) workerBytesLocked(w *managedAudioWorker) uint64 {
	if w == nil || (!w.alive() && !w.stopping) {
		return 0
	}
	if w.engine == EngineMLXAudio {
		var wMax uint64
		for id, loaded := range w.loadedModels {
			if loaded {
				if entry, ok := lookupAudioCatalog(id); ok && entry.RamEstimateBytes > wMax {
					wMax = entry.RamEstimateBytes
				}
			}
		}
		for id, count := range w.inFlightByModel {
			if count > 0 {
				if entry, ok := lookupAudioCatalog(id); ok && entry.RamEstimateBytes > wMax {
					wMax = entry.RamEstimateBytes
				}
			}
		}
		if wMax == 0 {
			if entry, ok := lookupAudioCatalog(w.lastModelID); ok {
				wMax = entry.RamEstimateBytes
			} else if entry, ok := lookupAudioCatalog(ModelIDQwen3ASR8Bit); ok {
				wMax = entry.RamEstimateBytes
			} else {
				wMax = 2 << 30
			}
		}
		return wMax
	}
	counted := make(map[string]struct{})
	var workerBytes uint64
	for id, loaded := range w.loadedModels {
		if !loaded {
			continue
		}
		if _, dup := counted[id]; dup {
			continue
		}
		counted[id] = struct{}{}
		if entry, ok := lookupAudioCatalog(id); ok {
			workerBytes = saturatingAddUint64(workerBytes, entry.RamEstimateBytes)
		}
	}
	for id, count := range w.inFlightByModel {
		if count <= 0 {
			continue
		}
		if _, dup := counted[id]; dup {
			continue
		}
		counted[id] = struct{}{}
		if entry, ok := lookupAudioCatalog(id); ok {
			workerBytes = saturatingAddUint64(workerBytes, entry.RamEstimateBytes)
		}
	}
	if workerBytes == 0 {
		if entry, ok := lookupAudioCatalog(w.lastModelID); ok && entry.RamEstimateBytes > 0 {
			workerBytes = entry.RamEstimateBytes
		} else {
			workerBytes = sherpaConservativeWorkerFloorB
		}
	}
	return workerBytes
}

func (p *AudioProvider) totalInFlightLocked(w *managedAudioWorker) int {
	if w == nil {
		return 0
	}
	byModelSum := 0
	for _, count := range w.inFlightByModel {
		if count > 0 {
			byModelSum += count
		}
	}
	base := w.inFlightTotal
	if byModelSum > base {
		base = byModelSum
	}
	return base + w.inFlightUnloads
}

func (p *AudioProvider) engineResidentBytesLocked(engine string) uint64 {
	var total uint64
	primary := p.workers[engine]
	if primary != nil {
		total = saturatingAddUint64(total, p.workerBytesLocked(primary))
	}
	for sw := range p.stoppingWorkers {
		if sw != nil && sw != primary && sw.engine == engine {
			total = saturatingAddUint64(total, p.workerBytesLocked(sw))
		}
	}
	return total
}

func (p *AudioProvider) clearModelReconcileLocked(w *managedAudioWorker, modelID string) {
	if w == nil {
		return
	}
	trimmed := strings.TrimSpace(modelID)
	if w.engine == EngineMLXAudio {
		if w.hasOtherUncertainModel(trimmed) {
			w.reconcileNeeded = true
			w.reconcileEpoch++
			return
		}
		w.reconcileNeeded = false
		w.reconcileModels = nil
		return
	}
	if trimmed != "" {
		delete(w.reconcileModels, trimmed)
	}
	w.reconcileNeeded = len(w.reconcileModels) > 0
}

func (p *AudioProvider) queryWorkerHealth(ctx context.Context, w *managedAudioWorker) (audioWorkerHealth, bool) {
	if p == nil || w == nil || !w.alive() || strings.TrimSpace(w.baseURL) == "" {
		return audioWorkerHealth{}, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	p.mu.Lock()
	closeCtx, _ := p.ensureCloseContextLocked()
	p.mu.Unlock()
	healthCtx, cancel := context.WithTimeout(ctx, audioHealthProbeTimeout)
	defer cancel()
	stopCloseCancel := context.AfterFunc(closeCtx, cancel)
	defer stopCloseCancel()
	req, err := http.NewRequestWithContext(healthCtx, http.MethodGet, w.baseURL+"/health", nil)
	if err != nil {
		return audioWorkerHealth{}, false
	}
	// Use a fresh connection so /health enters Python's single-threaded accept
	// loop strictly behind any previously written request.
	req.Close = true
	req.Header.Set("Authorization", "Bearer "+w.bearerToken)
	resp, err := p.httpClient.Do(req)
	if err != nil {
		return audioWorkerHealth{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return audioWorkerHealth{}, false
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return audioWorkerHealth{}, false
	}
	var payload map[string]json.RawMessage
	if json.Unmarshal(raw, &payload) != nil {
		return audioWorkerHealth{}, false
	}
	if okRaw, exists := payload["ok"]; exists {
		var okFlag bool
		if json.Unmarshal(okRaw, &okFlag) != nil || !okFlag {
			return audioWorkerHealth{}, false
		}
	}
	var out audioWorkerHealth
	if activeRaw, exists := payload["active_model"]; exists {
		trimmedRaw := bytes.TrimSpace(activeRaw)
		if len(trimmedRaw) > 0 && !bytes.Equal(trimmedRaw, []byte("null")) {
			var parsed string
			if json.Unmarshal(trimmedRaw, &parsed) == nil {
				out.hasActiveModel = true
				out.activeModel = strings.TrimSpace(parsed)
			}
		}
	}
	if loadedRaw, exists := payload["loaded_models"]; exists {
		trimmedRaw := bytes.TrimSpace(loadedRaw)
		if len(trimmedRaw) > 0 && !bytes.Equal(trimmedRaw, []byte("null")) {
			var parsed []string
			if json.Unmarshal(trimmedRaw, &parsed) == nil && parsed != nil {
				out.hasLoadedModels = true
				out.loadedModels = make(map[string]bool, len(parsed))
				for _, rawID := range parsed {
					if id := strings.TrimSpace(rawID); id != "" {
						out.loadedModels[id] = true
					}
				}
			}
		}
	}
	if activeReqRaw, exists := payload["active_requests"]; exists {
		trimmedRaw := bytes.TrimSpace(activeReqRaw)
		if len(trimmedRaw) > 0 && !bytes.Equal(trimmedRaw, []byte("null")) {
			var parsed int
			if json.Unmarshal(trimmedRaw, &parsed) != nil || parsed < 0 {
				return audioWorkerHealth{}, false
			}
			out.activeRequests = &parsed
		}
	}
	return out, true
}

// reconcileSherpaWorkerAfterAbort queries /health for a Sherpa worker after a
// failed or cancelled post-dispatch call and clears uncertain or failed models
// only when /health confirms the worker is idle (active_requests == 0 whenever
// uncertainModels is non-empty) and explicitly lists loaded_models at the exact
// matching worker generation, workerEpoch, and per-model load generation with
// zero Go RPCs in flight.
func (p *AudioProvider) reconcileSherpaWorkerAfterAbort(
	healthCtx context.Context,
	reapCtx context.Context,
	w *managedAudioWorker,
	capturedWorkerGen uint64,
	targetModelID string,
	expectedModelGen uint64,
	startEpoch uint64,
) bool {
	trimmedModel := strings.TrimSpace(targetModelID)
	if p == nil || w == nil || trimmedModel == "" {
		return false
	}
	health, ok := p.queryWorkerHealth(healthCtx, w)
	if !ok || !health.hasLoadedModels {
		return false
	}
	if health.activeRequests != nil && *health.activeRequests > 0 {
		return false
	}
	var (
		toStop        *managedAudioWorker
		stopReapedCh  chan struct{}
		notifyArbiter bool
		reconciled    bool
	)
	p.mu.Lock()
	if p.workers[EngineSherpaONNX] == w &&
		w.gen == capturedWorkerGen &&
		!w.stale && !w.stopping && !w.reaped && w.alive() &&
		p.totalInFlightLocked(w) == 0 &&
		w.workerEpoch == startEpoch {
		var curModelGen uint64
		if w.modelLoadGen != nil {
			curModelGen = w.modelLoadGen[trimmedModel]
		}
		if curModelGen == expectedModelGen {
			if w.hasUncertainModels() && (health.activeRequests == nil || *health.activeRequests != 0) {
				// Fail closed: uncertain dispatches require an explicit
				// worker-side active_requests==0 fence before /health may
				// clear conservative residency.
				w.reconcileNeeded = true
				p.mu.Unlock()
				return false
			}
			reconciled = true
			if health.activeRequests != nil && *health.activeRequests == 0 {
				w.uncertainModels = nil
				w.reconcileModels = nil
				w.reconcileNeeded = false
				remainingLoaded := 0
				for id, loaded := range w.loadedModels {
					if loaded && health.loadedModels[id] {
						remainingLoaded++
					}
				}
				if remainingLoaded == 0 && p.totalInFlightLocked(w) == 0 && !w.stopping {
					// Keep w.loadedModels intact while stopping so stoppingWorkers
					// retains full resident bytes until <-w.done closes and reaps.
					delete(p.workers, EngineSherpaONNX)
					w.stale = true
					stopReapedCh = p.registerStopLocked(w)
					toStop = w
				} else {
					for id, loaded := range w.loadedModels {
						if loaded && !health.loadedModels[id] {
							w.unmarkModelLoaded(id)
							notifyArbiter = true
							if w.lastModelID == id {
								w.lastModelID = ""
							}
						}
					}
				}
			} else {
				delete(w.reconcileModels, trimmedModel)
				w.reconcileNeeded = len(w.reconcileModels) > 0
				if !health.loadedModels[trimmedModel] {
					otherLoaded := false
					for id, loaded := range w.loadedModels {
						if loaded && id != trimmedModel {
							otherLoaded = true
							break
						}
					}
					if !otherLoaded && p.totalInFlightLocked(w) == 0 && !w.stopping {
						delete(p.workers, EngineSherpaONNX)
						w.stale = true
						stopReapedCh = p.registerStopLocked(w)
						toStop = w
					} else {
						if w.loadedModels[trimmedModel] {
							w.unmarkModelLoaded(trimmedModel)
							notifyArbiter = true
						}
						if w.lastModelID == trimmedModel {
							w.lastModelID = ""
						}
					}
				}
			}
		}
	}
	p.mu.Unlock()
	if toStop != nil {
		_ = p.waitReaped(reapCtx, toStop, stopReapedCh)
		return reconciled
	}
	if notifyArbiter && p.arbiter != nil {
		p.arbiter.NotifyResidentChanged()
	}
	return reconciled
}

// reconcileMLXWorkerAfterAbort reconciles tracked MLX residency with the live
// worker after an interrupted or failed request. Uncertain and prior models
// stay conservatively accounted (charging max footprint across all of them)
// until a post-epoch worker-idle /health response (with explicit
// active_requests==0 and loaded_models whenever uncertainModels is non-empty)
// confirms the exact resident model or the worker exits.
func (p *AudioProvider) reconcileMLXWorkerAfterAbort(
	healthCtx context.Context,
	reapCtx context.Context,
	w *managedAudioWorker,
	capturedWorkerGen uint64,
	startEpoch uint64,
) bool {
	if p == nil || w == nil {
		return false
	}
	health, ok := p.queryWorkerHealth(healthCtx, w)
	if !ok || (!health.hasLoadedModels && !health.hasActiveModel) {
		return false
	}
	if health.activeRequests != nil && *health.activeRequests > 0 {
		return false
	}
	var (
		stopEmpty     *managedAudioWorker
		stopReapedCh  chan struct{}
		notifyArbiter bool
		reconciled    bool
	)
	p.mu.Lock()
	if p.workers[EngineMLXAudio] == w &&
		w.gen == capturedWorkerGen &&
		!w.stale && !w.stopping && !w.reaped && w.alive() &&
		p.totalInFlightLocked(w) == 0 &&
		w.workerEpoch == startEpoch {
		if w.hasUncertainModels() && (health.activeRequests == nil || *health.activeRequests != 0 || !health.hasLoadedModels) {
			w.reconcileNeeded = true
			p.mu.Unlock()
			return false
		}
		reconciled = true
		w.uncertainModels = nil
		w.reconcileModels = nil
		w.reconcileNeeded = false
		nextLoaded := make(map[string]bool)
		nextActive := ""
		if health.hasLoadedModels {
			for id, loaded := range health.loadedModels {
				if loaded && strings.TrimSpace(id) != "" {
					nextLoaded[id] = true
				}
			}
			if health.activeModel != "" {
				nextLoaded[health.activeModel] = true
				nextActive = health.activeModel
			} else {
				for id := range nextLoaded {
					if nextActive == "" || id < nextActive {
						nextActive = id
					}
				}
			}
		} else if health.activeModel != "" {
			nextLoaded[health.activeModel] = true
			nextActive = health.activeModel
		}
		if len(nextLoaded) > 0 {
			if !equalLoadedModelSets(w.loadedModels, nextLoaded) {
				notifyArbiter = true
			}
			w.loadedModels = nextLoaded
			w.lastModelID = nextActive
		} else {
			w.bumpWorkerEpoch()
			if !w.stopping {
				// Retain w.loadedModels in stoppingWorkers until <-w.done closes
				// and the background reaper clears accounting.
				delete(p.workers, EngineMLXAudio)
				w.stale = true
				stopReapedCh = p.registerStopLocked(w)
				stopEmpty = w
			} else {
				if len(w.loadedModels) > 0 {
					notifyArbiter = true
				}
				w.loadedModels = make(map[string]bool)
				w.lastModelID = ""
			}
		}
	}
	p.mu.Unlock()
	if stopEmpty != nil {
		_ = p.waitReaped(reapCtx, stopEmpty, stopReapedCh)
		return reconciled
	}
	if notifyArbiter && p.arbiter != nil {
		p.arbiter.NotifyResidentChanged()
	}
	return reconciled
}

// reconcileEngineHealth runs a post-epoch worker-idle /health reconciliation
// against the current live primary worker for engine, clearing conservatively
// retained models only when zero Go RPCs are in flight and /health explicitly
// confirms their absence at the exact matching workerEpoch with active_requests
// fence whenever uncertainModels is non-empty.
func (p *AudioProvider) reconcileEngineHealth(ctx context.Context, engine string) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	w := p.workers[engine]
	if w == nil || w.stale || w.stopping || w.reaped || !w.alive() || p.totalInFlightLocked(w) > 0 {
		p.mu.Unlock()
		return false
	}
	capturedWorkerGen := w.gen
	startEpoch := w.workerEpoch
	if engine == EngineMLXAudio {
		p.mu.Unlock()
		return p.reconcileMLXWorkerAfterAbort(ctx, ctx, w, capturedWorkerGen, startEpoch)
	}
	if engine != EngineSherpaONNX {
		p.mu.Unlock()
		return false
	}
	expectedModelGens := make(map[string]uint64, len(w.loadedModels)+len(w.uncertainModels)+len(w.reconcileModels))
	recordModelGen := func(id string) {
		trimmed := strings.TrimSpace(id)
		if trimmed == "" {
			return
		}
		if _, dup := expectedModelGens[trimmed]; dup {
			return
		}
		if w.modelLoadGen != nil {
			expectedModelGens[trimmed] = w.modelLoadGen[trimmed]
		} else {
			expectedModelGens[trimmed] = 0
		}
	}
	for id, loaded := range w.loadedModels {
		if loaded {
			recordModelGen(id)
		}
	}
	for id := range w.uncertainModels {
		recordModelGen(id)
	}
	for id, needed := range w.reconcileModels {
		if needed {
			recordModelGen(id)
		}
	}
	p.mu.Unlock()

	if len(expectedModelGens) == 0 {
		return false
	}
	health, ok := p.queryWorkerHealth(ctx, w)
	if !ok || !health.hasLoadedModels {
		return false
	}
	if health.activeRequests != nil && *health.activeRequests > 0 {
		return false
	}
	var (
		toStop        *managedAudioWorker
		stopReapedCh  chan struct{}
		notifyArbiter bool
		reconciled    bool
	)
	p.mu.Lock()
	if p.workers[EngineSherpaONNX] == w &&
		w.gen == capturedWorkerGen &&
		!w.stale && !w.stopping && !w.reaped && w.alive() &&
		p.totalInFlightLocked(w) == 0 &&
		w.workerEpoch == startEpoch {
		if w.hasUncertainModels() && (health.activeRequests == nil || *health.activeRequests != 0) {
			w.reconcileNeeded = true
			p.mu.Unlock()
			return false
		}
		if health.activeRequests != nil && *health.activeRequests == 0 {
			w.uncertainModels = nil
		}
		wouldRemainLoaded := false
		for id, loaded := range w.loadedModels {
			if !loaded {
				continue
			}
			expGen, tracked := expectedModelGens[id]
			var curGen uint64
			if w.modelLoadGen != nil {
				curGen = w.modelLoadGen[id]
			}
			if !tracked || curGen != expGen || health.loadedModels[id] {
				wouldRemainLoaded = true
				break
			}
		}
		for id, expGen := range expectedModelGens {
			var curGen uint64
			if w.modelLoadGen != nil {
				curGen = w.modelLoadGen[id]
			}
			if curGen != expGen {
				continue
			}
			reconciled = true
			delete(w.reconcileModels, id)
		}
		w.reconcileNeeded = len(w.reconcileModels) > 0
		if !wouldRemainLoaded && p.totalInFlightLocked(w) == 0 && !w.stopping {
			// Retain w.loadedModels while stopping so stoppingWorkers keeps full
			// resident bytes charged until <-w.done closes and reaps.
			delete(p.workers, EngineSherpaONNX)
			w.stale = true
			stopReapedCh = p.registerStopLocked(w)
			toStop = w
		} else {
			for id, expGen := range expectedModelGens {
				var curGen uint64
				if w.modelLoadGen != nil {
					curGen = w.modelLoadGen[id]
				}
				if curGen != expGen {
					continue
				}
				if !health.loadedModels[id] {
					if w.loadedModels[id] {
						w.unmarkModelLoaded(id)
						notifyArbiter = true
					}
					if w.lastModelID == id {
						w.lastModelID = ""
					}
				}
			}
		}
	}
	p.mu.Unlock()
	if toStop != nil {
		_ = p.waitReaped(ctx, toStop, stopReapedCh)
		return reconciled
	}
	if notifyArbiter && p.arbiter != nil {
		p.arbiter.NotifyResidentChanged()
	}
	return reconciled
}

func (p *AudioProvider) reconcileResidentEngineIfNeeded(ctx context.Context, engine string) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	w := p.workers[engine]
	if p.closed || w == nil || w.stale || w.stopping || w.reaped || !w.alive() ||
		!w.reconcileNeeded ||
		p.totalInFlightLocked(w) > 0 {
		p.mu.Unlock()
		return false
	}
	prevBytes := p.engineResidentBytesLocked(engine)
	p.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, audioPreEvictHealthTimeout)
	defer cancel()
	_ = p.reconcileEngineHealth(probeCtx, engine)
	if ctx.Err() != nil {
		return false
	}
	p.mu.Lock()
	curBytes := p.engineResidentBytesLocked(engine)
	p.mu.Unlock()
	return curBytes < prevBytes
}

func (p *AudioProvider) scheduleHealthReconcileRetry(w *managedAudioWorker) {
	if p == nil || w == nil {
		return
	}
	p.mu.Lock()
	if p.closed ||
		p.workers[w.engine] != w ||
		w.stale || w.stopping || w.reaped || !w.alive() ||
		!w.reconcileNeeded ||
		w.reconcileRetryActive {
		p.mu.Unlock()
		return
	}
	p.ensureWorkerChannelsLocked(w)
	w.reconcileRetryActive = true
	startEpoch := w.reconcileEpoch
	engine := w.engine
	workerGen := w.gen
	workerDone := w.done
	workerStopped := w.stopped
	closeCtx, _ := p.ensureCloseContextLocked()
	p.wg.Add(1)
	p.mu.Unlock()

	go func() {
		defer p.wg.Done()
		defer func() {
			p.mu.Lock()
			w.reconcileRetryActive = false
			p.mu.Unlock()
		}()
		backoffs := []time.Duration{
			50 * time.Millisecond,
			100 * time.Millisecond,
			250 * time.Millisecond,
			500 * time.Millisecond,
			1 * time.Second,
		}
		for {
			for _, delay := range backoffs {
				timer := time.NewTimer(delay)
				select {
				case <-closeCtx.Done():
					timer.Stop()
					return
				case <-workerDone:
					timer.Stop()
					return
				case <-workerStopped:
					timer.Stop()
					return
				case <-timer.C:
				}
				p.mu.Lock()
				stillValid := !p.closed &&
					p.workers[engine] == w &&
					w.gen == workerGen &&
					!w.stale && !w.stopping && !w.reaped &&
					w.alive() &&
					w.reconcileNeeded
				inFlight := p.totalInFlightLocked(w)
				p.mu.Unlock()
				if !stillValid {
					return
				}
				if inFlight > 0 {
					continue
				}
				if p.reconcileEngineHealth(closeCtx, engine) {
					p.mu.Lock()
					done := !w.reconcileNeeded
					p.mu.Unlock()
					if done {
						return
					}
				}
			}
			p.mu.Lock()
			retryAgain := !p.closed &&
				p.workers[engine] == w &&
				w.gen == workerGen &&
				!w.stale && !w.stopping && !w.reaped &&
				w.alive() &&
				w.reconcileNeeded &&
				w.reconcileEpoch != startEpoch
			if retryAgain {
				startEpoch = w.reconcileEpoch
			}
			p.mu.Unlock()
			if !retryAgain {
				return
			}
		}
	}()
}

func (p *AudioProvider) endWorkerUse(w *managedAudioWorker, modelID string, opSucceeded *bool, freshlySpawned bool) {
	dispatched := true
	completeHTTP := false
	p.endWorkerUseWithOutcome(context.Background(), w, modelID, opSucceeded, &dispatched, &completeHTTP, freshlySpawned)
}

func (p *AudioProvider) endWorkerUseWithOutcome(
	callerCtx context.Context,
	w *managedAudioWorker,
	modelID string,
	opSucceeded *bool,
	dispatched *bool,
	completeHTTPResp *bool,
	freshlySpawned bool,
) {
	var (
		toStop               *managedAudioWorker
		stopReapedCh         chan struct{}
		needsSherpaReconcile bool
		needsMLXReconcile    bool
		needsDeferredRetry   bool
		capturedWorkerGen    uint64
		expectedModelGen     uint64
		startEpoch           uint64
	)
	failed := opSucceeded != nil && !*opSucceeded
	wasDispatched := dispatched != nil && *dispatched
	wasCompleteHTTP := completeHTTPResp != nil && *completeHTTPResp
	trimmedModel := strings.TrimSpace(modelID)

	p.mu.Lock()
	if w.inFlightTotal > 0 {
		w.inFlightTotal--
	}
	if w.inFlightByModel != nil {
		if w.inFlightByModel[modelID] > 1 {
			w.inFlightByModel[modelID]--
		} else {
			delete(w.inFlightByModel, modelID)
		}
	}
	wasEmpty := len(w.loadedModels) == 0
	failedCold := failed && freshlySpawned && wasEmpty && w.inFlightTotal == 0
	drainingDone := w.stale && w.inFlightTotal == 0
	if failed && wasDispatched && trimmedModel != "" && !w.reaped {
		// Once a request is dispatched to a live worker, the target model may
		// load into RAM before the HTTP call cancels, times out, or errors.
		// Retain conservative residency atomically under p.mu (preserving any
		// already-loaded sibling models on both Sherpa and MLX) until a
		// post-epoch worker-idle /health proof or full process reap.
		w.markModelLoaded(trimmedModel)
		w.lastModelID = trimmedModel
		w.reconcileNeeded = true
		w.reconcileEpoch++
		if w.reconcileModels == nil {
			w.reconcileModels = make(map[string]bool)
		}
		w.reconcileModels[trimmedModel] = true
		if !wasCompleteHTTP {
			w.markModelUncertain(trimmedModel)
		}
	} else if failed && !w.reaped {
		w.bumpWorkerEpoch()
	}
	if (failedCold || drainingDone) && !w.stopping {
		if p.workers[w.engine] == w {
			delete(p.workers, w.engine)
		}
		w.stale = true
		stopReapedCh = p.registerStopLocked(w)
		toStop = w
	} else if failed && wasDispatched && !w.stale && !w.stopping && !w.reaped && w.alive() && p.workers[w.engine] == w {
		capturedWorkerGen = w.gen
		if w.modelLoadGen != nil {
			expectedModelGen = w.modelLoadGen[trimmedModel]
		}
		startEpoch = w.workerEpoch
		if p.totalInFlightLocked(w) == 0 {
			switch w.engine {
			case EngineSherpaONNX:
				needsSherpaReconcile = trimmedModel != ""
				needsDeferredRetry = trimmedModel != ""
			case EngineMLXAudio:
				needsMLXReconcile = true
				needsDeferredRetry = true
			}
		} else {
			needsDeferredRetry = trimmedModel != "" || w.engine == EngineMLXAudio
		}
	} else if !failed && !w.stale && !w.stopping && !w.reaped && w.alive() && p.workers[w.engine] == w && w.reconcileNeeded {
		needsDeferredRetry = true
	}
	p.mu.Unlock()
	if toStop != nil {
		_ = p.waitReaped(callerCtx, toStop, stopReapedCh)
		return
	}
	if needsSherpaReconcile {
		if !p.reconcileSherpaWorkerAfterAbort(context.Background(), callerCtx, w, capturedWorkerGen, trimmedModel, expectedModelGen, startEpoch) {
			p.scheduleHealthReconcileRetry(w)
		}
		return
	}
	if needsMLXReconcile {
		if !p.reconcileMLXWorkerAfterAbort(context.Background(), callerCtx, w, capturedWorkerGen, startEpoch) {
			p.scheduleHealthReconcileRetry(w)
		}
		return
	}
	if needsDeferredRetry {
		p.scheduleHealthReconcileRetry(w)
	}
}

// acquireWorkerUse atomically validates worker generation and liveness AND
// increments inFlightTotal / inFlightByModel under p.mu before returning, so
// concurrent UnloadEngine / UnloadModel / ReloadHardwareAccel can never stop a
// worker between fetch and active-count increment.
func (p *AudioProvider) acquireWorkerUse(ctx context.Context, entry audioModelCatalogEntry) (*managedAudioWorker, bool, error) {
	return p.acquireWorkerInternal(ctx, entry, true)
}

func (p *AudioProvider) ensureWorker(ctx context.Context, entry audioModelCatalogEntry) (*managedAudioWorker, bool, error) {
	return p.acquireWorkerInternal(ctx, entry, false)
}

func (p *AudioProvider) acquireWorkerInternal(ctx context.Context, entry audioModelCatalogEntry, claimUse bool) (*managedAudioWorker, bool, error) {
	if err := p.preflightReady(entry); err != nil {
		return nil, false, err
	}
	if ctx == nil {
		ctx = context.Background()
	}

	releaseGate, err := p.engineStartGate(entry.Engine).acquire(ctx)
	if err != nil {
		return nil, false, err
	}
	defer releaseGate()

	for attempt := 0; attempt < 3; attempt++ {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return nil, false, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Audio provider is closed."}
		}
		useGPU, startGen := p.readHardwareAccelLocked()
		if entry.Engine == EngineMLXAudio {
			useGPU = true
		}
		startSherpaEvictEpoch := p.sherpaEvictEpoch
		startMLXEvictEpoch := p.mlxEvictEpoch
		reqGen := sherpaResidentGeneration(useGPU, startGen, startSherpaEvictEpoch)
		idleSecs := p.effectiveIdleSecondsLocked(entry)
		var staleToStop *managedAudioWorker
		var staleReapedCh chan struct{}
		if existing := p.workers[entry.Engine]; existing != nil && existing.alive() && !existing.stale && !existing.stopping {
			if entry.Engine != EngineSherpaONNX || (existing.hwAccelGen == startGen && existing.useGPU == useGPU) {
				if entry.Engine == EngineSherpaONNX && p.arbiter != nil {
					modelAccounted := existing.loadedModels[entry.ID] || existing.inFlightByModel[entry.ID] > 0
					if !modelAccounted {
						expectedGen := existing.gen
						p.mu.Unlock()
						reqBytes := entry.RamEstimateBytes
						if reqBytes == 0 {
							reqBytes = sherpaConservativeWorkerFloorB
						}
						adm, admErr := p.arbiter.AdmitResident(ctx, ResidentAdmissionRequest{
							ProviderName:     AudioSherpaResidentProviderName,
							Modality:         ModalityAudio,
							ModelID:          entry.ID,
							Generation:       reqGen,
							IncrementalBytes: reqBytes,
						})
						if admErr != nil {
							return nil, false, admErr
						}
						p.mu.Lock()
						cur := p.workers[entry.Engine]
						if !p.closed && cur == existing && cur.gen == expectedGen && cur.alive() && !cur.stale && !cur.stopping &&
							cur.hwAccelGen == startGen && cur.useGPU == useGPU && p.sherpaEvictEpoch == startSherpaEvictEpoch {
							if chkErr := p.arbiter.CheckResidentAdmission(ModalityAudio); chkErr != nil {
								p.mu.Unlock()
								adm.Release()
								return nil, false, chkErr
							}
							if !claimUse || p.tryBeginWorkerUseLocked(cur, cur.gen, entry.ID) {
								if !claimUse && strings.TrimSpace(entry.ID) != "" {
									cur.lastModelID = entry.ID
								}
								p.mu.Unlock()
								p.arbiter.NotifyResidentChanged()
								adm.Release()
								return cur, false, nil
							}
						}
						p.mu.Unlock()
						adm.Release()
						continue
					}
					if admErr := p.arbiter.CheckResidentAdmission(ModalityAudio); admErr != nil {
						p.mu.Unlock()
						return nil, false, admErr
					}
				}
				if !claimUse || p.tryBeginWorkerUseLocked(existing, existing.gen, entry.ID) {
					p.mu.Unlock()
					return existing, false, nil
				}
			} else {
				delete(p.workers, entry.Engine)
				existing.stale = true
				if existing.inFlightTotal == 0 && !existing.stopping {
					staleReapedCh = p.registerStopLocked(existing)
					staleToStop = existing
				} else {
					p.trackDrainingWorkerLocked(existing)
				}
			}
		}
		// If MLX cold spawn is needed because the previously reusable primary
		// worker disappeared or moved to stopping after arbiter admission,
		// release locks and re-admit cleanly without reusable overlap before
		// spawning a second process.
		if entry.Engine == EngineMLXAudio && p.arbiter != nil {
			if meta, ok := ctx.Value(mlxLeaseCtxKey{}).(mlxLeaseMeta); ok && !meta.disallowOverlap {
				if meta.usedReusableOverlap || p.hasStoppingEngineWorkerLocked(EngineMLXAudio) {
					p.mu.Unlock()
					return nil, false, errMLXColdSpawnNeedsReadmit
				}
			}
		}
		p.mu.Unlock()

		if staleToStop != nil {
			if waitErr := p.waitReaped(ctx, staleToStop, staleReapedCh); waitErr != nil {
				return nil, false, waitErr
			}
		}

		var spawnAdm *ResidentAdmission
		releaseSpawnAdm := func() {
			if spawnAdm != nil {
				spawnAdm.Release()
				spawnAdm = nil
			}
		}
		if entry.Engine == EngineSherpaONNX && p.arbiter != nil {
			reqBytes := entry.RamEstimateBytes
			if reqBytes == 0 {
				reqBytes = sherpaConservativeWorkerFloorB
			}
			adm, admErr := p.arbiter.AdmitResident(ctx, ResidentAdmissionRequest{
				ProviderName:     AudioSherpaResidentProviderName,
				Modality:         ModalityAudio,
				ModelID:          entry.ID,
				Generation:       reqGen,
				IncrementalBytes: reqBytes,
			})
			if admErr != nil {
				return nil, false, admErr
			}
			spawnAdm = adm
		}

		startCtx, startCancel := context.WithCancel(ctx)
		startupEpoch := startSherpaEvictEpoch
		if entry.Engine == EngineMLXAudio {
			startupEpoch = startMLXEvictEpoch
		}
		inFlight := &audioInFlightStartup{
			engine:  entry.Engine,
			modelID: entry.ID,
			useGPU:  useGPU,
			hwGen:   startGen,
			epoch:   startupEpoch,
			cancel:  startCancel,
			done:    make(chan struct{}),
		}

		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			startCancel()
			close(inFlight.done)
			releaseSpawnAdm()
			return nil, false, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Audio provider is closed."}
		}
		closeCtx, _ := p.ensureCloseContextLocked()
		p.startupWg.Add(1)
		if p.inFlightStartups == nil {
			p.inFlightStartups = make(map[*audioInFlightStartup]struct{})
		}
		p.inFlightStartups[inFlight] = struct{}{}
		p.mu.Unlock()

		startupTracked := true
		finishStartupTrack := func() {
			if startupTracked {
				startupTracked = false
				p.startupWg.Done()
			}
		}
		var closeStartupDoneOnce sync.Once
		finishInFlightStartup := func() {
			closeStartupDoneOnce.Do(func() {
				close(inFlight.done)
			})
		}
		removeInFlightStartupLocked := func() {
			delete(p.inFlightStartups, inFlight)
		}

		stopCloseCancel := context.AfterFunc(closeCtx, startCancel)
		var (
			worker *managedAudioWorker
			err    error
		)
		if p.workerStarter != nil {
			worker, err = p.workerStarter(startCtx, entry.Engine, useGPU)
		} else {
			worker, err = p.spawnWorker(startCtx, entry.Engine, entry.ID, useGPU, idleSecs)
		}
		stopCloseCancel()
		startCancel()
		if err != nil {
			var canceledReapedCh chan struct{}
			p.mu.Lock()
			removeInFlightStartupLocked()
			if worker != nil {
				if worker.engine == "" {
					worker.engine = entry.Engine
				}
				if worker.loadedModels == nil {
					worker.loadedModels = make(map[string]bool)
				}
				if worker.modelLoadGen == nil {
					worker.modelLoadGen = make(map[string]uint64)
				}
				if worker.inFlightByModel == nil {
					worker.inFlightByModel = make(map[string]int)
				}
				if strings.TrimSpace(worker.lastModelID) == "" && strings.TrimSpace(entry.ID) != "" {
					worker.lastModelID = entry.ID
				}
				canceledReapedCh = p.registerStopLocked(worker)
			}
			p.mu.Unlock()
			releaseSpawnAdm()
			finishStartupTrack()
			finishInFlightStartup()
			if p.arbiter != nil {
				p.arbiter.NotifyResidentChanged()
			}
			if worker != nil && canceledReapedCh != nil {
				if ctx.Err() == nil {
					waitCtx, waitCancel := context.WithTimeout(ctx, 2*time.Second)
					_ = p.waitReaped(waitCtx, worker, canceledReapedCh)
					waitCancel()
				} else if worker.cmd != nil {
					_ = process.Signal(worker.cmd, syscall.SIGKILL)
				}
			}
			return nil, false, err
		}
		if worker.engine == "" {
			worker.engine = entry.Engine
		}
		if worker.loadedModels == nil {
			worker.loadedModels = make(map[string]bool)
		}
		if worker.modelLoadGen == nil {
			worker.modelLoadGen = make(map[string]uint64)
		}
		if worker.inFlightByModel == nil {
			worker.inFlightByModel = make(map[string]int)
		}

		// Atomically transfer a rejected worker from inFlightStartups to
		// stoppingWorkers via single-owner stop registration under p.mu BEFORE
		// releasing spawnAdm so resident bytes never drop while exiting and
		// waiting never reinserts an already-reaped worker.
		rejectStartedWorkerLocked := func() chan struct{} {
			removeInFlightStartupLocked()
			if strings.TrimSpace(worker.lastModelID) == "" && strings.TrimSpace(entry.ID) != "" {
				worker.lastModelID = entry.ID
			}
			return p.registerStopLocked(worker)
		}
		finalizeRejectedWorker := func(reapedCh chan struct{}) {
			releaseSpawnAdm()
			finishStartupTrack()
			finishInFlightStartup()
			if p.arbiter != nil {
				p.arbiter.NotifyResidentChanged()
			}
			stopWaitCtx, stopCancel := context.WithTimeout(ctx, audioWorkerStopGrace)
			_ = p.waitReaped(stopWaitCtx, worker, reapedCh)
			stopCancel()
		}

		var preCheckErr error
		if entry.Engine == EngineSherpaONNX && p.arbiter != nil {
			preCheckErr = p.arbiter.CheckResidentAdmission(ModalityAudio)
		}

		p.mu.Lock()
		p.ensureWorkerChannelsLocked(worker)
		if p.closed {
			reapedCh := rejectStartedWorkerLocked()
			p.mu.Unlock()
			finalizeRejectedWorker(reapedCh)
			return nil, false, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Audio provider is closed."}
		}
		if entry.Engine == EngineSherpaONNX && p.arbiter != nil {
			admErr := preCheckErr
			if admErr == nil {
				admErr = p.arbiter.CheckResidentAdmission(ModalityAudio)
			}
			if admErr != nil {
				reapedCh := rejectStartedWorkerLocked()
				p.mu.Unlock()
				finalizeRejectedWorker(reapedCh)
				return nil, false, admErr
			}
			if p.sherpaEvictEpoch != startSherpaEvictEpoch {
				reapedCh := rejectStartedWorkerLocked()
				p.mu.Unlock()
				finalizeRejectedWorker(reapedCh)
				return nil, false, &ManagerActionError{
					Code:    "ENGINE_START_FAILED",
					Message: "Sherpa audio worker was evicted during startup.",
				}
			}
		}
		if entry.Engine == EngineMLXAudio && p.mlxEvictEpoch != startMLXEvictEpoch {
			reapedCh := rejectStartedWorkerLocked()
			p.mu.Unlock()
			finalizeRejectedWorker(reapedCh)
			return nil, false, &ManagerActionError{
				Code:    "ENGINE_START_FAILED",
				Message: "MLX audio worker was evicted during startup.",
			}
		}
		// Recheck hardware acceleration generation inside lock before registration so
		// a concurrent toggle during cold start never registers a stale worker.
		if entry.Engine == EngineSherpaONNX && p.hwAccelGen != startGen {
			reapedCh := rejectStartedWorkerLocked()
			p.mu.Unlock()
			finalizeRejectedWorker(reapedCh)
			continue
		}
		if prev := p.workers[entry.Engine]; prev != nil && prev.alive() && !prev.stale && !prev.stopping {
			if !claimUse || p.tryBeginWorkerUseLocked(prev, prev.gen, entry.ID) {
				reapedCh := rejectStartedWorkerLocked()
				p.mu.Unlock()
				finalizeRejectedWorker(reapedCh)
				return prev, false, nil
			}
		}
		removeInFlightStartupLocked()
		p.workerGen++
		worker.gen = p.workerGen
		worker.hwAccelGen = startGen
		p.workers[entry.Engine] = worker
		if claimUse {
			p.recordWorkerUseLocked(worker, entry.ID)
		} else if strings.TrimSpace(entry.ID) != "" {
			worker.lastModelID = entry.ID
		}
		// Hand off ownership from startupWg to p.workers atomically under p.mu
		// while !p.closed so concurrent Close cannot miss worker.
		finishStartupTrack()
		finishInFlightStartup()
		p.mu.Unlock()
		if entry.Engine == EngineSherpaONNX && p.arbiter != nil {
			p.arbiter.NotifyResidentChanged()
		}
		releaseSpawnAdm()
		return worker, true, nil
	}

	return nil, false, &ManagerActionError{
		Code:    "ENGINE_START_FAILED",
		Message: "Hardware acceleration configuration changed repeatedly during audio worker startup.",
	}
}

func (p *AudioProvider) spawnWorker(ctx context.Context, engine, modelID string, useGPU bool, idleSecs int64) (*managedAudioWorker, error) {
	if !p.verifyManagedAudioEngine(engine) {
		return nil, &ManagerActionError{
			Code:    "ENGINE_NOT_INSTALLED",
			Message: fmt.Sprintf("Voice engine %s is not installed locally.", engine),
		}
	}
	venvPy := p.engineVenvPython(engine)
	modDir, err := p.manager.resolveModuleDir()
	if err != nil {
		return nil, &ManagerActionError{Code: "TOOL_FAILED", Message: err.Error()}
	}
	token, tokenPath, err := p.writeWorkerTokenFile(engine)
	if err != nil {
		return nil, &ManagerActionError{Code: "TOOL_FAILED", Message: err.Error()}
	}
	if idleSecs <= 0 {
		idleSecs = audioDefaultIdleSeconds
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
			"--idle-seconds", strconv.FormatInt(idleSecs, 10),
		}
	case EngineMLXAudio:
		asrEntry, _ := lookupAudioCatalog(ModelIDQwen3ASR8Bit)
		ttsEntry, _ := lookupAudioCatalog(ModelIDQwen3TTSCustomVoice)
		argv = []string{
			"-P", "-m", "localmodels_multimodal.workers.mlx_audio_server",
			"--token-file", tokenPath,
			"--asr-dir", p.modelInstallDir(asrEntry),
			"--tts-dir", p.modelInstallDir(ttsEntry),
			"--idle-seconds", strconv.FormatInt(idleSecs, 10),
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
		"HF_DATASETS_OFFLINE=1",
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
		if p.arbiter != nil {
			p.arbiter.NotifyResidentChanged()
		}
	}()

	startedWorker := &managedAudioWorker{
		engine:          engine,
		bearerToken:     token,
		tokenFile:       tokenPath,
		useGPU:          useGPU,
		lastModelID:     modelID,
		loadedModels:    make(map[string]bool),
		modelLoadGen:    make(map[string]uint64),
		inFlightByModel: make(map[string]int),
		cmd:             cmd,
		done:            done,
	}

	readyTimer := time.NewTimer(audioWorkerReadyTimeout)
	defer readyTimer.Stop()

	select {
	case res := <-readyCh:
		if res.err != nil {
			_ = process.Signal(cmd, syscall.SIGKILL)
			startedWorker.forceKill = true
			return startedWorker, &ManagerActionError{Code: "ENGINE_START_FAILED", Message: res.err.Error()}
		}
		startedWorker.baseURL = res.url
		startedWorker.effectiveDevice = res.dev
		return startedWorker, nil
	case <-ctx.Done():
		_ = process.Signal(cmd, syscall.SIGKILL)
		startedWorker.forceKill = true
		return startedWorker, ctx.Err()
	case <-readyTimer.C:
		_ = process.Signal(cmd, syscall.SIGKILL)
		startedWorker.forceKill = true
		return startedWorker, &ManagerActionError{
			Code:    "ENGINE_START_FAILED",
			Message: fmt.Sprintf("Timed out waiting for %s audio worker to become ready.", engine),
		}
	}
}

func (p *AudioProvider) loadModelForAction(ctx context.Context, entry audioModelCatalogEntry) error {
	if err := p.preflightReady(entry); err != nil {
		return err
	}
	return p.withArbiterIfNeeded(ctx, entry, func(leaseCtx context.Context) error {
		worker, freshlySpawned, wErr := p.acquireWorkerUse(leaseCtx, entry)
		if wErr != nil {
			return wErr
		}
		opOK := false
		dispatched := false
		completeHTTP := false
		defer p.endWorkerUseWithOutcome(leaseCtx, worker, entry.ID, &opOK, &dispatched, &completeHTTP, freshlySpawned)

		reqBody, _ := json.Marshal(map[string]any{"model": entry.ID})
		httpReq, reqErr := http.NewRequestWithContext(leaseCtx, http.MethodPost, worker.baseURL+"/v1/load", bytes.NewReader(reqBody))
		if reqErr != nil {
			return &ManagerActionError{Code: "ENGINE_START_FAILED", Message: reqErr.Error()}
		}
		httpReq.Header.Set("Authorization", "Bearer "+worker.bearerToken)
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("X-Linger-Cancel-On-Close", "1")
		if ctxErr := leaseCtx.Err(); ctxErr != nil {
			return &ManagerActionError{Code: "ENGINE_START_FAILED", Message: ctxErr.Error()}
		}
		dispatched = true

		resp, doErr := p.httpClient.Do(httpReq)
		if doErr != nil {
			return &ManagerActionError{Code: "ENGINE_START_FAILED", Message: doErr.Error()}
		}
		defer resp.Body.Close()
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		if readErr == nil && leaseCtx.Err() == nil {
			completeHTTP = true
		}
		if resp.StatusCode != http.StatusOK {
			var errPayload struct {
				Code  string `json:"code"`
				Error string `json:"error"`
			}
			_ = json.Unmarshal(body, &errPayload)
			code := strings.TrimSpace(errPayload.Code)
			if code == "" {
				code = "ENGINE_START_FAILED"
			}
			msg := strings.TrimSpace(errPayload.Error)
			if msg == "" {
				msg = fmt.Sprintf("audio worker load HTTP %d", resp.StatusCode)
			}
			return &ManagerActionError{Code: code, Message: msg}
		}
		var payload struct {
			EffectiveDevice string `json:"effective_device"`
		}
		_ = json.Unmarshal(body, &payload)
		effDev := strings.TrimSpace(payload.EffectiveDevice)
		if effDev == "" {
			if entry.Engine == EngineMLXAudio {
				effDev = "metal"
			} else {
				effDev = "cpu"
			}
		}
		p.mu.Lock()
		if entry.Engine == EngineMLXAudio {
			// MLX Audio is single-resident; loading one evicts the sibling.
			worker.markExclusiveModelLoaded(entry.ID)
		} else {
			worker.markModelLoaded(entry.ID)
		}
		p.clearModelReconcileLocked(worker, entry.ID)
		worker.effectiveDevice = effDev
		if entry.Role == "asr" {
			p.lastSpeechDev = effDev
		} else {
			p.lastTtsDev = effDev
		}
		p.mu.Unlock()
		opOK = true
		return nil
	})
}

func (p *AudioProvider) withArbiterIfNeeded(ctx context.Context, entry audioModelCatalogEntry, fn func(context.Context) error) error {
	if p.arbiter == nil {
		return fn(ctx)
	}
	if entry.Engine == EngineMLXAudio {
		disallowOverlap := false
		for attempt := 0; attempt < 2; attempt++ {
			err := p.arbiter.WithLease(ctx, LeaseRequest{
				Modality:                ModalityAudio,
				ModelID:                 entry.ID,
				ResidentProviderName:    AudioMLXResidentProviderName,
				EstimatedPeakBytes:      entry.RamEstimateBytes,
				disallowResidentOverlap: disallowOverlap,
			}, func(leaseCtx context.Context, lease *Lease) error {
				meta := mlxLeaseMeta{
					usedReusableOverlap: lease != nil && lease.usedReusableOverlap,
					disallowOverlap:     disallowOverlap,
				}
				return fn(context.WithValue(leaseCtx, mlxLeaseCtxKey{}, meta))
			})
			if errors.Is(err, errMLXColdSpawnNeedsReadmit) && !disallowOverlap {
				disallowOverlap = true
				continue
			}
			return err
		}
	}
	return fn(ctx)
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
	if preErr := p.preflightReady(entry); preErr != nil {
		var actErr *ManagerActionError
		if errors.As(preErr, &actErr) {
			return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
				Code:      actErr.Code,
				Message:   actErr.Message,
				Retryable: false,
			}
		}
		return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
			Code:      "TRANSCRIBE_FAILED",
			Message:   preErr.Error(),
			Retryable: false,
		}
	}
	if _, wavErr := validateWAVPayload(wavBytes, audioMaxASRRequestBytes, audioMaxASRDurationSeconds); wavErr != nil {
		return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
			Code:      "INVALID_AUDIO",
			Message:   wavErr.Error(),
			Retryable: false,
		}
	}

	lang := strings.TrimSpace(req.Language)
	if len(req.SpokenLanguages) == 1 {
		if single := strings.TrimSpace(req.SpokenLanguages[0]); single != "" && single != "auto" {
			lang = single
		}
	} else if len(req.SpokenLanguages) > 1 {
		// Multi-language spoken hints fall back to auto-detect on single-language
		// local audio workers without failing the transcription request.
		lang = "auto"
	}
	if lang == "" {
		p.mu.Lock()
		lang = p.cfg.SpeechLanguage
		p.mu.Unlock()
	}

	var out localmodels.SpeechTranscribeResult
	runErr := p.withArbiterIfNeeded(ctx, entry, func(leaseCtx context.Context) error {
		worker, freshlySpawned, wErr := p.acquireWorkerUse(leaseCtx, entry)
		if wErr != nil {
			return wErr
		}
		opOK := false
		dispatched := false
		completeHTTP := false
		defer p.endWorkerUseWithOutcome(leaseCtx, worker, entry.ID, &opOK, &dispatched, &completeHTTP, freshlySpawned)

		// AudioProvider HTTP workers (/v1/asr/transcribe for lx-qwen3-asr-1.7b-8bit
		// and lx-funasr-nano-int8) currently accept only model and language;
		// req.CustomVocabulary is intentionally ignored as a graceful no-op and
		// never logged or forwarded as an unsupported parameter.
		q := url.Values{}
		q.Set("model", entry.ID)
		if lang != "" {
			q.Set("language", lang)
		}
		endpoint := worker.baseURL + "/v1/asr/transcribe?" + q.Encode()
		httpReq, reqErr := http.NewRequestWithContext(leaseCtx, http.MethodPost, endpoint, bytes.NewReader(wavBytes))
		if reqErr != nil {
			return reqErr
		}
		httpReq.Header.Set("Authorization", "Bearer "+worker.bearerToken)
		httpReq.Header.Set("Content-Type", "audio/wav")
		httpReq.Header.Set("X-Linger-Cancel-On-Close", "1")
		if ctxErr := leaseCtx.Err(); ctxErr != nil {
			return ctxErr
		}
		dispatched = true

		resp, doErr := p.httpClient.Do(httpReq)
		if doErr != nil {
			return doErr
		}
		var bodyCloseOnce sync.Once
		closeRespBody := func() {
			bodyCloseOnce.Do(func() {
				_ = resp.Body.Close()
			})
		}
		defer closeRespBody()
		stopBodyClose := context.AfterFunc(leaseCtx, closeRespBody)
		defer stopBodyClose()
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, audioMaxJSONResponseBytes))
		if readErr != nil {
			return readErr
		}
		if leaseCtx.Err() == nil {
			completeHTTP = true
		}
		if resp.StatusCode != http.StatusOK {
			var errPayload struct {
				Code  string `json:"code"`
				Error string `json:"error"`
			}
			_ = json.Unmarshal(body, &errPayload)
			code := strings.TrimSpace(errPayload.Code)
			if code == "" {
				if resp.StatusCode == http.StatusBadRequest {
					code = "INVALID_AUDIO"
				} else {
					code = "TRANSCRIBE_FAILED"
				}
			} else if resp.StatusCode == http.StatusBadRequest && code == "INVALID_REQUEST" {
				code = "INVALID_AUDIO"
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
		if entry.Engine == EngineMLXAudio {
			worker.markExclusiveModelLoaded(entry.ID)
		} else {
			worker.markModelLoaded(entry.ID)
		}
		p.clearModelReconcileLocked(worker, entry.ID)
		worker.effectiveDevice = effDev
		p.lastSpeechDev = effDev
		p.mu.Unlock()
		opOK = true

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
		if arbCode, retryable, isArb := ArbiterErrorCode(runErr); isArb {
			return localmodels.SpeechTranscribeResult{}, &localmodels.SpeechTranscribeError{
				Code:      arbCode,
				Message:   localmodels.MemoryArbiterSafeMessage(arbCode),
				Retryable: retryable,
			}
		}
		if errors.Is(runErr, context.Canceled) || errors.Is(runErr, context.DeadlineExceeded) {
			return localmodels.SpeechTranscribeResult{}, runErr
		}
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

func (p *AudioProvider) resolveTtsDefaults(entry audioModelCatalogEntry, reqVoice string, reqSpeed *float64) (voice string, speed float64) {
	p.mu.Lock()
	savedVoice := p.cfg.TtsVoice
	savedSpeed := p.cfg.TtsSpeed
	p.mu.Unlock()

	voice = strings.TrimSpace(reqVoice)
	if voice == "" {
		if isVoiceValidForEntry(entry, savedVoice) {
			voice = savedVoice
		} else {
			voice = entry.DefaultVoice
		}
	}
	speed = 1.0
	if reqSpeed != nil && *reqSpeed >= 0.5 && *reqSpeed <= 2.0 {
		speed = *reqSpeed
	} else if savedSpeed >= 0.5 && savedSpeed <= 2.0 {
		speed = savedSpeed
	}
	return voice, speed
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
	if preErr := p.preflightReady(entry); preErr != nil {
		var actErr *ManagerActionError
		if errors.As(preErr, &actErr) {
			return localmodels.TtsSynthesizeResult{}, &localmodels.TtsSynthesizeError{
				Code:      actErr.Code,
				Message:   actErr.Message,
				Retryable: false,
			}
		}
		return localmodels.TtsSynthesizeResult{}, &localmodels.TtsSynthesizeError{
			Code:      "SYNTHESIZE_FAILED",
			Message:   preErr.Error(),
			Retryable: false,
		}
	}
	voice, speed := p.resolveTtsDefaults(entry, req.Voice, req.Speed)

	var out localmodels.TtsSynthesizeResult
	runErr := p.withArbiterIfNeeded(ctx, entry, func(leaseCtx context.Context) error {
		worker, freshlySpawned, wErr := p.acquireWorkerUse(leaseCtx, entry)
		if wErr != nil {
			return wErr
		}
		opOK := false
		dispatched := false
		completeHTTP := false
		defer p.endWorkerUseWithOutcome(leaseCtx, worker, entry.ID, &opOK, &dispatched, &completeHTTP, freshlySpawned)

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
		httpReq.Header.Set("X-Linger-Cancel-On-Close", "1")
		if ctxErr := leaseCtx.Err(); ctxErr != nil {
			return ctxErr
		}
		dispatched = true

		resp, doErr := p.httpClient.Do(httpReq)
		if doErr != nil {
			return doErr
		}
		var bodyCloseOnce sync.Once
		closeRespBody := func() {
			bodyCloseOnce.Do(func() {
				_ = resp.Body.Close()
			})
		}
		defer closeRespBody()
		stopBodyClose := context.AfterFunc(leaseCtx, closeRespBody)
		defer stopBodyClose()

		if resp.StatusCode != http.StatusOK {
			raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			if leaseCtx.Err() != nil {
				return leaseCtx.Err()
			}
			if readErr == nil && leaseCtx.Err() == nil {
				completeHTTP = true
			}
			var errPayload struct {
				Code  string `json:"code"`
				Error string `json:"error"`
			}
			_ = json.Unmarshal(raw, &errPayload)
			code := strings.TrimSpace(errPayload.Code)
			switch code {
			case "":
				code = "SYNTHESIZE_FAILED"
			case "EMPTY_AUDIO":
				code = "SYNTHESIZE_EMPTY_AUDIO"
			case "TRUNCATED_AUDIO":
				code = "SYNTHESIZE_TRUNCATED_AUDIO"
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
		if leaseCtx.Err() == nil {
			completeHTTP = true
		}
		if len(wavBytes) == 0 {
			return &localmodels.TtsSynthesizeError{Code: "SYNTHESIZE_EMPTY_AUDIO", Message: "Empty WAV response from audio worker.", Retryable: true}
		}
		if len(wavBytes) > audioMaxWavResponseBytes {
			return &localmodels.TtsSynthesizeError{Code: "AUDIO_TOO_LARGE", Message: "Synthesized WAV exceeds frame limit.", Retryable: false}
		}
		wavMeta, wavErr := validateWAVPayload(wavBytes, audioMaxWavResponseBytes, 0)
		if wavErr != nil {
			code := "SYNTHESIZE_FAILED"
			if errors.Is(wavErr, errWAVZeroFrames) {
				code = "SYNTHESIZE_EMPTY_AUDIO"
			}
			return &localmodels.TtsSynthesizeError{
				Code:      code,
				Message:   fmt.Sprintf("Invalid WAV response from audio worker: %v", wavErr),
				Retryable: true,
			}
		}

		sampleRate := entry.SampleRate
		if sr, parseErr := strconv.ParseUint(strings.TrimSpace(resp.Header.Get("X-Audio-Sample-Rate")), 10, 64); parseErr == nil && sr >= 8000 {
			sampleRate = sr
		} else if wavMeta.sampleRate >= 8000 {
			sampleRate = uint64(wavMeta.sampleRate)
		}
		durSec := wavMeta.durationSeconds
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
		if entry.Engine == EngineMLXAudio {
			worker.markExclusiveModelLoaded(entry.ID)
		} else {
			worker.markModelLoaded(entry.ID)
		}
		p.clearModelReconcileLocked(worker, entry.ID)
		worker.effectiveDevice = effDev
		p.lastTtsDev = effDev
		p.mu.Unlock()
		opOK = true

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
		if arbCode, retryable, isArb := ArbiterErrorCode(runErr); isArb {
			return localmodels.TtsSynthesizeResult{}, &localmodels.TtsSynthesizeError{
				Code:      arbCode,
				Message:   localmodels.MemoryArbiterSafeMessage(arbCode),
				Retryable: retryable,
			}
		}
		if errors.Is(runErr, context.Canceled) || errors.Is(runErr, context.DeadlineExceeded) {
			return localmodels.TtsSynthesizeResult{}, runErr
		}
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
	if preErr := p.preflightReady(entry); preErr != nil {
		var actErr *ManagerActionError
		if errors.As(preErr, &actErr) {
			return localmodels.TtsStreamResult{}, &localmodels.TtsSynthesizeError{
				Code:      actErr.Code,
				Message:   actErr.Message,
				Retryable: false,
			}
		}
		return localmodels.TtsStreamResult{}, &localmodels.TtsSynthesizeError{
			Code:      "SYNTHESIZE_FAILED",
			Message:   preErr.Error(),
			Retryable: false,
		}
	}
	voice, speed := p.resolveTtsDefaults(entry, req.Voice, req.Speed)

	var out localmodels.TtsStreamResult
	runErr := p.withArbiterIfNeeded(ctx, entry, func(leaseCtx context.Context) error {
		worker, freshlySpawned, wErr := p.acquireWorkerUse(leaseCtx, entry)
		if wErr != nil {
			return wErr
		}
		opOK := false
		dispatched := false
		completeHTTP := false
		defer p.endWorkerUseWithOutcome(leaseCtx, worker, entry.ID, &opOK, &dispatched, &completeHTTP, freshlySpawned)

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
		httpReq.Header.Set("X-Linger-Cancel-On-Close", "1")
		if ctxErr := leaseCtx.Err(); ctxErr != nil {
			return ctxErr
		}
		dispatched = true

		resp, doErr := p.httpClient.Do(httpReq)
		if doErr != nil {
			return doErr
		}
		var bodyCloseOnce sync.Once
		closeRespBody := func() {
			bodyCloseOnce.Do(func() {
				_ = resp.Body.Close()
			})
		}
		defer closeRespBody()
		stopBodyClose := context.AfterFunc(leaseCtx, closeRespBody)
		defer stopBodyClose()

		if resp.StatusCode != http.StatusOK {
			raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			if leaseCtx.Err() != nil {
				return leaseCtx.Err()
			}
			if readErr == nil && leaseCtx.Err() == nil {
				completeHTTP = true
			}
			var errPayload struct {
				Code  string `json:"code"`
				Error string `json:"error"`
			}
			_ = json.Unmarshal(raw, &errPayload)
			code := strings.TrimSpace(errPayload.Code)
			switch code {
			case "":
				code = "SYNTHESIZE_FAILED"
			case "EMPTY_AUDIO":
				code = "SYNTHESIZE_EMPTY_AUDIO"
			case "TRUNCATED_AUDIO":
				code = "SYNTHESIZE_TRUNCATED_AUDIO"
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
			if leaseCtx.Err() != nil {
				return leaseCtx.Err()
			}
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
					if leaseCtx.Err() != nil {
						return leaseCtx.Err()
					}
					chunkCount++
					emitCopy := append([]byte(nil), chunk...)
					if cbErr := onChunk(meta, emitCopy); cbErr != nil {
						return cbErr
					}
				}
			}
			if rErr != nil {
				if leaseCtx.Err() != nil {
					return leaseCtx.Err()
				}
				if errors.Is(rErr, io.EOF) {
					break
				}
				return &localmodels.TtsSynthesizeError{
					Code:      "SYNTHESIZE_READ_FAILED",
					Message:   rErr.Error(),
					Retryable: chunkCount == 0,
				}
			}
		}

		if len(pending) != 0 {
			completeHTTP = leaseCtx.Err() == nil
			return &localmodels.TtsSynthesizeError{
				Code:      "SYNTHESIZE_TRUNCATED_AUDIO",
				Message:   "Truncated PCM16 stream from audio worker: response ended on an odd byte count.",
				Retryable: chunkCount == 0,
			}
		}
		if totalBytes == 0 {
			completeHTTP = leaseCtx.Err() == nil
			return &localmodels.TtsSynthesizeError{
				Code:      "SYNTHESIZE_EMPTY_AUDIO",
				Message:   "Empty PCM16 stream from audio worker: zero audio samples synthesized.",
				Retryable: true,
			}
		}

		p.mu.Lock()
		if entry.Engine == EngineMLXAudio {
			worker.markExclusiveModelLoaded(entry.ID)
		} else {
			worker.markModelLoaded(entry.ID)
		}
		p.clearModelReconcileLocked(worker, entry.ID)
		worker.effectiveDevice = effDev
		p.lastTtsDev = effDev
		p.mu.Unlock()
		completeHTTP = true
		opOK = true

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
		if arbCode, retryable, isArb := ArbiterErrorCode(runErr); isArb {
			return localmodels.TtsStreamResult{}, &localmodels.TtsSynthesizeError{
				Code:      arbCode,
				Message:   localmodels.MemoryArbiterSafeMessage(arbCode),
				Retryable: retryable,
			}
		}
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

func (p *AudioProvider) sendWorkerUnloadRPC(ctx context.Context, w *managedAudioWorker, modelID string) error {
	if p == nil || w == nil || !w.alive() {
		return nil
	}
	if strings.TrimSpace(w.baseURL) == "" {
		return errors.New("audio worker has no unload endpoint")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rpcCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	endpoint := w.baseURL + "/v1/unload"
	if strings.TrimSpace(modelID) != "" {
		endpoint += "?model=" + url.QueryEscape(strings.TrimSpace(modelID))
	}
	req, err := http.NewRequestWithContext(rpcCtx, http.MethodPost, endpoint, bytes.NewReader([]byte("{}")))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+w.bearerToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := p.httpClient.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("audio worker /v1/unload returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// UnloadModel unloads a single lx-* model without disrupting sibling models or
// in-flight requests sharing the same worker process. Models remain accounted
// until /v1/unload confirms HTTP 2xx or the worker subprocess actually exits.
func (p *AudioProvider) UnloadModel(ctx context.Context, modelID string) {
	if p == nil {
		return
	}
	entry, ok := lookupAudioCatalog(modelID)
	if !ok {
		return
	}
	p.mu.Lock()
	w := p.workers[entry.Engine]
	var capturedGen uint64
	var expectedLoadGen uint64
	if w != nil {
		capturedGen = w.gen
		if w.modelLoadGen != nil {
			expectedLoadGen = w.modelLoadGen[entry.ID]
		}
		w.inFlightUnloads++
		w.bumpWorkerEpoch()
	}
	p.mu.Unlock()
	if w == nil {
		return
	}
	rpcErr := p.sendWorkerUnloadRPC(ctx, w, entry.ID)

	var toStop *managedAudioWorker
	var stopReapedCh chan struct{}
	notifyArbiter := false
	needsRetry := false
	p.mu.Lock()
	if w.inFlightUnloads > 0 {
		w.inFlightUnloads--
	}
	w.bumpWorkerEpoch()
	if rpcErr != nil {
		// Never forget a model from loadedModels after a failed /v1/unload
		// while the worker subprocess stays alive. Only clear accounting once
		// the worker process has actually exited (<-w.done closed).
		if !w.alive() {
			w.loadedModels = make(map[string]bool)
			w.uncertainModels = nil
			w.reconcileModels = nil
			w.reconcileNeeded = false
			if p.workers[entry.Engine] == w && w.gen == capturedGen {
				delete(p.workers, entry.Engine)
			}
			notifyArbiter = true
		}
		p.mu.Unlock()
		if notifyArbiter && p.arbiter != nil {
			p.arbiter.NotifyResidentChanged()
		}
		return
	}
	var curLoadGen uint64
	if w.modelLoadGen != nil {
		curLoadGen = w.modelLoadGen[entry.ID]
	}
	if !w.stopping && !w.reaped && curLoadGen == expectedLoadGen && w.inFlightByModel[entry.ID] == 0 {
		if w.isModelUncertain(entry.ID) {
			// Never let /v1/unload HTTP 200 clear an uncertain model whose
			// cancelled pre-lock dispatch may still execute and load it; only
			// a post-epoch worker-idle /health proof or full process reap may
			// clear uncertainModels.
			if w.reconcileModels == nil {
				w.reconcileModels = make(map[string]bool)
			}
			w.reconcileModels[entry.ID] = true
			w.reconcileNeeded = true
			w.reconcileEpoch++
			needsRetry = !w.stale && w.alive() && p.workers[entry.Engine] == w
		} else {
			w.unmarkModelLoaded(entry.ID)
			if w.engine == EngineSherpaONNX {
				p.clearModelReconcileLocked(w, entry.ID)
			} else if len(w.loadedModels) == 0 {
				p.clearModelReconcileLocked(w, entry.ID)
			}
			notifyArbiter = true
			if len(w.loadedModels) == 0 && w.inFlightTotal == 0 && !w.stopping {
				if p.workers[entry.Engine] == w && w.gen == capturedGen {
					delete(p.workers, entry.Engine)
					w.stale = true
					stopReapedCh = p.registerStopLocked(w)
					toStop = w
				}
			}
		}
	}
	p.mu.Unlock()
	if toStop != nil {
		_ = p.waitReaped(ctx, toStop, stopReapedCh)
		return
	}
	if notifyArbiter && p.arbiter != nil {
		p.arbiter.NotifyResidentChanged()
	}
	if needsRetry {
		p.scheduleHealthReconcileRetry(w)
	}
}

// UnloadSpeech unloads only lx-* ASR models without disturbing active TTS synthesis.
func (p *AudioProvider) UnloadSpeech(ctx context.Context) {
	if p == nil {
		return
	}
	for _, entry := range audioModelCatalog {
		if entry.Role == "asr" {
			p.UnloadModel(ctx, entry.ID)
		}
	}
}

// UnloadTts unloads only lx-* TTS models without disturbing active ASR transcription.
func (p *AudioProvider) UnloadTts(ctx context.Context) {
	if p == nil {
		return
	}
	for _, entry := range audioModelCatalog {
		if entry.Role == "tts" {
			p.UnloadModel(ctx, entry.ID)
		}
	}
}

// UnloadEngine unloads all models on a single engine (used by MemoryArbiter
// before exclusive video leases).
func (p *AudioProvider) UnloadEngine(ctx context.Context, engine string) {
	_ = p.unloadEngineWithWait(ctx, engine)
}

func (p *AudioProvider) unloadEngineWithWait(ctx context.Context, engine string) error {
	if p == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var (
		toStop         *managedAudioWorker
		startupCancels []context.CancelFunc
		startupDones   []chan struct{}
		waitChans      []chan struct{}
	)
	addWaitLocked := func(w *managedAudioWorker) {
		if w == nil {
			return
		}
		if ch := p.ensureWorkerChannelsLocked(w); ch != nil {
			waitChans = append(waitChans, ch)
		}
	}
	p.mu.Lock()
	if engine == EngineSherpaONNX {
		p.sherpaEvictEpoch++
	} else if engine == EngineMLXAudio {
		p.mlxEvictEpoch++
	}
	for st := range p.inFlightStartups {
		if st != nil && st.engine == engine {
			if st.cancel != nil {
				startupCancels = append(startupCancels, st.cancel)
			}
			if st.done != nil {
				startupDones = append(startupDones, st.done)
			}
		}
	}
	if w := p.workers[engine]; w != nil {
		delete(p.workers, engine)
		w.stale = true
		// Retain w.loadedModels until /v1/unload and worker exit/reap complete
		// so MemoryArbiter never undercounts resident memory mid-eviction.
		if w.inFlightTotal == 0 && !w.stopping && !w.reaped {
			w.stopping = true
			p.trackDrainingWorkerLocked(w)
			toStop = w
		} else {
			p.trackDrainingWorkerLocked(w)
			addWaitLocked(w)
		}
	}
	for sw := range p.stoppingWorkers {
		if sw != nil && sw != toStop && sw.engine == engine {
			addWaitLocked(sw)
		}
	}
	p.mu.Unlock()

	for _, cancel := range startupCancels {
		cancel()
	}

	if toStop != nil {
		// Even when /v1/unload returns non-2xx (such as HTTP 500), fall back to
		// terminating and reaping the worker subprocess and require verified
		// reap (<-w.done) before declaring eviction complete.
		_ = p.sendWorkerUnloadRPC(ctx, toStop, "")
		if err := p.stopTrackedWorker(ctx, toStop); err != nil {
			return err
		}
	}
	for _, ch := range startupDones {
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	// Re-check stoppingWorkers after in-flight startups settle so any worker
	// rejected during startup is also waited on until reaped.
	p.mu.Lock()
	for sw := range p.stoppingWorkers {
		if sw != nil && sw.engine == engine {
			addWaitLocked(sw)
		}
	}
	p.mu.Unlock()
	for _, ch := range waitChans {
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

// UnloadAll stops all running loopback audio workers to release RAM/VRAM.
func (p *AudioProvider) UnloadAll() {
	if p == nil {
		return
	}
	type stopWait struct {
		w        *managedAudioWorker
		reapedCh chan struct{}
	}
	p.mu.Lock()
	waits := make([]stopWait, 0, len(p.workers))
	for eng, w := range p.workers {
		if w != nil {
			w.stale = true
			ch := p.registerStopLocked(w)
			waits = append(waits, stopWait{w: w, reapedCh: ch})
		}
		delete(p.workers, eng)
	}
	p.mu.Unlock()
	for _, sw := range waits {
		_ = p.waitReaped(context.Background(), sw.w, sw.reapedCh)
	}
}

// Close shuts down all audio workers, in-flight worker startups, progress
// pollers, and owned manager state, retaining MemoryArbiter registration and
// stopping-worker accounting until every worker's done channel closes and all
// processes have been reaped.
func (p *AudioProvider) Close(ctx context.Context) error {
	if p == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	p.mu.Lock()
	firstClose := !p.closed
	p.closed = true
	_, closeCancel := p.ensureCloseContextLocked()
	closeCancel()
	if p.closeDone == nil {
		p.closeDone = make(chan struct{})
	}
	closeDone := p.closeDone
	var cancels []context.CancelFunc
	var waitChs []chan struct{}
	if firstClose {
		cancels = make([]context.CancelFunc, 0, len(p.downloads)+len(p.inFlightStartups))
		for id, tr := range p.downloads {
			if tr != nil && tr.cancel != nil {
				cancels = append(cancels, tr.cancel)
			}
			delete(p.downloads, id)
		}
		for st := range p.inFlightStartups {
			if st != nil && st.cancel != nil {
				cancels = append(cancels, st.cancel)
			}
		}
		seen := make(map[*managedAudioWorker]struct{}, len(p.workers)+len(p.stoppingWorkers))
		for eng, w := range p.workers {
			if w != nil {
				seen[w] = struct{}{}
				if ch := p.registerStopLocked(w); ch != nil {
					waitChs = append(waitChs, ch)
				}
			}
			delete(p.workers, eng)
		}
		for sw := range p.stoppingWorkers {
			if sw != nil {
				if _, ok := seen[sw]; !ok {
					seen[sw] = struct{}{}
					if ch := p.registerStopLocked(sw); ch != nil {
						waitChs = append(waitChs, ch)
					}
				}
			}
		}
	}
	p.mu.Unlock()

	if firstClose {
		for _, fn := range cancels {
			fn()
		}
		go func() {
			defer close(closeDone)
			p.startupWg.Wait()
			p.wg.Wait()
			for _, ch := range waitChs {
				<-ch
			}
			for {
				p.mu.Lock()
				var remChs []chan struct{}
				for sw := range p.stoppingWorkers {
					if sw != nil {
						if ch := p.registerStopLocked(sw); ch != nil {
							remChs = append(remChs, ch)
						}
					}
				}
				p.mu.Unlock()
				if len(remChs) == 0 {
					break
				}
				for _, ch := range remChs {
					<-ch
				}
			}
			if p.manager != nil {
				if err := p.manager.Close(context.Background()); err != nil {
					slog.Debug("audio_provider.manager_close_error", "error", err)
				}
			}
			if p.unregisterArbiter != nil {
				p.unregisterArbiter()
			}
			if p.unregisterSherpaArbiter != nil {
				p.unregisterSherpaArbiter()
			}
		}()
	}

	select {
	case <-closeDone:
		return nil
	case <-ctx.Done():
		p.mu.Lock()
		cmds := make([]*exec.Cmd, 0, len(p.stoppingWorkers))
		for sw := range p.stoppingWorkers {
			if sw != nil && sw.cmd != nil {
				cmds = append(cmds, sw.cmd)
			}
		}
		p.mu.Unlock()
		for _, cmd := range cmds {
			_ = process.Signal(cmd, syscall.SIGKILL)
		}
		return ctx.Err()
	}
}
