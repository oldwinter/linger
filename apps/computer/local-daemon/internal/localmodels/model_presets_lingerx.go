package localmodels

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	// ModelPresetsSchemaVersion is the on-disk schema version for
	// model-presets-lingerx.json.
	ModelPresetsSchemaVersion = 1

	modelPresetsFileName             = "model-presets-lingerx.json"
	maxModelPresetsFileBytes         = 512 * 1024
	maxModelPresetBodyBytes          = 8 * 1024
	modelPresetRenameRetries         = 10
	modelPresetRenameRetryDelay      = 25 * time.Millisecond
	defaultMaxModelPresetKeySeqCount = 1024
	maxActivePresetRollbackTxs       = 256
)

// Server-side clamping bounds preventing malformed presets from exhausting host
// memory or passing invalid runtime values.
const (
	ModelPresetMinContextTokens uint64  = 512
	ModelPresetMaxContextTokens uint64  = 262144
	ModelPresetMinTemperature   float64 = 0.0
	ModelPresetMaxTemperature   float64 = 2.0
	ModelPresetMinMaxTokens     uint64  = 64
	ModelPresetMaxMaxTokens     uint64  = 131072
	ModelPresetMinMemoryGuardGB int     = 2
	ModelPresetMaxMemoryGuardGB int     = 192
	ModelPresetMinHotCacheMB    int     = 128
	ModelPresetMaxHotCacheMB    int     = 32768
	ModelPresetMinSSDCacheGB    int     = 1
	ModelPresetMaxSSDCacheGB    int     = 256
)

var (
	// ErrReadOnlyEngine indicates a preset write or delete was attempted
	// against an external or unmanaged inference engine that LingerX must not
	// modify or restart.
	ErrReadOnlyEngine = errors.New("external read-only inference engine cannot be modified by LingerX")

	// ErrModelPresetsTooLarge indicates persisting the presets file would
	// exceed the maximum readable file size limit.
	ErrModelPresetsTooLarge = errors.New("model presets file would exceed maximum allowed size")

	// ErrModelPresetRollbackExpired indicates a rollback closure's tracking
	// metadata was evicted before invocation so safe restoration could not be
	// verified.
	ErrModelPresetRollbackExpired = errors.New("model preset rollback state expired and could not be verified")

	// ErrPiProfileSyncBusy indicates a strict Pi profile sync could not run
	// because a concurrent model-source switch holds the exclusive Pi settings
	// lock; strict callers must fail closed instead of treating the skip as
	// success.
	ErrPiProfileSyncBusy = errors.New("managed Pi profile sync deferred while model source switch is in progress")

	presetByteSizePattern = regexp.MustCompile(`(?i)^\s*(\d+(?:\.\d+)?)\s*(mb|m|gb|g)\s*$`)
)

// ModelPreset stores per-model pre-load runtime defaults and, for managed oMLX
// models, memory, KV cache, vision encoder, power, thinking budget, and
// speculative decoding overrides.
type ModelPreset struct {
	ContextLength        *uint64  `json:"context_length,omitempty"`
	Temperature          *float64 `json:"temperature,omitempty"`
	MaxTokens            *uint64  `json:"max_tokens,omitempty"`
	MemoryGuardGB        *int     `json:"memory_guard_gb,omitempty"`
	HotCacheMaxSize      string   `json:"hot_cache_max_size,omitempty"`
	PagedSSDCacheMaxSize string   `json:"paged_ssd_cache_max_size,omitempty"`
	KVCacheCompression   string   `json:"kv_cache_compression,omitempty"`
	SkipVisionEncoder    *bool    `json:"skip_vision_encoder,omitempty"`
	GPUPowerLimitW       *int     `json:"gpu_power_limit_w,omitempty"`
	ThinkingBudgetTokens *int     `json:"thinking_budget_tokens,omitempty"`
	SpeculativeDecoding  string   `json:"speculative_decoding,omitempty"`
	SpeculativeDrafter   string   `json:"speculative_drafter,omitempty"`
	LoRAAdapter          string   `json:"lora_adapter,omitempty"`
	MoEOffloadEnabled    *bool    `json:"moe_offload_enabled,omitempty"`
	IdleTTLSeconds       *int64   `json:"idle_ttl_seconds,omitempty"`
	AdditionalAliases    []string `json:"additional_aliases,omitempty"`
	UpdatedAt            string   `json:"updated_at,omitempty"`
}

