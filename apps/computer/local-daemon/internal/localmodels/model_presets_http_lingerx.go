package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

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
	// StandaloneIsVLM is used only in tests without a Library to declare that
	// the requested model is a vision-language model (VLM). Production callers
	// always derive VLM capability from Library snapshot metadata.
	StandaloneIsVLM bool
	// StandaloneHasActiveLoRA, StandaloneMoEOffloadEnabled, and
	// StandaloneHasActiveSpeculative are used only in standalone tests without a
	// Library to exercise bidirectional DFlash/MTP mutual-exclusion guards.
	StandaloneHasActiveLoRA        bool
	StandaloneMoEOffloadEnabled    bool
	StandaloneHasActiveSpeculative bool
	// HostPlatform and HostArch optionally override runtime.GOOS / runtime.GOARCH
	// in cross-platform tests for oMLX Wave 2 endpoints.
	HostPlatform string
	HostArch     string
	// ActiveForegroundChatCount optionally reports active foreground chat turns
	// beyond Library.ActiveInferenceLeaseCount() for OM6 benchmark exclusivity.
	ActiveForegroundChatCount func() int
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
	KVCacheCompression   string   `json:"kv_cache_compression,omitempty"`
	SkipVisionEncoder    *bool    `json:"skip_vision_encoder,omitempty"`
	GPUPowerLimitW       *int     `json:"gpu_power_limit_w,omitempty"`
	ThinkingBudgetTokens *int     `json:"thinking_budget_tokens,omitempty"`
	SpeculativeDecoding  string   `json:"speculative_decoding,omitempty"`
	SpeculativeDrafter   string   `json:"speculative_drafter,omitempty"`
	LoRAAdapter          string   `json:"lora_adapter,omitempty"`
	MoEOffloadEnabled    *bool    `json:"moe_offload_enabled,omitempty"`
	AdditionalAliases    []string `json:"additional_aliases,omitempty"`
}

func isLocalModelRowVLM(row *wire.LocalModel) bool {
	if row == nil {
		return false
	}
	if row.Vision {
		return true
	}
	for _, capName := range row.Capabilities {
		if strings.EqualFold(strings.TrimSpace(capName), "vision") {
			return true
		}
	}
	return false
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
	omlxWave2Handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:                   opts.Library,
		HostPlatform:              opts.HostPlatform,
		HostArch:                  opts.HostArch,
		ActiveForegroundChatCount: opts.ActiveForegroundChatCount,
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/local-models/omlx/") {
			omlxWave2Handler.ServeHTTP(w, r)
			return
		}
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
// a Library is configured, and ambiguous multi-producer model IDs always fail
// closed as read-only regardless of backend registration order.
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
		ambiguous       bool
	)
	if opts.Library != nil {
		ambiguous = opts.Library.IsAmbiguousModelID(modelID)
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
		if !ambiguous {
			omlx = opts.Library.omlxBackendForModel(modelID, row)
		}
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
		if ambiguous {
			resolvedEngine = NormalizePresetEngine(row.Engine)
			resolvedManaged = false
		} else {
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
		}
	} else {
		resolvedEngine = NormalizePresetEngine(engineHint)
		if opts.Library != nil {
			resolvedManaged = false
			if !ambiguous && resolvedEngine == EngineOMLX && omlx != nil {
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
				resolvedManaged = false
			}
		}
	}

	caps = ResolveModelPresetCapabilities(resolvedEngine, resolvedManaged, totalMemBytes, modelContext, modelID)
	isVLM := isLocalModelRowVLM(row)
	if !isVLM && opts.Library == nil && opts.StandaloneIsVLM {
		isVLM = true
	}
	caps = ApplyModelVisionCapability(caps, isVLM)
	if opts.Library == nil {
		caps = ApplyModelOMLXConflictCapabilities(caps, opts.StandaloneHasActiveLoRA, opts.StandaloneMoEOffloadEnabled)
		if opts.StandaloneHasActiveSpeculative {
			caps.HasActiveSpeculative = true
		}
	}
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
	if caps.SupportsKVCacheCompression {
		out.KVCacheCompression = ModelPresetKVCacheCompressionOff
	}
	if caps.SupportsSkipVisionEncoder {
		v := false
		out.SkipVisionEncoder = &v
	}
	if caps.SupportsSpeculativeDecoding {
		out.SpeculativeDecoding = ModelPresetSpeculativeDecodingOff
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
	if strings.TrimSpace(override.KVCacheCompression) != "" {
		eff.KVCacheCompression = override.KVCacheCompression
	}
	if override.SkipVisionEncoder != nil {
		v := *override.SkipVisionEncoder
		eff.SkipVisionEncoder = &v
	}
	if override.GPUPowerLimitW != nil {
		v := *override.GPUPowerLimitW
		eff.GPUPowerLimitW = &v
	}
	if override.ThinkingBudgetTokens != nil {
		v := *override.ThinkingBudgetTokens
		eff.ThinkingBudgetTokens = &v
	}
	if override.SpeculativeDecoding != "" {
		eff.SpeculativeDecoding = override.SpeculativeDecoding
	}
	if override.SpeculativeDrafter != "" {
		eff.SpeculativeDrafter = override.SpeculativeDrafter
	}
	if eff.SpeculativeDecoding == "" || eff.SpeculativeDecoding == ModelPresetSpeculativeDecodingOff {
		eff.SpeculativeDrafter = ""
	}
	if override.LoRAAdapter != "" {
		eff.LoRAAdapter = override.LoRAAdapter
	}
	if override.MoEOffloadEnabled != nil {
		v := *override.MoEOffloadEnabled
		eff.MoEOffloadEnabled = &v
	}
	if len(override.AdditionalAliases) > 0 {
		eff.AdditionalAliases = cloneStringSlice(override.AdditionalAliases)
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
				// Never expose presets for discovered external or ambiguous engines.
				continue
			}
			clampCaps := caps
			if clampCaps.ReadOnly {
				// Off-snapshot entry in the list view: clamp against safe host
				// bounds without exposing raw unclamped values from disk.
				fallbackEngine := "llama.cpp"
				if rawPreset.MemoryGuardGB != nil ||
					strings.TrimSpace(rawPreset.HotCacheMaxSize) != "" ||
					strings.TrimSpace(rawPreset.PagedSSDCacheMaxSize) != "" ||
					rawPreset.HasOMLXV2Settings() {
					fallbackEngine = EngineOMLX
				}
				clampCaps = ResolveModelPresetCapabilities(fallbackEngine, true, totalMemBytes, 0, id)
				if rawPreset.SkipVisionEncoder != nil {
					clampCaps = ApplyModelVisionCapability(clampCaps, true)
				}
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
				caps = ApplyModelOMLXConflictCapabilities(
					caps,
					normalized.LoRAAdapter != "",
					normalized.MoEOffloadEnabled != nil && *normalized.MoEOffloadEnabled,
				)
			}
		}
	}
	var degradedCaps []string
	var unsupportedFields []string
	if opts.Library != nil && caps.Engine == EngineOMLX && caps.Managed {
		if omlx := opts.Library.omlxBackendForModel(modelID, row); omlx != nil {
			degradedCaps = omlx.DegradedPresetCapabilities()
			if len(degradedCaps) > 0 {
				unsupportedFields = slices.Clone(degradedCaps)
			}
		}
	}
	kvNotice := ""
	if caps.SupportsKVCacheCompression && savedPtr != nil && savedPtr.KVCacheCompression != "" {
		kvNotice = omlxKVCacheCompressionReloadNoteText
	}
	writeLocalModelsControlOK(w, ModelPresetView{
		ModelID:                  modelID,
		ModelState:               state,
		HasCustomPreset:          savedPtr != nil,
		Preset:                   savedPtr,
		Defaults:                 defaults,
		Effective:                mergeEffectivePreset(defaults, savedPtr),
		Capabilities:             caps,
		DegradedCapabilities:     degradedCaps,
		UnsupportedFields:        unsupportedFields,
		KVCacheCompressionNotice: kvNotice,
	})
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
		if _, alreadyTracked := opts.Library.SnapshotLoadedPresetEntry(row.ID); alreadyTracked {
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

func writeOMLXApplyPresetError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrSpeculativeLoRAConflict):
		writeLocalModelsControlError(w, http.StatusConflict, "speculative_lora_conflict", err.Error())
	case errors.Is(err, ErrSpeculativeMoEOffloadConflict):
		writeLocalModelsControlError(w, http.StatusConflict, "speculative_moe_offload_conflict", err.Error())
	case errors.Is(err, ErrMutuallyExclusivePrerequisiteRejected):
		writeLocalModelsControlError(w, http.StatusConflict, "mutually_exclusive_prerequisite_rejected", err.Error())
	case errors.Is(err, ErrSpeculativeConflictStateUnknown):
		writeLocalModelsControlError(w, http.StatusServiceUnavailable, "speculative_conflict_check_unavailable", err.Error())
	default:
		writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(err.Error()))
	}
}

