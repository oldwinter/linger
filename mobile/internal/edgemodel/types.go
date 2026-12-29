// Package edgemodel implements LingerX Mobile's zero-CGO pure-Go on-device small
// model runtime, supporting pluggable loopback local inference bridges (llama.cpp,
// Apple Foundation Models, MLX-Swift, LiteRT) with a fast deterministic built-in
// lexical/TF-IDF/embedding fallback for all 5 offline mobile workflows.
package edgemodel

import (
	"math"
	"time"
)

// BackendKind identifies an on-device inference backend.
type BackendKind string

const (
	BackendAuto     BackendKind = "auto"
	BackendBuiltin  BackendKind = "builtin"
	BackendLlamaCpp BackendKind = "llama_cpp"
	BackendAppleFM  BackendKind = "apple_fm"
	BackendMLXSwift BackendKind = "mlx_swift"
	BackendLiteRT   BackendKind = "litert"
)

// ModelID identifies a curated on-device mini-model profile.
type ModelID string

const (
	ModelTinyText05B       ModelID = "tiny-text-0.5b"
	ModelEdgeChat15B       ModelID = "edge-chat-1.5b"
	ModelEmbedMultilingual ModelID = "embed-multilingual-small"
	ModelASRWhisperTiny    ModelID = "asr-whisper-tiny"
)

// ModelState reports the readiness state of a mini-model profile on this device.
type ModelState string

const (
	ModelStateReady     ModelState = "ready"
	ModelStateLoaded    ModelState = "loaded"
	ModelStateAvailable ModelState = "available"
	ModelStatePaused    ModelState = "paused"
)

// ModelProfile describes one on-device model entry in the mobile catalog.
type ModelProfile struct {
	ID              ModelID     `json:"id"`
	DisplayName     string      `json:"display_name"`
	Family          string      `json:"family"`
	Role            string      `json:"role"` // "text" | "chat" | "embedding" | "asr"
	Quant           string      `json:"quant"`
	DownloadBytes   int64       `json:"download_bytes"`
	MemoryBytes     int64       `json:"memory_bytes"`
	ContextTokens   int         `json:"context_tokens"`
	EmbeddingDim    int         `json:"embedding_dim,omitempty"`
	SupportsBuiltin bool        `json:"supports_builtin"`
	SupportsBridge  bool        `json:"supports_bridge"`
	State           ModelState  `json:"state"`
	ActiveBackend   BackendKind `json:"active_backend"`
}

// ThermalState mirrors mobile OS thermal pressure levels.
type ThermalState string

const (
	ThermalNominal  ThermalState = "nominal"
	ThermalFair     ThermalState = "fair"
	ThermalSerious  ThermalState = "serious"
	ThermalCritical ThermalState = "critical"
)

// DeviceTelemetry captures current phone resource headroom for budget guardrails.
type DeviceTelemetry struct {
	BatteryPercent    int          `json:"battery_percent"`
	Charging          bool         `json:"charging"`
	AvailableMemoryMB int          `json:"available_memory_mb"`
	Thermal           ThermalState `json:"thermal"`
}

// TelemetryProvider supplies device battery, memory, and thermal readings.
type TelemetryProvider interface {
	ReadTelemetry() DeviceTelemetry
}

// BudgetPolicy governs when on-device bridge/heavy models may execute.
type BudgetPolicy struct {
	MaxMemoryMB       int    `json:"max_memory_mb"`
	MinBatteryPercent int    `json:"min_battery_percent"`
	ThermalGuard      string `json:"thermal_guard"` // "strict" | "balanced" | "off"
}

// BudgetDecision summarizes whether a model or backend may run under current telemetry.
type BudgetDecision struct {
	Allowed                  bool   `json:"allowed"`
	Degraded                 bool   `json:"degraded"`
	ReasonCode               string `json:"reason_code,omitempty"` // "" | "disabled" | "low_battery" | "thermal_throttle" | "memory_budget_exceeded"
	MaxRecommendedModelBytes int64  `json:"max_recommended_model_bytes"`
}