// IsEmpty reports whether the preset sets no configurable fields.
func (p ModelPreset) IsEmpty() bool {
	return p.ContextLength == nil &&
		p.Temperature == nil &&
		p.MaxTokens == nil &&
		p.MemoryGuardGB == nil &&
		strings.TrimSpace(p.HotCacheMaxSize) == "" &&
		strings.TrimSpace(p.PagedSSDCacheMaxSize) == "" &&
		p.KVCacheCompression == "" &&
		p.SkipVisionEncoder == nil &&
		p.GPUPowerLimitW == nil &&
		p.ThinkingBudgetTokens == nil &&
		p.SpeculativeDecoding == "" &&
		p.SpeculativeDrafter == "" &&
		p.LoRAAdapter == "" &&
		p.MoEOffloadEnabled == nil &&
		p.IdleTTLSeconds == nil &&
		len(p.AdditionalAliases) == 0
}

// ModelPresetFile is the persisted on-disk JSON document at
// <stateDir>/local-models/model-presets-lingerx.json (mode 0600).
type ModelPresetFile struct {
	Version   int                    `json:"version"`
	UpdatedAt string                 `json:"updated_at,omitempty"`
	Presets   map[string]ModelPreset `json:"presets"`
}

// ModelPresetBounds describes the server-enforced clamping range for one model.
type ModelPresetBounds struct {
	ContextLengthMin        uint64  `json:"context_length_min"`
	ContextLengthMax        uint64  `json:"context_length_max"`
	TemperatureMin          float64 `json:"temperature_min"`
	TemperatureMax          float64 `json:"temperature_max"`
	MaxTokensMin            uint64  `json:"max_tokens_min"`
	MaxTokensMax            uint64  `json:"max_tokens_max"`
	MemoryGuardGBMin        int     `json:"memory_guard_gb_min,omitempty"`
	MemoryGuardGBMax        int     `json:"memory_guard_gb_max,omitempty"`
	HotCacheMaxMBMin        int     `json:"hot_cache_max_mb_min,omitempty"`
	HotCacheMaxMBMax        int     `json:"hot_cache_max_mb_max,omitempty"`
	PagedSSDCacheMaxGBMin   int     `json:"paged_ssd_cache_max_gb_min,omitempty"`
	PagedSSDCacheMaxGBMax   int     `json:"paged_ssd_cache_max_gb_max,omitempty"`
	GPUPowerLimitWMin       int     `json:"gpu_power_limit_w_min,omitempty"`
	GPUPowerLimitWMax       int     `json:"gpu_power_limit_w_max,omitempty"`
	ThinkingBudgetTokensMin int     `json:"thinking_budget_tokens_min,omitempty"`
	ThinkingBudgetTokensMax int     `json:"thinking_budget_tokens_max,omitempty"`
}

// ModelPresetCapabilities declares the truthful runtime capability matrix for a
// model's backing inference engine.
type ModelPresetCapabilities struct {
	Engine                                    string            `json:"engine"`
	Managed                                   bool              `json:"managed"`
	ReadOnly                                  bool              `json:"read_only"`
	IsVLM                                     bool              `json:"is_vlm"`
	SupportsCommonParams                      bool              `json:"supports_common_params"`
	SupportsContext                           bool              `json:"supports_context"`
	SupportsTemperature                       bool              `json:"supports_temperature"`
	SupportsMaxTokens                         bool              `json:"supports_max_tokens"`
	SupportsMemoryGuard                       bool              `json:"supports_memory_guard"`
	SupportsHotCache                          bool              `json:"supports_hot_cache"`
	SupportsSSDCache                          bool              `json:"supports_ssd_cache"`
	SupportsKVCacheCompression                bool              `json:"supports_kv_cache_compression"`
	SupportsSkipVisionEncoder                 bool              `json:"supports_skip_vision_encoder"`
	SupportsGPUPowerLimit                     bool              `json:"supports_gpu_power_limit"`
	SupportsThinkingBudget                    bool              `json:"supports_thinking_budget"`
	SupportsSpeculativeDecoding               bool              `json:"supports_speculative_decoding"`
	SupportsAdditionalAliases                 bool              `json:"supports_additional_aliases,omitempty"`
	HasActiveLoRA                             bool              `json:"has_active_lora,omitempty"`
	MoEOffloadEnabled                         bool              `json:"moe_offload_enabled,omitempty"`
	HasActiveSpeculative                      bool              `json:"has_active_speculative,omitempty"`
	LiveConflictsUnknown                      bool              `json:"live_conflicts_unknown,omitempty"`
	LiveConflictsUnknownReason                string            `json:"live_conflicts_unknown_reason,omitempty"`
	SupportsReloadApply                       bool              `json:"supports_reload_apply"`
	KVCacheCompressionRequiresReload          bool              `json:"kv_cache_compression_requires_reload,omitempty"`
	KVCacheCompressionInvalidatesLegacyPrefix bool              `json:"kv_cache_compression_invalidates_legacy_prefix_cache,omitempty"`
	KVCacheCompressionNote                    string            `json:"kv_cache_compression_note,omitempty"`
	Bounds                                    ModelPresetBounds `json:"bounds"`
	ReferenceConfig                           string            `json:"reference_config,omitempty"`
	ReferenceConfigHint                       string            `json:"reference_config_hint,omitempty"`
}