func revalidateOMLXLiveConflictsForGeneration(
	ctx context.Context,
	omlx *OMLXBackend,
	modelID string,
	baseCaps ModelPresetCapabilities,
	target *ModelPreset,
) (ModelPresetCapabilities, uint64, bool, error) {
	if target == nil || target.IsEmpty() || !presetEnablesMutuallyExclusiveFeature(*target) {
		return baseCaps, omlx.CurrentProcessGeneration(), false, nil
	}
	snap := omlx.ProbeModelLiveConflicts(ctx, modelID)
	freshCaps := baseCaps
	freshCaps.HasActiveLoRA = false
	freshCaps.MoEOffloadEnabled = false
	freshCaps.HasActiveSpeculative = false
	freshCaps.LiveConflictsUnknown = false
	freshCaps.LiveConflictsUnknownReason = ""
	freshCaps = ApplyModelOMLXLiveConflictSnapshot(freshCaps, snap, true)
	if _, _, valErr := ClampAndValidateModelPreset(*target, freshCaps); valErr != nil {
		return freshCaps, snap.ProcessGeneration, snap.Readable, valErr
	}
	return freshCaps, snap.ProcessGeneration, true, nil
}

func applyPresetAndReloadLoadedModel(
	ctx context.Context,
	opts ModelPresetsHTTPOptions,
	modelID string,
	row *wire.LocalModel,
	caps ModelPresetCapabilities,
	targetPreset *ModelPreset,
	prevEffective *ModelPreset,
	explicitClears OMLXV2ExplicitClears,
	validatedGen uint64,
	hasValidatedGen bool,
	updateDisk func(ModelPreset) (ModelPreset, error),
	rollbackDisk func() (superseded bool, err error),
) (restartedOMLX bool, savedAfterDegrade *ModelPreset, v2Report OMLXSettingsApplyReport, err error) {
	if opts.Library == nil {
		if rollbackDisk != nil {
			_, _ = rollbackDisk()
		}
		return false, nil, OMLXSettingsApplyReport{}, errors.New("local model library is unavailable to reload model")
	}
	var (
		omlx               *OMLXBackend
		isManagedOMLXRow   bool
		prevModelCtx       uint64
		activeCtxGen       uint64
		omlxTx             *OMLXTuningTx
		omlxCfgChangedHere bool
		appliedV2Groups    []string
		reloadStarted      bool
		reloadRes          PresetReloadResult
		reloadSucceeded    bool
	)
	if o := opts.Library.omlxBackendForModel(modelID, row); o != nil && caps.Engine == EngineOMLX && o.IsManaged() && (row == nil || o.HandlesModel(*row)) {
		omlx = o
		isManagedOMLXRow = true
	}

	rollbackAll := func(cause error) error {
		var rbErrs []error
		// Strict unified rollback order:
		// 1. Restore version-guarded persisted presets on disk FIRST so no
		//    subsequent Refresh or Pi sync can observe the rejected write.
		if rollbackDisk != nil {
			if _, diskErr := rollbackDisk(); diskErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("preset file rollback: %w", diskErr))
			}
		}
		// 2. Keep an explicit frozen snapshot of the loaded model's prior
		//    effective preset (including explicit nil for clean defaults)
		//    unless a concurrent explicit unload or fresh load superseded this
		//    attempt's generation token.
		restoredFrozen := false
		if !reloadStarted {
			opts.Library.FreezeLoadedPreset(modelID, prevEffective)
			restoredFrozen = true
		} else if !reloadRes.Superseded {
			restoredFrozen = opts.Library.RestoreLoadedPresetEntryIfGen(
				modelID,
				reloadRes.PresetGen,
				reloadRes.PresetGen == 0,
				prevEffective,
				true,
			)
		}
		rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), 35*time.Second)
		defer rbCancel()
		omlxRolledBack := false
		if isManagedOMLXRow {
			if activeCtxGen != 0 {
				omlx.RestoreModelContextPresetIfGen(modelID, activeCtxGen, prevModelCtx)
			}
			// Restore shared oMLX process tuning/metadata ONLY if this
			// transaction still holds its committed tuningEpoch; if a
			// concurrent Library.Act(ActionLoad) on a sibling model has since
			// taken ownership of the shared backend, leave the newer owner's
			// process limits and metadata untouched.
			if omlxTx.HasMutation() {
				rolledBack, rbErr := omlx.RollbackTuningTx(
					rbCtx,
					opts.BaseEnv,
					omlxTx,
					opts.OMLXRestartOptions,
				)
				if rbErr != nil {
					rbErrs = append(rbErrs, fmt.Errorf("omlx runtime rollback: %w", rbErr))
				}
				omlxRolledBack = rolledBack
			}
			if len(appliedV2Groups) > 0 {
				restoreReport, v2RbErr := omlx.CompensateModelPresetV2Groups(rbCtx, modelID, prevEffective, appliedV2Groups)
				if v2RbErr != nil {
					rbErrs = append(rbErrs, fmt.Errorf("omlx v2 settings rollback (reconciliation required): %w", v2RbErr))
				} else if restoreReport.Degraded || len(restoreReport.UnsupportedFields) > 0 {
					rbErrs = append(rbErrs, fmt.Errorf("omlx v2 settings rollback degraded/unconfirmed for %v (reconciliation required)", restoreReport.UnsupportedFields))
				}
			}
		}
		// Refresh snapshot when reload/restart mutated cached specs so Pi sync
		// observes the restored context window.
		if reloadSucceeded || (omlxCfgChangedHere && omlxRolledBack) {
			refreshCtx, cancel := context.WithTimeout(rbCtx, 5*time.Second)
			_ = opts.Library.Refresh(refreshCtx)
			cancel()
		}
		// 3. Sync Pi strictly with the explicit frozen entry for modelID when
		//    this rollback still owns the session so disk fallback cannot leak
		//    a rejected or newer deferred value into models.json.
		if stateDir := opts.Library.effectiveStateDir(); stateDir != "" {
			rbActive := opts.Library.activeLoadedPresetsSnapshot()
			if restoredFrozen {
				if rbActive == nil {
					rbActive = make(map[string]*ModelPreset, 1)
				}
				rbActive[modelID] = cloneModelPresetPtr(prevEffective)
			}
			if piErr := opts.Library.syncLocalPiProfileStrict(stateDir, opts.Library.Specs(), rbActive); piErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("pi profile rollback sync: %w", piErr))
			}
		}
		if len(rbErrs) > 0 {
			return fmt.Errorf("%w (rollback failed: %w)", cause, errors.Join(rbErrs...))
		}
		return cause
	}

	var (
		preAppliedOMLX      bool
		preAppliedOMLXEpoch uint64
	)
	effectiveTarget := cloneModelPresetPtr(targetPreset)
	if isManagedOMLXRow {
		if omlx.NeedsManagedRecovery() {
			if recErr := omlx.EnsureManagedProcessReady(ctx); recErr != nil {
				return false, nil, OMLXSettingsApplyReport{}, rollbackAll(recErr)
			}
		}
		applyRes, applyErr := omlx.ApplyEffectivePresetBeforeLoadWithToken(ctx, opts.BaseEnv, modelID, effectiveTarget, true, opts.OMLXRestartOptions)
		if applyErr != nil {
			return false, nil, OMLXSettingsApplyReport{}, rollbackAll(applyErr)
		}
		prevModelCtx = applyRes.PrevModelCtx
		activeCtxGen = applyRes.CtxGen
		omlxCfgChangedHere = applyRes.CfgChanged
		if applyRes.Mutated {
			omlxTx = &OMLXTuningTx{}
			omlxTx.Record(applyRes)
		}
		preAppliedOMLX = applyRes.Applied
		preAppliedOMLXEpoch = applyRes.Epoch

		// Bind live conflict validation GET and settings PUT to ONE explicit
		// processGeneration: stable saves keep strictly 1 GET, while any
		// recovery or tuning restart that advances generation MUST revalidate
		// live conflicts on the new generation before issuing PUT.
		needsConflictPin := effectiveTarget != nil && presetEnablesMutuallyExclusiveFeature(*effectiveTarget)
		pinnedGen := validatedGen
		hasPinnedGen := hasValidatedGen && needsConflictPin
		if needsConflictPin && (!hasPinnedGen || applyRes.CfgChanged || omlx.CurrentProcessGeneration() != pinnedGen) {
			freshCaps, nextGen, nextPinned, revalErr := revalidateOMLXLiveConflictsForGeneration(ctx, omlx, modelID, caps, effectiveTarget)
			if revalErr != nil {
				return false, nil, OMLXSettingsApplyReport{}, rollbackAll(revalErr)
			}
			caps = freshCaps
			pinnedGen = nextGen
			hasPinnedGen = nextPinned
		}

		settingsReport, settingsErr := omlx.ApplyModelPresetV2SettingsForGeneration(ctx, modelID, effectiveTarget, prevEffective, explicitClears, pinnedGen, hasPinnedGen)
		if errors.Is(settingsErr, errOMLXGenerationChanged) && needsConflictPin {
			_, nextGen, nextPinned, revalErr := revalidateOMLXLiveConflictsForGeneration(ctx, omlx, modelID, caps, effectiveTarget)
			if revalErr != nil {
				return false, nil, settingsReport, rollbackAll(revalErr)
			}
			pinnedGen = nextGen
			hasPinnedGen = nextPinned
			settingsReport, settingsErr = omlx.ApplyModelPresetV2SettingsForGeneration(ctx, modelID, effectiveTarget, prevEffective, explicitClears, pinnedGen, hasPinnedGen)
		}
		if len(settingsReport.AppliedGroups) > 0 {
			appliedV2Groups = appendUniqueSorted(appliedV2Groups, settingsReport.AppliedGroups...)
		} else if len(settingsReport.AppliedFields) > 0 {
			appliedV2Groups = appendUniqueSorted(appliedV2Groups, settingsReport.AppliedFields...)
		}
		if settingsErr != nil {
			return false, nil, settingsReport, rollbackAll(settingsErr)
		}
		v2Report = settingsReport
		if settingsReport.Degraded {
			// Clear (never fallback-restore) unsupported fields on older-oMLX
			// degradation and durably persist the stripped subset under the
			// active transaction BEFORE reloading so disk and runtime cannot diverge.
			var base ModelPreset
			if effectiveTarget != nil {
				base = *effectiveTarget
			}
			stripped := StripUnsupportedPresetFields(base, nil, settingsReport.UnsupportedFields)
			if updateDisk != nil {
				updated, persistErr := updateDisk(stripped)
				if persistErr != nil {
					return false, nil, settingsReport, rollbackAll(fmt.Errorf("persist degraded preset: %w", persistErr))
				}
				copied := cloneModelPreset(updated)
				savedAfterDegrade = &copied
				stripped = updated
			}
			if stripped.IsEmpty() {
				effectiveTarget = nil
			} else {
				effectiveTarget = &stripped
			}
		}
	}

	// Bind the immutable effectiveTarget and pre-applied oMLX boolean + epoch
	// (including epoch == 0 on no-op pre-apply) directly to this reload so
	// waiting on a prior load reservation can never cause this attempt to load
	// a newer deferred disk write or clobber a newer sibling ActionLoad owner.
	reloadStarted = true
	res, err := opts.Library.reloadAndWaitLoadedWithPreApplied(ctx, modelID, 25*time.Second, effectiveTarget, preAppliedOMLX, preAppliedOMLXEpoch)
	reloadRes = res
	if isManagedOMLXRow {
		if ctxGen := res.OMLXCtxGen[omlx]; ctxGen != 0 {
			activeCtxGen = ctxGen
		}
		if tok, ok := res.OMLXTuning[omlx]; ok && tok.Mutated {
			if omlxTx == nil {
				omlxTx = &OMLXTuningTx{}
			}
			omlxTx.Record(tok)
			if tok.CfgChanged {
				omlxCfgChangedHere = true
			}
		}
	}
	if err != nil {
		return false, nil, v2Report, rollbackAll(err)
	}
	reloadSucceeded = true

	// Explicit immediate apply MUST verify that Pi models.json and the preset
	// max_tokens tracker synced cleanly; propagate any error with full rollback.
	if stateDir := opts.Library.effectiveStateDir(); stateDir != "" {
		if piErr := opts.Library.syncLocalPiProfileStrict(stateDir, opts.Library.Specs(), opts.Library.activeLoadedPresetsSnapshot()); piErr != nil {
			return false, nil, v2Report, rollbackAll(fmt.Errorf("sync Pi profile after reload: %w", piErr))
		}
	}
	if isManagedOMLXRow && activeCtxGen != 0 {
		omlx.ReleaseZeroContextPresetToken(modelID, activeCtxGen)
	}
	return omlxCfgChangedHere, savedAfterDegrade, v2Report, nil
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
	if opts.Library != nil && opts.Library.IsAmbiguousModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "ambiguous_model_id", "Model identifier is served by multiple backends; resolve the duplicate model ID before modifying presets.")
		return
	}
	incoming, presence, explicitClears, patchErr := parsePutModelPresetPatch(raw, req)
	if patchErr != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_preset", redact.Text(patchErr.Error()))
		return
	}
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, req.Engine)
	var (
		validatedConflictGen    uint64
		hasValidatedConflictGen bool
	)
	enrichLiveSpeculativeConflicts := func() {
		validatedConflictGen = 0
		hasValidatedConflictGen = false
		if opts.Library == nil || caps.Engine != EngineOMLX || !caps.Managed || caps.ReadOnly {
			return
		}
		var existing ModelPreset
		if stored, found, gErr := store.Get(modelID); gErr == nil && found {
			existing = stored
		}
		preview := mergeModelPresetPatch(existing, incoming, presence)
		if !presetEnablesMutuallyExclusiveFeature(preview) {
			return
		}
		omlx := opts.Library.omlxBackendForModel(modelID, row)
		if omlx == nil {
			if req.ApplyNow {
				caps.LiveConflictsUnknown = true
				caps.LiveConflictsUnknownReason = OMLXDegradeReasonNotRunning
			}
			return
		}
		if omlx.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(omlx.BaseURL()) == "" {
			if req.ApplyNow {
				caps.LiveConflictsUnknown = true
				caps.LiveConflictsUnknownReason = OMLXDegradeReasonNotRunning
			}
			return
		}
		snap := omlx.ProbeModelLiveConflicts(r.Context(), modelID)
		caps = ApplyModelOMLXLiveConflictSnapshot(caps, snap, true)
		if snap.Readable {
			validatedConflictGen = snap.ProcessGeneration
			hasValidatedConflictGen = true
		}
	}
	if presenceErr := validateOMLXV2FieldPresence(presence, caps); presenceErr != nil {
		switch {
		case errors.Is(presenceErr, ErrNonVLMSkipVisionEncoder):
			writeLocalModelsControlError(w, http.StatusBadRequest, "non_vlm_skip_vision_encoder", presenceErr.Error())
		default:
			writeLocalModelsControlError(w, http.StatusBadRequest, "unsupported_preset_field", presenceErr.Error())
		}
		return
	}
	if caps.ReadOnly {
		writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; copy the reference configuration instead.")
		return
	}

	// Serialize all immediate apply operations across the physical state
	// directory BEFORE capturing pre-tx baselines, probing live settings, or
	// writing disk so concurrent immediate PUTs/resets can never race over the
	// shared oMLX process or duplicate live settings probes.
	if req.ApplyNow {
		releaseTx, txErr := store.AcquireModelImmediateTx(r.Context(), modelID)
		if txErr != nil {
			writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(txErr.Error()))
			return
		}
		defer releaseTx()
		if opts.Library != nil && opts.Library.IsAmbiguousModelID(modelID) {
			writeLocalModelsControlError(w, http.StatusBadRequest, "ambiguous_model_id", "Model identifier is served by multiple backends; resolve the duplicate model ID before modifying presets.")
			return
		}
		row, _, caps, defaults = resolveModelPresetContext(opts, modelID, req.Engine)
		if presenceErr := validateOMLXV2FieldPresence(presence, caps); presenceErr != nil {
			switch {
			case errors.Is(presenceErr, ErrNonVLMSkipVisionEncoder):
				writeLocalModelsControlError(w, http.StatusBadRequest, "non_vlm_skip_vision_encoder", presenceErr.Error())
			default:
				writeLocalModelsControlError(w, http.StatusBadRequest, "unsupported_preset_field", presenceErr.Error())
			}
			return
		}
		if caps.ReadOnly {
			writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; copy the reference configuration instead.")
			return
		}
		if opts.Library != nil && caps.Engine == EngineOMLX && caps.Managed {
			if omlx := opts.Library.omlxBackendForModel(modelID, row); omlx != nil && omlx.NeedsManagedRecovery() {
				if recErr := omlx.EnsureManagedProcessReady(r.Context()); recErr != nil {
					writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(recErr.Error()))
					return
				}
			}
		}
		enrichLiveSpeculativeConflicts()
	} else {
		enrichLiveSpeculativeConflicts()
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
		prevActive, prevTracked = opts.Library.SnapshotLoadedPresetEntry(modelID)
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

	if presence.AdditionalAliases && len(incoming.AdditionalAliases) > 0 {
		if _, aliasErr := ValidateOMLXAdditionalAliases(incoming.AdditionalAliases, modelID); aliasErr != nil {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_additional_aliases", aliasErr.Error())
			return
		}
	}
	patchTx, err := store.PatchWithTx(modelID, incoming, presence, caps)
	if err != nil {
		switch {
		case errors.Is(err, ErrReadOnlyEngine):
			writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", err.Error())
		case errors.Is(err, ErrNonVLMSkipVisionEncoder):
			writeLocalModelsControlError(w, http.StatusBadRequest, "non_vlm_skip_vision_encoder", err.Error())
		case errors.Is(err, ErrUnsupportedOMLXPresetField):
			writeLocalModelsControlError(w, http.StatusBadRequest, "unsupported_preset_field", err.Error())
		case errors.Is(err, ErrInvalidOMLXAdditionalAliases), errors.Is(err, ErrDuplicateOMLXAlias), errors.Is(err, ErrTooManyOMLXAliases):
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_additional_aliases", err.Error())
		case errors.Is(err, ErrSpeculativeLoRAConflict):
			writeLocalModelsControlError(w, http.StatusConflict, "speculative_lora_conflict", err.Error())
		case errors.Is(err, ErrSpeculativeMoEOffloadConflict):
			writeLocalModelsControlError(w, http.StatusConflict, "speculative_moe_offload_conflict", err.Error())
		case errors.Is(err, ErrSpeculativeConflictStateUnknown):
			writeLocalModelsControlError(w, http.StatusServiceUnavailable, "speculative_conflict_check_unavailable", err.Error())
		case errors.Is(err, ErrModelPresetsTooLarge):
			writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "payload_too_large", err.Error())
		default:
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_preset", redact.Text(err.Error()))
		}
		return
	}
	defer patchTx.Finish()

	saved := patchTx.Saved
	prevSavedPtr := patchTx.PrevSaved
	clamped := patchTx.Clamped

	appliedMode := "next_load"
	restartedOMLX := false
	reloadedModelID := ""
	var v2Report OMLXSettingsApplyReport

	if req.ApplyNow && state == "loaded" && opts.Library != nil {
		var targetPtr *ModelPreset
		if !saved.IsEmpty() {
			copied := cloneModelPreset(saved)
			targetPtr = &copied
		}
		restarted, degradedSaved, settingsReport, applyErr := applyPresetAndReloadLoadedModel(
			r.Context(),
			opts,
			modelID,
			row,
			caps,
			targetPtr,
			prevEffective,
			explicitClears,
			validatedConflictGen,
			hasValidatedConflictGen,
			patchTx.Update,
			patchTx.Rollback,
		)
		if applyErr != nil {
			writeOMLXApplyPresetError(w, applyErr)
			return
		}
		v2Report = settingsReport
		if degradedSaved != nil {
			saved = *degradedSaved
		}
		restartedOMLX = restarted
		appliedMode = "reloaded"
		reloadedModelID = modelID
	} else if req.ApplyNow && opts.Library != nil && caps.Engine == EngineOMLX && caps.Managed {
		var targetPtr *ModelPreset
		if !saved.IsEmpty() {
			copied := cloneModelPreset(saved)
			targetPtr = &copied
		}
		if len(BuildOMLXModelSettingsGroups(targetPtr, prevSavedPtr, explicitClears)) > 0 {
			omlx := opts.Library.omlxBackendForModel(modelID, row)
			if omlx == nil || !omlx.IsManaged() || omlx.BaseURL() == "" {
				if _, rbErr := patchTx.Rollback(); rbErr != nil {
					writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(fmt.Sprintf("managed oMLX backend unavailable for immediate apply (preset rollback failed: %v)", rbErr)))
					return
				}
				writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", "Managed oMLX backend is unavailable to apply runtime settings immediately.")
				return
			}
			needsConflictPin := targetPtr != nil && presetEnablesMutuallyExclusiveFeature(*targetPtr)
			pinnedGen := validatedConflictGen
			hasPinnedGen := hasValidatedConflictGen && needsConflictPin
			if needsConflictPin && (!hasPinnedGen || omlx.CurrentProcessGeneration() != pinnedGen) {
				freshCaps, nextGen, nextPinned, revalErr := revalidateOMLXLiveConflictsForGeneration(r.Context(), omlx, modelID, caps, targetPtr)
				if revalErr != nil {
					_, _ = patchTx.Rollback()
					writeOMLXApplyPresetError(w, revalErr)
					return
				}
				caps = freshCaps
				pinnedGen = nextGen
				hasPinnedGen = nextPinned
			}
			settingsReport, settingsErr := omlx.ApplyModelPresetV2SettingsForGeneration(r.Context(), modelID, targetPtr, prevSavedPtr, explicitClears, pinnedGen, hasPinnedGen)
			if errors.Is(settingsErr, errOMLXGenerationChanged) || (errors.Is(settingsErr, errOMLXProcessExited) && omlx.NeedsManagedRecovery()) {
				if omlx.NeedsManagedRecovery() {
					if recErr := omlx.EnsureManagedProcessReady(r.Context()); recErr != nil {
						settingsErr = recErr
					}
				}
				if errors.Is(settingsErr, errOMLXGenerationChanged) || errors.Is(settingsErr, errOMLXProcessExited) {
					if needsConflictPin {
						freshCaps, nextGen, nextPinned, revalErr := revalidateOMLXLiveConflictsForGeneration(r.Context(), omlx, modelID, caps, targetPtr)
						if revalErr != nil {
							_, _ = patchTx.Rollback()
							writeOMLXApplyPresetError(w, revalErr)
							return
						}
						caps = freshCaps
						pinnedGen = nextGen
						hasPinnedGen = nextPinned
					}
					settingsReport, settingsErr = omlx.ApplyModelPresetV2SettingsForGeneration(r.Context(), modelID, targetPtr, prevSavedPtr, explicitClears, pinnedGen, hasPinnedGen)
				}
			}
			if settingsErr != nil {
				var rbErrs []error
				if _, rbErr := patchTx.Rollback(); rbErr != nil {
					rbErrs = append(rbErrs, fmt.Errorf("preset rollback: %w", rbErr))
				}
				if len(settingsReport.AppliedGroups) > 0 {
					rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
					_, v2RbErr := omlx.CompensateModelPresetV2Groups(rbCtx, modelID, prevSavedPtr, settingsReport.AppliedGroups)
					rbCancel()
					if v2RbErr != nil {
						rbErrs = append(rbErrs, fmt.Errorf("omlx v2 settings rollback (reconciliation required): %w", v2RbErr))
					}
				}
				if len(rbErrs) > 0 {
					writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(fmt.Sprintf("%v (rollback failed: %v)", settingsErr, errors.Join(rbErrs...))))
					return
				}
				writeOMLXApplyPresetError(w, settingsErr)
				return
			}
			v2Report = settingsReport
			if settingsReport.Degraded {
				stripped := StripUnsupportedPresetFields(saved, nil, settingsReport.UnsupportedFields)
				updated, storeErr := patchTx.Update(stripped)
				if storeErr != nil {
					var rbErrs []error
					if _, rbErr := patchTx.Rollback(); rbErr != nil {
						rbErrs = append(rbErrs, fmt.Errorf("preset rollback: %w", rbErr))
					}
					if len(settingsReport.AppliedGroups) > 0 {
						rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
						_, v2RbErr := omlx.CompensateModelPresetV2Groups(rbCtx, modelID, prevSavedPtr, settingsReport.AppliedGroups)
						rbCancel()
						if v2RbErr != nil {
							rbErrs = append(rbErrs, fmt.Errorf("omlx v2 settings rollback (reconciliation required): %w", v2RbErr))
						}
					}
					if len(rbErrs) > 0 {
						writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(fmt.Sprintf("persist degraded preset: %v (rollback failed: %v)", storeErr, errors.Join(rbErrs...))))
						return
					}
					writeLocalModelsControlError(w, http.StatusInternalServerError, "apply_preset_failed", redact.Text(fmt.Sprintf("persist degraded preset: %v", storeErr)))
					return
				}
				saved = updated
			}
		}
	}

	var savedPtr *ModelPreset
	if !saved.IsEmpty() {
		savedPtr = &saved
	}
	prevKV := ""
	if prevSavedPtr != nil {
		prevKV = prevSavedPtr.KVCacheCompression
	}
	nextKV := saved.KVCacheCompression
	kvChanged := prevKV != nextKV && !slices.Contains(v2Report.UnsupportedFields, "kv_cache_compression")
	kvNotice := ""
	kvRequiresReload := false
	if caps.SupportsKVCacheCompression && (kvChanged || nextKV != "") {
		kvNotice = omlxKVCacheCompressionReloadNoteText
		if kvChanged && appliedMode != "reloaded" {
			kvRequiresReload = true
		}
	}
	slices.Sort(clamped)
	slog.Info("local_models.preset_saved",
		"model", modelID,
		"engine", caps.Engine,
		"applied_mode", appliedMode,
		"restarted_omlx", restartedOMLX,
		"clamped_count", len(clamped),
		"degraded_count", len(v2Report.UnsupportedFields),
	)
	writeLocalModelsControlOK(w, ModelPresetSaveResponse{
		ModelPresetView: ModelPresetView{
			ModelID:                          modelID,
			ModelState:                       state,
			HasCustomPreset:                  savedPtr != nil,
			Preset:                           savedPtr,
			Defaults:                         defaults,
			Effective:                        mergeEffectivePreset(defaults, savedPtr),
			Capabilities:                     caps,
			ClampedFields:                    clamped,
			DegradedCapabilities:             v2Report.DegradedCapabilities,
			UnsupportedFields:                v2Report.UnsupportedFields,
			KVCacheCompressionNotice:         kvNotice,
			KVCacheCompressionRequiresReload: kvRequiresReload,
			LegacyPrefixCacheInvalidated:     kvChanged,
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
	if modelID != "" && opts.Library != nil && opts.Library.IsAmbiguousModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "ambiguous_model_id", "Model identifier is served by multiple backends; resolve the duplicate model ID before modifying presets.")
		return
	}
	row, _, caps, defaults := resolveModelPresetContext(opts, modelID, engineHint)
	if modelID != "" && caps.ReadOnly {
		writeLocalModelsControlError(w, http.StatusBadRequest, "read_only_engine", "This engine is externally managed and read-only; LingerX will not modify or reload it.")
		return
	}

	// Global immediate reset (DELETE ?apply_now=true with empty model_id) has a
	// single transaction owner: when OnResetDefaults is configured, delegate
	// directly so ResetLocalModelDefaults acquires the serialized lock,
	// snapshots/clears disk presets + per-model runtime sessions, reloads
	// affected models, validates strict Pi sync before SQLite commit, and rolls
	// back atomically on failure.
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
		if modelID != "" && opts.Library != nil && opts.Library.IsAmbiguousModelID(modelID) {
			writeLocalModelsControlError(w, http.StatusBadRequest, "ambiguous_model_id", "Model identifier is served by multiple backends; resolve the duplicate model ID before modifying presets.")
			return
		}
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
		prevActive, prevTracked = opts.Library.SnapshotLoadedPresetEntry(modelID)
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

	var (
		preClearDiskPresets map[string]ModelPreset
	)
	if applyNow && modelID == "" && opts.Library != nil {
		if preDoc, preErr := store.List(); preErr == nil && len(preDoc.Presets) > 0 {
			preClearDiskPresets = preDoc.Presets
		}
	}

	clearedIDs, rollbackDelete, finishDeleteTx, err := store.DeleteWithTx(modelID)
	if err != nil {
		writeLocalModelsControlError(w, http.StatusInternalServerError, "presets_delete_failed", redact.Text(err.Error()))
		return
	}
	defer finishDeleteTx()
	deleted := len(clearedIDs) > 0

	appliedMode := "next_load"
	restartedOMLX := false
	reloadedModelID := ""
	if applyNow && modelID != "" && state == "loaded" {
		// Single-model preset reset restores ONLY this model's runtime limits
		// and reloads it, rolling back the deleted preset in strict order on
		// failure without resetting unrelated global daemon policies.
		restarted, _, _, applyErr := applyPresetAndReloadLoadedModel(
			r.Context(),
			opts,
			modelID,
			row,
			caps,
			nil,
			prevEffective,
			OMLXV2ExplicitClears{},
			0,
			false,
			nil,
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
		// single transaction owner for clearing pre-reset sessions and
		// reloading affected loaded managed models without wiping post-reload
		// deferred freezes.
		omlxBackends := opts.Library.OMLXBackends()
		prevFrozen := opts.Library.SnapshotLoadedPresetsWithGen()
		hadFrozen := false
		for _, snap := range prevFrozen {
			if snap.Preset != nil && !snap.Preset.IsEmpty() {
				hadFrozen = true
				break
			}
		}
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
		}
		affected := make(map[string]struct{}, len(clearedIDs)+len(prevFrozen))
		for _, id := range clearedIDs {
			affected[id] = struct{}{}
		}
		for id, snap := range prevFrozen {
			if snap.Preset != nil && !snap.Preset.IsEmpty() {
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
		reloadTargetSet := make(map[string]struct{})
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
				reloadTargetSet[m.ID] = struct{}{}
			}
		}
		slices.Sort(reloadTargets)

		// Clear only stale non-empty pre-reset entries that will not be
		// reloaded below, and record per-key generation tokens so rollback
		// compares-and-restores only keys this transaction still owns (never
		// overwriting a sibling unloaded/reloaded with a newer preset or a
		// non-participating sibling's deferred freeze).
		type frozenRestoreEntry struct {
			preset       *ModelPreset
			tracked      bool
			expectedGen  uint64
			expectAbsent bool
			superseded   bool
		}
		type ctxRestoreEntry struct {
			prevCtx     uint64
			expectedGen uint64
		}
		touchedFrozen := make(map[string]frozenRestoreEntry, len(reloadTargets)+len(prevFrozen))
		for id, snap := range prevFrozen {
			if snap.Preset == nil || snap.Preset.IsEmpty() {
				continue
			}
			if _, willReload := reloadTargetSet[id]; !willReload {
				opts.Library.ClearLoadedPreset(id)
				touchedFrozen[id] = frozenRestoreEntry{
					preset:       cloneModelPresetPtr(snap.Preset),
					tracked:      true,
					expectedGen:  0,
					expectAbsent: true,
				}
				continue
			}
			touchedFrozen[id] = frozenRestoreEntry{
				preset:       cloneModelPresetPtr(snap.Preset),
				tracked:      true,
				expectedGen:  snap.Gen,
				expectAbsent: snap.Gen == 0,
			}
		}
		for _, targetID := range reloadTargets {
			if _, recorded := touchedFrozen[targetID]; recorded {
				continue
			}
			if snap, wasFrozen := prevFrozen[targetID]; wasFrozen {
				// Target was already frozen at explicit nil (running clean
				// defaults with only a deferred disk edit); preserve explicit
				// nil on rollback instead of promoting the deferred disk edit.
				touchedFrozen[targetID] = frozenRestoreEntry{
					preset:       nil,
					tracked:      true,
					expectedGen:  snap.Gen,
					expectAbsent: snap.Gen == 0,
				}
				continue
			}
			var origEffective *ModelPreset
			if raw, ok := preClearDiskPresets[targetID]; ok && !raw.IsEmpty() {
				_, _, mCaps, _ := resolveModelPresetContext(opts, targetID, "")
				if !mCaps.ReadOnly {
					if norm, _, normErr := ClampAndValidateModelPreset(raw, mCaps); normErr == nil && !norm.IsEmpty() {
						origEffective = &norm
					}
				}
			}
			gen := opts.Library.EnsureLoadedPresetFrozenWithGen(targetID, origEffective)
			touchedFrozen[targetID] = frozenRestoreEntry{
				preset:       origEffective,
				tracked:      true,
				expectedGen:  gen,
				expectAbsent: gen == 0,
			}
		}
		touchedOMLXCtx := make(map[*OMLXBackend]map[string]ctxRestoreEntry, len(omlxBackends))
		for omlx, snapCtx := range prevOMLXCtxByBackend {
			if omlx == nil || len(snapCtx) == 0 {
				continue
			}
			perModel := make(map[string]ctxRestoreEntry, len(snapCtx))
			for id, ctxVal := range snapCtx {
				ctxGen := omlx.SetModelContextPresetWithToken(id, 0)
				perModel[id] = ctxRestoreEntry{
					prevCtx:     ctxVal,
					expectedGen: ctxGen,
				}
			}
			touchedOMLXCtx[omlx] = perModel
		}
		omlxTuningTxs := make(map[*OMLXBackend]*OMLXTuningTx, len(omlxBackends))
		recordOMLXTuning := func(omlx *OMLXBackend, res OMLXTuningApplyResult) {
			if omlx == nil || !res.Mutated {
				return
			}
			tx := omlxTuningTxs[omlx]
			if tx == nil {
				tx = &OMLXTuningTx{}
				omlxTuningTxs[omlx] = tx
			}
			tx.Record(res)
		}

		reloadedAny := false
		rollbackGlobal := func(cause error) error {
			var rbErrs []error
			if _, rbErr := rollbackDelete(); rbErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("preset restore rollback: %w", rbErr))
			}
			rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 35*time.Second)
			defer rbCancel()
			omlxTuningRolledBack := false
			for _, omlx := range omlxBackends {
				if omlx == nil {
					continue
				}
				tx := omlxTuningTxs[omlx]
				if !tx.HasMutation() {
					continue
				}
				rolledBack, rbErr := omlx.RollbackTuningTx(rbCtx, opts.BaseEnv, tx, opts.OMLXRestartOptions)
				if rbErr != nil {
					rbErrs = append(rbErrs, fmt.Errorf("omlx runtime rollback: %w", rbErr))
				}
				if rolledBack {
					omlxTuningRolledBack = true
				}
			}
			for id, entry := range touchedFrozen {
				if entry.superseded {
					continue
				}
				opts.Library.RestoreLoadedPresetEntryIfGen(id, entry.expectedGen, entry.expectAbsent, entry.preset, entry.tracked)
			}
			for omlx, perModel := range touchedOMLXCtx {
				if omlx == nil {
					continue
				}
				for id, entry := range perModel {
					omlx.RestoreModelContextPresetIfGen(id, entry.expectedGen, entry.prevCtx)
				}
			}
			if reloadedAny || deleted || omlxTuningRolledBack {
				refreshCtx, cancel := context.WithTimeout(rbCtx, 5*time.Second)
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
			reloadRes, reloadErr := opts.Library.ReloadAndWaitLoadedWithPresetResult(r.Context(), targetID, 25*time.Second, nil)
			for omlx, tok := range reloadRes.OMLXTuning {
				recordOMLXTuning(omlx, tok)
			}
			for omlx, ctxGen := range reloadRes.OMLXCtxGen {
				if ctxGen == 0 {
					continue
				}
				if perModel := touchedOMLXCtx[omlx]; perModel != nil {
					if entry, ok := perModel[targetID]; ok {
						entry.expectedGen = ctxGen
						perModel[targetID] = entry
					}
				}
			}
			if reloadRes.GenAllocated {
				if entry, ok := touchedFrozen[targetID]; ok {
					if reloadRes.Superseded {
						entry.superseded = true
					} else {
						entry.expectedGen = reloadRes.PresetGen
						entry.expectAbsent = reloadRes.PresetGen == 0
					}
					touchedFrozen[targetID] = entry
				}
			}
			if reloadErr != nil {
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
		for omlx, perModel := range touchedOMLXCtx {
			if omlx == nil {
				continue
			}
			for id, entry := range perModel {
				omlx.ReleaseZeroContextPresetToken(id, entry.expectedGen)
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