// BridgeModelInfo describes one model advertised by GET /v1/models on a local bridge.
type BridgeModelInfo struct {
	ID           string     `json:"id"`
	Quantization string     `json:"quantization,omitempty"`
	MemoryMB     int        `json:"memory_mb,omitempty"`
	Status       ModelState `json:"status,omitempty"`
}

// BridgeHealth captures telemetry and readiness reported by GET /v1/health on a
// native loopback inference bridge (Apple Foundation Models, MLX-Swift, or LiteRT).
type BridgeHealth struct {
	Status        string       `json:"status"`
	Backend       BackendKind  `json:"backend,omitempty"`
	ThermalState  ThermalState `json:"thermal_state,omitempty"`
	BatterySafe   *bool        `json:"battery_safe,omitempty"`
	MemoryLimitMB int          `json:"memory_limit_mb,omitempty"`
	LoadedModels  []string     `json:"loaded_models,omitempty"`
}

// IsBatterySafe reports whether the bridge considers battery state safe for inference.
// When the bridge omits battery_safe, it defaults to true so local telemetry decides.
func (h *BridgeHealth) IsBatterySafe() bool {
	if h == nil || h.BatterySafe == nil {
		return true
	}
	return *h.BatterySafe
}

// GuardrailStatus summarizes active thermal, battery, and memory guardrails,
// combining device telemetry with live /v1/health readings from the native bridge.
type GuardrailStatus struct {
	ThermalState     ThermalState `json:"thermal_state"`
	ThermalThrottled bool         `json:"thermal_throttled"`
	BatterySafe      bool         `json:"battery_safe"`
	MemoryLimitMB    int          `json:"memory_limit_mb,omitempty"`
	Degraded         bool         `json:"degraded"`
	ReasonCode       string       `json:"reason_code,omitempty"`
	Source           string       `json:"source"` // "device" | "bridge" | "merged"
	SyncedAt         time.Time    `json:"synced_at,omitempty"`
}

// ProbeResult describes a local inference bridge capability probe.
type ProbeResult struct {
	Reachable    bool              `json:"reachable"`
	URL          string            `json:"url,omitempty"`
	Backend      BackendKind       `json:"backend"`
	Models       []string          `json:"models,omitempty"`
	ModelDetails []BridgeModelInfo `json:"model_details,omitempty"`
	Health       *BridgeHealth     `json:"health,omitempty"`
	LatencyMs    int64             `json:"latency_ms"`
}

// EngineStatus is an immutable snapshot of the mobile EdgeModel runtime for UI & diagnostics.
type EngineStatus struct {
	Enabled            bool              `json:"enabled"`
	Preferred          BackendKind       `json:"preferred"`
	ActiveBackend      BackendKind       `json:"active_backend"`
	BridgeURL          string            `json:"bridge_url,omitempty"`
	BridgeReachable    bool              `json:"bridge_reachable"`
	BridgeModels       []string          `json:"bridge_models,omitempty"`
	BridgeModelDetails []BridgeModelInfo `json:"bridge_model_details,omitempty"`
	BridgeHealth       *BridgeHealth     `json:"bridge_health,omitempty"`
	Telemetry          DeviceTelemetry   `json:"telemetry"`
	Budget             BudgetDecision    `json:"budget"`
	Guardrails         GuardrailStatus   `json:"guardrails"`
	Models             []ModelProfile    `json:"models"`
	LastProbeAt        time.Time         `json:"last_probe_at,omitempty"`
	LastProbeErr       string            `json:"last_probe_err,omitempty"`
}

// ChatMessage represents one conversational turn for on-device chat formatting
// and OpenAI-compatible loopback bridge requests.
type ChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// ThinkingMode controls optional thinking-block prefill for reasoning-capable
// on-device edge models (such as Qwen3).
type ThinkingMode string

