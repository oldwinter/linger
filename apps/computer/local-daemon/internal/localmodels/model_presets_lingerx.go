package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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

	presetByteSizePattern = regexp.MustCompile(`(?i)^\s*(\d+(?:\.\d+)?)\s*(mb|m|gb|g)\s*$`)

	// modelPresetStoreRegistry shares one mutex-protected ModelPresetStore per
	// canonical presets file path across HTTP handlers, Library, and Pi sync so
	// concurrent writes and per-key rollbacks never race or clobber each other.
	modelPresetStoreRegistryMu sync.Mutex
	modelPresetStoreRegistry   = make(map[string]*ModelPresetStore)
)

// ModelPreset stores per-model pre-load runtime defaults and, for managed oMLX
// models, memory and KV cache ceiling overrides.
type ModelPreset struct {
	ContextLength        *uint64  `json:"context_length,omitempty"`
	Temperature          *float64 `json:"temperature,omitempty"`
	MaxTokens            *uint64  `json:"max_tokens,omitempty"`
	MemoryGuardGB        *int     `json:"memory_guard_gb,omitempty"`
	HotCacheMaxSize      string   `json:"hot_cache_max_size,omitempty"`
	PagedSSDCacheMaxSize string   `json:"paged_ssd_cache_max_size,omitempty"`
	UpdatedAt            string   `json:"updated_at,omitempty"`
}

// IsEmpty reports whether the preset sets no configurable fields.
func (p ModelPreset) IsEmpty() bool {
	return p.ContextLength == nil &&
		p.Temperature == nil &&
		p.MaxTokens == nil &&
		p.MemoryGuardGB == nil &&
		strings.TrimSpace(p.HotCacheMaxSize) == "" &&
		strings.TrimSpace(p.PagedSSDCacheMaxSize) == ""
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
	ContextLengthMin      uint64  `json:"context_length_min"`
	ContextLengthMax      uint64  `json:"context_length_max"`
	TemperatureMin        float64 `json:"temperature_min"`
	TemperatureMax        float64 `json:"temperature_max"`
	MaxTokensMin          uint64  `json:"max_tokens_min"`
	MaxTokensMax          uint64  `json:"max_tokens_max"`
	MemoryGuardGBMin      int     `json:"memory_guard_gb_min,omitempty"`
	MemoryGuardGBMax      int     `json:"memory_guard_gb_max,omitempty"`
	HotCacheMaxMBMin      int     `json:"hot_cache_max_mb_min,omitempty"`
	HotCacheMaxMBMax      int     `json:"hot_cache_max_mb_max,omitempty"`
	PagedSSDCacheMaxGBMin int     `json:"paged_ssd_cache_max_gb_min,omitempty"`
	PagedSSDCacheMaxGBMax int     `json:"paged_ssd_cache_max_gb_max,omitempty"`
}

// ModelPresetCapabilities declares the truthful runtime capability matrix for a
// model's backing inference engine.
type ModelPresetCapabilities struct {
	Engine               string            `json:"engine"`
	Managed              bool              `json:"managed"`
	ReadOnly             bool              `json:"read_only"`
	SupportsCommonParams bool              `json:"supports_common_params"`
	SupportsContext      bool              `json:"supports_context"`
	SupportsTemperature  bool              `json:"supports_temperature"`
	SupportsMaxTokens    bool              `json:"supports_max_tokens"`
	SupportsMemoryGuard  bool              `json:"supports_memory_guard"`
	SupportsHotCache     bool              `json:"supports_hot_cache"`
	SupportsSSDCache     bool              `json:"supports_ssd_cache"`
	SupportsReloadApply  bool              `json:"supports_reload_apply"`
	Bounds               ModelPresetBounds `json:"bounds"`
	ReferenceConfig      string            `json:"reference_config,omitempty"`
	ReferenceConfigHint  string            `json:"reference_config_hint,omitempty"`
}

// ModelPresetView is returned by GET /v1/local-models/presets?model_id=...
type ModelPresetView struct {
	ModelID         string                  `json:"model_id"`
	ModelState      string                  `json:"model_state"`
	HasCustomPreset bool                    `json:"has_custom_preset"`
	Preset          *ModelPreset            `json:"preset,omitempty"`
	Defaults        ModelPreset             `json:"defaults"`
	Effective       ModelPreset             `json:"effective"`
	Capabilities    ModelPresetCapabilities `json:"capabilities"`
	ClampedFields   []string                `json:"clamped_fields,omitempty"`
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

// ModelPresetsFilePath returns the canonical path for persisted model presets
// under stateDir.
func ModelPresetsFilePath(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), "local-models", modelPresetsFileName)
}

func resolveExistingAncestorSymlinks(dir string) string {
	cur := filepath.Clean(dir)
	var tail []string
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved)
		}
		if !errors.Is(err, os.ErrNotExist) {
			return filepath.Clean(dir)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(dir)
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func resolveExistingAncestorIdentity(dir string) (ancestorInfo os.FileInfo, ancestorPath string, relTail string, dirExists bool) {
	canonicalDir := resolveExistingAncestorSymlinks(dir)
	cur := canonicalDir
	var tail []string
	for {
		info, err := os.Stat(cur)
		if err == nil {
			if len(tail) == 0 {
				return info, cur, "", true
			}
			slices.Reverse(tail)
			return info, cur, filepath.Join(tail...), false
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, "", "", false
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return nil, "", "", false
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

// canonicalModelPresetsPath normalizes the parent directory through existing
// symlinks while keeping the leaf filename unresolved so symlinked stateDir
// aliases share one in-process lock/version store and a symlinked presets file
// itself is still rejected by os.Lstat.
func canonicalModelPresetsPath(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return ""
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		abs = filepath.Clean(trimmed)
	}
	dir := filepath.Dir(abs)
	base := filepath.Base(abs)
	return filepath.Join(resolveExistingAncestorSymlinks(dir), base)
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
		caps.Bounds.MemoryGuardGBMin = ModelPresetMinMemoryGuardGB
		caps.Bounds.MemoryGuardGBMax = maxMemGB
		caps.Bounds.HotCacheMaxMBMin = ModelPresetMinHotCacheMB
		caps.Bounds.HotCacheMaxMBMax = maxHotMB
		caps.Bounds.PagedSSDCacheMaxGBMin = ModelPresetMinSSDCacheGB
		caps.Bounds.PagedSSDCacheMaxGBMax = ModelPresetMaxSSDCacheGB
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

	out.UpdatedAt = in.UpdatedAt
	return out, clamped, nil
}

type modelPresetTxCoordinator struct {
	mu            sync.Mutex
	globalHeld    bool
	globalWaiters int
	modelHeld     map[string]bool
	changed       chan struct{}
}

func (c *modelPresetTxCoordinator) broadcastLocked() {
	if c.changed != nil {
		close(c.changed)
		c.changed = nil
	}
}

func (c *modelPresetTxCoordinator) waitChanLocked() <-chan struct{} {
	if c.changed == nil {
		c.changed = make(chan struct{})
	}
	return c.changed
}

func (c *modelPresetTxCoordinator) acquireModel(ctx context.Context, modelID string) (func(), error) {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return func() {}, nil
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		c.mu.Lock()
		if !c.globalHeld && c.globalWaiters == 0 && !c.modelHeld[id] {
			if c.modelHeld == nil {
				c.modelHeld = make(map[string]bool)
			}
			c.modelHeld[id] = true
			c.mu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					c.mu.Lock()
					delete(c.modelHeld, id)
					c.broadcastLocked()
					c.mu.Unlock()
				})
			}, nil
		}
		ch := c.waitChanLocked()
		c.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (c *modelPresetTxCoordinator) acquireGlobal(ctx context.Context) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.globalWaiters++
	c.mu.Unlock()
	for {
		c.mu.Lock()
		if err := ctx.Err(); err != nil {
			c.globalWaiters--
			c.broadcastLocked()
			c.mu.Unlock()
			return nil, err
		}
		if !c.globalHeld && len(c.modelHeld) == 0 {
			c.globalWaiters--
			c.globalHeld = true
			c.mu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					c.mu.Lock()
					c.globalHeld = false
					c.broadcastLocked()
					c.mu.Unlock()
				})
			}, nil
		}
		ch := c.waitChanLocked()
		c.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			c.mu.Lock()
			c.globalWaiters--
			c.broadcastLocked()
			c.mu.Unlock()
			return nil, ctx.Err()
		}
	}
}

// ModelPresetStore provides process-shared, mutex-serialized, 0600 atomic
// persistence of per-model runtime presets under
// <stateDir>/local-models/model-presets-lingerx.json.
type ModelPresetStore struct {
	stateDir         string
	path             string
	peer             *ModelPresetStore
	dirExisted       bool
	ancestorPath     string
	relTail          string
	mu               sync.Mutex
	now              func() time.Time
	keySeq           map[string]uint64
	seqCounter       uint64
	prunedSeqCutoff  uint64
	globalDeleteSeq  uint64
	maxKeySeqEntries int
	tx               modelPresetTxCoordinator
}

func followStorePeerLocked(s *ModelPresetStore) *ModelPresetStore {
	for s != nil && s.peer != nil {
		s = s.peer
	}
	return s
}

// liveStoreDirIdentityLocked re-stats cand's directory or nearest ancestor LIVE
// from the filesystem so deleted directories whose inode numbers were later
// recycled by the OS (for example across sequential TempDir cleanups on Linux
// ext4/tmpfs) never falsely match a newly created unrelated state directory.
func liveStoreDirIdentityLocked(cand *ModelPresetStore) (liveInfo os.FileInfo, liveRelTail string, liveDirExists bool, dead bool) {
	if cand == nil || cand.path == "" {
		return nil, "", false, true
	}
	dir := filepath.Dir(cand.path)
	if info, err := os.Stat(dir); err == nil {
		cand.dirExisted = true
		cand.ancestorPath = dir
		cand.relTail = ""
		return info, "", true, false
	}
	if cand.dirExisted {
		// Directory existed previously and has since been deleted.
		return nil, "", false, true
	}
	if cand.ancestorPath != "" {
		if info, err := os.Stat(cand.ancestorPath); err == nil {
			return info, cand.relTail, false, false
		}
		// Nearest existing ancestor was deleted.
		return nil, "", false, true
	}
	return nil, "", false, true
}

func evictStoreFromRegistryLocked(dead *ModelPresetStore) {
	for k, v := range modelPresetStoreRegistry {
		if v == dead || followStorePeerLocked(v) == dead {
			delete(modelPresetStoreRegistry, k)
		}
	}
}

