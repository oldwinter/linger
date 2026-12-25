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

	modelPresetsFileName        = "model-presets-lingerx.json"
	maxModelPresetsFileBytes    = 512 * 1024
	maxModelPresetBodyBytes     = 8 * 1024
	modelPresetRenameRetries    = 10
	modelPresetRenameRetryDelay = 25 * time.Millisecond

	// Hard server-side bounds preventing malformed presets from exhausting host
	// memory or passing invalid runtime values.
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
	// ErrReadOnlyEngine indicates a preset write was attempted against an
	// external or unmanaged inference engine that Linger must not restart.
	ErrReadOnlyEngine = errors.New("external read-only inference engine cannot be modified by Linger")

	presetByteSizePattern = regexp.MustCompile(`(?i)^\s*(\d+(?:\.\d+)?)\s*(mb|m|gb|g)\s*$`)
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
		return !managed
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

	return out, clamped, nil
}

// ModelPresetStore provides thread-safe, 0600 atomic persistence of per-model
// runtime presets under <stateDir>/local-models/model-presets-lingerx.json.
type ModelPresetStore struct {
	stateDir string
	now      func() time.Time
	mu       sync.Mutex
}

// NewModelPresetStore creates a store rooted at stateDir.
func NewModelPresetStore(stateDir string, now func() time.Time) *ModelPresetStore {
	if now == nil {
		now = time.Now
	}
	return &ModelPresetStore{
		stateDir: strings.TrimSpace(stateDir),
		now:      now,
	}
}

// Path returns the JSON file path managed by this store.
func (s *ModelPresetStore) Path() string {
	if s == nil {
		return ""
	}
	return ModelPresetsFilePath(s.stateDir)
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
		return doc, nil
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
	doc.UpdatedAt = s.now().UTC().Format(time.RFC3339Nano)
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')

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
	id := strings.TrimSpace(modelID)
	if !ValidModelID(id) {
		return ModelPreset{}, nil, errors.New("invalid local model identifier")
	}
	normalized, clamped, err := ClampAndValidateModelPreset(preset, caps)
	if err != nil {
		return ModelPreset{}, nil, err
	}
	if s == nil {
		return normalized, clamped, errors.New("model preset store is nil")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return ModelPreset{}, nil, err
	}
	if normalized.IsEmpty() {
		delete(doc.Presets, id)
	} else {
		normalized.UpdatedAt = s.now().UTC().Format(time.RFC3339Nano)
		doc.Presets[id] = normalized
	}
	if err := s.writeLocked(doc); err != nil {
		return ModelPreset{}, nil, err
	}
	return cloneModelPreset(normalized), clamped, nil
}

// Delete removes one model preset (or all presets when modelID is empty) and
// reports whether anything was removed.
func (s *ModelPresetStore) Delete(modelID string) (bool, error) {
	if s == nil {
		return false, nil
	}
	id := strings.TrimSpace(modelID)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return false, err
	}
	if id == "" {
		if len(doc.Presets) == 0 {
			return false, nil
		}
		doc.Presets = map[string]ModelPreset{}
		return true, s.writeLocked(doc)
	}
	if _, exists := doc.Presets[id]; !exists {
		return false, nil
	}
	delete(doc.Presets, id)
	return true, s.writeLocked(doc)
}

// SnapshotAndClear removes one model preset (or all presets when modelID is
// empty) and returns a restore callback so fail-closed reset flows can roll
// back cleanly on downstream reload failure.
func (s *ModelPresetStore) SnapshotAndClear(modelID string) (cleared bool, restore func() error, err error) {
	if s == nil {
		return false, func() error { return nil }, nil
	}
	id := strings.TrimSpace(modelID)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return false, func() error { return nil }, err
	}
	prev := ModelPresetFile{
		Version:   doc.Version,
		UpdatedAt: doc.UpdatedAt,
		Presets:   make(map[string]ModelPreset, len(doc.Presets)),
	}
	for k, v := range doc.Presets {
		prev.Presets[k] = cloneModelPreset(v)
	}
	if id == "" {
		if len(doc.Presets) == 0 {
			return false, func() error { return nil }, nil
		}
		doc.Presets = map[string]ModelPreset{}
	} else {
		if _, exists := doc.Presets[id]; !exists {
			return false, func() error { return nil }, nil
		}
		delete(doc.Presets, id)
	}
	if err := s.writeLocked(doc); err != nil {
		return false, func() error { return nil }, err
	}
	return true, func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.writeLocked(prev)
	}, nil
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

