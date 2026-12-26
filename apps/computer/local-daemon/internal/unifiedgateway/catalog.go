package unifiedgateway

import (
	"context"
	"slices"
	"strings"
)

// Canonical model capability identifiers surfaced on /v1/models and control.sock.
const (
	CapabilityChat               = "chat"
	CapabilityVision             = "vision"
	CapabilityReasoning          = "reasoning"
	CapabilityEmbedding          = "embedding"
	CapabilityAudioTranscription = "audio_transcription"
	CapabilityAudioSpeech        = "audio_speech"
	CapabilityOCR                = "ocr"
)

// Canonical model kinds grouped by serving protocol.
const (
	ModelKindLLM                = "llm"
	ModelKindEmbedding          = "embedding"
	ModelKindAudioTranscription = "audio_transcription"
	ModelKindAudioSpeech        = "audio_speech"
	ModelKindOCR                = "ocr"
)

// ModelInfo describes one locally installed model surfaced by the Daemon's
// localmodels library, pluggable backends (such as oMLX), or speech/TTS libraries.
type ModelInfo struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Kind            string   `json:"kind,omitempty"`
	Capabilities    []string `json:"capabilities,omitempty"`
	PiModel         string   `json:"pi_model"`
	State           string   `json:"state"` // loaded, idle, loading, downloading, failed, absent
	Engine          string   `json:"engine,omitempty"`
	BaseURL         string   `json:"-"`
	ServedModel     string   `json:"-"`
	APIKey          string   `json:"-"`
	ContextTokens   uint64   `json:"context_tokens,omitempty"`
	SizeBytes       uint64   `json:"size_bytes,omitempty"`
	VRAMBytes       uint64   `json:"vram_bytes,omitempty"`
	Vision          bool     `json:"vision"`
	Reasoning       bool     `json:"reasoning"`
	Efforts         []string `json:"efforts,omitempty"`
	DefaultEffort   string   `json:"default_effort,omitempty"`
	ThinkingControl string   `json:"-"`
	Voices          []string `json:"voices,omitempty"`
	DefaultVoice    string   `json:"default_voice,omitempty"`
	MaxConcurrency  int      `json:"max_concurrency"`
	Installed       bool     `json:"installed"`
}

// EffectiveKind returns the normalized model kind, defaulting to llm for
// backwards compatibility with Phase 1 catalog fixtures.
func (m ModelInfo) EffectiveKind() string {
	switch strings.ToLower(strings.TrimSpace(m.Kind)) {
	case ModelKindEmbedding:
		return ModelKindEmbedding
	case ModelKindAudioTranscription:
		return ModelKindAudioTranscription
	case ModelKindAudioSpeech:
		return ModelKindAudioSpeech
	case ModelKindOCR:
		return ModelKindOCR
	default:
		if slices.Contains(m.Capabilities, CapabilityEmbedding) && !slices.Contains(m.Capabilities, CapabilityChat) {
			return ModelKindEmbedding
		}
		if slices.Contains(m.Capabilities, CapabilityAudioTranscription) && !slices.Contains(m.Capabilities, CapabilityChat) {
			return ModelKindAudioTranscription
		}
		if slices.Contains(m.Capabilities, CapabilityAudioSpeech) && !slices.Contains(m.Capabilities, CapabilityChat) {
			return ModelKindAudioSpeech
		}
		if slices.Contains(m.Capabilities, CapabilityOCR) && !slices.Contains(m.Capabilities, CapabilityChat) {
			return ModelKindOCR
		}
		return ModelKindLLM
	}
}

// EffectiveCapabilities returns the canonical deduplicated capability tags for m.
func (m ModelInfo) EffectiveCapabilities() []string {
	var out []string
	add := func(capName string) {
		c := strings.ToLower(strings.TrimSpace(capName))
		if c == "" {
			return
		}
		if !slices.Contains(out, c) {
			out = append(out, c)
		}
	}
	if len(m.Capabilities) > 0 {
		for _, c := range m.Capabilities {
			add(c)
		}
		if m.Vision {
			add(CapabilityVision)
		}
		if m.Reasoning {
			add(CapabilityReasoning)
		}
		return out
	}
	switch m.EffectiveKind() {
	case ModelKindEmbedding:
		add(CapabilityEmbedding)
	case ModelKindAudioTranscription:
		add(CapabilityAudioTranscription)
	case ModelKindAudioSpeech:
		add(CapabilityAudioSpeech)
	case ModelKindOCR:
		add(CapabilityOCR)
	default:
		add(CapabilityChat)
		if m.Vision {
			add(CapabilityVision)
		}
		if m.Reasoning {
			add(CapabilityReasoning)
		}
	}
	return out
}