// NewModelPresetStore returns the shared singleton store rooted at stateDir so
// every caller in the process (including symlinked and case-insensitive volume
// aliases pointing to the same physical directory) coordinates through one
// write lock, immediate-transaction lock, and per-key version table.
func NewModelPresetStore(stateDir string, now func() time.Time) *ModelPresetStore {
	cleanDir := strings.TrimSpace(stateDir)
	rawPath := ModelPresetsFilePath(cleanDir)
	if rawPath == "" {
		if now == nil {
			now = time.Now
		}
		return &ModelPresetStore{
			stateDir:         cleanDir,
			now:              now,
			keySeq:           make(map[string]uint64),
			maxKeySeqEntries: defaultMaxModelPresetKeySeqCount,
		}
	}
	canonicalPath := canonicalModelPresetsPath(rawPath)
	dir := filepath.Dir(canonicalPath)
	ancInfo, ancPath, relTail, dirExists := resolveExistingAncestorIdentity(dir)

	modelPresetStoreRegistryMu.Lock()
	defer modelPresetStoreRegistryMu.Unlock()
	if existing, ok := modelPresetStoreRegistry[canonicalPath]; ok {
		existing = followStorePeerLocked(existing)
		if _, _, _, dead := liveStoreDirIdentityLocked(existing); !dead {
			modelPresetStoreRegistry[canonicalPath] = existing
			if now != nil {
				existing.mu.Lock()
				existing.now = now
				existing.mu.Unlock()
			}
			return existing
		}
		evictStoreFromRegistryLocked(existing)
	}

	if ancInfo != nil {
		seen := make(map[*ModelPresetStore]struct{}, len(modelPresetStoreRegistry))
		var deadStores []*ModelPresetStore
		var matchedStore *ModelPresetStore
		for _, entry := range modelPresetStoreRegistry {
			cand := followStorePeerLocked(entry)
			if cand == nil {
				continue
			}
			if _, dup := seen[cand]; dup {
				continue
			}
			seen[cand] = struct{}{}
			candInfo, candRelTail, candDirExists, dead := liveStoreDirIdentityLocked(cand)
			if dead {
				deadStores = append(deadStores, cand)
				continue
			}
			matched := false
			switch {
			case dirExists && candDirExists && candInfo != nil:
				matched = os.SameFile(ancInfo, candInfo)
			case !dirExists && !candDirExists && candInfo != nil:
				matched = os.SameFile(ancInfo, candInfo) && relTail == candRelTail
			}
			if matched {
				matchedStore = cand
				break
			}
		}
		for _, dead := range deadStores {
			evictStoreFromRegistryLocked(dead)
		}
		if matchedStore != nil {
			modelPresetStoreRegistry[canonicalPath] = matchedStore
			if now != nil {
				matchedStore.mu.Lock()
				matchedStore.now = now
				matchedStore.mu.Unlock()
			}
			return matchedStore
		}
	}

	if now == nil {
		now = time.Now
	}
	store := &ModelPresetStore{
		stateDir:         filepath.Dir(dir),
		path:             canonicalPath,
		dirExisted:       dirExists,
		ancestorPath:     ancPath,
		relTail:          relTail,
		now:              now,
		keySeq:           make(map[string]uint64),
		maxKeySeqEntries: defaultMaxModelPresetKeySeqCount,
	}
	modelPresetStoreRegistry[canonicalPath] = store
	return store
}

func (s *ModelPresetStore) reconcileDirIdentity(createDir bool) *ModelPresetStore {
	if s == nil {
		return nil
	}
	if s.path == "" {
		return s
	}
	if createDir {
		_ = privatefs.EnsureDir(filepath.Dir(s.path))
	}
	modelPresetStoreRegistryMu.Lock()
	defer modelPresetStoreRegistryMu.Unlock()
	cur := followStorePeerLocked(s)
	if cur.dirExisted {
		return cur
	}
	info, err := os.Stat(filepath.Dir(cur.path))
	if err != nil {
		return cur
	}
	seen := make(map[*ModelPresetStore]struct{}, len(modelPresetStoreRegistry))
	var deadStores []*ModelPresetStore
	var mergedWith *ModelPresetStore
	for _, entry := range modelPresetStoreRegistry {
		other := followStorePeerLocked(entry)
		if other == nil || other == cur {
			continue
		}
		if _, dup := seen[other]; dup {
			continue
		}
		seen[other] = struct{}{}
		otherInfo, _, otherDirExists, dead := liveStoreDirIdentityLocked(other)
		if dead {
			deadStores = append(deadStores, other)
			continue
		}
		if otherDirExists && otherInfo != nil && os.SameFile(info, otherInfo) {
			mergedWith = other
			break
		}
	}
	for _, dead := range deadStores {
		evictStoreFromRegistryLocked(dead)
	}
	if mergedWith != nil {
		cur.peer = mergedWith
		modelPresetStoreRegistry[cur.path] = mergedWith
		return mergedWith
	}
	cur.dirExisted = true
	cur.ancestorPath = filepath.Dir(cur.path)
	cur.relTail = ""
	return cur
}

// AcquireModelImmediateTx serializes immediate preset mutations (apply_now=true)
// for modelID across all handlers sharing this physical state directory while
// leaving deferred (apply_now=false) mutations unblocked.
func (s *ModelPresetStore) AcquireModelImmediateTx(ctx context.Context, modelID string) (func(), error) {
	if s == nil {
		return func() {}, nil
	}
	target := s.reconcileDirIdentity(true)
	return target.tx.acquireModel(ctx, modelID)
}

// AcquireGlobalImmediateTx serializes global immediate preset resets
// (DELETE ?apply_now=true or ResetLocalModelDefaults) against all single-model
// immediate preset mutations for this physical state directory.
func (s *ModelPresetStore) AcquireGlobalImmediateTx(ctx context.Context) (func(), error) {
	if s == nil {
		return func() {}, nil
	}
	target := s.reconcileDirIdentity(true)
	return target.tx.acquireGlobal(ctx)
}

// Path returns the JSON file path managed by this store.
func (s *ModelPresetStore) Path() string {
	if s == nil {
		return ""
	}
	if s.path != "" {
		return s.path
	}
	return ModelPresetsFilePath(s.stateDir)
}

func (s *ModelPresetStore) nowUTC() time.Time {
	if s != nil && s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

func (s *ModelPresetStore) bumpKeySeqLocked(key string) uint64 {
	if s.keySeq == nil {
		s.keySeq = make(map[string]uint64)
	}
	s.seqCounter++
	seq := s.seqCounter
	s.keySeq[key] = seq
	s.pruneKeySeqLocked()
	return seq
}

func (s *ModelPresetStore) pruneKeySeqLocked() {
	limit := s.maxKeySeqEntries
	if limit <= 0 {
		limit = defaultMaxModelPresetKeySeqCount
	}
	if len(s.keySeq) <= limit {
		return
	}
	keep := max(1, limit/2)
	seqs := make([]uint64, 0, len(s.keySeq))
	for _, seq := range s.keySeq {
		seqs = append(seqs, seq)
	}
	slices.Sort(seqs)
	cutoff := seqs[len(seqs)-keep-1]
	if cutoff > s.prunedSeqCutoff {
		s.prunedSeqCutoff = cutoff
	}
	for k, seq := range s.keySeq {
		if seq <= cutoff {
			delete(s.keySeq, k)
		}
	}
}

func (s *ModelPresetStore) readLocked() (ModelPresetFile, error) {
	doc := ModelPresetFile{
		Version: ModelPresetsSchemaVersion,
		Presets: map[string]ModelPreset{},
	}
	path := s.Path()
	if path == "" {
		return doc, nil
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return doc, nil
		}
		return doc, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return doc, fmt.Errorf("refusing symlink model presets file %s", path)
	}
	if !info.Mode().IsRegular() {
		return doc, fmt.Errorf("model presets path %s is not a regular file", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return doc, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxModelPresetsFileBytes+1))
	if err != nil {
		return doc, err
	}
	if len(raw) > maxModelPresetsFileBytes {
		return doc, errors.New("model presets file exceeds maximum allowed size")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return doc, fmt.Errorf("model presets file %s is empty or truncated", path)
	}
	var parsed ModelPresetFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return doc, err
	}
	if parsed.Presets == nil {
		parsed.Presets = map[string]ModelPreset{}
	}
	if parsed.Version <= 0 {
		parsed.Version = ModelPresetsSchemaVersion
	}
	return parsed, nil
}

func (s *ModelPresetStore) writeLocked(doc ModelPresetFile) error {
	path := s.Path()
	if path == "" {
		return errors.New("model presets store state directory is empty")
	}
	dir := filepath.Dir(path)
	if err := privatefs.EnsureDir(dir); err != nil {
		return err
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to overwrite symlink %s", path)
		}
	}
	doc.Version = ModelPresetsSchemaVersion
	if doc.Presets == nil {
		doc.Presets = map[string]ModelPreset{}
	}
	doc.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxModelPresetsFileBytes {
		return ErrModelPresetsTooLarge
	}

	tmp, err := os.CreateTemp(dir, ".model-presets-lingerx-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	var renameErr error
	for attempt := 0; attempt < modelPresetRenameRetries; attempt++ {
		renameErr = os.Rename(tmpPath, path)
		if renameErr == nil {
			break
		}
		if runtime.GOOS != "windows" {
			break
		}
		time.Sleep(modelPresetRenameRetryDelay)
	}
	if renameErr != nil {
		return renameErr
	}
	cleanup = false
	if runtime.GOOS != "windows" {
		_ = os.Chmod(path, 0o600)
	}
	return nil
}

// List returns a copy of all saved presets.
func (s *ModelPresetStore) List() (ModelPresetFile, error) {
	if s == nil {
		return ModelPresetFile{Version: ModelPresetsSchemaVersion, Presets: map[string]ModelPreset{}}, nil
	}
	s = s.reconcileDirIdentity(false)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return ModelPresetFile{Version: ModelPresetsSchemaVersion, Presets: map[string]ModelPreset{}}, err
	}
	cloned := make(map[string]ModelPreset, len(doc.Presets))
	for k, v := range doc.Presets {
		cloned[k] = cloneModelPreset(v)
	}
	doc.Presets = cloned
	return doc, nil
}

// Get returns the saved preset for modelID when present.
func (s *ModelPresetStore) Get(modelID string) (ModelPreset, bool, error) {
	id := strings.TrimSpace(modelID)
	if s == nil || id == "" {
		return ModelPreset{}, false, nil
	}
	s = s.reconcileDirIdentity(false)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return ModelPreset{}, false, err
	}
	preset, ok := doc.Presets[id]
	if !ok {
		return ModelPreset{}, false, nil
	}
	return cloneModelPreset(preset), true, nil
}