const (
	// ThinkingDefault emits the model family's standard assistant turn header.
	ThinkingDefault ThinkingMode = ""
	// ThinkingEnabled prefills an opening "<think>\n" block on supported families.
	ThinkingEnabled ThinkingMode = "enabled"
	// ThinkingDisabled prefills an empty "<think>\n\n</think>\n\n" block on supported
	// families so low-latency mobile workflows skip chain-of-thought generation.
	ThinkingDisabled ThinkingMode = "disabled"
)

// TextRequest requests compact local text generation from an Engine backend.
type TextRequest struct {
	Model         ModelID       `json:"model"`
	ModelFamily   string        `json:"model_family,omitempty"`
	SystemPrompt  string        `json:"system_prompt,omitempty"`
	Prompt        string        `json:"prompt"`
	Messages      []ChatMessage `json:"messages,omitempty"`
	Stop          []string      `json:"stop,omitempty"`
	MaxTokens     int           `json:"max_tokens,omitempty"`
	Temperature   float32       `json:"temperature,omitempty"`
	DisableStream bool          `json:"disable_stream,omitempty"`
	ThinkingMode  ThinkingMode  `json:"thinking_mode,omitempty"`
}

// TextResponse holds a local text generation result.
type TextResponse struct {
	Text      string      `json:"text"`
	Backend   BackendKind `json:"backend"`
	Model     string      `json:"model,omitempty"`
	LatencyMs int64       `json:"latency_ms"`
}

// TextStreamDelta represents one incremental token delta emitted during
// streaming local text generation.
type TextStreamDelta struct {
	Delta        string      `json:"delta"`
	FinishReason string      `json:"finish_reason,omitempty"`
	Model        string      `json:"model,omitempty"`
	Backend      BackendKind `json:"backend,omitempty"`
	Done         bool        `json:"done,omitempty"`
}

// TextStreamCallback receives incremental token deltas in generation order.
// Returning a non-nil error aborts the stream immediately.
type TextStreamCallback func(delta TextStreamDelta) error

// StructuredPocketNote is the Scenario A output for offline voice/scratchpad structuring.
type StructuredPocketNote struct {
	Title          string      `json:"title"`
	CleanedText    string      `json:"cleaned_text"`
	Tags           []string    `json:"tags,omitempty"`
	Todos          []string    `json:"todos,omitempty"`
	Markdown       string      `json:"markdown"`
	RemovedFillers int         `json:"removed_fillers"`
	Backend        BackendKind `json:"backend"`
	LatencyMs      int64       `json:"latency_ms"`
}

// RiskLevel classifies a Decision Card or herdr-core prompt for one-hand commute triage.
type RiskLevel string

const (
	RiskSafe   RiskLevel = "safe"
	RiskReview RiskLevel = "review"
	RiskHigh   RiskLevel = "high"
)

// DecisionTriageInput normalizes TeamHub Decision Cards and herdr-core blocked prompts.
type DecisionTriageInput struct {
	Kind        string   `json:"kind"` // e.g. "runtime_permission", "connector_write", "herdr_prompt"
	Title       string   `json:"title"`
	Tool        string   `json:"tool,omitempty"`
	Rationale   string   `json:"rationale,omitempty"`
	Input       string   `json:"input,omitempty"`
	Patch       string   `json:"patch,omitempty"`
	Script      string   `json:"script,omitempty"`
	Command     string   `json:"command,omitempty"`
	Prompt      string   `json:"prompt,omitempty"`
	Detail      string   `json:"detail,omitempty"`
	Cwd         string   `json:"cwd,omitempty"`
	App         string   `json:"app,omitempty"`
	TargetURL   string   `json:"target_url,omitempty"`
	Recipients  []string `json:"recipients,omitempty"`
	Permissions []string `json:"permissions,omitempty"`
}