// ModelPresetView is returned by GET /v1/local-models/presets?model_id=...
type ModelPresetView struct {
	ModelID                          string                  `json:"model_id"`
	ModelState                       string                  `json:"model_state"`
	HasCustomPreset                  bool                    `json:"has_custom_preset"`
	Preset                           *ModelPreset            `json:"preset,omitempty"`
	Defaults                         ModelPreset             `json:"defaults"`
	Effective                        ModelPreset             `json:"effective"`
	Capabilities                     ModelPresetCapabilities `json:"capabilities"`
	ClampedFields                    []string                `json:"clamped_fields,omitempty"`
	DegradedCapabilities             []string                `json:"degraded_capabilities,omitempty"`
	UnsupportedFields                []string                `json:"unsupported_fields,omitempty"`
	KVCacheCompressionNotice         string                  `json:"kv_cache_compression_notice,omitempty"`
	KVCacheCompressionRequiresReload bool                    `json:"kv_cache_compression_requires_reload,omitempty"`
	LegacyPrefixCacheInvalidated     bool                    `json:"legacy_prefix_cache_invalidated,omitempty"`
}

// ModelPresetsListView is returned by GET /v1/local-models/presets when no
// model_id query parameter is specified.
type ModelPresetsListView struct {
	Version   int                    `json:"version"`
	UpdatedAt string                 `json:"updated_at,omitempty"`
	Presets   map[string]ModelPreset `json:"presets"`
}

// ModelPresetSaveResponse is returned by PUT /v1/local-models/presets.
type ModelPresetSaveResponse struct {
	ModelPresetView
	AppliedMode     string `json:"applied_mode"`
	RestartedOMLX   bool   `json:"restarted_omlx"`
	ReloadedModelID string `json:"reloaded_model_id,omitempty"`
}

// ModelPresetDeleteResponse is returned by DELETE /v1/local-models/presets.
type ModelPresetDeleteResponse struct {
	ModelID         string                  `json:"model_id,omitempty"`
	Deleted         bool                    `json:"deleted"`
	AppliedMode     string                  `json:"applied_mode"`
	RestartedOMLX   bool                    `json:"restarted_omlx"`
	ReloadedModelID string                  `json:"reloaded_model_id,omitempty"`
	Defaults        ModelPreset             `json:"defaults"`
	Capabilities    ModelPresetCapabilities `json:"capabilities"`
}

// ClampPresetMaxTokensToContext clamps maxTokens into the server ceiling and
// the model's actual effective context window (including automatic safe
// defaults when context_length is not explicitly overridden).
func ClampPresetMaxTokensToContext(maxTokens uint64, effectiveContext uint64) uint64 {
	clamped := min(maxTokens, ModelPresetMaxMaxTokens)
	if effectiveContext > 0 && clamped > effectiveContext {
		clamped = effectiveContext
	}
	return clamped
}

// NormalizePresetEngine maps engine names into canonical lowercase tokens.
func NormalizePresetEngine(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "omlx":
		return EngineOMLX
	case "omlx_attached", "omlx-attached", "external_omlx", "external-omlx":
		return "omlx_attached"
	case "llama.cpp", "llamacpp", "llama-cpp", "llama-server":
		return "llama.cpp"
	case "polystrata":
		return "polystrata"
	case "strata":
		return "strata"
	case "mlx":
		return EngineMLX
	case "ollama":
		return "ollama"
	case "lmstudio", "lm-studio", "lm_studio":
		return "lmstudio"
	case "vllm":
		return "vllm"
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

func isExternalReadOnlyEngine(engine string, managed bool) bool {
	norm := NormalizePresetEngine(engine)
	switch norm {
	case "ollama", "lmstudio", "vllm", "omlx_attached":
		return true
	case EngineOMLX:
		return !managed
	case "llama.cpp", "polystrata", "strata", EngineMLX, "":
		return !managed
	default:
		return true
	}
}

func isManagedToolEngine(engine string) bool {
	switch NormalizePresetEngine(engine) {
	case "llama.cpp", "polystrata", "strata", EngineMLX:
		return true
	default:
		return false
	}
}

func computeMaxMemoryGuardGB(totalMemoryBytes uint64) int {
	if totalMemoryBytes == 0 {
		return ModelPresetMaxMemoryGuardGB
	}
	totalGB := int(totalMemoryBytes >> 30)
	if totalGB <= 6 {
		return max(ModelPresetMinMemoryGuardGB, totalGB-2)
	}
	return max(4, min(ModelPresetMaxMemoryGuardGB, totalGB-4))
}

func computeMaxHotCacheMB(maxMemoryGuardGB int) int {
	if maxMemoryGuardGB <= 0 {
		return ModelPresetMaxHotCacheMB
	}
	limit := (maxMemoryGuardGB * 1024) / 2
	return max(512, min(ModelPresetMaxHotCacheMB, limit))
}

// ParsePresetSizeToMB parses a human size token such as "512MB" or "2GB" into
// megabytes (1 GB = 1024 MB).
func ParsePresetSizeToMB(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, nil
	}
	matches := presetByteSizePattern.FindStringSubmatch(trimmed)
	if len(matches) != 3 {
		return 0, fmt.Errorf("invalid cache size %q (expected e.g. 512MB or 2GB)", raw)
	}
	num, err := strconv.ParseFloat(matches[1], 64)
	if err != nil || math.IsNaN(num) || math.IsInf(num, 0) || num <= 0 {
		return 0, fmt.Errorf("invalid cache size %q", raw)
	}
	unit := strings.ToLower(matches[2])
	var mb float64
	if unit == "gb" || unit == "g" {
		mb = num * 1024
	} else {
		mb = num
	}
	if mb > float64(1<<28) {
		mb = float64(1 << 28)
	}
	return int(math.Round(mb)), nil
}