// Set validates/clamps preset against caps and atomically persists it for
// modelID. If the normalized preset is empty, any existing entry is removed.
func (s *ModelPresetStore) Set(
	modelID string,
	preset ModelPreset,
	caps ModelPresetCapabilities,
) (ModelPreset, []string, error) {
	saved, clamped, _, err := s.SetWithRollback(modelID, preset, caps)
	return saved, clamped, err
}

// SetWithRollback validates/clamps preset, persists only modelID under the
// shared store lock, and returns a per-key rollback closure that restores only
// modelID without overwriting concurrent mutations to any other model.
func (s *ModelPresetStore) SetWithRollback(
	modelID string,
	preset ModelPreset,
	caps ModelPresetCapabilities,
) (ModelPreset, []string, func() error, error) {
	noop := func() error { return nil }
	id := strings.TrimSpace(modelID)
	if !ValidModelID(id) {
		return ModelPreset{}, nil, noop, errors.New("invalid local model identifier")
	}
	normalized, clamped, err := ClampAndValidateModelPreset(preset, caps)
	if err != nil {
		return ModelPreset{}, nil, noop, err
	}
	if s == nil {
		return normalized, clamped, noop, errors.New("model preset store is nil")
	}
	s = s.reconcileDirIdentity(true)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return ModelPreset{}, nil, noop, err
	}
	prevVal, hadPrev := doc.Presets[id]
	if hadPrev {
		prevVal = cloneModelPreset(prevVal)
	}
	if normalized.IsEmpty() {
		delete(doc.Presets, id)
	} else {
		normalized.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
		doc.Presets[id] = normalized
	}
	if err := s.writeLocked(doc); err != nil {
		return ModelPreset{}, nil, noop, err
	}
	gSeq := s.globalDeleteSeq
	seq := s.bumpKeySeqLocked(id)
	rolledBack := false
	rollback := func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		if rolledBack {
			return nil
		}
		rolledBack = true
		// Never clobber a newer concurrent write or global delete.
		if s.globalDeleteSeq != gSeq {
			return nil
		}
		curSeq, ok := s.keySeq[id]
		if !ok || curSeq != seq {
			return nil
		}
		cur, readErr := s.readLocked()
		if readErr != nil {
			return readErr
		}
		if hadPrev {
			cur.Presets[id] = cloneModelPreset(prevVal)
		} else {
			delete(cur.Presets, id)
		}
		if writeErr := s.writeLocked(cur); writeErr != nil {
			return writeErr
		}
		s.bumpKeySeqLocked(id)
		return nil
	}
	return cloneModelPreset(normalized), clamped, rollback, nil
}

// Delete removes one model preset (or all presets when modelID is empty) and
// reports whether anything was removed.
func (s *ModelPresetStore) Delete(modelID string) (bool, error) {
	deleted, _, err := s.DeleteWithRollback(modelID)
	return deleted, err
}

// DeleteWithRollback removes one model preset (or all presets when modelID is
// empty) and returns a per-key rollback closure that restores only keys that
// have not been concurrently overwritten or deleted again by another call.
func (s *ModelPresetStore) DeleteWithRollback(modelID string) (bool, func() error, error) {
	clearedIDs, rollback, err := s.DeleteWithRollbackAndIDs(modelID)
	return len(clearedIDs) > 0, rollback, err
}

// DeleteWithRollbackAndIDs behaves like DeleteWithRollback and also returns the
// sorted list of model IDs removed from disk. Even when the target key is
// already absent on disk, DeleteWithRollbackAndIDs advances version tracking so
// an overlapping earlier DELETE/PUT whose reload fails cannot resurrect it.
// Global clears use a single monotonic clear sequence (without bloating keySeq)
// so large batches (1,025+ entries) roll back 100% intact while still
// protecting any newer concurrent writes or deletes.
func (s *ModelPresetStore) DeleteWithRollbackAndIDs(modelID string) ([]string, func() error, error) {
	noop := func() error { return nil }
	if s == nil {
		return nil, noop, nil
	}
	id := strings.TrimSpace(modelID)
	s = s.reconcileDirIdentity(false)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return nil, noop, err
	}
	if id == "" {
		if len(doc.Presets) == 0 {
			// Always advance globalDeleteSeq so an overlapping earlier reload
			// rollback cannot resurrect presets after a concurrent global delete.
			s.globalDeleteSeq++
			return nil, noop, nil
		}
		captured := make(map[string]ModelPreset, len(doc.Presets))
		clearedIDs := make([]string, 0, len(doc.Presets))
		for k, v := range doc.Presets {
			captured[k] = cloneModelPreset(v)
			clearedIDs = append(clearedIDs, k)
		}
		doc.Presets = map[string]ModelPreset{}
		if err := s.writeLocked(doc); err != nil {
			return nil, noop, err
		}
		s.globalDeleteSeq++
		gSeq := s.globalDeleteSeq
		s.seqCounter++
		clearSeq := s.seqCounter
		slices.Sort(clearedIDs)
		rolledBack := false
		rollback := func() error {
			s.mu.Lock()
			defer s.mu.Unlock()
			if rolledBack {
				return nil
			}
			rolledBack = true
			if s.globalDeleteSeq != gSeq {
				return nil
			}
			cur, readErr := s.readLocked()
			if readErr != nil {
				return readErr
			}
			changed := false
			for k, preset := range captured {
				curSeq, ok := s.keySeq[k]
				if ok && curSeq > clearSeq {
					// Key was explicitly written or deleted after this global clear.
					continue
				}
				if !ok && s.prunedSeqCutoff > clearSeq {
					// Post-clear single-key history exceeded the pruning bound;
					// avoid overwriting a potentially newer mutation.
					continue
				}
				cur.Presets[k] = cloneModelPreset(preset)
				changed = true
			}
			if !changed {
				return nil
			}
			return s.writeLocked(cur)
		}
		return clearedIDs, rollback, nil
	}

	prev, exists := doc.Presets[id]
	if !exists {
		// Advance the per-key sequence even on a no-op delete so a racing
		// earlier DELETE whose reload fails cannot resurrect this key.
		s.bumpKeySeqLocked(id)
		return nil, noop, nil
	}
	prevCopy := cloneModelPreset(prev)
	delete(doc.Presets, id)
	if err := s.writeLocked(doc); err != nil {
		return nil, noop, err
	}
	gSeq := s.globalDeleteSeq
	seq := s.bumpKeySeqLocked(id)
	rolledBack := false
	rollback := func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		if rolledBack {
			return nil
		}
		rolledBack = true
		if s.globalDeleteSeq != gSeq {
			return nil
		}
		curSeq, ok := s.keySeq[id]
		if !ok || curSeq != seq {
			return nil
		}
		cur, readErr := s.readLocked()
		if readErr != nil {
			return readErr
		}
		cur.Presets[id] = cloneModelPreset(prevCopy)
		if writeErr := s.writeLocked(cur); writeErr != nil {
			return writeErr
		}
		s.bumpKeySeqLocked(id)
		return nil
	}
	return []string{id}, rollback, nil
}

// SnapshotAndClear removes one model preset (or all presets when modelID is
// empty) and returns a per-key rollback callback so fail-closed reset flows
// never clobber concurrent writes to unrelated models.
func (s *ModelPresetStore) SnapshotAndClear(modelID string) (cleared bool, restore func() error, err error) {
	return s.DeleteWithRollback(modelID)
}

// SnapshotAndClearWithIDs removes one model preset (or all presets when modelID
// is empty), returning the removed model IDs and a per-key rollback callback.
func (s *ModelPresetStore) SnapshotAndClearWithIDs(modelID string) (clearedIDs []string, restore func() error, err error) {
	return s.DeleteWithRollbackAndIDs(modelID)
}

func cloneModelPreset(in ModelPreset) ModelPreset {
	out := ModelPreset{
		HotCacheMaxSize:      in.HotCacheMaxSize,
		PagedSSDCacheMaxSize: in.PagedSSDCacheMaxSize,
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
	return out
}

func cloneModelPresetPtr(in *ModelPreset) *ModelPreset {
	if in == nil {
		return nil
	}
	copied := cloneModelPreset(*in)
	return &copied
}

// loadModelPresetsMapStrict reads the persisted presets file for stateDir and
// returns (nil, nil) only when the file does not exist; corrupt, symlinked, or
// oversized files return an explicit error instead of being silently ignored.
func loadModelPresetsMapStrict(stateDir string) (map[string]ModelPreset, error) {
	if strings.TrimSpace(stateDir) == "" {
		return nil, nil
	}
	doc, err := NewModelPresetStore(stateDir, nil).List()
	if err != nil {
		return nil, err
	}
	if len(doc.Presets) == 0 {
		return nil, nil
	}
	return doc.Presets, nil
}

func lookupPresetForSpec(presets map[string]ModelPreset, spec DirectPiModelSpec) (ModelPreset, bool) {
	if len(presets) == 0 {
		return ModelPreset{}, false
	}
	candidates := []string{
		strings.TrimSpace(spec.ModelID),
		strings.TrimSpace(spec.Model),
		NormalizeLocalPiModel(spec.PiModel),
	}
	for _, key := range candidates {
		if key == "" {
			continue
		}
		if preset, ok := presets[key]; ok {
			return preset, true
		}
	}
	return ModelPreset{}, false
}

func lookupActivePresetForSpec(active map[string]*ModelPreset, spec DirectPiModelSpec) (*ModelPreset, bool) {
	if len(active) == 0 {
		return nil, false
	}
	candidates := []string{
		strings.TrimSpace(spec.ModelID),
		strings.TrimSpace(spec.Model),
		NormalizeLocalPiModel(spec.PiModel),
	}
	for _, key := range candidates {
		if key == "" {
			continue
		}
		if preset, ok := active[key]; ok {
			return preset, true
		}
	}
	return nil, false
}

// PresetStore returns the Library's shared ModelPresetStore rooted at its
// effective state directory.
func (l *Library) PresetStore() *ModelPresetStore {
	if l == nil {
		return nil
	}
	stateDir := l.effectiveStateDir()
	if stateDir == "" {
		return nil
	}
	store := NewModelPresetStore(stateDir, nil)
	l.mu.Lock()
	l.presetStore = store
	l.mu.Unlock()
	return store
}

// ResolveClampedPresetForModel reads the persisted preset for modelID from the
// shared store, propagates any disk read/parse error, and clamps it against
// current host memory and the model's unclamped native capabilities.
func (l *Library) ResolveClampedPresetForModel(modelID string) (*ModelPreset, ModelPresetCapabilities, error) {
	_, _, caps, _ := resolveModelPresetContext(ModelPresetsHTTPOptions{Library: l}, modelID, "")
	if caps.ReadOnly {
		return nil, caps, nil
	}
	store := l.PresetStore()
	if store == nil {
		return nil, caps, nil
	}
	raw, found, err := store.Get(modelID)
	if err != nil {
		return nil, caps, err
	}
	if !found || raw.IsEmpty() {
		return nil, caps, nil
	}
	clamped, _, err := ClampAndValidateModelPreset(raw, caps)
	if err != nil {
		return nil, caps, err
	}
	if clamped.IsEmpty() {
		return nil, caps, nil
	}
	return &clamped, caps, nil
}

// PresetForModel returns the clamped saved preset for a catalog model ID if
// present and valid.
func (l *Library) PresetForModel(modelID string) (ModelPreset, bool) {
	clamped, _, err := l.ResolveClampedPresetForModel(modelID)
	if err != nil || clamped == nil {
		return ModelPreset{}, false
	}
	return *clamped, true
}

func (l *Library) nextPresetGenerationLocked(id string) uint64 {
	l.nextPresetGen++
	gen := l.nextPresetGen
	if l.activePresetGen == nil {
		l.activePresetGen = make(map[string]uint64)
	}
	l.activePresetGen[id] = gen
	return gen
}

func (l *Library) isPresetGenerationCurrentLocked(id string, gen uint64) bool {
	return gen != 0 && l.activePresetGen != nil && l.activePresetGen[id] == gen
}

// BeginPresetReload allocates a fresh monotonic generation token for modelID
// so late background loads cannot commit after cancellation or rollback.
func (l *Library) BeginPresetReload(modelID string) uint64 {
	if l == nil {
		return 0
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.nextPresetGenerationLocked(id)
}

// AdvancePresetGeneration invalidates any in-flight background load holding an
// older preset generation token for modelID.
func (l *Library) AdvancePresetGeneration(modelID string) uint64 {
	return l.BeginPresetReload(modelID)
}

// InvalidatePresetGenerationIf invalidates expectedGen for modelID only if it
// is still the active generation token, preventing one failed attempt from
// invalidating a newer attempt while keeping activePresetGen bounded.
func (l *Library) InvalidatePresetGenerationIf(modelID string, expectedGen uint64) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" || expectedGen == 0 {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.isPresetGenerationCurrentLocked(id, expectedGen) {
		return false
	}
	if _, hasFrozen := l.activeLoadedPresets[id]; hasFrozen {
		l.nextPresetGenerationLocked(id)
	} else {
		delete(l.activePresetGen, id)
	}
	return true
}