// DecisionTriageResult is the Scenario C traffic-light triage badge + concise bullets.
type DecisionTriageResult struct {
	Risk      RiskLevel   `json:"risk"`
	Score     int         `json:"score"` // 0 (safe) .. 100 (critical)
	Bullets   []string    `json:"bullets"`
	Flags     []string    `json:"flags,omitempty"`
	Backend   BackendKind `json:"backend"`
	LatencyMs int64       `json:"latency_ms"`
}

// SecretFinding describes one accidentally included credential/key span in a draft.
type SecretFinding struct {
	Kind     string `json:"kind"`     // e.g. "openai_key", "private_key", "jwt", "aws_key", "bearer_token", "credential_url", "generic_secret"
	Label    string `json:"label"`    // human-readable category label
	Masked   string `json:"masked"`   // redacted preview, never the raw secret
	Start    int    `json:"start"`    // byte offset in original draft
	End      int    `json:"end"`      // byte offset end in original draft
	Severity string `json:"severity"` // "high" | "medium"
}

// DraftGuardResult is the Scenario D output for pre-send secret guard and offline polish.
type DraftGuardResult struct {
	Original      string          `json:"original"`
	Polished      string          `json:"polished"`
	Redacted      string          `json:"redacted"`
	PolishChanged bool            `json:"polish_changed"`
	PolishNotes   []string        `json:"polish_notes,omitempty"`
	Findings      []SecretFinding `json:"findings,omitempty"`
	Blocked       bool            `json:"blocked"`
	WarnOnly      bool            `json:"warn_only"`
	Backend       BackendKind     `json:"backend"`
	LatencyMs     int64           `json:"latency_ms"`
}

// GroundingItem is one cached local SQLite snippet supplied to Scenario E.
type GroundingItem struct {
	SourceType string    `json:"source_type"` // "memory" | "wiki" | "routine" | "pocket_note" | "document" | "work_item" | "message"
	SourceID   string    `json:"source_id"`
	Title      string    `json:"title"`
	Snippet    string    `json:"snippet"`
	Score      float64   `json:"score"`
	UpdatedAt  time.Time `json:"updated_at,omitempty"`
}

// EmergencyAnswer is the Scenario E offline grounded assistant response + handoff note.
type EmergencyAnswer struct {
	Question        string          `json:"question"`
	Answer          string          `json:"answer"`
	Citations       []GroundingItem `json:"citations,omitempty"`
	Grounded        bool            `json:"grounded"`
	HandoffMarkdown string          `json:"handoff_markdown"`
	Backend         BackendKind     `json:"backend"`
	LatencyMs       int64           `json:"latency_ms"`
}

// DefaultEmbeddingDim is the compact pure-Go embedding dimensionality stored in SQLite.
const DefaultEmbeddingDim = 64

// DefaultCatalog returns the curated 4-model on-device catalog for LingerX Mobile.
func DefaultCatalog() []ModelProfile {
	return []ModelProfile{
		{
			ID:              ModelTinyText05B,
			DisplayName:     "Tiny Text 0.5B",
			Family:          "qwen-edge",
			Role:            "text",
			Quant:           "Q4_K_M",
			DownloadBytes:   390 * 1024 * 1024,
			MemoryBytes:     480 * 1024 * 1024,
			ContextTokens:   4096,
			SupportsBuiltin: true,
			SupportsBridge:  true,
			State:           ModelStateReady,
			ActiveBackend:   BackendBuiltin,
		},
		{
			ID:              ModelEdgeChat15B,
			DisplayName:     "Edge Chat 1.5B",
			Family:          "qwen-edge",
			Role:            "chat",
			Quant:           "Q4_K_M",
			DownloadBytes:   980 * 1024 * 1024,
			MemoryBytes:     1280 * 1024 * 1024,
			ContextTokens:   8192,
			SupportsBuiltin: true,
			SupportsBridge:  true,
			State:           ModelStateAvailable,
			ActiveBackend:   BackendBuiltin,
		},
		{
			ID:              ModelEmbedMultilingual,
			DisplayName:     "Embed Multilingual Small",
			Family:          "bge-edge",
			Role:            "embedding",
			Quant:           "INT8",
			DownloadBytes:   120 * 1024 * 1024,
			MemoryBytes:     192 * 1024 * 1024,
			ContextTokens:   512,
			EmbeddingDim:    DefaultEmbeddingDim,
			SupportsBuiltin: true,
			SupportsBridge:  true,
			State:           ModelStateLoaded,
			ActiveBackend:   BackendBuiltin,
		},
		{
			ID:              ModelASRWhisperTiny,
			DisplayName:     "ASR Whisper Tiny",
			Family:          "whisper-edge",
			Role:            "asr",
			Quant:           "Q5_0",
			DownloadBytes:   75 * 1024 * 1024,
			MemoryBytes:     160 * 1024 * 1024,
			ContextTokens:   1500,
			SupportsBuiltin: true,
			SupportsBridge:  true,
			State:           ModelStateReady,
			ActiveBackend:   BackendBuiltin,
		},
	}
}