// FormatPresetHotCacheMB formats megabytes into a canonical oMLX size flag.
func FormatPresetHotCacheMB(mb int) string {
	if mb <= 0 {
		return ""
	}
	if mb%1024 == 0 {
		return fmt.Sprintf("%dGB", mb/1024)
	}
	return fmt.Sprintf("%dMB", mb)
}

// ParsePresetSizeToGB parses a human size token such as "16GB" or "2048MB"
// into whole gigabytes (rounding up to at least 1 GB for positive values).
func ParsePresetSizeToGB(raw string) (int, error) {
	mb, err := ParsePresetSizeToMB(raw)
	if err != nil {
		return 0, err
	}
	if mb == 0 {
		return 0, nil
	}
	gb := int(math.Round(float64(mb) / 1024.0))
	if gb < 1 {
		gb = 1
	}
	return gb, nil
}

// FormatPresetSSDCacheGB formats gigabytes into a canonical oMLX SSD cache flag.
func FormatPresetSSDCacheGB(gb int) string {
	if gb <= 0 {
		return ""
	}
	return fmt.Sprintf("%dGB", gb)
}

func safeSnippetModelRef(modelID string) string {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" || !ValidModelID(trimmed) {
		return "<model-id>"
	}
	return trimmed
}

func externalEngineReferenceConfig(engine, modelID string) (snippet, hint string) {
	safeModel := safeSnippetModelRef(modelID)
	switch NormalizePresetEngine(engine) {
	case "ollama":
		return fmt.Sprintf("# Modelfile for %s\nFROM %s\nPARAMETER num_ctx 32768\nPARAMETER temperature 0.7\nPARAMETER num_predict 4096", safeModel, safeModel),
			"Apply these parameters in Ollama via a Modelfile or per-request options."
	case "lmstudio":
		return fmt.Sprintf("lms load %s --context-length 32768", safeModel),
			"Configure context length, GPU offload, and KV cache directly inside LM Studio or via the lms CLI."
	case "vllm":
		return fmt.Sprintf("vllm serve %s --max-model-len 32768 --gpu-memory-utilization 0.85", safeModel),
			"Restart your external vLLM server with these flags to adjust context and KV cache memory."
	case "omlx_attached", EngineOMLX:
		return "omlx serve --memory-guard-gb 15 --hot-cache-max-size 1GB --paged-ssd-cache-max-size 32GB",
			"This oMLX instance is externally managed. Update its launch flags in your own oMLX configuration."
	default:
		return fmt.Sprintf("# External engine configuration for %s\ncontext_length=32768\ntemperature=0.7\nmax_tokens=4096", safeModel),
			"Configure runtime limits in your external inference server."
	}
}