func (l *Library) isPresetGenerationCurrent(modelID string, gen uint64) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.isPresetGenerationCurrentLocked(id, gen)
}

// FreezeLoadedPreset records the active runtime preset snapshot bound to a
// loaded model session (nil means loaded with clean defaults), advancing the
// model's preset generation and decoupling subsequent next_load disk edits
// from the currently running session.
func (l *Library) FreezeLoadedPreset(modelID string, preset *ModelPreset) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	l.nextPresetGenerationLocked(id)
	l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	l.mu.Unlock()
}

// FreezeLoadedPresetIfGeneration records preset for modelID only if gen still
// matches the model's current preset generation. Late completions from
// cancelled or rolled-back reloads return false without mutating frozen state.
func (l *Library) FreezeLoadedPresetIfGeneration(modelID string, gen uint64, preset *ModelPreset) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.isPresetGenerationCurrentLocked(id, gen) {
		return false
	}
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	return true
}

// EnsureLoadedPresetFrozen freezes preset for modelID only if the loaded
// session does not already have a frozen snapshot.
func (l *Library) EnsureLoadedPresetFrozen(modelID string, preset *ModelPreset) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	if _, exists := l.activeLoadedPresets[id]; !exists {
		l.nextPresetGenerationLocked(id)
		l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	}
	l.mu.Unlock()
}

func (l *Library) clearLoadedPresetLocked(id string) {
	if id == "" {
		return
	}
	delete(l.activeLoadedPresets, id)
	delete(l.activePresetGen, id)
}

func (l *Library) clearAllLoadedPresetsLocked() {
	clear(l.activeLoadedPresets)
	clear(l.activePresetGen)
}

// ClearLoadedPreset removes the active loaded session snapshot for modelID and
// advances its generation when the model unloads or is removed.
func (l *Library) ClearLoadedPreset(modelID string) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	l.clearLoadedPresetLocked(id)
	l.mu.Unlock()
}

// SnapshotLoadedPresets returns a deep copy of all frozen loaded model presets.
func (l *Library) SnapshotLoadedPresets() map[string]*ModelPreset {
	return l.activeLoadedPresetsSnapshot()
}

// ClearAllLoadedPresets snapshots and removes every frozen loaded model preset
// while advancing generations so late reloads cannot repopulate stale entries.
// It reports the previous snapshot and whether any non-nil preset was cleared.
func (l *Library) ClearAllLoadedPresets() (prev map[string]*ModelPreset, hadNonNil bool) {
	if l == nil {
		return nil, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.activeLoadedPresets) > 0 {
		prev = make(map[string]*ModelPreset, len(l.activeLoadedPresets))
		for k, v := range l.activeLoadedPresets {
			if v != nil && !v.IsEmpty() {
				hadNonNil = true
			}
			prev[k] = cloneModelPresetPtr(v)
		}
	}
	l.clearAllLoadedPresetsLocked()
	return prev, hadNonNil
}

// RestoreLoadedPresets replaces all frozen loaded model presets with prev and
// advances generations so stale background tasks remain fenced.
func (l *Library) RestoreLoadedPresets(prev map[string]*ModelPreset) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.clearAllLoadedPresetsLocked()
	if len(prev) == 0 {
		return
	}
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset, len(prev))
	}
	for k, v := range prev {
		l.nextPresetGenerationLocked(k)
		l.activeLoadedPresets[k] = cloneModelPresetPtr(v)
	}
}

func (l *Library) snapshotLoadedPresetEntry(modelID string) (preset *ModelPreset, tracked bool) {
	if l == nil {
		return nil, false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.activeLoadedPresets == nil {
		return nil, false
	}
	p, ok := l.activeLoadedPresets[id]
	if !ok {
		return nil, false
	}
	return cloneModelPresetPtr(p), true
}

func (l *Library) restoreLoadedPresetEntry(modelID string, preset *ModelPreset, tracked bool) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !tracked {
		delete(l.activeLoadedPresets, id)
		delete(l.activePresetGen, id)
		return
	}
	l.nextPresetGenerationLocked(id)
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
}

func (l *Library) activeLoadedPresetsSnapshot() map[string]*ModelPreset {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.activeLoadedPresets) == 0 {
		return nil
	}
	out := make(map[string]*ModelPreset, len(l.activeLoadedPresets))
	for k, v := range l.activeLoadedPresets {
		out[k] = cloneModelPresetPtr(v)
	}
	return out
}

// PresetForRuntimeModel resolves the active clamped preset for a loaded local
// model identified by either catalog model ID or Pi selector. When the loaded
// session has a frozen snapshot (including explicit defaults), pending
// next_load edits on disk are ignored until the model reloads. Output
// max_tokens is clamped against the model's effective context window.
func (l *Library) PresetForRuntimeModel(model string) (ModelPreset, bool) {
	if l == nil {
		return ModelPreset{}, false
	}
	trimmed := strings.TrimSpace(model)
	if trimmed == "" {
		return ModelPreset{}, false
	}
	normalized := NormalizeLocalPiModel(trimmed)
	candidateIDs := []string{trimmed}
	var effectiveCtx uint64
	l.mu.Lock()
	if l.current != nil {
		for _, row := range l.current.Models {
			if row.ID == trimmed || sameLocalPiModel(row.PiModel, normalized) {
				if !slices.Contains(candidateIDs, row.ID) {
					candidateIDs = append(candidateIDs, row.ID)
				}
				if effectiveCtx == 0 && row.ContextTokens > 0 {
					effectiveCtx = row.ContextTokens
				}
			}
		}
	}
	for _, spec := range l.specs {
		if spec.Model == trimmed || sameLocalPiModel(spec.PiModel, normalized) {
			if spec.ModelID != "" && !slices.Contains(candidateIDs, spec.ModelID) {
				candidateIDs = append(candidateIDs, spec.ModelID)
			}
			if spec.Model != "" && !slices.Contains(candidateIDs, spec.Model) {
				candidateIDs = append(candidateIDs, spec.Model)
			}
			if spec.ContextTokens > 0 {
				effectiveCtx = spec.ContextTokens
			}
		}
	}
	if _, served, ok := strings.Cut(normalized, "/"); ok && served != "" {
		if !slices.Contains(candidateIDs, served) {
			candidateIDs = append(candidateIDs, served)
		}
	}
	clampForRuntime := func(p ModelPreset) ModelPreset {
		if p.MaxTokens != nil && *p.MaxTokens > 0 {
			ctxWin := effectiveCtx
			if p.ContextLength != nil && *p.ContextLength > 0 {
				ctxWin = *p.ContextLength
			}
			clamped := ClampPresetMaxTokensToContext(*p.MaxTokens, ctxWin)
			p.MaxTokens = &clamped
		}
		return p
	}
	// Check frozen active session snapshots first so apply_now=false edits
	// never leak into an already-loaded model's next inference call.
	for _, id := range candidateIDs {
		if l.activeLoadedPresets != nil {
			if frozen, tracked := l.activeLoadedPresets[id]; tracked {
				out := cloneModelPresetPtr(frozen)
				l.mu.Unlock()
				if out == nil {
					return ModelPreset{}, false
				}
				return clampForRuntime(*out), true
			}
		}
	}
	l.mu.Unlock()

	for _, id := range candidateIDs {
		if preset, ok := l.PresetForModel(id); ok {
			return clampForRuntime(preset), true
		}
	}
	return ModelPreset{}, false
}

// validateAndResolvePresetForToolLoad strictly reads and clamps any persisted
// preset for modelID before a legacy localmodels tool or generic managed
// backend starts unloading or loading. A 0-byte, corrupt, symlinked, or
// oversized presets file always fails closed with a non-nil error.
func (l *Library) validateAndResolvePresetForToolLoad(modelID string) (*ModelPreset, error) {
	if l == nil {
		return nil, nil
	}
	row, totalMemBytes, caps, _ := resolveModelPresetContext(ModelPresetsHTTPOptions{Library: l}, modelID, "")
	if row != nil && caps.ReadOnly {
		return nil, nil
	}
	store := l.PresetStore()
	if store == nil {
		return nil, nil
	}
	raw, found, err := store.Get(modelID)
	if err != nil {
		return nil, fmt.Errorf("read model preset for %s: %w", modelID, err)
	}
	if !found || raw.IsEmpty() {
		return nil, nil
	}
	clampCaps := caps
	if clampCaps.ReadOnly {
		// Pre-snapshot load on an installed managed tool: validate against
		// managed llama.cpp bounds so corrupt presets never silently pass.
		clampCaps = ResolveModelPresetCapabilities("llama.cpp", true, totalMemBytes, 0, modelID)
	}
	clamped, _, err := ClampAndValidateModelPreset(raw, clampCaps)
	if err != nil {
		return nil, fmt.Errorf("validate model preset for %s: %w", modelID, err)
	}
	if clamped.IsEmpty() {
		return nil, nil
	}
	return &clamped, nil
}