// HasCapability reports whether the model declares the given canonical capability.
func (m ModelInfo) HasCapability(capability string) bool {
	target := strings.ToLower(strings.TrimSpace(capability))
	if target == "" {
		return false
	}
	return slices.Contains(m.EffectiveCapabilities(), target)
}

// EffectiveMaxConcurrency guarantees every model has a safe positive bound.
func (m ModelInfo) EffectiveMaxConcurrency() int {
	if m.MaxConcurrency <= 0 {
		return 1
	}
	if m.MaxConcurrency > 32 {
		return 32
	}
	return m.MaxConcurrency
}

// ModelCatalog is the narrow consumer-side interface Unified Gateway uses to
// inspect, lazily wake, and lease local models without coupling to localmodels
// internals.
type ModelCatalog interface {
	ListModels(ctx context.Context) []ModelInfo
	ResolveModel(ctx context.Context, requestedID string) (ModelInfo, bool)
	EnsureLoaded(ctx context.Context, modelID string) error
	AcquireLease(piModel string) (release func(), ok bool)
}

// ModelLifecycleController is an optional interface implemented by catalogs
// that support explicit owner-initiated load/unload actions over control.sock
// (used by the standalone Gateway Console with zero TeamHub dependency).
type ModelLifecycleController interface {
	LoadModel(ctx context.Context, modelID string) error
	UnloadModel(ctx context.Context, modelID string) error
}

// SpeechTranscribeInput holds validated audio transcription parameters passed
// to the Daemon's local SpeechLibrary adapter.
type SpeechTranscribeInput struct {
	ModelID  string
	Language string
	Prompt   string
	Audio    []byte
	Filename string
}

// SpeechTranscribeSegment represents one timestamped speech segment returned
// by local ASR engines (used by response_format=verbose_json).
type SpeechTranscribeSegment struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
	Text  string  `json:"text"`
}

// SpeechTranscribeOutput holds the structured transcript returned by the local
// speech sidecar.
type SpeechTranscribeOutput struct {
	Text     string
	Language string
	Duration *float64
	Model    string
	Segments []SpeechTranscribeSegment
}

// SpeechProvider is a narrow interface bridging local ASR models (SpeechLibrary)
// into Unified Gateway's /v1/audio/transcriptions endpoint and model catalog.
type SpeechProvider interface {
	ListSpeechModels(ctx context.Context) []ModelInfo
	Transcribe(ctx context.Context, req SpeechTranscribeInput) (SpeechTranscribeOutput, error)
	LoadModel(ctx context.Context, modelID string) error
	UnloadModel(ctx context.Context, modelID string) error
}

// TTSSynthesizeInput holds validated text-to-speech synthesis parameters passed
// to the Daemon's local TtsLibrary adapter.
type TTSSynthesizeInput struct {
	ModelID        string
	Input          string
	Voice          string
	ResponseFormat string // "wav" or "pcm"
	Speed          *float64
}

// TTSSynthesizeOutput holds synthesized audio bytes returned by the local TTS
// sidecar for non-streaming requests.
type TTSSynthesizeOutput struct {
	Audio       []byte
	ContentType string
	SampleRate  uint64
	Model       string
	Voice       string
}

// TTSStreamChunkMeta carries sample rate and voice metadata before the first
// streamed PCM chunk is written to the HTTP client.
type TTSStreamChunkMeta struct {
	SampleRate uint64
	Model      string
	Voice      string
}

// TTSProvider is a narrow interface bridging local TTS models (TtsLibrary)
// into Unified Gateway's /v1/audio/speech endpoint and model catalog.
type TTSProvider interface {
	ListTTSModels(ctx context.Context) []ModelInfo
	Synthesize(ctx context.Context, req TTSSynthesizeInput) (TTSSynthesizeOutput, error)
	SynthesizeStream(ctx context.Context, req TTSSynthesizeInput, onChunk func(meta TTSStreamChunkMeta, pcm []byte) error) (uint64, error)
	LoadModel(ctx context.Context, modelID string) error
	UnloadModel(ctx context.Context, modelID string) error
}