// ResolveModelPresetCapabilities returns the truthful engine capability matrix
// and server-enforced parameter bounds for one model.
func ResolveModelPresetCapabilities(
	engine string,
	managed bool,
	totalMemoryBytes uint64,
	modelContext uint64,
	modelID string,
) ModelPresetCapabilities {
	norm := NormalizePresetEngine(engine)
	if norm == "" && managed {
		norm = "llama.cpp"
	}
	ctxMax := ModelPresetMaxContextTokens
	if modelContext > 0 && modelContext >= ModelPresetMinContextTokens && modelContext < ctxMax {
		ctxMax = modelContext
	}
	commonBounds := ModelPresetBounds{
		ContextLengthMin: ModelPresetMinContextTokens,
		ContextLengthMax: ctxMax,
		TemperatureMin:   ModelPresetMinTemperature,
		TemperatureMax:   ModelPresetMaxTemperature,
		MaxTokensMin:     ModelPresetMinMaxTokens,
		MaxTokensMax:     min(ModelPresetMaxMaxTokens, ctxMax),
	}
	if isExternalReadOnlyEngine(norm, managed) {
		ref, hint := externalEngineReferenceConfig(norm, modelID)
		displayEngine := norm
		if displayEngine == "omlx_attached" {
			displayEngine = EngineOMLX
		}
		return ModelPresetCapabilities{
			Engine:              displayEngine,
			Managed:             false,
			ReadOnly:            true,
			Bounds:              commonBounds,
			ReferenceConfig:     ref,
			ReferenceConfigHint: hint,
		}
	}
	caps := ModelPresetCapabilities{
		Engine:               norm,
		Managed:              true,
		ReadOnly:             false,
		SupportsCommonParams: true,
		SupportsContext:      true,
		SupportsTemperature:  true,
		SupportsMaxTokens:    true,
		SupportsReloadApply:  true,
		Bounds:               commonBounds,
	}
	if norm == EngineOMLX {
		maxMemGB := computeMaxMemoryGuardGB(totalMemoryBytes)
		maxHotMB := computeMaxHotCacheMB(maxMemGB)
		caps.SupportsMemoryGuard = true
		caps.SupportsHotCache = true
		caps.SupportsSSDCache = true
		caps.SupportsKVCacheCompression = true
		caps.SupportsGPUPowerLimit = true
		caps.SupportsThinkingBudget = true
		caps.SupportsSpeculativeDecoding = true
		caps.SupportsAdditionalAliases = true
		caps.KVCacheCompressionRequiresReload = true
		caps.KVCacheCompressionInvalidatesLegacyPrefix = true
		caps.KVCacheCompressionNote = omlxKVCacheCompressionReloadNoteText
		caps.Bounds.MemoryGuardGBMin = ModelPresetMinMemoryGuardGB
		caps.Bounds.MemoryGuardGBMax = maxMemGB
		caps.Bounds.HotCacheMaxMBMin = ModelPresetMinHotCacheMB
		caps.Bounds.HotCacheMaxMBMax = maxHotMB
		caps.Bounds.PagedSSDCacheMaxGBMin = ModelPresetMinSSDCacheGB
		caps.Bounds.PagedSSDCacheMaxGBMax = ModelPresetMaxSSDCacheGB
		caps.Bounds.GPUPowerLimitWMin = ModelPresetMinGPUPowerLimitW
		caps.Bounds.GPUPowerLimitWMax = ModelPresetMaxGPUPowerLimitW
		caps.Bounds.ThinkingBudgetTokensMin = ModelPresetMinThinkingBudgetTokens
		caps.Bounds.ThinkingBudgetTokensMax = ModelPresetMaxThinkingBudgetTokens
	}
	return caps
}