// applyModelPresetBeforeBackendLoad strictly validates persisted presets for
// any managed LoadableBackend and, for managed oMLX backends, merges process
// limits onto the backend's pure global tuning baseline before LoadModel runs.
func (l *Library) applyModelPresetBeforeBackendLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	allowRestart bool,
) (*ModelPreset, error) {
	if omlx, ok := backend.(*OMLXBackend); ok {
		return l.applyModelPresetBeforeOMLXLoad(ctx, modelID, omlx, allowRestart)
	}
	return l.validateAndResolvePresetForToolLoad(modelID)
}

// applyModelPresetBeforeOMLXLoad resolves and clamps the preset for modelID
// (or nil for clean defaults) and merges it against the managed oMLX backend's
// current global tuning baseline before LoadModel executes. Context overrides
// stay isolated per model while process-level memory/KV limits apply to the
// shared backend. Any disk-read or backend restart failure fails closed.
func (l *Library) applyModelPresetBeforeOMLXLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	allowRestart bool,
) (*ModelPreset, error) {
	omlx, ok := backend.(*OMLXBackend)
	if !ok || omlx == nil || !omlx.IsManaged() {
		return nil, nil
	}
	store := l.PresetStore()
	var clamped *ModelPreset
	if store != nil {
		raw, found, readErr := store.Get(modelID)
		if readErr != nil {
			return nil, fmt.Errorf("read/clamp model preset for %s: %w", modelID, readErr)
		}
		if found && !raw.IsEmpty() {
			directCaps := ResolveModelPresetCapabilities(
				EngineOMLX,
				true,
				omlx.Config().TotalMemoryBytes,
				omlx.NativeContextTokens(modelID),
				modelID,
			)
			normalized, _, clampErr := ClampAndValidateModelPreset(raw, directCaps)
			if clampErr != nil {
				return nil, fmt.Errorf("read/clamp model preset for %s: %w", modelID, clampErr)
			}
			if !normalized.IsEmpty() {
				clamped = &normalized
			}
		}
	}
	if err := omlx.ApplyEffectivePresetBeforeLoad(ctx, l.environment, modelID, clamped, allowRestart, OMLXRestartTuningOptions{}); err != nil {
		return nil, err
	}
	return clamped, nil
}

// ModelPresetsHTTPOptions configures the /v1/local-models/presets control
// socket handler.
type ModelPresetsHTTPOptions struct {
	StateDir        string
	Library         *Library
	BaseEnv         map[string]string
	OnResetDefaults func(ctx context.Context, modelID string) (ResetDefaultsResponse, error)
	Now             func() time.Time
	// StandaloneManagedOMLX is used only in tests without a Library to declare
	// that an oMLX engine hint represents a managed backend. Production callers
	// always wire Library and derive ownership from Library.OMLXBackend().
	StandaloneManagedOMLX bool
	// OMLXRestartOptions allows tests to inject deterministic drain/stop/start
	// hooks into immediate-apply and single-model reset flows.
	OMLXRestartOptions OMLXRestartTuningOptions
}

type putModelPresetRequest struct {
	ModelID  string       `json:"model_id"`
	Engine   string       `json:"engine,omitempty"`
	ApplyNow bool         `json:"apply_now,omitempty"`
	Preset   *ModelPreset `json:"preset"`
	// Flat aliases accepted alongside nested preset for ergonomic callers.
	ContextLength        *uint64  `json:"context_length,omitempty"`
	Temperature          *float64 `json:"temperature,omitempty"`
	MaxTokens            *uint64  `json:"max_tokens,omitempty"`
	MemoryGuardGB        *int     `json:"memory_guard_gb,omitempty"`
	HotCacheMaxSize      string   `json:"hot_cache_max_size,omitempty"`
	HotCacheMaxMB        *int     `json:"hot_cache_max_mb,omitempty"`
	PagedSSDCacheMaxSize string   `json:"paged_ssd_cache_max_size,omitempty"`
	PagedSSDCacheMaxGB   *int     `json:"paged_ssd_cache_max_gb,omitempty"`
}

// NewModelPresetsHTTPHandler creates the HTTP handler for
// GET/PUT/DELETE /v1/local-models/presets on the owner-only control socket.
func NewModelPresetsHTTPHandler(opts ModelPresetsHTTPOptions) http.Handler {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	var sharedStore *ModelPresetStore
	if strings.TrimSpace(opts.StateDir) != "" {
		sharedStore = NewModelPresetStore(opts.StateDir, nowFn)
	}
	resolveStore := func() *ModelPresetStore {
		if sharedStore != nil {
			return sharedStore
		}
		if opts.Library != nil {
			return opts.Library.PresetStore()
		}
		return nil
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/local-models/presets" {
			writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
			return
		}
		switch r.Method {
		case http.MethodGet:
			handleGetModelPresets(w, r, opts, resolveStore())
		case http.MethodPut:
			handlePutModelPreset(w, r, opts, resolveStore())
		case http.MethodDelete:
			handleDeleteModelPreset(w, r, opts, resolveStore())
		default:
			writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET, PUT, and DELETE are allowed for model presets.")
		}
	})
}

// resolveModelPresetContext derives authoritative engine ownership and native
// model bounds from the daemon's real Library/OMLXBackend state. Client-supplied
// managed flags and engine hints are NEVER trusted to authorize mutations when
// a Library is configured.
func resolveModelPresetContext(
	opts ModelPresetsHTTPOptions,
	modelID string,
	engineHint string,
) (row *wire.LocalModel, totalMemBytes uint64, caps ModelPresetCapabilities, defaults ModelPreset) {
	var (
		resolvedEngine  string
		resolvedManaged bool
		modelContext    uint64
		omlx            *OMLXBackend
	)
	if opts.Library != nil {
		if snap := opts.Library.Snapshot(); snap != nil {
			if snap.Host != nil && snap.Host.RamTotalBytes > 0 {
				totalMemBytes = snap.Host.RamTotalBytes
			}
			for i := range snap.Models {
				if snap.Models[i].ID == modelID {
					copied := snap.Models[i]
					row = &copied
					break
				}
			}
		}
		omlx = opts.Library.omlxBackendForModel(modelID, row)
		if omlx != nil && omlx.Config().TotalMemoryBytes > 0 {
			totalMemBytes = omlx.Config().TotalMemoryBytes
		}
		if totalMemBytes == 0 {
			for _, candidate := range opts.Library.OMLXBackends() {
				if candidate != nil && candidate.Config().TotalMemoryBytes > 0 {
					totalMemBytes = candidate.Config().TotalMemoryBytes
					break
				}
			}
		}
	}
	if row != nil {
		if row.ContextTokens > 0 {
			modelContext = row.ContextTokens
		}
		var producer LocalModelBackend
		if opts.Library != nil {
			producer = opts.Library.backendProducerForModel(modelID)
		}
		switch {
		case producer != nil:
			if prodOMLX, ok := producer.(*OMLXBackend); ok {
				omlx = prodOMLX
				resolvedEngine = EngineOMLX
				resolvedManaged = prodOMLX.IsManaged()
				if nativeCtx := prodOMLX.NativeContextTokens(modelID); nativeCtx > 0 {
					modelContext = nativeCtx
				}
			} else {
				resolvedEngine = NormalizePresetEngine(row.Engine)
				if resolvedEngine == "" {
					resolvedEngine = NormalizePresetEngine(producer.Name())
				}
				if isExternalReadOnlyEngine(resolvedEngine, true) {
					resolvedManaged = false
				} else if _, loadable := producer.(LoadableBackend); loadable {
					resolvedManaged = true
				} else {
					resolvedManaged = false
				}
			}
		case omlx != nil && omlx.HandlesModel(*row):
			resolvedEngine = EngineOMLX
			resolvedManaged = omlx.IsManaged()
			if nativeCtx := omlx.NativeContextTokens(modelID); nativeCtx > 0 {
				modelContext = nativeCtx
			}
		default:
			resolvedEngine = NormalizePresetEngine(row.Engine)
			switch {
			case resolvedEngine == EngineOMLX:
				resolvedManaged = omlx != nil && omlx.IsManaged()
				if omlx != nil {
					if nativeCtx := omlx.NativeContextTokens(modelID); nativeCtx > 0 {
						modelContext = nativeCtx
					}
				}
			case resolvedEngine == "ollama" || resolvedEngine == "lmstudio" || resolvedEngine == "vllm" || resolvedEngine == "omlx_attached":
				resolvedManaged = false
			case isManagedToolEngine(resolvedEngine):
				if opts.Library != nil {
					tool := opts.Library.currentTool()
					resolvedManaged = (tool != nil && tool.installed()) || (tool == nil && len(opts.Library.backends) == 0)
				} else {
					resolvedManaged = true
				}
			case resolvedEngine == "":
				// A snapshot row with no explicit engine string is only treated
				// as managed llama.cpp when a managed localmodels tool is
				// actually installed.
				if opts.Library != nil && opts.Library.currentTool() != nil && opts.Library.currentTool().installed() {
					resolvedEngine = "llama.cpp"
					resolvedManaged = true
				} else {
					resolvedManaged = false
				}
			default:
				resolvedManaged = false
			}
		}
	} else {
		resolvedEngine = NormalizePresetEngine(engineHint)
		if opts.Library != nil {
			// When a Library is present, never allow client-supplied engine
			// hints to authorize mutations for models not discovered in an
			// authoritative snapshot.
			resolvedManaged = false
			if resolvedEngine == EngineOMLX && omlx != nil {
				if nativeCtx := omlx.NativeContextTokens(modelID); nativeCtx > 0 {
					modelContext = nativeCtx
				}
			}
		} else {
			switch {
			case resolvedEngine == "ollama" || resolvedEngine == "lmstudio" || resolvedEngine == "vllm" || resolvedEngine == "omlx_attached":
				resolvedManaged = false
			case resolvedEngine == EngineOMLX:
				resolvedManaged = opts.StandaloneManagedOMLX
			case isManagedToolEngine(resolvedEngine):
				resolvedManaged = true
			default:
				// Unknown or missing engine without a snapshot row fails closed as read-only.
				resolvedManaged = false
			}
		}
	}

	caps = ResolveModelPresetCapabilities(resolvedEngine, resolvedManaged, totalMemBytes, modelContext, modelID)
	defaults = computeModelPresetDefaults(modelID, row, modelContext, caps, totalMemBytes, omlx)
	return row, totalMemBytes, caps, defaults
}