// QuantizeInt8 compresses a float32 embedding vector into symmetric int8 bytes plus scale.
func QuantizeInt8(vec []float32) ([]byte, float32) {
	if len(vec) == 0 {
		return nil, 0
	}
	var maxAbs float32
	for _, v := range vec {
		fv := float64(v)
		if math.IsNaN(fv) || math.IsInf(fv, 0) {
			continue
		}
		av := float32(math.Abs(fv))
		if av > maxAbs {
			maxAbs = av
		}
	}
	blob := make([]byte, len(vec))
	if maxAbs == 0 {
		return blob, 0
	}
	scale := maxAbs / 127.0
	invScale := 127.0 / maxAbs
	for i, v := range vec {
		fv := float64(v)
		if math.IsNaN(fv) || math.IsInf(fv, 0) {
			blob[i] = 0
			continue
		}
		q := int(math.Round(float64(v * invScale)))
		if q > 127 {
			q = 127
		} else if q < -127 {
			q = -127
		}
		blob[i] = byte(int8(q))
	}
	return blob, scale
}

// DequantizeInt8 expands a symmetric int8 blob and scale back into float32 values.
func DequantizeInt8(blob []byte, scale float32) []float32 {
	if len(blob) == 0 {
		return nil
	}
	out := make([]float32, len(blob))
	for i, b := range blob {
		out[i] = float32(int8(b)) * scale
	}
	return out
}

// CosineSimilarity computes cosine similarity in [-1, 1] between two float32 vectors.
func CosineSimilarity(a, b []float32) float64 {
	n := len(a)
	if n == 0 || n != len(b) {
		return 0
	}
	var dot, normA, normB float64
	for i := 0; i < n; i++ {
		av := float64(a[i])
		bv := float64(b[i])
		if math.IsNaN(av) || math.IsInf(av, 0) || math.IsNaN(bv) || math.IsInf(bv, 0) {
			return 0
		}
		dot += av * bv
		normA += av * av
		normB += bv * bv
	}
	if normA == 0 || normB == 0 {
		return 0
	}
	return dot / (math.Sqrt(normA) * math.Sqrt(normB))
}

// CosineSimilarityInt8 computes cosine similarity directly against a quantized int8 blob.
func CosineSimilarityInt8(query []float32, blob []byte, scale float32) float64 {
	n := len(query)
	if n == 0 || n != len(blob) || scale == 0 || math.IsNaN(float64(scale)) || math.IsInf(float64(scale), 0) {
		return 0
	}
	var dot, normQ, normB float64
	for i := 0; i < n; i++ {
		qv := float64(query[i])
		if math.IsNaN(qv) || math.IsInf(qv, 0) {
			return 0
		}
		bv := float64(int8(blob[i])) * float64(scale)
		dot += qv * bv
		normQ += qv * qv
		normB += bv * bv
	}
	if normQ == 0 || normB == 0 {
		return 0
	}
	return dot / (math.Sqrt(normQ) * math.Sqrt(normB))
}