// ClampAndValidateModelPreset validates size syntax, strips capabilities that
// the engine does not support, and strictly clamps every numeric field into
// safe server bounds. It returns the normalized preset and the list of fields
// that were clamped.
func ClampAndValidateModelPreset(
	in ModelPreset,
	caps ModelPresetCapabilities,
) (ModelPreset, []string, error) {
	if caps.ReadOnly {
		return ModelPreset{}, nil, ErrReadOnlyEngine
	}
	var (
		out     ModelPreset
		clamped []string
	)
	bounds := caps.Bounds
	if bounds.ContextLengthMin == 0 {
		bounds.ContextLengthMin = ModelPresetMinContextTokens
	}
	if bounds.ContextLengthMax == 0 {
		bounds.ContextLengthMax = ModelPresetMaxContextTokens
	}
	if bounds.MaxTokensMin == 0 {
		bounds.MaxTokensMin = ModelPresetMinMaxTokens
	}
	if bounds.MaxTokensMax == 0 {
		bounds.MaxTokensMax = ModelPresetMaxMaxTokens
	}
	if bounds.TemperatureMax == 0 {
		bounds.TemperatureMax = ModelPresetMaxTemperature
	}

	if in.ContextLength != nil && caps.SupportsContext {
		v := *in.ContextLength
		if v < bounds.ContextLengthMin {
			v = bounds.ContextLengthMin
			clamped = append(clamped, "context_length")
		} else if v > bounds.ContextLengthMax {
			v = bounds.ContextLengthMax
			clamped = append(clamped, "context_length")
		}
		out.ContextLength = &v
	}

	if in.Temperature != nil && caps.SupportsTemperature {
		v := *in.Temperature
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return ModelPreset{}, nil, errors.New("temperature must be a finite number")
		}
		if v < bounds.TemperatureMin {
			v = bounds.TemperatureMin
			clamped = append(clamped, "temperature")
		} else if v > bounds.TemperatureMax {
			v = bounds.TemperatureMax
			clamped = append(clamped, "temperature")
		}
		v = math.Round(v*100) / 100
		out.Temperature = &v
	}

	if in.MaxTokens != nil && caps.SupportsMaxTokens {
		v := *in.MaxTokens
		maxBound := bounds.MaxTokensMax
		if out.ContextLength != nil && *out.ContextLength < maxBound {
			maxBound = *out.ContextLength
		}
		if maxBound < bounds.MaxTokensMin {
			maxBound = bounds.MaxTokensMin
		}
		if v < bounds.MaxTokensMin {
			v = bounds.MaxTokensMin
			clamped = append(clamped, "max_tokens")
		} else if v > maxBound {
			v = maxBound
			clamped = append(clamped, "max_tokens")
		}
		out.MaxTokens = &v
	}

	if in.MemoryGuardGB != nil && caps.SupportsMemoryGuard {
		minGB := bounds.MemoryGuardGBMin
		if minGB <= 0 {
			minGB = ModelPresetMinMemoryGuardGB
		}
		maxGB := bounds.MemoryGuardGBMax
		if maxGB < minGB {
			maxGB = ModelPresetMaxMemoryGuardGB
		}
		v := *in.MemoryGuardGB
		if v < minGB {
			v = minGB
			clamped = append(clamped, "memory_guard_gb")
		} else if v > maxGB {
			v = maxGB
			clamped = append(clamped, "memory_guard_gb")
		}
		out.MemoryGuardGB = &v
	}

	if rawHot := strings.TrimSpace(in.HotCacheMaxSize); rawHot != "" && caps.SupportsHotCache {
		mb, err := ParsePresetSizeToMB(rawHot)
		if err != nil {
			return ModelPreset{}, nil, err
		}
		minMB := bounds.HotCacheMaxMBMin
		if minMB <= 0 {
			minMB = ModelPresetMinHotCacheMB
		}
		maxMB := bounds.HotCacheMaxMBMax
		if maxMB < minMB {
			maxMB = ModelPresetMaxHotCacheMB
		}
		if out.MemoryGuardGB != nil {
			guardHotCap := max(512, (*out.MemoryGuardGB*1024)/2)
			if guardHotCap < maxMB {
				maxMB = guardHotCap
			}
		}
		if mb < minMB {
			mb = minMB
			clamped = append(clamped, "hot_cache_max_size")
		} else if mb > maxMB {
			mb = maxMB
			clamped = append(clamped, "hot_cache_max_size")
		}
		out.HotCacheMaxSize = FormatPresetHotCacheMB(mb)
	}

	if rawSSD := strings.TrimSpace(in.PagedSSDCacheMaxSize); rawSSD != "" && caps.SupportsSSDCache {
		gb, err := ParsePresetSizeToGB(rawSSD)
		if err != nil {
			return ModelPreset{}, nil, err
		}
		minGB := bounds.PagedSSDCacheMaxGBMin
		if minGB <= 0 {
			minGB = ModelPresetMinSSDCacheGB
		}
		maxGB := bounds.PagedSSDCacheMaxGBMax
		if maxGB < minGB {
			maxGB = ModelPresetMaxSSDCacheGB
		}
		if gb < minGB {
			gb = minGB
			clamped = append(clamped, "paged_ssd_cache_max_size")
		} else if gb > maxGB {
			gb = maxGB
			clamped = append(clamped, "paged_ssd_cache_max_size")
		}
		out.PagedSSDCacheMaxSize = FormatPresetSSDCacheGB(gb)
	}

	if in.KVCacheCompression != "" {
		normKV, kvErr := NormalizeKVCacheCompression(in.KVCacheCompression)
		if kvErr != nil {
			return ModelPreset{}, nil, kvErr
		}
		if caps.Engine != EngineOMLX || !caps.Managed || !caps.SupportsKVCacheCompression {
			return ModelPreset{}, nil, fmt.Errorf("%w: kv_cache_compression", ErrUnsupportedOMLXPresetField)
		}
		out.KVCacheCompression = normKV
	}

	if in.SkipVisionEncoder != nil {
		if caps.Engine != EngineOMLX || !caps.Managed || !caps.SupportsSkipVisionEncoder {
			if caps.Engine == EngineOMLX && caps.Managed && !caps.IsVLM {
				return ModelPreset{}, nil, ErrNonVLMSkipVisionEncoder
			}
			return ModelPreset{}, nil, fmt.Errorf("%w: skip_vision_encoder", ErrUnsupportedOMLXPresetField)
		}
		v := *in.SkipVisionEncoder
		out.SkipVisionEncoder = &v
	}

	if in.GPUPowerLimitW != nil {
		if caps.Engine != EngineOMLX || !caps.Managed || !caps.SupportsGPUPowerLimit {
			return ModelPreset{}, nil, fmt.Errorf("%w: gpu_power_limit_w", ErrUnsupportedOMLXPresetField)
		}
		minW := bounds.GPUPowerLimitWMin
		if minW <= 0 {
			minW = ModelPresetMinGPUPowerLimitW
		}
		maxW := bounds.GPUPowerLimitWMax
		if maxW < minW {
			maxW = ModelPresetMaxGPUPowerLimitW
		}
		v := *in.GPUPowerLimitW
		if v < minW || v > maxW {
			return ModelPreset{}, nil, fmt.Errorf("gpu_power_limit_w %d is out of allowed range %d..%d watts", v, minW, maxW)
		}
		out.GPUPowerLimitW = &v
	}

	if in.ThinkingBudgetTokens != nil {
		if caps.Engine != EngineOMLX || !caps.Managed || !caps.SupportsThinkingBudget {
			return ModelPreset{}, nil, fmt.Errorf("%w: thinking_budget_tokens", ErrUnsupportedOMLXPresetField)
		}
		minTok := bounds.ThinkingBudgetTokensMin
		if minTok <= 0 {
			minTok = ModelPresetMinThinkingBudgetTokens
		}
		maxTok := bounds.ThinkingBudgetTokensMax
		if maxTok < minTok {
			maxTok = ModelPresetMaxThinkingBudgetTokens
		}
		v := *in.ThinkingBudgetTokens
		if v < minTok || v > maxTok {
			return ModelPreset{}, nil, fmt.Errorf("thinking_budget_tokens %d is out of allowed range %d..%d tokens", v, minTok, maxTok)
		}
		out.ThinkingBudgetTokens = &v
	}

	if in.SpeculativeDecoding != "" {
		normSpec, specErr := NormalizeSpeculativeDecoding(in.SpeculativeDecoding)
		if specErr != nil {
			return ModelPreset{}, nil, specErr
		}
		if caps.Engine != EngineOMLX || !caps.Managed || !caps.SupportsSpeculativeDecoding {
			return ModelPreset{}, nil, fmt.Errorf("%w: speculative_decoding", ErrUnsupportedOMLXPresetField)
		}
		out.SpeculativeDecoding = normSpec
	}

	if in.SpeculativeDrafter != "" {
		validDrafter, drafterErr := ValidateSpeculativeDrafter(in.SpeculativeDrafter)
		if drafterErr != nil {
			return ModelPreset{}, nil, drafterErr
		}
		if caps.Engine != EngineOMLX || !caps.Managed || !caps.SupportsSpeculativeDecoding {
			return ModelPreset{}, nil, fmt.Errorf("%w: speculative_drafter", ErrUnsupportedOMLXPresetField)
		}
		if out.SpeculativeDecoding != ModelPresetSpeculativeDecodingDFlash && out.SpeculativeDecoding != ModelPresetSpeculativeDecodingMTP {
			return ModelPreset{}, nil, errors.New("speculative_drafter requires speculative_decoding to be \"dflash\" or \"mtp\"")
		}
		out.SpeculativeDrafter = validDrafter
	}

	if in.LoRAAdapter != "" {
		validLoRA, loraErr := ValidateOMLXLoRAAdapter(in.LoRAAdapter)
		if loraErr != nil {
			return ModelPreset{}, nil, loraErr
		}
		if caps.Engine != EngineOMLX || !caps.Managed {
			return ModelPreset{}, nil, fmt.Errorf("%w: lora_adapter", ErrUnsupportedOMLXPresetField)
		}
		out.LoRAAdapter = validLoRA
	}

	if in.MoEOffloadEnabled != nil {
		if caps.Engine != EngineOMLX || !caps.Managed {
			return ModelPreset{}, nil, fmt.Errorf("%w: moe_offload_enabled", ErrUnsupportedOMLXPresetField)
		}
		v := *in.MoEOffloadEnabled
		out.MoEOffloadEnabled = &v
	}
	if in.IdleTTLSeconds != nil {
		v := *in.IdleTTLSeconds
		if v < 1 {
			v = 1
			clamped = append(clamped, "idle_ttl_seconds")
		} else if v > 24*60*60 {
			v = 24 * 60 * 60
			clamped = append(clamped, "idle_ttl_seconds")
		}
		out.IdleTTLSeconds = &v
	}

	if len(in.AdditionalAliases) > 0 {
		if caps.Engine != EngineOMLX || !caps.Managed {
			return ModelPreset{}, nil, fmt.Errorf("%w: additional_aliases", ErrUnsupportedOMLXPresetField)
		}
		validAliases, aliasErr := ValidateOMLXAdditionalAliases(in.AdditionalAliases, "")
		if aliasErr != nil {
			return ModelPreset{}, nil, aliasErr
		}
		out.AdditionalAliases = validAliases
	}

	// Mandatory server-side bidirectional mutual-exclusion guard:
	// 1. Enabling DFlash or MTP speculative decoding MUST fail closed when
	//    active LoRA or MoE SSD offload is enabled on the preset or live model.
	// 2. Enabling LoRA or MoE SSD offload MUST fail closed when DFlash or MTP
	//    speculative decoding is active on the preset or live model (unless the
	//    preset explicitly turns speculative decoding off).
	// 3. When live model conflict state is unknown/unreadable, enabling any
	//    mutually exclusive feature fails closed rather than bypassing checks.
	specEnabled := out.SpeculativeDecoding == ModelPresetSpeculativeDecodingDFlash || out.SpeculativeDecoding == ModelPresetSpeculativeDecodingMTP
	specExplicitlyOff := out.SpeculativeDecoding == ModelPresetSpeculativeDecodingOff
	enablesLoRA := out.LoRAAdapter != ""
	enablesMoE := out.MoEOffloadEnabled != nil && *out.MoEOffloadEnabled

	if specEnabled {
		if caps.HasActiveLoRA || enablesLoRA {
			return ModelPreset{}, nil, ErrSpeculativeLoRAConflict
		}
		if caps.MoEOffloadEnabled || enablesMoE {
			return ModelPreset{}, nil, ErrSpeculativeMoEOffloadConflict
		}
	}
	if enablesLoRA && (specEnabled || (caps.HasActiveSpeculative && !specExplicitlyOff)) {
		return ModelPreset{}, nil, ErrSpeculativeLoRAConflict
	}
	if enablesMoE && (specEnabled || (caps.HasActiveSpeculative && !specExplicitlyOff)) {
		return ModelPreset{}, nil, ErrSpeculativeMoEOffloadConflict
	}
	if caps.LiveConflictsUnknown && (specEnabled || enablesLoRA || enablesMoE) {
		return ModelPreset{}, nil, ErrSpeculativeConflictStateUnknown
	}

	out.UpdatedAt = in.UpdatedAt
	return out, clamped, nil
}