func computeModelPresetDefaults(
	modelID string,
	row *wire.LocalModel,
	nativeModelContext uint64,
	caps ModelPresetCapabilities,
	totalMemBytes uint64,
	omlx *OMLXBackend,
) ModelPreset {
	defaultCtx := defaultLocalContext
	if caps.Engine == EngineOMLX {
		if omlx != nil {
			defaultCtx = omlx.DefaultContextTokens(modelID, row)
		} else {
			baseNative := nativeModelContext
			if baseNative == 0 && row != nil && row.ContextTokens > 0 {
				baseNative = row.ContextTokens
			}
			if baseNative == 0 {
				baseNative = defaultOMLXContextTokens
			}
			var memBytes uint64
			params := ""
			if row != nil {
				memBytes = row.MemoryBytes
				params = row.Parameters
			}
			defaultCtx = clampOMLXContextTokens(baseNative, totalMemBytes, memBytes, modelID, params, 0)
		}
	} else if row != nil && row.ContextTokens > 0 {
		defaultCtx = row.ContextTokens
	} else if nativeModelContext > 0 {
		defaultCtx = nativeModelContext
	}
	if defaultCtx < caps.Bounds.ContextLengthMin {
		defaultCtx = caps.Bounds.ContextLengthMin
	}
	if caps.Bounds.ContextLengthMax > 0 && defaultCtx > caps.Bounds.ContextLengthMax {
		defaultCtx = caps.Bounds.ContextLengthMax
	}

	defaultTemp := 0.7
	var defaultMaxTokens uint64
	if caps.Engine == EngineOMLX {
		family := ""
		if row != nil {
			family = row.Family
		}
		profile := ResolveOMLXProfile(modelID, family, defaultCtx)
		defaultTemp = profile.FastSampling.Temperature
		defaultMaxTokens = profile.MaxTokens
	} else {
		defaultMaxTokens = piMaxTokens(defaultCtx)
	}
	if defaultMaxTokens < caps.Bounds.MaxTokensMin {
		defaultMaxTokens = caps.Bounds.MaxTokensMin
	}
	if caps.Bounds.MaxTokensMax > 0 && defaultMaxTokens > caps.Bounds.MaxTokensMax {
		defaultMaxTokens = caps.Bounds.MaxTokensMax
	}

	out := ModelPreset{
		ContextLength: &defaultCtx,
		Temperature:   &defaultTemp,
		MaxTokens:     &defaultMaxTokens,
	}
	if caps.SupportsMemoryGuard || caps.SupportsHotCache || caps.SupportsSSDCache {
		var guard OMLXMemoryGuard
		if omlx != nil {
			guard = omlx.DefaultMemoryGuard()
		} else {
			guard = AdaptiveOMLXMemoryGuard(totalMemBytes)
		}
		if caps.SupportsMemoryGuard && guard.LimitGB > 0 {
			gb := guard.LimitGB
			out.MemoryGuardGB = &gb
		}
		if caps.SupportsHotCache && guard.HotCacheMaxSize != "" {
			out.HotCacheMaxSize = guard.HotCacheMaxSize
		}
		if caps.SupportsSSDCache && guard.PagedSSDCacheMaxSize != "" {
			out.PagedSSDCacheMaxSize = guard.PagedSSDCacheMaxSize
		}
	}
	return out
}

func mergeEffectivePreset(defaults ModelPreset, override *ModelPreset) ModelPreset {
	eff := cloneModelPreset(defaults)
	if override == nil {
		return eff
	}
	if override.ContextLength != nil {
		v := *override.ContextLength
		eff.ContextLength = &v
	}
	if override.Temperature != nil {
		v := *override.Temperature
		eff.Temperature = &v
	}
	if override.MaxTokens != nil {
		v := *override.MaxTokens
		eff.MaxTokens = &v
	}
	if override.MemoryGuardGB != nil {
		v := *override.MemoryGuardGB
		eff.MemoryGuardGB = &v
	}
	if strings.TrimSpace(override.HotCacheMaxSize) != "" {
		eff.HotCacheMaxSize = override.HotCacheMaxSize
	}
	if strings.TrimSpace(override.PagedSSDCacheMaxSize) != "" {
		eff.PagedSSDCacheMaxSize = override.PagedSSDCacheMaxSize
	}
	if eff.MaxTokens != nil && *eff.MaxTokens > 0 {
		var effCtx uint64
		if eff.ContextLength != nil && *eff.ContextLength > 0 {
			effCtx = *eff.ContextLength
		}
		clampedMax := ClampPresetMaxTokensToContext(*eff.MaxTokens, effCtx)
		eff.MaxTokens = &clampedMax
	}
	eff.UpdatedAt = override.UpdatedAt
	return eff
}

func parseOptionalBoolQuery(raw string) *bool {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" {
		return nil
	}
	switch trimmed {
	case "true", "1", "yes":
		v := true
		return &v
	case "false", "0", "no":
		v := false
		return &v
	default:
		return nil
	}
}

func handleGetModelPresets(w http.ResponseWriter, r *http.Request, opts ModelPresetsHTTPOptions, store *ModelPresetStore) {
	if store == nil {
		writeLocalModelsControlError(w, http.StatusServiceUnavailable, "presets_unavailable", "Model preset store is not configured.")
		return
	}
	q := r.URL.Query()
	modelID := strings.TrimSpace(q.Get("model_id"))
	if modelID == "" {
		doc, err := store.List()
		if err != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_read_failed", redact.Text(err.Error()))
			return
		}
		clampedMap := make(map[string]ModelPreset, len(doc.Presets))
		for id, rawPreset := range doc.Presets {
			if rawPreset.IsEmpty() {
				continue
			}
			row, totalMemBytes, caps, _ := resolveModelPresetContext(opts, id, "")
			if row != nil && caps.ReadOnly {
				// Never expose presets for discovered external read-only engines.
				continue
			}
			clampCaps := caps
			if clampCaps.ReadOnly {
				// Off-snapshot entry in the list view: clamp against safe host
				// bounds without exposing raw unclamped values from disk.
				fallbackEngine := "llama.cpp"
				if rawPreset.MemoryGuardGB != nil ||
					strings.TrimSpace(rawPreset.HotCacheMaxSize) != "" ||
					strings.TrimSpace(rawPreset.PagedSSDCacheMaxSize) != "" {
					fallbackEngine = EngineOMLX
				}
				clampCaps = ResolveModelPresetCapabilities(fallbackEngine, true, totalMemBytes, 0, id)
			}
			normalized, _, normErr := ClampAndValidateModelPreset(rawPreset, clampCaps)
			if normErr != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_invalid_on_disk", redact.Text(normErr.Error()))
				return
			}
			if !normalized.IsEmpty() {
				clampedMap[id] = normalized
			}
		}
		writeLocalModelsControlOK(w, ModelPresetsListView{
			Version:   doc.Version,
			UpdatedAt: doc.UpdatedAt,
			Presets:   clampedMap,
		})
		return
	}
	if !ValidModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid local model identifier.")
		return
	}
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, q.Get("engine"))
	state := "idle"
	if row != nil && strings.TrimSpace(row.State) != "" {
		state = row.State
	}
	var savedPtr *ModelPreset
	if !caps.ReadOnly {
		saved, found, err := store.Get(modelID)
		if err != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_read_failed", redact.Text(err.Error()))
			return
		}
		if found && !saved.IsEmpty() {
			normalized, _, normErr := ClampAndValidateModelPreset(saved, caps)
			if normErr != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_invalid_on_disk", redact.Text(normErr.Error()))
				return
			}
			if !normalized.IsEmpty() {
				savedPtr = &normalized
			}
		}
	}
	writeLocalModelsControlOK(w, ModelPresetView{
		ModelID:         modelID,
		ModelState:      state,
		HasCustomPreset: savedPtr != nil,
		Preset:          savedPtr,
		Defaults:        defaults,
		Effective:       mergeEffectivePreset(defaults, savedPtr),
		Capabilities:    caps,
	})
}

func extractPresetPayload(req putModelPresetRequest) ModelPreset {
	var preset ModelPreset
	if req.Preset != nil {
		preset = cloneModelPreset(*req.Preset)
	}
	if preset.ContextLength == nil && req.ContextLength != nil {
		v := *req.ContextLength
		preset.ContextLength = &v
	}
	if preset.Temperature == nil && req.Temperature != nil {
		v := *req.Temperature
		preset.Temperature = &v
	}
	if preset.MaxTokens == nil && req.MaxTokens != nil {
		v := *req.MaxTokens
		preset.MaxTokens = &v
	}
	if preset.MemoryGuardGB == nil && req.MemoryGuardGB != nil {
		v := *req.MemoryGuardGB
		preset.MemoryGuardGB = &v
	}
	if strings.TrimSpace(preset.HotCacheMaxSize) == "" {
		if strings.TrimSpace(req.HotCacheMaxSize) != "" {
			preset.HotCacheMaxSize = strings.TrimSpace(req.HotCacheMaxSize)
		} else if req.HotCacheMaxMB != nil && *req.HotCacheMaxMB > 0 {
			preset.HotCacheMaxSize = FormatPresetHotCacheMB(*req.HotCacheMaxMB)
		}
	}
	if strings.TrimSpace(preset.PagedSSDCacheMaxSize) == "" {
		if strings.TrimSpace(req.PagedSSDCacheMaxSize) != "" {
			preset.PagedSSDCacheMaxSize = strings.TrimSpace(req.PagedSSDCacheMaxSize)
		} else if req.PagedSSDCacheMaxGB != nil && *req.PagedSSDCacheMaxGB > 0 {
			preset.PagedSSDCacheMaxSize = FormatPresetSSDCacheGB(*req.PagedSSDCacheMaxGB)
		}
	}
	return preset
}