// OCRRecognizeInput holds validated image bytes and model routing parameters
// passed to the Daemon's local ONNX PP-OCRv6 adapter.
type OCRRecognizeInput struct {
	ModelID  string
	Image    []byte
	MimeType string
	Filename string
}

// OCRLine represents one recognized text line with confidence and polygon box.
type OCRLine struct {
	Text       string  `json:"text"`
	Confidence float64 `json:"confidence"`
	Box        [][]int `json:"box"`
}

// OCRRecognizeOutput holds the structured text and line detections returned by
// the local OCR worker.
type OCRRecognizeOutput struct {
	Text      string    `json:"text"`
	Lines     []OCRLine `json:"lines"`
	LatencyMs int64     `json:"latency_ms"`
	Provider  string    `json:"provider"`
	Model     string    `json:"model"`
}

// OCRProvider is a narrow interface bridging local OCR models (ONNX PP-OCRv6)
// into Unified Gateway's /v1/ocr endpoint and model catalog.
type OCRProvider interface {
	ListOCRModels(ctx context.Context) ([]ModelInfo, error)
	Recognize(ctx context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error)
}

func isValidCatalogModel(m ModelInfo) bool {
	if !m.Installed {
		return false
	}
	if m.ID == "" || m.ID != strings.TrimSpace(m.ID) || len(m.ID) > maxModelIDBytes {
		return false
	}
	return true
}

// MatchModelID reports whether candidate matches an exposed model by canonical
// ID, served upstream ID, or Pi model selector (case-insensitive).
func MatchModelID(model ModelInfo, requestedID string) bool {
	if !isValidCatalogModel(model) {
		return false
	}
	req := strings.TrimSpace(requestedID)
	if req == "" || len(req) > maxModelIDBytes {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(model.ID), req) {
		return true
	}
	if model.ServedModel != "" && strings.EqualFold(strings.TrimSpace(model.ServedModel), req) {
		return true
	}
	if model.PiModel != "" && strings.EqualFold(strings.TrimSpace(model.PiModel), req) {
		return true
	}
	return false
}

// FindCanonicalModel looks up an installed model strictly by its case-sensitive
// canonical ID with NO alias fallback (PiModel/ServedModel are never consulted),
// failing closed with ambiguous=true if more than one installed catalog row
// shares that exact canonical ID.
func FindCanonicalModel(models []ModelInfo, canonicalID string) (model ModelInfo, found bool, ambiguous bool) {
	req := strings.TrimSpace(canonicalID)
	if req == "" || len(req) > maxModelIDBytes {
		return ModelInfo{}, false, false
	}
	var matched ModelInfo
	count := 0
	for _, m := range models {
		if !isValidCatalogModel(m) {
			continue
		}
		if strings.TrimSpace(m.ID) == req {
			matched = m
			count++
		}
	}
	if count == 1 {
		return matched, true, false
	}
	if count > 1 {
		return ModelInfo{}, false, true
	}
	return ModelInfo{}, false, false
}

// ResolveUniqueModel matches requestedID across valid installed models
// (excluding rows whose canonical ID exceeds maxModelIDBytes) with strict
// two-tier precedence:
//  1. Case-sensitive exact canonical ID match.
//  2. Combined deduplicated alias match across case-insensitive ID, PiModel,
//     and ServedModel, failing closed (ambiguous=true) whenever more than one
//     installed row matches any alias field.
func ResolveUniqueModel(models []ModelInfo, requestedID string) (model ModelInfo, found bool, ambiguous bool) {
	req := strings.TrimSpace(requestedID)
	if req == "" || len(req) > maxModelIDBytes {
		return ModelInfo{}, false, false
	}
	if m, ok, amb := FindCanonicalModel(models, req); ok || amb {
		return m, ok, amb
	}
	var matched ModelInfo
	count := 0
	for _, m := range models {
		if !isValidCatalogModel(m) {
			continue
		}
		idFoldMatch := strings.EqualFold(strings.TrimSpace(m.ID), req)
		piMatch := m.PiModel != "" && strings.EqualFold(strings.TrimSpace(m.PiModel), req)
		servedMatch := m.ServedModel != "" && strings.EqualFold(strings.TrimSpace(m.ServedModel), req)
		if idFoldMatch || piMatch || servedMatch {
			matched = m
			count++
		}
	}
	if count == 1 {
		return matched, true, false
	}
	if count > 1 {
		return ModelInfo{}, false, true
	}
	return ModelInfo{}, false, false
}