func cloneModelPreset(in ModelPreset) ModelPreset {
	out := ModelPreset{
		HotCacheMaxSize:      in.HotCacheMaxSize,
		PagedSSDCacheMaxSize: in.PagedSSDCacheMaxSize,
		KVCacheCompression:   in.KVCacheCompression,
		SpeculativeDecoding:  in.SpeculativeDecoding,
		SpeculativeDrafter:   in.SpeculativeDrafter,
		LoRAAdapter:          in.LoRAAdapter,
		IdleTTLSeconds:       cloneInt64Ptr(in.IdleTTLSeconds),
		AdditionalAliases:    cloneStringSlice(in.AdditionalAliases),
		UpdatedAt:            in.UpdatedAt,
	}
	if in.ContextLength != nil {
		v := *in.ContextLength
		out.ContextLength = &v
	}
	if in.Temperature != nil {
		v := *in.Temperature
		out.Temperature = &v
	}
	if in.MaxTokens != nil {
		v := *in.MaxTokens
		out.MaxTokens = &v
	}
	if in.MemoryGuardGB != nil {
		v := *in.MemoryGuardGB
		out.MemoryGuardGB = &v
	}
	if in.SkipVisionEncoder != nil {
		v := *in.SkipVisionEncoder
		out.SkipVisionEncoder = &v
	}
	if in.GPUPowerLimitW != nil {
		v := *in.GPUPowerLimitW
		out.GPUPowerLimitW = &v
	}
	if in.ThinkingBudgetTokens != nil {
		v := *in.ThinkingBudgetTokens
		out.ThinkingBudgetTokens = &v
	}
	if in.MoEOffloadEnabled != nil {
		v := *in.MoEOffloadEnabled
		out.MoEOffloadEnabled = &v
	}
	return out
}

func cloneInt64Ptr(in *int64) *int64 {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func cloneModelPresetPtr(in *ModelPreset) *ModelPreset {
	if in == nil {
		return nil
	}
	copied := cloneModelPreset(*in)
	return &copied
}