func freezeLoadedManagedPresetsBeforeDeferredDiskEdit(opts ModelPresetsHTTPOptions, targetModelID string) error {
	if opts.Library == nil {
		return nil
	}
	snap := opts.Library.Snapshot()
	if snap == nil {
		return nil
	}
	type pendingFreeze struct {
		id     string
		preset *ModelPreset
	}
	var toFreeze []pendingFreeze
	for i := range snap.Models {
		row := snap.Models[i]
		if row.State != "loaded" {
			continue
		}
		if targetModelID != "" && row.ID != targetModelID {
			continue
		}
		_, _, caps, _ := resolveModelPresetContext(opts, row.ID, "")
		if caps.ReadOnly {
			continue
		}
		if _, alreadyTracked := opts.Library.snapshotLoadedPresetEntry(row.ID); alreadyTracked {
			continue
		}
		curClamped, _, curErr := opts.Library.ResolveClampedPresetForModel(row.ID)
		if curErr != nil {
			return fmt.Errorf("snapshot current preset for loaded model %s: %w", row.ID, curErr)
		}
		toFreeze = append(toFreeze, pendingFreeze{id: row.ID, preset: curClamped})
	}
	for _, item := range toFreeze {
		opts.Library.EnsureLoadedPresetFrozen(item.id, item.preset)
	}
	return nil
}

func applyPresetAndReloadLoadedModel(
	ctx context.Context,
	opts ModelPresetsHTTPOptions,
	modelID string,
	row *wire.LocalModel,
	caps ModelPresetCapabilities,
	targetPreset *ModelPreset,
	prevActive *ModelPreset,
	prevTracked bool,
	prevEffective *ModelPreset,
	rollbackDisk func() error,
) (restartedOMLX bool, err error) {
	if opts.Library == nil {
		if rollbackDisk != nil {
			_ = rollbackDisk()
		}
		return false, errors.New("local model library is unavailable to reload model")
	}
	var (
		omlx              *OMLXBackend
		isManagedOMLXRow  bool
		prevModelCtx      uint64
		prevOMLXTuning    OMLXRestartTuning
		prevOMLXOverride  *OMLXModelGuardOverride
		omlxRestartedHere bool
		reloadSucceeded   bool
	)
	if o := opts.Library.omlxBackendForModel(modelID, row); o != nil && caps.Engine == EngineOMLX && o.IsManaged() && (row == nil || o.HandlesModel(*row)) {
		omlx = o
		isManagedOMLXRow = true
		prevModelCtx, _ = omlx.ModelContextPreset(modelID)
		prevOMLXTuning = omlx.CurrentRestartTuning()
		prevOMLXOverride = omlx.SnapshotModelGuardOverride()
	}

	rollbackAll := func(cause error) error {
		var rbErrs []error
		// Strict unified rollback order:
		// 1. Restore version-guarded persisted presets on disk FIRST so no
		//    subsequent Refresh or Pi sync can observe the rejected write.
		if rollbackDisk != nil {
			if diskErr := rollbackDisk(); diskErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("preset file rollback: %w", diskErr))
			}
		}
		// 2. Restore in-memory frozen preset entry and oMLX runtime state.
		opts.Library.restoreLoadedPresetEntry(modelID, prevActive, prevTracked)
		rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), 35*time.Second)
		defer rbCancel()
		if isManagedOMLXRow {
			omlx.SetModelContextPreset(modelID, prevModelCtx)
			if omlxRestartedHere {
				memGB := prevOMLXTuning.MemoryGuardGB
				hot := prevOMLXTuning.HotCacheMaxSize
				ssd := prevOMLXTuning.PagedSSDCacheMaxSize
				if rbErr := omlx.applyRuntimeRestartTuningInternal(rbCtx, opts.BaseEnv, OMLXRestartTuningPatch{
					MemoryGuardGB:        &memGB,
					HotCacheMaxSize:      &hot,
					PagedSSDCacheMaxSize: &ssd,
				}, opts.OMLXRestartOptions, false, prevOMLXOverride, true); rbErr != nil {
					rbErrs = append(rbErrs, fmt.Errorf("omlx runtime rollback: %w", rbErr))
				}
			}
		}
		// Refresh snapshot when reload/restart mutated cached specs so Pi sync
		// observes the restored context window.
		if reloadSucceeded || omlxRestartedHere {
			refreshCtx, cancel := context.WithTimeout(rbCtx, 5*time.Second)
			_ = opts.Library.Refresh(refreshCtx)
			cancel()
		}
		// 3. Sync Pi strictly with an explicit active-preset entry for modelID
		//    (even when prevEffective is nil) so disk fallback cannot leak a
		//    rejected value into models.json.
		if stateDir := opts.Library.effectiveStateDir(); stateDir != "" {
			rbActive := opts.Library.activeLoadedPresetsSnapshot()
			if rbActive == nil {
				rbActive = make(map[string]*ModelPreset, 1)
			}
			rbActive[modelID] = cloneModelPresetPtr(prevEffective)
			if piErr := opts.Library.syncLocalPiProfileStrict(stateDir, opts.Library.Specs(), rbActive); piErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("pi profile rollback sync: %w", piErr))
			}
		}
		if len(rbErrs) > 0 {
			return fmt.Errorf("%w (rollback failed: %w)", cause, errors.Join(rbErrs...))
		}
		return cause
	}

	if isManagedOMLXRow {
		beforeTuning := omlx.CurrentRestartTuning()
		if err := omlx.ApplyEffectivePresetBeforeLoad(ctx, opts.BaseEnv, modelID, targetPreset, true, opts.OMLXRestartOptions); err != nil {
			return false, rollbackAll(err)
		}
		afterTuning := omlx.CurrentRestartTuning()
		omlxRestartedHere = beforeTuning.MemoryGuardGB != afterTuning.MemoryGuardGB ||
			!strings.EqualFold(beforeTuning.HotCacheMaxSize, afterTuning.HotCacheMaxSize) ||
			!strings.EqualFold(beforeTuning.PagedSSDCacheMaxSize, afterTuning.PagedSSDCacheMaxSize)
	}

	if err := opts.Library.ReloadAndWaitLoaded(ctx, modelID, 25*time.Second); err != nil {
		return false, rollbackAll(err)
	}
	reloadSucceeded = true

	// Explicit immediate apply MUST verify that Pi models.json and the preset
	// max_tokens tracker synced cleanly; propagate any error with full rollback.
	if stateDir := opts.Library.effectiveStateDir(); stateDir != "" {
		if piErr := opts.Library.syncLocalPiProfileStrict(stateDir, opts.Library.Specs(), opts.Library.activeLoadedPresetsSnapshot()); piErr != nil {
			return false, rollbackAll(fmt.Errorf("sync Pi profile after reload: %w", piErr))
		}
	}
	return omlxRestartedHere, nil
}

func handlePutModelPreset(w http.ResponseWriter, r *http.Request, opts ModelPresetsHTTPOptions, store *ModelPresetStore) {
	if store == nil {
		writeLocalModelsControlError(w, http.StatusServiceUnavailable, "presets_unavailable", "Model preset store is not configured.")
		return
	}
	if r.Body == nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Request body is required.")
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxModelPresetBodyBytes+1))
	if err != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Could not read preset request body.")
		return
	}
	if len(raw) > maxModelPresetBodyBytes {
		writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Preset request body is too large.")
		return
	}
	var req putModelPresetRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_json", "Preset request body must be a valid JSON object.")
		return
	}
	modelID := strings.TrimSpace(req.ModelID)
	if !ValidModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid local model identifier.")
		return
	}
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, req.Engine)
	if caps.ReadOnly {
		writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; copy the reference configuration instead.")
		return
	}

	// Serialize immediate apply operations per model BEFORE capturing pre-tx
	// baselines or writing disk so concurrent immediate PUTs can never capture
	// another attempt's uncommitted disk value or double-500 commit stale state.
	if req.ApplyNow {
		releaseTx, txErr := store.AcquireModelImmediateTx(r.Context(), modelID)
		if txErr != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(txErr.Error()))
			return
		}
		defer releaseTx()
		row, _, caps, defaults = resolveModelPresetContext(opts, modelID, req.Engine)
		if caps.ReadOnly {
			writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; copy the reference configuration instead.")
			return
		}
	}

	state := "idle"
	if row != nil && strings.TrimSpace(row.State) != "" {
		state = row.State
	}

	// If saving for next load on an already-loaded model, freeze its current
	// active preset BEFORE modifying the persisted store so active inference
	// and Pi sync keep using the currently loaded parameters until reload.
	if !req.ApplyNow && state == "loaded" && opts.Library != nil {
		if freezeErr := freezeLoadedManagedPresetsBeforeDeferredDiskEdit(opts, modelID); freezeErr != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_read_failed", redact.Text(freezeErr.Error()))
			return
		}
	}

	var (
		prevActive    *ModelPreset
		prevTracked   bool
		prevEffective *ModelPreset
	)
	if req.ApplyNow && state == "loaded" && opts.Library != nil {
		prevActive, prevTracked = opts.Library.snapshotLoadedPresetEntry(modelID)
		if prevTracked {
			prevEffective = cloneModelPresetPtr(prevActive)
		} else {
			curClamped, _, curErr := opts.Library.ResolveClampedPresetForModel(modelID)
			if curErr != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_read_failed", redact.Text(curErr.Error()))
				return
			}
			prevEffective = curClamped
		}
		// Freeze the already-committed runtime preset before writing the new
		// candidate to disk so concurrent refreshes or deferred edits while
		// reload is in flight never observe uncommitted disk values.
		opts.Library.EnsureLoadedPresetFrozen(modelID, prevEffective)
	}

	incoming := extractPresetPayload(req)
	saved, clamped, rollbackPreset, err := store.SetWithRollback(modelID, incoming, caps)
	if err != nil {
		if req.ApplyNow && state == "loaded" && opts.Library != nil && !prevTracked {
			opts.Library.restoreLoadedPresetEntry(modelID, prevActive, prevTracked)
		}
		switch {
		case errors.Is(err, ErrReadOnlyEngine):
			writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", err.Error())
		case errors.Is(err, ErrModelPresetsTooLarge):
			writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "payload_too_large", err.Error())
		default:
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_preset", redact.Text(err.Error()))
		}
		return
	}

	appliedMode := "next_load"
	restartedOMLX := false
	reloadedModelID := ""

	if req.ApplyNow && state == "loaded" && opts.Library != nil {
		var targetPtr *ModelPreset
		if !saved.IsEmpty() {
			targetPtr = &saved
		}
		restarted, applyErr := applyPresetAndReloadLoadedModel(
			r.Context(),
			opts,
			modelID,
			row,
			caps,
			targetPtr,
			prevActive,
			prevTracked,
			prevEffective,
			rollbackPreset,
		)
		if applyErr != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(applyErr.Error()))
			return
		}
		restartedOMLX = restarted
		appliedMode = "reloaded"
		reloadedModelID = modelID
	}

	var savedPtr *ModelPreset
	if !saved.IsEmpty() {
		savedPtr = &saved
	}
	slices.Sort(clamped)
	slog.Info("local_models.preset_saved",
		"model", modelID,
		"engine", caps.Engine,
		"applied_mode", appliedMode,
		"restarted_omlx", restartedOMLX,
		"clamped_count", len(clamped),
	)
	writeLocalModelsControlOK(w, ModelPresetSaveResponse{
		ModelPresetView: ModelPresetView{
			ModelID:         modelID,
			ModelState:      state,
			HasCustomPreset: savedPtr != nil,
			Preset:          savedPtr,
			Defaults:        defaults,
			Effective:       mergeEffectivePreset(defaults, savedPtr),
			Capabilities:    caps,
			ClampedFields:   clamped,
		},
		AppliedMode:     appliedMode,
		RestartedOMLX:   restartedOMLX,
		ReloadedModelID: reloadedModelID,
	})
}