// loadModelPresetsMap reads the persisted presets file for stateDir without
// failing callers when the file does not exist or cannot be read.
func loadModelPresetsMap(stateDir string) map[string]ModelPreset {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	doc, err := NewModelPresetStore(stateDir, nil).List()
	if err != nil || len(doc.Presets) == 0 {
		return nil
	}
	return doc.Presets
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

// PresetStore returns the Library's ModelPresetStore rooted at its effective
// state directory.
func (l *Library) PresetStore() *ModelPresetStore {
	if l == nil {
		return nil
	}
	stateDir := l.effectiveStateDir()
	if stateDir == "" {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.presetStore != nil && l.presetStore.stateDir == stateDir {
		return l.presetStore
	}
	l.presetStore = NewModelPresetStore(stateDir, nil)
	return l.presetStore
}

// PresetForModel returns the saved preset for a catalog model ID if present.
func (l *Library) PresetForModel(modelID string) (ModelPreset, bool) {
	store := l.PresetStore()
	if store == nil {
		return ModelPreset{}, false
	}
	preset, ok, err := store.Get(modelID)
	if err != nil || !ok {
		return ModelPreset{}, false
	}
	return preset, true
}

// PresetForRuntimeModel resolves a saved preset from either a catalog model ID
// or a Pi runtime selector (`localmodels-lib-<slug>/<served>`).
func (l *Library) PresetForRuntimeModel(model string) (ModelPreset, bool) {
	if l == nil {
		return ModelPreset{}, false
	}
	trimmed := strings.TrimSpace(model)
	if trimmed == "" {
		return ModelPreset{}, false
	}
	if preset, ok := l.PresetForModel(trimmed); ok {
		return preset, true
	}
	normalized := NormalizeLocalPiModel(trimmed)
	var candidateIDs []string
	l.mu.Lock()
	if l.current != nil {
		for _, row := range l.current.Models {
			if row.ID == trimmed || sameLocalPiModel(row.PiModel, normalized) {
				candidateIDs = append(candidateIDs, row.ID)
			}
		}
	}
	for _, spec := range l.specs {
		if spec.Model == trimmed || sameLocalPiModel(spec.PiModel, normalized) {
			if spec.ModelID != "" {
				candidateIDs = append(candidateIDs, spec.ModelID)
			}
			if spec.Model != "" {
				candidateIDs = append(candidateIDs, spec.Model)
			}
		}
	}
	l.mu.Unlock()
	if _, served, ok := strings.Cut(normalized, "/"); ok && served != "" {
		candidateIDs = append(candidateIDs, served)
	}
	for _, id := range candidateIDs {
		if preset, ok := l.PresetForModel(id); ok {
			return preset, true
		}
	}
	return ModelPreset{}, false
}

// applyModelPresetBeforeOMLXLoad applies any saved preset for modelID to a
// managed oMLX backend immediately before loading the model. Restart-bound
// memory/KV cache limits are only restarted on manual loads to avoid fencing
// an active crash auto-restart worker.
func (l *Library) applyModelPresetBeforeOMLXLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	allowRestart bool,
) error {
	omlx, ok := backend.(*OMLXBackend)
	if !ok || omlx == nil || !omlx.IsManaged() {
		return nil
	}
	preset, found := l.PresetForModel(modelID)
	if !found || preset.IsEmpty() {
		return nil
	}
	return omlx.ApplyPresetBeforeLoad(ctx, l.environment, preset, allowRestart)
}

// ModelPresetsHTTPOptions configures the /v1/local-models/presets control
// socket handler.
type ModelPresetsHTTPOptions struct {
	StateDir        string
	Library         *Library
	BaseEnv         map[string]string
	OnResetDefaults func(ctx context.Context, modelID string) (ResetDefaultsResponse, error)
	Now             func() time.Time
}

type putModelPresetRequest struct {
	ModelID  string       `json:"model_id"`
	Engine   string       `json:"engine,omitempty"`
	Managed  *bool        `json:"managed,omitempty"`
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
	resolveStore := func() *ModelPresetStore {
		if strings.TrimSpace(opts.StateDir) != "" {
			return NewModelPresetStore(opts.StateDir, nowFn)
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

func resolveModelPresetContext(
	opts ModelPresetsHTTPOptions,
	modelID string,
	engineHint string,
	managedHint *bool,
) (row *wire.LocalModel, totalMemBytes uint64, caps ModelPresetCapabilities, defaults ModelPreset) {
	var (
		resolvedEngine  = NormalizePresetEngine(engineHint)
		resolvedManaged = true
		modelContext    uint64
		omlx            *OMLXBackend
	)
	if managedHint != nil {
		resolvedManaged = *managedHint
	}
	if opts.Library != nil {
		omlx = opts.Library.OMLXBackend()
		if omlx != nil && omlx.Config().TotalMemoryBytes > 0 {
			totalMemBytes = omlx.Config().TotalMemoryBytes
		}
		if snap := opts.Library.Snapshot(); snap != nil {
			if totalMemBytes == 0 && snap.Host != nil && snap.Host.RamTotalBytes > 0 {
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
	}
	if row != nil {
		if row.Engine != "" {
			resolvedEngine = NormalizePresetEngine(row.Engine)
		}
		if row.ContextTokens > 0 {
			modelContext = row.ContextTokens
		}
		if resolvedEngine == EngineOMLX {
			if omlx != nil {
				resolvedManaged = omlx.IsManaged()
			} else if managedHint == nil {
				resolvedManaged = false
			}
		} else if resolvedEngine == "ollama" || resolvedEngine == "lmstudio" || resolvedEngine == "vllm" || resolvedEngine == "omlx_attached" {
			resolvedManaged = false
		} else if managedHint == nil {
			resolvedManaged = true
		}
	} else if resolvedEngine == "ollama" || resolvedEngine == "lmstudio" || resolvedEngine == "vllm" || resolvedEngine == "omlx_attached" {
		resolvedManaged = false
	} else if resolvedEngine == EngineOMLX && managedHint == nil && omlx != nil {
		resolvedManaged = omlx.IsManaged()
	}

	caps = ResolveModelPresetCapabilities(resolvedEngine, resolvedManaged, totalMemBytes, modelContext, modelID)
	defaults = computeModelPresetDefaults(modelID, row, caps, totalMemBytes, omlx)
	return row, totalMemBytes, caps, defaults
}

func computeModelPresetDefaults(
	modelID string,
	row *wire.LocalModel,
	caps ModelPresetCapabilities,
	totalMemBytes uint64,
	omlx *OMLXBackend,
) ModelPreset {
	defaultCtx := defaultLocalContext
	if row != nil && row.ContextTokens > 0 {
		defaultCtx = row.ContextTokens
	} else if caps.Engine == EngineOMLX {
		defaultCtx = defaultOMLXContextTokens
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
		if omlx != nil && totalMemBytes == 0 {
			guard = AdaptiveOMLXMemoryGuard(omlx.Config().TotalMemoryBytes)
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
		writeLocalModelsControlOK(w, ModelPresetsListView{
			Version:   doc.Version,
			UpdatedAt: doc.UpdatedAt,
			Presets:   doc.Presets,
		})
		return
	}
	if !ValidModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid local model identifier.")
		return
	}
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, q.Get("engine"), parseOptionalBoolQuery(q.Get("managed")))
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
			if normErr == nil && !normalized.IsEmpty() {
				normalized.UpdatedAt = saved.UpdatedAt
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
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, req.Engine, req.Managed)
	if caps.ReadOnly {
		writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; copy the reference configuration instead.")
		return
	}
	incoming := extractPresetPayload(req)
	saved, clamped, err := store.Set(modelID, incoming, caps)
	if err != nil {
		if errors.Is(err, ErrReadOnlyEngine) {
			writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", err.Error())
			return
		}
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_preset", redact.Text(err.Error()))
		return
	}

	state := "idle"
	if row != nil && strings.TrimSpace(row.State) != "" {
		state = row.State
	}
	appliedMode := "next_load"
	restartedOMLX := false
	reloadedModelID := ""

	if req.ApplyNow && state == "loaded" && opts.Library != nil {
		if omlx := opts.Library.OMLXBackend(); omlx != nil && caps.Engine == EngineOMLX && omlx.IsManaged() && omlx.HandlesModel(*row) {
			if saved.ContextLength != nil {
				omlx.SetMaxContextTokens(*saved.ContextLength)
			}
			needsRestart, patch := buildOMLXRestartPatchFromPreset(omlx.CurrentRestartTuning(), saved)
			if needsRestart {
				restartCtx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
				err := omlx.ApplyRuntimeRestartTuning(restartCtx, opts.BaseEnv, patch, OMLXRestartTuningOptions{})
				cancel()
				if err != nil {
					writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(err.Error()))
					return
				}
				restartedOMLX = true
			}
		}
		if err := opts.Library.ReloadAndWaitLoaded(r.Context(), modelID, 25*time.Second); err != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "reload_failed", redact.Text(err.Error()))
			return
		}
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
	managedHint := parseOptionalBoolQuery(r.URL.Query().Get("managed"))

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
				Managed  *bool  `json:"managed"`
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
			if managedHint == nil {
				managedHint = body.Managed
			}
		}
	}
	if modelID != "" && !ValidModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid local model identifier.")
		return
	}
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, engineHint, managedHint)
	deleted, err := store.Delete(modelID)
	if err != nil {
		writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_delete_failed", redact.Text(err.Error()))
		return
	}
	appliedMode := "next_load"
	restartedOMLX := false
	reloadedModelID := ""
	if applyNow && row != nil && row.State == "loaded" {
		if opts.OnResetDefaults != nil {
			res, resetErr := opts.OnResetDefaults(r.Context(), modelID)
			if resetErr != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "reset_defaults_failed", redact.Text(resetErr.Error()))
				return
			}
			restartedOMLX = res.RestartedOMLX
			reloadedModelID = res.ReloadedModelID
			if reloadedModelID != "" || restartedOMLX {
				appliedMode = "reloaded"
			}
		} else if opts.Library != nil {
			if err := opts.Library.ReloadAndWaitLoaded(r.Context(), modelID, 25*time.Second); err != nil {
				writeLocalModelsControlError(w, http.StatusInternalServerError, "reload_failed", redact.Text(err.Error()))
				return
			}
			appliedMode = "reloaded"
			reloadedModelID = modelID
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

func buildOMLXRestartPatchFromPreset(current OMLXRestartTuning, preset ModelPreset) (bool, OMLXRestartTuningPatch) {
	var (
		patch        OMLXRestartTuningPatch
		needsRestart bool
	)
	if preset.MemoryGuardGB != nil && *preset.MemoryGuardGB > 0 && *preset.MemoryGuardGB != current.MemoryGuardGB {
		v := *preset.MemoryGuardGB
		patch.MemoryGuardGB = &v
		needsRestart = true
	}
	if hot := strings.TrimSpace(preset.HotCacheMaxSize); hot != "" && !strings.EqualFold(hot, current.HotCacheMaxSize) {
		patch.HotCacheMaxSize = &hot
		needsRestart = true
	}
	if ssd := strings.TrimSpace(preset.PagedSSDCacheMaxSize); ssd != "" && !strings.EqualFold(ssd, current.PagedSSDCacheMaxSize) {
		patch.PagedSSDCacheMaxSize = &ssd
		needsRestart = true
	}
	return needsRestart, patch
}