func handleDeleteModelPreset(w http.ResponseWriter, r *http.Request, opts ModelPresetsHTTPOptions, store *ModelPresetStore) {
	if store == nil {
		writeLocalModelsControlError(w, http.StatusServiceUnavailable, "presets_unavailable", "Model preset store is not configured.")
		return
	}
	modelID := strings.TrimSpace(r.URL.Query().Get("model_id"))
	applyNow := false
	if parsed := parseOptionalBoolQuery(r.URL.Query().Get("apply_now")); parsed != nil {
		applyNow = *parsed
	}
	engineHint := r.URL.Query().Get("engine")

	if r.Body != nil {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4096+1))
		if err != nil {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Could not read delete request body.")
			return
		}
		if len(raw) > 4096 {
			writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Delete request body is too large.")
			return
		}
		if trimmed := strings.TrimSpace(string(raw)); trimmed != "" {
			var body struct {
				ModelID  string `json:"model_id"`
				ApplyNow bool   `json:"apply_now"`
				Engine   string `json:"engine"`
			}
			if err := json.Unmarshal([]byte(trimmed), &body); err != nil {
				writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_json", "Delete request body must be a valid JSON object.")
				return
			}
			if modelID == "" {
				modelID = strings.TrimSpace(body.ModelID)
			}
			if body.ApplyNow {
				applyNow = true
			}
			if engineHint == "" {
				engineHint = body.Engine
			}
		}
	}
	if modelID != "" && !ValidModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid local model identifier.")
		return
	}
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, engineHint)
	if modelID != "" && caps.ReadOnly {
		writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; LingerX will not modify or reload it.")
		return
	}

	// Global immediate reset (DELETE ?apply_now=true with empty model_id) has a
	// single transaction owner: when OnResetDefaults is configured, delegate
	// directly so ResetLocalModelDefaults acquires the global tx lock,
	// snapshots/clears disk presets + frozen loaded sessions, reloads affected
	// models, and rolls back atomically on failure.
	if applyNow && modelID == "" && opts.OnResetDefaults != nil {
		res, resetErr := opts.OnResetDefaults(r.Context(), "")
		if resetErr != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "reset_defaults_failed", redact.Text(resetErr.Error()))
			return
		}
		deleted := slices.Contains(res.RestoredKeys, "local_models.model_presets")
		appliedMode := "next_load"
		if res.ReloadedModelID != "" || res.RestartedOMLX {
			appliedMode = "reloaded"
		}
		writeLocalModelsControlOK(w, ModelPresetDeleteResponse{
			ModelID:         "",
			Deleted:         deleted,
			AppliedMode:     appliedMode,
			RestartedOMLX:   res.RestartedOMLX,
			ReloadedModelID: res.ReloadedModelID,
			Defaults:        defaults,
			Capabilities:    caps,
		})
		return
	}

	if applyNow {
		var (
			releaseTx func()
			txErr     error
		)
		if modelID == "" {
			releaseTx, txErr = store.AcquireGlobalImmediateTx(r.Context())
		} else {
			releaseTx, txErr = store.AcquireModelImmediateTx(r.Context(), modelID)
		}
		if txErr != nil {
			code := "reset_preset_failed"
			if modelID == "" {
				code = "reset_defaults_failed"
			}
			writeLocalModelsControlError(w, http.StatusInternalServerError, code, redact.Text(txErr.Error()))
			return
		}
		defer releaseTx()
		row, _, caps, defaults = resolveModelPresetContext(opts, modelID, engineHint)
		if modelID != "" && caps.ReadOnly {
			writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; LingerX will not modify or reload it.")
			return
		}
	}

	state := "idle"
	if row != nil && strings.TrimSpace(row.State) != "" {
		state = row.State
	}

	// Freeze all affected loaded managed models BEFORE deleting on disk when
	// apply_now=false (both single-model AND global deferred deletes) so active
	// sessions and Pi config remain undisturbed until next reload.
	if !applyNow && opts.Library != nil {
		if freezeErr := freezeLoadedManagedPresetsBeforeDeferredDiskEdit(opts, modelID); freezeErr != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_delete_failed", redact.Text(freezeErr.Error()))
			return
		}
	}

	var (
		prevActive    *ModelPreset
		prevTracked   bool
		prevEffective *ModelPreset
	)
	if applyNow && modelID != "" && state == "loaded" && opts.Library != nil {
		prevActive, prevTracked = opts.Library.snapshotLoadedPresetEntry(modelID)
		if prevTracked {
			prevEffective = cloneModelPresetPtr(prevActive)
		} else {
			curClamped, _, curErr := opts.Library.ResolveClampedPresetForModel(modelID)
			if curErr != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_delete_failed", redact.Text(curErr.Error()))
				return
			}
			prevEffective = curClamped
		}
		opts.Library.EnsureLoadedPresetFrozen(modelID, prevEffective)
	}

	clearedIDs, rollbackDelete, err := store.DeleteWithRollbackAndIDs(modelID)
	if err != nil {
		if applyNow && modelID != "" && state == "loaded" && opts.Library != nil && !prevTracked {
			opts.Library.restoreLoadedPresetEntry(modelID, prevActive, prevTracked)
		}
		writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_delete_failed", redact.Text(err.Error()))
		return
	}
	deleted := len(clearedIDs) > 0

	appliedMode := "next_load"
	restartedOMLX := false
	reloadedModelID := ""
	if applyNow && modelID != "" && state == "loaded" {
		// Single-model preset reset restores ONLY this model's runtime limits
		// and reloads it, rolling back the deleted preset in strict order on
		// failure without resetting unrelated global daemon policies.
		restarted, applyErr := applyPresetAndReloadLoadedModel(
			r.Context(),
			opts,
			modelID,
			row,
			caps,
			nil,
			prevActive,
			prevTracked,
			prevEffective,
			rollbackDelete,
		)
		if applyErr != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "reset_preset_failed", redact.Text(applyErr.Error()))
			return
		}
		restartedOMLX = restarted
		appliedMode = "reloaded"
		reloadedModelID = modelID
	} else if applyNow && modelID == "" && opts.Library != nil {
		// Standalone HTTP handler (no Daemon OnResetDefaults wired): act as the
		// single transaction owner for clearing frozen loaded sessions and
		// reloading affected loaded managed models.
		omlxBackends := opts.Library.OMLXBackends()
		prevFrozen, hadFrozen := opts.Library.ClearAllLoadedPresets()
		prevOMLXCtxByBackend := make(map[*OMLXBackend]map[string]uint64, len(omlxBackends))
		hadOMLXCtx := false
		for _, omlx := range omlxBackends {
			if omlx == nil {
				continue
			}
			snapCtx := omlx.SnapshotModelContextPresets()
			prevOMLXCtxByBackend[omlx] = snapCtx
			for _, v := range snapCtx {
				if v > 0 {
					hadOMLXCtx = true
					break
				}
			}
			omlx.ClearAllModelContextPresets()
		}
		affected := make(map[string]struct{}, len(clearedIDs)+len(prevFrozen))
		for _, id := range clearedIDs {
			affected[id] = struct{}{}
		}
		for id, p := range prevFrozen {
			if p != nil && !p.IsEmpty() {
				affected[id] = struct{}{}
			}
		}
		for _, snapCtx := range prevOMLXCtxByBackend {
			for id, ctxVal := range snapCtx {
				if ctxVal > 0 {
					affected[id] = struct{}{}
				}
			}
		}
		if hadFrozen || hadOMLXCtx {
			deleted = true
		}
		var reloadTargets []string
		if snap := opts.Library.Snapshot(); snap != nil {
			for _, m := range snap.Models {
				if m.State != "loaded" {
					continue
				}
				if _, ok := affected[m.ID]; !ok {
					continue
				}
				_, _, mCaps, _ := resolveModelPresetContext(opts, m.ID, "")
				if mCaps.ReadOnly {
					continue
				}
				reloadTargets = append(reloadTargets, m.ID)
			}
		}
		slices.Sort(reloadTargets)
		reloadedAny := false
		rollbackGlobal := func(cause error) error {
			var rbErrs []error
			if rbErr := rollbackDelete(); rbErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("preset restore rollback: %w", rbErr))
			}
			opts.Library.RestoreLoadedPresets(prevFrozen)
			for omlx, snapCtx := range prevOMLXCtxByBackend {
				if omlx != nil {
					omlx.RestoreModelContextPresets(snapCtx)
				}
			}
			if reloadedAny {
				refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
				_ = opts.Library.Refresh(refreshCtx)
				cancel()
			}
			if piErr := opts.Library.SyncPiProfileStrict(); piErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("pi profile rollback sync: %w", piErr))
			}
			if len(rbErrs) > 0 {
				return fmt.Errorf("%w (rollback failed: %w)", cause, errors.Join(rbErrs...))
			}
			return cause
		}
		for _, targetID := range reloadTargets {
			if reloadErr := opts.Library.ReloadAndWaitLoaded(r.Context(), targetID, 25*time.Second); reloadErr != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "reset_defaults_failed", redact.Text(rollbackGlobal(reloadErr).Error()))
				return
			}
			reloadedAny = true
			if reloadedModelID == "" {
				reloadedModelID = targetID
			}
		}
		if len(reloadTargets) > 0 {
			appliedMode = "reloaded"
		}
		if deleted {
			refreshCtx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
			_ = opts.Library.Refresh(refreshCtx)
			cancel()
			if piErr := opts.Library.SyncPiProfileStrict(); piErr != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "reset_defaults_failed", redact.Text(rollbackGlobal(fmt.Errorf("sync Pi profile after global preset delete: %w", piErr)).Error()))
				return
			}
		}
	}
	writeLocalModelsControlOK(w, ModelPresetDeleteResponse{
		ModelID:         modelID,
		Deleted:         deleted,
		AppliedMode:     appliedMode,
		RestartedOMLX:   restartedOMLX,
		ReloadedModelID: reloadedModelID,
		Defaults:        defaults,
		Capabilities:    caps,
	})
}
