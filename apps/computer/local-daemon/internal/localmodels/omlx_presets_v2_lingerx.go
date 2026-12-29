package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Server-enforced validation bounds and canonical values for managed oMLX
// v0.8.6-v0.8.9 runtime preset extensions.
const (
	ModelPresetKVCacheCompressionOff     = "off"
	ModelPresetKVCacheCompressionAffine8 = "affine8"
	ModelPresetKVCacheCompressionAffine4 = "affine4"

	ModelPresetSpeculativeDecodingOff    = "off"
	ModelPresetSpeculativeDecodingDFlash = "dflash"
	ModelPresetSpeculativeDecodingMTP    = "mtp"
	MaxOMLXSpeculativeDrafterLen         = 160
	MaxOMLXLoRAAdapterLen                = 160

	ModelPresetMinGPUPowerLimitW         = 10
	ModelPresetMaxGPUPowerLimitW         = 120
	ModelPresetMinThinkingBudgetTokens   = 256
	ModelPresetMaxThinkingBudgetTokens   = 32768
	defaultOMLXUpdateCheckTimeout        = 1500 * time.Millisecond
	maxOMLXUpdateCheckTimeout            = 3 * time.Second
	maxOMLXSettings422BodyBytes          = 16 << 10
	maxOMLXUpdateCheckBodyBytes          = 64 << 10
	maxOMLXV2TrackedBackends             = 64
	maxOMLXV2TrackedModelsPerBackend     = 128
	defaultOMLXRuntimeProbeCacheTTL      = 5 * time.Minute
	omlxKVCacheCompressionReloadNoteText = "Changing KV cache compression takes effect on next load/reload and invalidates legacy-format prefix cache."
)

var (
	// ErrNonVLMSkipVisionEncoder indicates skip_vision_encoder was supplied for
	// a non-VLM text-only model.
	ErrNonVLMSkipVisionEncoder = errors.New("skip_vision_encoder is only valid for vision-language models (VLM)")

	// ErrUnsupportedOMLXPresetField indicates an oMLX-only v0.8.9 preset field
	// was supplied for a non-oMLX or unmanaged engine.
	ErrUnsupportedOMLXPresetField = errors.New("oMLX runtime preset extension fields are writable only for managed oMLX models")

	// ErrOMLXUpdateCheckUnsupported indicates the loopback oMLX server does not
	// expose GET /admin/api/update-check (older oMLX or admin auth disabled).
	ErrOMLXUpdateCheckUnsupported = errors.New("omlx update-check endpoint is not supported")

	// ErrSpeculativeLoRAConflict indicates DFlash/MTP speculative decoding
	// cannot be enabled while an active LoRA adapter is configured on the model.
	ErrSpeculativeLoRAConflict = errors.New("speculative decoding (dflash/mtp) cannot be enabled while a LoRA adapter is active")

	// ErrSpeculativeMoEOffloadConflict indicates DFlash/MTP speculative
	// decoding cannot be enabled while MoE SSD offload is enabled on the model.
	ErrSpeculativeMoEOffloadConflict = errors.New("speculative decoding (dflash/mtp) cannot be enabled while MoE SSD offload is enabled")

	// ErrMutuallyExclusivePrerequisiteRejected indicates an upstream oMLX
	// server rejected or did not support a required disable prerequisite
	// (such as turning off speculative decoding before enabling LoRA/MoE), so
	// dependent mutually-exclusive enables were aborted fail-closed.
	ErrMutuallyExclusivePrerequisiteRejected = errors.New("required mutually-exclusive disable prerequisite was rejected by oMLX; dependent settings aborted")
)

// ModelPresetFieldPresence records which configurable fields were explicitly
// present in a PUT /v1/local-models/presets JSON request so omitted fields
// preserve their persisted values while explicit null/empty values clear only
// the targeted field.
type ModelPresetFieldPresence struct {
	ContextLength        bool
	Temperature          bool
	MaxTokens            bool
	MemoryGuardGB        bool
	HotCacheMaxSize      bool
	PagedSSDCacheMaxSize bool
	KVCacheCompression   bool
	SkipVisionEncoder    bool
	GPUPowerLimitW       bool
	ThinkingBudgetTokens bool
	SpeculativeDecoding  bool
	SpeculativeDrafter   bool
	LoRAAdapter          bool
	MoEOffloadEnabled    bool
	IdleTTLSeconds       bool
	AdditionalAliases    bool
}

// OMLXV2ExplicitClears records v0.8.9/Wave-2 preset fields that a caller
// explicitly cleared (for example via JSON null or empty string) so
// PUT /admin/api/models/{id}/settings receives the corresponding reset value
// even when no prior local preset existed.
type OMLXV2ExplicitClears struct {
	ClearKVCacheCompression   bool
	ClearSkipVisionEncoder    bool
	ClearGPUPowerLimitW       bool
	ClearThinkingBudgetTokens bool
	ClearSpeculativeDecoding  bool
	ClearSpeculativeDrafter   bool
	ClearLoRAAdapter          bool
	ClearMoEOffloadEnabled    bool
	ClearAdditionalAliases    bool
}

// OMLXSettingsFieldGroup binds one LingerX preset field name and capability
// token to the exact upstream oMLX PUT /admin/api/models/{id}/settings keys it owns.
type OMLXSettingsFieldGroup struct {
	PresetField     string
	Capability      string
	APIKeys         []string
	OptionalKeys    []string
	DependsOnGroups []string
	Patch           map[string]any
}

// OMLXSettingsApplyReport summarizes the outcome of pushing managed oMLX v0.8.9
// preset settings, including any older-oMLX HTTP 422 extra_forbidden degradation
// and any groups already applied before a later group returned an error.
type OMLXSettingsApplyReport struct {
	AppliedFields        []string `json:"applied_fields,omitempty"`
	AppliedGroups        []string `json:"applied_groups,omitempty"`
	UnsupportedFields    []string `json:"unsupported_fields,omitempty"`
	DegradedCapabilities []string `json:"degraded_capabilities,omitempty"`
	Degraded             bool     `json:"degraded"`
	StatusCode           int      `json:"status_code,omitempty"`
}

// OMLXRuntimeProbeSnapshot holds sanitized version, custom-kernel availability,
// and optional read-only update-check metadata probed from loopback oMLX.
type OMLXRuntimeProbeSnapshot struct {
	Version                string    `json:"version,omitempty"`
	CustomKernelsReported  bool      `json:"custom_kernels_reported"`
	CustomKernelsAvailable int       `json:"custom_kernels_available"`
	CustomKernelsTotal     int       `json:"custom_kernels_total"`
	LatestVersion          string    `json:"latest_version,omitempty"`
	UpdateAvailable        bool      `json:"update_available"`
	ReleaseURL             string    `json:"release_url,omitempty"`
	ObservedAt             time.Time `json:"observed_at"`
}

// OMLXUpdateCheckSnapshot holds sanitized read-only version comparison metadata
// returned by loopback GET /admin/api/update-check. LingerX never auto-downloads
// or executes binaries based on this response.
type OMLXUpdateCheckSnapshot struct {
	CurrentVersion  string    `json:"current_version,omitempty"`
	LatestVersion   string    `json:"latest_version,omitempty"`
	UpdateAvailable bool      `json:"update_available"`
	ReleaseURL      string    `json:"release_url,omitempty"`
	CheckedAt       time.Time `json:"checked_at"`
}

type omlxV2BackendState struct {
	appliedByModel     map[string]ModelPreset
	degradedFields     map[string]bool
	degradedGeneration uint64
	probe              *OMLXRuntimeProbeSnapshot
	probeGeneration    uint64
	probeRecordedRun   bool
	updatedAt          time.Time
}

type omlxLifecycleSnapshot struct {
	managed           bool
	running           bool
	deliberateStop    bool
	unexpectedExit    bool
	closed            bool
	processGeneration uint64
}

func (b *OMLXBackend) lifecycleSnapshot() omlxLifecycleSnapshot {
	if b == nil {
		return omlxLifecycleSnapshot{}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return omlxLifecycleSnapshot{
		managed:           strings.TrimSpace(b.cfg.BinaryPath) != "",
		running:           b.running,
		deliberateStop:    b.deliberateStop,
		unexpectedExit:    b.unexpectedExit,
		closed:            b.backendClosedLocked(),
		processGeneration: b.processGeneration,
	}
}

// CurrentProcessGeneration returns the backend's current managed
// processGeneration token for binding live conflict probes and settings writes.
func (b *OMLXBackend) CurrentProcessGeneration() uint64 {
	if b == nil {
		return 0
	}
	return b.lifecycleSnapshot().processGeneration
}

// IsExplicitlyStoppedOrClosed reports whether this oMLX backend was explicitly
// stopped, closed, or exited unexpectedly.
func (b *OMLXBackend) IsExplicitlyStoppedOrClosed() bool {
	if b == nil {
		return true
	}
	lc := b.lifecycleSnapshot()
	return lc.closed || lc.deliberateStop || lc.unexpectedExit
}

func snapshotHasOMLXModel(snap *wire.LocalModelsSnapshot) bool {
	if snap == nil || !snap.Available {
		return false
	}
	for _, m := range snap.Models {
		switch strings.ToLower(strings.TrimSpace(m.Engine)) {
		case EngineOMLX, EngineMLX:
			return true
		}
	}
	return false
}

// IsRuntimeActiveForHealth reports whether this oMLX backend is currently
// running/available for local-health evaluation. Stopped, closed, or crashed
// backends immediately invalidate any cached runtime probe and return false so
// stale health findings are never emitted.
func (b *OMLXBackend) IsRuntimeActiveForHealth(snap *wire.LocalModelsSnapshot) bool {
	if b == nil {
		return false
	}
	lc := b.lifecycleSnapshot()
	if lc.closed || lc.deliberateStop || lc.unexpectedExit {
		b.InvalidateOMLXRuntimeProbe()
		return false
	}
	if lc.managed {
		if lc.running {
			return true
		}
		if lc.processGeneration > 0 {
			b.InvalidateOMLXRuntimeProbe()
			return false
		}
		if omlxV2StateKey(b.BaseURL()) != "" && snapshotHasOMLXModel(snap) {
			return true
		}
		b.InvalidateOMLXRuntimeProbe()
		return false
	}
	if omlxV2StateKey(b.BaseURL()) != "" && snapshotHasOMLXModel(snap) {
		return true
	}
	b.InvalidateOMLXRuntimeProbe()
	return false
}

// ValidOMLXServedModelPathSegment reports whether id is safe to embed as a
// single URL path segment in PUT /admin/api/models/{id}/settings without path
// traversal, slash/percent smuggling, query/fragment injection, or control or
// whitespace characters.
func ValidOMLXServedModelPathSegment(id string) bool {
	if id == "" || len(id) > 256 {
		return false
	}
	if id == "." || id == ".." || strings.Contains(id, "..") {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if c <= 0x20 || c >= 0x7f {
			return false
		}
		switch c {
		case '/', '\\', '%', '?', '#':
			return false
		}
	}
	return true
}

// ResolveServedModelIDForSettings resolves the upstream oMLX served model ID
// for modelID without performing network I/O.
func (b *OMLXBackend) ResolveServedModelIDForSettings(modelID string) string {
	if b == nil {
		return ""
	}
	return b.resolveServedModelID(modelID)
}

var (
	omlxV2StateMu sync.Mutex
	omlxV2States  = make(map[string]*omlxV2BackendState)
)

func omlxV2StateKey(baseURL string) string {
	return strings.TrimRight(strings.TrimSpace(baseURL), "/")
}

func getOrCreateOMLXV2StateLocked(key string, now time.Time) *omlxV2BackendState {
	if st, ok := omlxV2States[key]; ok {
		st.updatedAt = now
		return st
	}
	if len(omlxV2States) >= maxOMLXV2TrackedBackends {
		var oldestKey string
		var oldestTime time.Time
		for k, st := range omlxV2States {
			if oldestKey == "" || st.updatedAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = st.updatedAt
			}
		}
		if oldestKey != "" {
			delete(omlxV2States, oldestKey)
		}
	}
	st := &omlxV2BackendState{
		appliedByModel: make(map[string]ModelPreset),
		degradedFields: make(map[string]bool),
		updatedAt:      now,
	}
	omlxV2States[key] = st
	return st
}

// NormalizeKVCacheCompression strictly validates kv_cache_compression against
// exact lowercase values "", "off", "affine8", or "affine4", failing closed on
// any unknown spelling, uppercase letters, or leading/trailing whitespace.
func NormalizeKVCacheCompression(raw string) (string, error) {
	switch raw {
	case "", ModelPresetKVCacheCompressionOff, ModelPresetKVCacheCompressionAffine8, ModelPresetKVCacheCompressionAffine4:
		return raw, nil
	default:
		return "", fmt.Errorf("invalid kv_cache_compression %q (expected exact lowercase \"\", \"off\", \"affine8\", or \"affine4\")", raw)
	}
}

// NormalizeSpeculativeDecoding strictly validates speculative_decoding against
// exact lowercase values "", "off", "dflash", or "mtp", failing closed on any
// unknown spelling, uppercase letters, or leading/trailing whitespace.
func NormalizeSpeculativeDecoding(raw string) (string, error) {
	switch raw {
	case "", ModelPresetSpeculativeDecodingOff, ModelPresetSpeculativeDecodingDFlash, ModelPresetSpeculativeDecodingMTP:
		return raw, nil
	default:
		return "", fmt.Errorf("invalid speculative_decoding %q (expected exact lowercase \"\", \"off\", \"dflash\", or \"mtp\")", raw)
	}
}

// ValidateSpeculativeDrafter strictly validates an optional speculative drafter
// model identifier. Empty string clears the drafter; non-empty values must be
// bounded safe ASCII identifiers (no whitespace, control characters, path
// traversal "..", backslashes, percent-encoding, query/fragment, or leading "-").
func ValidateSpeculativeDrafter(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if raw != strings.TrimSpace(raw) {
		return "", errors.New("speculative_drafter must not contain leading or trailing whitespace")
	}
	if len(raw) > MaxOMLXSpeculativeDrafterLen {
		return "", fmt.Errorf("speculative_drafter exceeds maximum length of %d bytes", MaxOMLXSpeculativeDrafterLen)
	}
	if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") || strings.HasPrefix(raw, "-") ||
		strings.Contains(raw, "..") || strings.Contains(raw, "//") {
		return "", errors.New("speculative_drafter contains disallowed path traversal or prefix characters")
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		isAllowedPunct := c == '.' || c == '_' || c == '-' || c == ':' || c == '/'
		if !isAlphaNum && !isAllowedPunct {
			return "", errors.New("speculative_drafter contains disallowed characters")
		}
	}
	return raw, nil
}

// ValidateOMLXLoRAAdapter strictly validates an optional LoRA adapter
// identifier without allowing path traversal, control characters, or shell
// injection syntax.
func ValidateOMLXLoRAAdapter(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if raw != strings.TrimSpace(raw) {
		return "", errors.New("lora_adapter must not contain leading or trailing whitespace")
	}
	if len(raw) > MaxOMLXLoRAAdapterLen {
		return "", fmt.Errorf("lora_adapter exceeds maximum length of %d bytes", MaxOMLXLoRAAdapterLen)
	}
	if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") || strings.HasPrefix(raw, "-") ||
		strings.Contains(raw, "..") || strings.Contains(raw, "//") {
		return "", errors.New("lora_adapter contains disallowed path traversal or prefix characters")
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		isAllowedPunct := c == '.' || c == '_' || c == '-' || c == ':' || c == '/'
		if !isAlphaNum && !isAllowedPunct {
			return "", errors.New("lora_adapter contains disallowed characters")
		}
	}
	return raw, nil
}

// HasOMLXV2Settings reports whether preset configures any of the managed oMLX
// v0.8.9 or Wave 2 preset extension fields.
func (p ModelPreset) HasOMLXV2Settings() bool {
	return p.KVCacheCompression != "" ||
		p.SkipVisionEncoder != nil ||
		p.GPUPowerLimitW != nil ||
		p.ThinkingBudgetTokens != nil ||
		p.SpeculativeDecoding != "" ||
		p.SpeculativeDrafter != "" ||
		p.LoRAAdapter != "" ||
		p.MoEOffloadEnabled != nil ||
		len(p.AdditionalAliases) > 0
}

// validateOMLXV2FieldPresence enforces strict managed-oMLX gating on ALL
// presence bits for oMLX v0.8.9 and Wave 2 preset fields (including explicit
// clear values "" and null) before any preset merge or persistence occurs.
func validateOMLXV2FieldPresence(presence ModelPresetFieldPresence, caps ModelPresetCapabilities) error {
	var presentV2 []string
	if presence.KVCacheCompression {
		presentV2 = append(presentV2, "kv_cache_compression")
	}
	if presence.SkipVisionEncoder {
		presentV2 = append(presentV2, "skip_vision_encoder")
	}
	if presence.GPUPowerLimitW {
		presentV2 = append(presentV2, "gpu_power_limit_w")
	}
	if presence.ThinkingBudgetTokens {
		presentV2 = append(presentV2, "thinking_budget_tokens")
	}
	if presence.SpeculativeDecoding {
		presentV2 = append(presentV2, "speculative_decoding")
	}
	if presence.SpeculativeDrafter {
		presentV2 = append(presentV2, "speculative_drafter")
	}
	if presence.LoRAAdapter {
		presentV2 = append(presentV2, "lora_adapter")
	}
	if presence.MoEOffloadEnabled {
		presentV2 = append(presentV2, "moe_offload_enabled")
	}
	if presence.AdditionalAliases {
		presentV2 = append(presentV2, "additional_aliases")
	}
	if len(presentV2) == 0 {
		return nil
	}
	if caps.Engine != EngineOMLX || !caps.Managed || caps.ReadOnly {
		return fmt.Errorf("%w: %s", ErrUnsupportedOMLXPresetField, strings.Join(presentV2, ", "))
	}
	if presence.KVCacheCompression && !caps.SupportsKVCacheCompression {
		return fmt.Errorf("%w: kv_cache_compression", ErrUnsupportedOMLXPresetField)
	}
	if presence.SkipVisionEncoder && !caps.SupportsSkipVisionEncoder {
		if !caps.IsVLM {
			return ErrNonVLMSkipVisionEncoder
		}
		return fmt.Errorf("%w: skip_vision_encoder", ErrUnsupportedOMLXPresetField)
	}
	if presence.GPUPowerLimitW && !caps.SupportsGPUPowerLimit {
		return fmt.Errorf("%w: gpu_power_limit_w", ErrUnsupportedOMLXPresetField)
	}
	if presence.ThinkingBudgetTokens && !caps.SupportsThinkingBudget {
		return fmt.Errorf("%w: thinking_budget_tokens", ErrUnsupportedOMLXPresetField)
	}
	if (presence.SpeculativeDecoding || presence.SpeculativeDrafter) && !caps.SupportsSpeculativeDecoding {
		return fmt.Errorf("%w: speculative_decoding", ErrUnsupportedOMLXPresetField)
	}
	return nil
}

func mergeModelPresetPatch(existing ModelPreset, incoming ModelPreset, presence ModelPresetFieldPresence) ModelPreset {
	out := cloneModelPreset(existing)
	if presence.ContextLength {
		if incoming.ContextLength != nil {
			v := *incoming.ContextLength
			out.ContextLength = &v
		} else {
			out.ContextLength = nil
		}
	}
	if presence.Temperature {
		if incoming.Temperature != nil {
			v := *incoming.Temperature
			out.Temperature = &v
		} else {
			out.Temperature = nil
		}
	}
	if presence.MaxTokens {
		if incoming.MaxTokens != nil {
			v := *incoming.MaxTokens
			out.MaxTokens = &v
		} else {
			out.MaxTokens = nil
		}
	}
	if presence.MemoryGuardGB {
		if incoming.MemoryGuardGB != nil {
			v := *incoming.MemoryGuardGB
			out.MemoryGuardGB = &v
		} else {
			out.MemoryGuardGB = nil
		}
	}
	if presence.HotCacheMaxSize {
		out.HotCacheMaxSize = incoming.HotCacheMaxSize
	}
	if presence.PagedSSDCacheMaxSize {
		out.PagedSSDCacheMaxSize = incoming.PagedSSDCacheMaxSize
	}
	if presence.KVCacheCompression {
		out.KVCacheCompression = incoming.KVCacheCompression
	}
	if presence.SkipVisionEncoder {
		if incoming.SkipVisionEncoder != nil {
			v := *incoming.SkipVisionEncoder
			out.SkipVisionEncoder = &v
		} else {
			out.SkipVisionEncoder = nil
		}
	}
	if presence.GPUPowerLimitW {
		if incoming.GPUPowerLimitW != nil {
			v := *incoming.GPUPowerLimitW
			out.GPUPowerLimitW = &v
		} else {
			out.GPUPowerLimitW = nil
		}
	}
	if presence.ThinkingBudgetTokens {
		if incoming.ThinkingBudgetTokens != nil {
			v := *incoming.ThinkingBudgetTokens
			out.ThinkingBudgetTokens = &v
		} else {
			out.ThinkingBudgetTokens = nil
		}
	}
	if presence.SpeculativeDecoding {
		out.SpeculativeDecoding = incoming.SpeculativeDecoding
		if (incoming.SpeculativeDecoding == "" || incoming.SpeculativeDecoding == ModelPresetSpeculativeDecodingOff) && !presence.SpeculativeDrafter {
			out.SpeculativeDrafter = ""
		}
	}
	if presence.SpeculativeDrafter {
		out.SpeculativeDrafter = incoming.SpeculativeDrafter
	}
	if presence.LoRAAdapter {
		out.LoRAAdapter = incoming.LoRAAdapter
	}
	if presence.MoEOffloadEnabled {
		if incoming.MoEOffloadEnabled != nil {
			v := *incoming.MoEOffloadEnabled
			out.MoEOffloadEnabled = &v
		} else {
			out.MoEOffloadEnabled = nil
		}
	}
	if presence.IdleTTLSeconds {
		if incoming.IdleTTLSeconds != nil {
			v := *incoming.IdleTTLSeconds
			out.IdleTTLSeconds = &v
		} else {
			out.IdleTTLSeconds = nil
		}
	}
	if presence.AdditionalAliases {
		out.AdditionalAliases = cloneStringSlice(incoming.AdditionalAliases)
	}
	return out
}

// ApplyModelVisionCapability sets VLM vision capability flags on caps while
// preserving read-only and non-oMLX engine restrictions.
func ApplyModelVisionCapability(caps ModelPresetCapabilities, isVLM bool) ModelPresetCapabilities {
	caps.IsVLM = isVLM
	caps.SupportsSkipVisionEncoder = !caps.ReadOnly && caps.Managed && caps.Engine == EngineOMLX && isVLM
	return caps
}

// ApplyModelOMLXConflictCapabilities records whether the target model has an
// active LoRA adapter or MoE SSD offload enabled so DFlash/MTP speculative
// decoding mutual-exclusion checks execute fail-closed.
func ApplyModelOMLXConflictCapabilities(caps ModelPresetCapabilities, hasActiveLoRA, moeOffloadEnabled bool) ModelPresetCapabilities {
	caps.HasActiveLoRA = caps.HasActiveLoRA || hasActiveLoRA
	caps.MoEOffloadEnabled = caps.MoEOffloadEnabled || moeOffloadEnabled
	return caps
}

// ApplyModelOMLXLiveConflictSnapshot applies a tri-state live oMLX settings
// conflict probe onto caps so bidirectional mutual-exclusion enforcement
// catches both LoRA/MoE -> speculative and speculative -> LoRA/MoE conflicts,
// and fails closed when live settings could not be read reliably.
func ApplyModelOMLXLiveConflictSnapshot(
	caps ModelPresetCapabilities,
	snap OMLXLiveConflictSnapshot,
	failClosedOnUnknown bool,
) ModelPresetCapabilities {
	if snap.Readable {
		if snap.ActiveLoRA == OMLXConflictStatusTrue {
			caps.HasActiveLoRA = true
		}
		if snap.MoEOffload == OMLXConflictStatusTrue {
			caps.MoEOffloadEnabled = true
		}
		if snap.ActiveSpeculative == OMLXConflictStatusTrue {
			caps.HasActiveSpeculative = true
		}
		return caps
	}
	if failClosedOnUnknown {
		caps.LiveConflictsUnknown = true
		caps.LiveConflictsUnknownReason = snap.Reason
	}
	return caps
}

func presetEnablesMutuallyExclusiveFeature(p ModelPreset) bool {
	return p.SpeculativeDecoding == ModelPresetSpeculativeDecodingDFlash ||
		p.SpeculativeDecoding == ModelPresetSpeculativeDecodingMTP ||
		p.SpeculativeDrafter != "" ||
		p.LoRAAdapter != "" ||
		(p.MoEOffloadEnabled != nil && *p.MoEOffloadEnabled)
}

// BuildOMLXModelSettingsPatch maps preset into the upstream oMLX
// PUT /admin/api/models/{id}/settings JSON object. When includeClears is true,
// unset/nil optional limits emit their explicit reset keys (for example
// {"gpu_power_limit_w": null} and {"thinking_budget_enabled": false}).
func BuildOMLXModelSettingsPatch(preset ModelPreset, includeClears bool) map[string]any {
	var clears OMLXV2ExplicitClears
	if includeClears {
		clears = OMLXV2ExplicitClears{
			ClearKVCacheCompression:   true,
			ClearGPUPowerLimitW:       true,
			ClearThinkingBudgetTokens: true,
		}
	}
	groups := BuildOMLXModelSettingsGroups(&preset, nil, clears)
	return mergeOMLXSettingsGroups(groups)
}

// BuildOMLXModelSettingsGroups constructs grouped upstream oMLX model-settings
// patches for transitioning from prev to target (or clearing fields listed in
// clears). Only fields explicitly configured on target, previously active on
// prev, or explicitly cleared are emitted so legacy presets produce an empty
// patch and zero extra HTTP requests.
func BuildOMLXModelSettingsGroups(
	target *ModelPreset,
	prev *ModelPreset,
	clears OMLXV2ExplicitClears,
) []OMLXSettingsFieldGroup {
	var groups []OMLXSettingsFieldGroup

	targetKV := ""
	if target != nil {
		targetKV = strings.ToLower(strings.TrimSpace(target.KVCacheCompression))
	}
	prevKV := ""
	if prev != nil {
		prevKV = strings.ToLower(strings.TrimSpace(prev.KVCacheCompression))
	}
	if targetKV != "" || prevKV != "" || clears.ClearKVCacheCompression {
		var patch map[string]any
		var keys []string
		switch targetKV {
		case ModelPresetKVCacheCompressionAffine8:
			patch = map[string]any{
				"turboquant_kv_enabled": true,
				"turboquant_kv_scheme":  ModelPresetKVCacheCompressionAffine8,
				"turboquant_kv_bits":    8,
				"turboquant_skip_last":  true,
			}
			keys = []string{"turboquant_kv_enabled", "turboquant_kv_scheme", "turboquant_kv_bits", "turboquant_skip_last"}
		case ModelPresetKVCacheCompressionAffine4:
			patch = map[string]any{
				"turboquant_kv_enabled": true,
				"turboquant_kv_scheme":  ModelPresetKVCacheCompressionAffine4,
				"turboquant_kv_bits":    4,
				"turboquant_skip_last":  true,
			}
			keys = []string{"turboquant_kv_enabled", "turboquant_kv_scheme", "turboquant_kv_bits", "turboquant_skip_last"}
		case ModelPresetKVCacheCompressionOff, "":
			patch = map[string]any{
				"turboquant_kv_enabled": false,
			}
			keys = []string{"turboquant_kv_enabled"}
		}
		if len(patch) > 0 {
			groups = append(groups, OMLXSettingsFieldGroup{
				PresetField: "kv_cache_compression",
				Capability:  "kv_cache_compression",
				APIKeys:     keys,
				Patch:       patch,
			})
		}
	}

	var targetSkip *bool
	if target != nil && target.SkipVisionEncoder != nil {
		v := *target.SkipVisionEncoder
		targetSkip = &v
	}
	prevSkip := prev != nil && prev.SkipVisionEncoder != nil
	if targetSkip != nil || prevSkip || clears.ClearSkipVisionEncoder {
		val := false
		if targetSkip != nil {
			val = *targetSkip
		}
		groups = append(groups, OMLXSettingsFieldGroup{
			PresetField: "skip_vision_encoder",
			Capability:  "skip_vision_encoder",
			APIKeys:     []string{"skip_vision_encoder"},
			Patch:       map[string]any{"skip_vision_encoder": val},
		})
	}

	var targetPower *int
	if target != nil && target.GPUPowerLimitW != nil {
		v := *target.GPUPowerLimitW
		targetPower = &v
	}
	prevPower := prev != nil && prev.GPUPowerLimitW != nil
	if targetPower != nil || prevPower || clears.ClearGPUPowerLimitW {
		var val any
		if targetPower != nil {
			val = *targetPower
		}
		groups = append(groups, OMLXSettingsFieldGroup{
			PresetField: "gpu_power_limit_w",
			Capability:  "gpu_power_limit_w",
			APIKeys:     []string{"gpu_power_limit_w"},
			Patch:       map[string]any{"gpu_power_limit_w": val},
		})
	}

	var targetThinking *int
	if target != nil && target.ThinkingBudgetTokens != nil {
		v := *target.ThinkingBudgetTokens
		targetThinking = &v
	}
	prevThinking := prev != nil && prev.ThinkingBudgetTokens != nil
	if targetThinking != nil || prevThinking || clears.ClearThinkingBudgetTokens {
		var patch map[string]any
		var keys []string
		if targetThinking != nil {
			patch = map[string]any{
				"thinking_budget_enabled": true,
				"thinking_budget_tokens":  *targetThinking,
			}
			keys = []string{"thinking_budget_enabled", "thinking_budget_tokens"}
		} else {
			patch = map[string]any{
				"thinking_budget_enabled": false,
			}
			keys = []string{"thinking_budget_enabled", "thinking_budget_tokens"}
		}
		groups = append(groups, OMLXSettingsFieldGroup{
			PresetField: "thinking_budget_tokens",
			Capability:  "thinking_budget_tokens",
			APIKeys:     keys,
			Patch:       patch,
		})
	}

	targetSpec := ""
	targetDrafter := ""
	if target != nil {
		targetSpec = target.SpeculativeDecoding
		targetDrafter = target.SpeculativeDrafter
	}
	prevSpec := ""
	prevDrafter := ""
	if prev != nil {
		prevSpec = prev.SpeculativeDecoding
		prevDrafter = prev.SpeculativeDrafter
	}
	disablingSpec := false
	enablingSpec := false
	if targetSpec != "" || prevSpec != "" || targetDrafter != "" || prevDrafter != "" ||
		clears.ClearSpeculativeDecoding || clears.ClearSpeculativeDrafter {
		var patch map[string]any
		var optionalKeys []string
		keys := []string{"speculative_decoding", "speculative_enabled", "speculative_drafter"}
		switch targetSpec {
		case ModelPresetSpeculativeDecodingDFlash, ModelPresetSpeculativeDecodingMTP:
			enablingSpec = true
			patch = map[string]any{
				"speculative_decoding": targetSpec,
				"speculative_enabled":  true,
			}
			if targetDrafter != "" {
				patch["speculative_drafter"] = targetDrafter
			} else if prevDrafter != "" || clears.ClearSpeculativeDrafter {
				patch["speculative_drafter"] = nil
				optionalKeys = []string{"speculative_drafter"}
			}
		case ModelPresetSpeculativeDecodingOff, "":
			disablingSpec = true
			patch = map[string]any{
				"speculative_decoding": ModelPresetSpeculativeDecodingOff,
				"speculative_enabled":  false,
				"speculative_drafter":  nil,
			}
			optionalKeys = []string{"speculative_drafter"}
		}
		if len(patch) > 0 {
			groups = append(groups, OMLXSettingsFieldGroup{
				PresetField:  "speculative_decoding",
				Capability:   "speculative_decoding",
				APIKeys:      keys,
				OptionalKeys: optionalKeys,
				Patch:        patch,
			})
		}
	}

	targetLoRA := ""
	if target != nil {
		targetLoRA = target.LoRAAdapter
	}
	prevLoRA := ""
	if prev != nil {
		prevLoRA = prev.LoRAAdapter
	}
	disablingLoRA := false
	if targetLoRA != "" || prevLoRA != "" || clears.ClearLoRAAdapter {
		var val any
		var deps []string
		if targetLoRA != "" {
			val = targetLoRA
			if disablingSpec {
				deps = append(deps, "speculative_decoding")
			}
		} else {
			disablingLoRA = true
		}
		groups = append(groups, OMLXSettingsFieldGroup{
			PresetField:     "lora_adapter",
			Capability:      "lora_adapter",
			APIKeys:         []string{"lora_adapter"},
			DependsOnGroups: deps,
			Patch:           map[string]any{"lora_adapter": val},
		})
	}

	var targetMoE *bool
	if target != nil && target.MoEOffloadEnabled != nil {
		v := *target.MoEOffloadEnabled
		targetMoE = &v
	}
	prevMoE := prev != nil && prev.MoEOffloadEnabled != nil
	disablingMoE := false
	if targetMoE != nil || prevMoE || clears.ClearMoEOffloadEnabled {
		val := false
		var deps []string
		if targetMoE != nil {
			val = *targetMoE
		}
		if val {
			if disablingSpec {
				deps = append(deps, "speculative_decoding")
			}
		} else {
			disablingMoE = true
		}
		groups = append(groups, OMLXSettingsFieldGroup{
			PresetField:     "moe_offload_enabled",
			Capability:      "moe_offload_enabled",
			APIKeys:         []string{"moe_offload_enabled"},
			DependsOnGroups: deps,
			Patch:           map[string]any{"moe_offload_enabled": val},
		})
	}

	if enablingSpec && (disablingLoRA || disablingMoE) {
		for i := range groups {
			if groups[i].PresetField == "speculative_decoding" {
				if disablingLoRA {
					groups[i].DependsOnGroups = appendUniqueSorted(groups[i].DependsOnGroups, "lora_adapter")
				}
				if disablingMoE {
					groups[i].DependsOnGroups = appendUniqueSorted(groups[i].DependsOnGroups, "moe_offload_enabled")
				}
			}
		}
	}

	groups = appendOMLXAdditionalAliasesGroup(groups, target, prev, clears)
	return groups
}

func mergeOMLXSettingsGroups(groups []OMLXSettingsFieldGroup) map[string]any {
	merged := make(map[string]any)
	for _, g := range groups {
		for k, v := range g.Patch {
			merged[k] = v
		}
	}
	return merged
}

// ParseOMLX422ExtraForbiddenKeys parses FastAPI/Pydantic v2 (extra_forbidden)
// and Pydantic v1 (value_error.extra) HTTP 422 response bodies and returns the
// sorted unique list of rejected field names.
func ParseOMLX422ExtraForbiddenKeys(body []byte) []string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil
	}
	var doc struct {
		Detail json.RawMessage `json:"detail"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return nil
	}
	rawDetail := bytes.TrimSpace(doc.Detail)
	if len(rawDetail) == 0 || rawDetail[0] != '[' {
		return nil
	}
	var items []struct {
		Type string            `json:"type"`
		Loc  []json.RawMessage `json:"loc"`
	}
	if err := json.Unmarshal(rawDetail, &items); err != nil {
		return nil
	}
	seen := make(map[string]struct{})
	var keys []string
	for _, item := range items {
		errType := strings.ToLower(strings.TrimSpace(item.Type))
		if errType != "extra_forbidden" && errType != "value_error.extra" {
			continue
		}
		if len(item.Loc) == 0 {
			continue
		}
		var field string
		if err := json.Unmarshal(item.Loc[len(item.Loc)-1], &field); err != nil {
			continue
		}
		field = strings.TrimSpace(field)
		if field == "" || field == "body" {
			continue
		}
		if _, dup := seen[field]; !dup {
			seen[field] = struct{}{}
			keys = append(keys, field)
		}
	}
	slices.Sort(keys)
	return keys
}

// StripUnsupportedPresetFields restores each preset field listed in
// unsupportedFields back to its fallback value (or clears it when fallback is
// nil) so older oMLX servers never leave rejected fields persisted on disk.
func StripUnsupportedPresetFields(preset ModelPreset, fallback *ModelPreset, unsupportedFields []string) ModelPreset {
	out := cloneModelPreset(preset)
	for _, field := range unsupportedFields {
		switch strings.TrimSpace(field) {
		case "kv_cache_compression":
			if fallback != nil {
				out.KVCacheCompression = fallback.KVCacheCompression
			} else {
				out.KVCacheCompression = ""
			}
		case "skip_vision_encoder":
			if fallback != nil && fallback.SkipVisionEncoder != nil {
				v := *fallback.SkipVisionEncoder
				out.SkipVisionEncoder = &v
			} else {
				out.SkipVisionEncoder = nil
			}
		case "gpu_power_limit_w":
			if fallback != nil && fallback.GPUPowerLimitW != nil {
				v := *fallback.GPUPowerLimitW
				out.GPUPowerLimitW = &v
			} else {
				out.GPUPowerLimitW = nil
			}
		case "thinking_budget_tokens":
			if fallback != nil && fallback.ThinkingBudgetTokens != nil {
				v := *fallback.ThinkingBudgetTokens
				out.ThinkingBudgetTokens = &v
			} else {
				out.ThinkingBudgetTokens = nil
			}
		case "speculative_decoding":
			if fallback != nil {
				out.SpeculativeDecoding = fallback.SpeculativeDecoding
				out.SpeculativeDrafter = fallback.SpeculativeDrafter
			} else {
				out.SpeculativeDecoding = ""
				out.SpeculativeDrafter = ""
			}
		case "speculative_drafter":
			if fallback != nil {
				out.SpeculativeDrafter = fallback.SpeculativeDrafter
			} else {
				out.SpeculativeDrafter = ""
			}
		case "lora_adapter":
			if fallback != nil {
				out.LoRAAdapter = fallback.LoRAAdapter
			} else {
				out.LoRAAdapter = ""
			}
		case "moe_offload_enabled":
			if fallback != nil && fallback.MoEOffloadEnabled != nil {
				v := *fallback.MoEOffloadEnabled
				out.MoEOffloadEnabled = &v
			} else {
				out.MoEOffloadEnabled = nil
			}
		case "additional_aliases":
			if fallback != nil {
				out.AdditionalAliases = cloneStringSlice(fallback.AdditionalAliases)
			} else {
				out.AdditionalAliases = nil
			}
		}
	}
	return out
}

func (b *OMLXBackend) putModelSettingsRawForGeneration(
	ctx context.Context,
	servedID string,
	patch map[string]any,
	pinnedGen uint64,
	hasPinnedGen bool,
) (int, []byte, error) {
	if b == nil {
		return 0, nil, errors.New("omlx backend is nil")
	}
	if !ValidOMLXServedModelPathSegment(servedID) {
		return 0, nil, errors.New("invalid omlx served model path segment")
	}
	reqCtx, expectGen, exited, baseURL, done, err := b.beginCurrentManagedRequest(ctx)
	if err != nil {
		return 0, nil, err
	}
	defer done()
	if hasPinnedGen && expectGen != pinnedGen {
		return 0, nil, errOMLXGenerationChanged
	}
	endpoint := strings.TrimRight(strings.TrimSpace(baseURL), "/") + "/admin/api/models/" + url.PathEscape(servedID) + "/settings"
	if validatedLoopbackURL(endpoint) == "" {
		return 0, nil, errors.New("refusing non-loopback omlx settings request")
	}
	encoded, err := json.Marshal(patch)
	if err != nil {
		return 0, nil, errors.New("encode omlx model settings")
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPut, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return 0, nil, errors.New("build omlx settings request")
	}
	req.Header.Set("Content-Type", "application/json")
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := doObserved(b.client, req, "probe", "metadata")
	if err != nil {
		if cause := b.terminationCauseForBaseURL(expectGen, exited, baseURL); cause != nil {
			return 0, nil, cause
		}
		return 0, nil, errors.New("omlx settings request failed")
	}
	defer func() {
		_ = resp.Body.Close()
	}()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxOMLXSettings422BodyBytes+1))
	if cause := b.terminationCauseForBaseURL(expectGen, exited, baseURL); cause != nil {
		return 0, nil, cause
	}
	if readErr != nil {
		return resp.StatusCode, nil, errors.New("failed reading omlx settings response")
	}
	return resp.StatusCode, body, nil
}

func appendUniqueSorted(dst []string, items ...string) []string {
	seen := make(map[string]struct{}, len(dst)+len(items))
	out := make([]string, 0, len(dst)+len(items))
	for _, s := range dst {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	for _, s := range items {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	slices.Sort(out)
	return out
}

func stripOptionalKeysFromGroup(g OMLXSettingsFieldGroup, dropKeys map[string]struct{}) (OMLXSettingsFieldGroup, bool) {
	if len(g.OptionalKeys) == 0 || len(dropKeys) == 0 {
		return g, false
	}
	optSet := make(map[string]struct{}, len(g.OptionalKeys))
	for _, k := range g.OptionalKeys {
		optSet[k] = struct{}{}
	}
	strippedAny := false
	nextPatch := make(map[string]any, len(g.Patch))
	for k, v := range g.Patch {
		if _, dropped := dropKeys[k]; dropped {
			if _, isOpt := optSet[k]; !isOpt {
				return g, false
			}
			strippedAny = true
			continue
		}
		nextPatch[k] = v
	}
	if !strippedAny || len(nextPatch) == 0 {
		return g, false
	}
	nextAPIKeys := make([]string, 0, len(g.APIKeys))
	for _, k := range g.APIKeys {
		if _, dropped := dropKeys[k]; dropped {
			continue
		}
		nextAPIKeys = append(nextAPIKeys, k)
	}
	nextOptional := make([]string, 0, len(g.OptionalKeys))
	for _, k := range g.OptionalKeys {
		if _, dropped := dropKeys[k]; dropped {
			continue
		}
		nextOptional = append(nextOptional, k)
	}
	out := g
	out.Patch = nextPatch
	out.APIKeys = nextAPIKeys
	out.OptionalKeys = nextOptional
	return out, true
}

func hasBlockedDependentGroup(groups []OMLXSettingsFieldGroup, rejectedGroups map[string]bool) bool {
	for _, g := range groups {
		for _, dep := range g.DependsOnGroups {
			if rejectedGroups[dep] {
				return true
			}
		}
	}
	return false
}

func orderGroupsPrerequisitesFirst(groups []OMLXSettingsFieldGroup) []OMLXSettingsFieldGroup {
	if len(groups) <= 1 {
		return slices.Clone(groups)
	}
	isPrereq := make(map[string]bool, len(groups))
	for _, g := range groups {
		for _, dep := range g.DependsOnGroups {
			isPrereq[dep] = true
		}
	}
	prereqs := make([]OMLXSettingsFieldGroup, 0, len(groups))
	others := make([]OMLXSettingsFieldGroup, 0, len(groups))
	dependents := make([]OMLXSettingsFieldGroup, 0, len(groups))
	for _, g := range groups {
		switch {
		case isPrereq[g.PresetField] && len(g.DependsOnGroups) == 0:
			prereqs = append(prereqs, g)
		case len(g.DependsOnGroups) > 0:
			dependents = append(dependents, g)
		default:
			others = append(others, g)
		}
	}
	out := make([]OMLXSettingsFieldGroup, 0, len(groups))
	out = append(out, prereqs...)
	out = append(out, others...)
	out = append(out, dependents...)
	return out
}

// ConfigureModelSettingsWithDegradation sends grouped settings patches to
// loopback PUT /admin/api/models/{id}/settings and gracefully degrades on
// older oMLX HTTP 422 (extra_forbidden) or 404/405/501 responses while
// enforcing strict mutual-exclusion prerequisite atomicity (never dropping a
// disable prerequisite and applying a conflicting enable alone).
func (b *OMLXBackend) ConfigureModelSettingsWithDegradation(
	ctx context.Context,
	modelID string,
	groups []OMLXSettingsFieldGroup,
) (OMLXSettingsApplyReport, error) {
	return b.ConfigureModelSettingsWithDegradationForGeneration(ctx, modelID, groups, 0, false)
}

// ConfigureModelSettingsWithDegradationForGeneration sends grouped settings
// patches pinned to an expected processGeneration (when hasPinnedGen is true)
// so a mid-flight recovery or tuning restart aborts before PUT rather than
// writing against an unvalidated new process generation.
func (b *OMLXBackend) ConfigureModelSettingsWithDegradationForGeneration(
	ctx context.Context,
	modelID string,
	groups []OMLXSettingsFieldGroup,
	pinnedGen uint64,
	hasPinnedGen bool,
) (OMLXSettingsApplyReport, error) {
	var report OMLXSettingsApplyReport
	if len(groups) == 0 {
		return report, nil
	}
	if b == nil {
		return report, errors.New("omlx backend is nil")
	}
	if !b.IsManaged() {
		return report, ErrReadOnlyEngine
	}
	served := b.resolveServedModelID(modelID)
	if !ValidOMLXServedModelPathSegment(served) {
		return report, errors.New("omlx settings requires a valid single-segment model ID")
	}

	remaining := slices.Clone(groups)
	rejectedGroups := make(map[string]bool)
	maxAttempts := len(groups)*2 + 2
	for attempt := 0; attempt < maxAttempts && len(remaining) > 0; attempt++ {
		patch := mergeOMLXSettingsGroups(remaining)
		statusCode, body, err := b.putModelSettingsRawForGeneration(ctx, served, patch, pinnedGen, hasPinnedGen)
		report.StatusCode = statusCode
		if err != nil {
			return report, err
		}
		if statusCode >= 200 && statusCode < 300 {
			for _, g := range remaining {
				report.AppliedFields = appendUniqueSorted(report.AppliedFields, g.PresetField)
				report.AppliedGroups = appendUniqueSorted(report.AppliedGroups, g.PresetField)
			}
			report.Degraded = len(report.UnsupportedFields) > 0
			return report, nil
		}
		if statusCode == http.StatusNotFound || statusCode == http.StatusMethodNotAllowed || statusCode == http.StatusNotImplemented {
			for _, g := range remaining {
				rejectedGroups[g.PresetField] = true
				report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, g.PresetField)
				report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, g.Capability)
			}
			if hasBlockedDependentGroup(remaining, rejectedGroups) {
				return report, ErrMutuallyExclusivePrerequisiteRejected
			}
			report.Degraded = len(report.UnsupportedFields) > 0
			return report, nil
		}
		if statusCode != http.StatusUnprocessableEntity {
			return report, &omlxHTTPStatusError{op: "settings", statusCode: statusCode}
		}

		rejectedAPIKeys := ParseOMLX422ExtraForbiddenKeys(body)
		rejectedSet := make(map[string]struct{}, len(rejectedAPIKeys))
		for _, k := range rejectedAPIKeys {
			rejectedSet[k] = struct{}{}
		}
		var nextRemaining []OMLXSettingsFieldGroup
		matchedAny := false
		for _, g := range remaining {
			hitKeys := make(map[string]struct{})
			for _, apiKey := range g.APIKeys {
				if _, hit := rejectedSet[apiKey]; hit {
					hitKeys[apiKey] = struct{}{}
				}
			}
			if len(hitKeys) == 0 {
				nextRemaining = append(nextRemaining, g)
				continue
			}
			matchedAny = true
			// If ONLY auxiliary optional keys (such as speculative_drafter when
			// disabling speculative decoding) were rejected, strip ONLY those
			// optional keys and keep the primary disable setting intact!
			if stripped, ok := stripOptionalKeysFromGroup(g, hitKeys); ok {
				nextRemaining = append(nextRemaining, stripped)
				continue
			}
			rejectedGroups[g.PresetField] = true
			report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, g.PresetField)
			report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, g.Capability)
		}
		if matchedAny {
			if hasBlockedDependentGroup(nextRemaining, rejectedGroups) {
				return report, ErrMutuallyExclusivePrerequisiteRejected
			}
			remaining = nextRemaining
			continue
		}

		// Older or custom 422 response without parseable Pydantic extra_forbidden
		// field locs: probe prerequisite disable groups FIRST and abort before
		// applying any dependent enable group if its prerequisite fails.
		if len(remaining) == 1 {
			g := remaining[0]
			if len(g.OptionalKeys) > 0 {
				dropAllOpt := make(map[string]struct{}, len(g.OptionalKeys))
				for _, k := range g.OptionalKeys {
					dropAllOpt[k] = struct{}{}
				}
				if stripped, ok := stripOptionalKeysFromGroup(g, dropAllOpt); ok {
					remaining = []OMLXSettingsFieldGroup{stripped}
					continue
				}
			}
			report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, g.PresetField)
			report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, g.Capability)
			report.Degraded = len(report.UnsupportedFields) > 0
			return report, nil
		}
		ordered := orderGroupsPrerequisitesFirst(remaining)
		appliedSet := make(map[string]bool, len(ordered))
		for _, g := range ordered {
			for _, dep := range g.DependsOnGroups {
				if rejectedGroups[dep] || !appliedSet[dep] {
					return report, ErrMutuallyExclusivePrerequisiteRejected
				}
			}
			subCode, subBody, subErr := b.putModelSettingsRawForGeneration(ctx, served, g.Patch, pinnedGen, hasPinnedGen)
			report.StatusCode = subCode
			if subErr != nil {
				return report, subErr
			}
			if subCode == http.StatusUnprocessableEntity && len(g.OptionalKeys) > 0 {
				dropKeys := make(map[string]struct{}, len(g.OptionalKeys))
				for _, k := range ParseOMLX422ExtraForbiddenKeys(subBody) {
					dropKeys[k] = struct{}{}
				}
				if len(dropKeys) == 0 {
					for _, k := range g.OptionalKeys {
						dropKeys[k] = struct{}{}
					}
				}
				if stripped, ok := stripOptionalKeysFromGroup(g, dropKeys); ok {
					subCode, _, subErr = b.putModelSettingsRawForGeneration(ctx, served, stripped.Patch, pinnedGen, hasPinnedGen)
					report.StatusCode = subCode
					if subErr != nil {
						return report, subErr
					}
				}
			}
			switch {
			case subCode >= 200 && subCode < 300:
				appliedSet[g.PresetField] = true
				report.AppliedFields = appendUniqueSorted(report.AppliedFields, g.PresetField)
				report.AppliedGroups = appendUniqueSorted(report.AppliedGroups, g.PresetField)
			case subCode == http.StatusUnprocessableEntity || subCode == http.StatusNotFound || subCode == http.StatusMethodNotAllowed || subCode == http.StatusNotImplemented:
				rejectedGroups[g.PresetField] = true
				report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, g.PresetField)
				report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, g.Capability)
				if hasBlockedDependentGroup(ordered, rejectedGroups) {
					return report, ErrMutuallyExclusivePrerequisiteRejected
				}
			default:
				return report, &omlxHTTPStatusError{op: "settings", statusCode: subCode}
			}
		}
		report.Degraded = len(report.UnsupportedFields) > 0
		return report, nil
	}

	report.Degraded = len(report.UnsupportedFields) > 0
	return report, nil
}

// BuildOMLXCompensationGroups constructs exact restoration groups for ONLY the
// V2 preset groups listed in appliedGroups, restoring each group to its prior
// value on prev (or explicitly clearing it when prev did not set that field).
func BuildOMLXCompensationGroups(prev *ModelPreset, appliedGroups []string) []OMLXSettingsFieldGroup {
	if len(appliedGroups) == 0 {
		return nil
	}
	var (
		filteredPrev ModelPreset
		clears       OMLXV2ExplicitClears
	)
	for _, field := range appliedGroups {
		switch strings.TrimSpace(field) {
		case "kv_cache_compression":
			if prev != nil && prev.KVCacheCompression != "" {
				filteredPrev.KVCacheCompression = prev.KVCacheCompression
			} else {
				clears.ClearKVCacheCompression = true
			}
		case "skip_vision_encoder":
			if prev != nil && prev.SkipVisionEncoder != nil {
				v := *prev.SkipVisionEncoder
				filteredPrev.SkipVisionEncoder = &v
			} else {
				clears.ClearSkipVisionEncoder = true
			}
		case "gpu_power_limit_w":
			if prev != nil && prev.GPUPowerLimitW != nil {
				v := *prev.GPUPowerLimitW
				filteredPrev.GPUPowerLimitW = &v
			} else {
				clears.ClearGPUPowerLimitW = true
			}
		case "thinking_budget_tokens":
			if prev != nil && prev.ThinkingBudgetTokens != nil {
				v := *prev.ThinkingBudgetTokens
				filteredPrev.ThinkingBudgetTokens = &v
			} else {
				clears.ClearThinkingBudgetTokens = true
			}
		case "speculative_decoding":
			if prev != nil && prev.SpeculativeDecoding != "" {
				filteredPrev.SpeculativeDecoding = prev.SpeculativeDecoding
				filteredPrev.SpeculativeDrafter = prev.SpeculativeDrafter
				if prev.SpeculativeDrafter == "" {
					clears.ClearSpeculativeDrafter = true
				}
			} else {
				clears.ClearSpeculativeDecoding = true
				clears.ClearSpeculativeDrafter = true
			}
		case "lora_adapter":
			if prev != nil && prev.LoRAAdapter != "" {
				filteredPrev.LoRAAdapter = prev.LoRAAdapter
			} else {
				clears.ClearLoRAAdapter = true
			}
		case "moe_offload_enabled":
			if prev != nil && prev.MoEOffloadEnabled != nil {
				v := *prev.MoEOffloadEnabled
				filteredPrev.MoEOffloadEnabled = &v
			} else {
				clears.ClearMoEOffloadEnabled = true
			}
		case "additional_aliases":
			if prev != nil && len(prev.AdditionalAliases) > 0 {
				filteredPrev.AdditionalAliases = cloneStringSlice(prev.AdditionalAliases)
			} else {
				clears.ClearAdditionalAliases = true
			}
		}
	}
	return BuildOMLXModelSettingsGroups(&filteredPrev, nil, clears)
}

// CompensateModelPresetV2Groups restores every previously applied V2 group back
// to its value in prev (or explicit clear) and fails closed if upstream returns
// an error OR degrades/rejects any restoration group (422/404/501).
func (b *OMLXBackend) CompensateModelPresetV2Groups(
	ctx context.Context,
	modelID string,
	prev *ModelPreset,
	appliedGroups []string,
) (OMLXSettingsApplyReport, error) {
	if b == nil || !b.IsManaged() || len(appliedGroups) == 0 {
		return OMLXSettingsApplyReport{}, nil
	}
	groups := BuildOMLXCompensationGroups(prev, appliedGroups)
	if len(groups) == 0 {
		return OMLXSettingsApplyReport{}, nil
	}
	report, err := b.ConfigureModelSettingsWithDegradation(ctx, modelID, groups)
	if err != nil {
		return report, err
	}
	if report.Degraded || len(report.UnsupportedFields) > 0 {
		return report, fmt.Errorf("omlx v2 settings rollback degraded/unconfirmed for %v (reconciliation required)", report.UnsupportedFields)
	}
	tracked, _ := b.trackedAppliedV2Preset(modelID)
	for _, field := range appliedGroups {
		switch strings.TrimSpace(field) {
		case "kv_cache_compression":
			if prev != nil {
				tracked.KVCacheCompression = prev.KVCacheCompression
			} else {
				tracked.KVCacheCompression = ""
			}
		case "skip_vision_encoder":
			if prev != nil && prev.SkipVisionEncoder != nil {
				v := *prev.SkipVisionEncoder
				tracked.SkipVisionEncoder = &v
			} else {
				tracked.SkipVisionEncoder = nil
			}
		case "gpu_power_limit_w":
			if prev != nil && prev.GPUPowerLimitW != nil {
				v := *prev.GPUPowerLimitW
				tracked.GPUPowerLimitW = &v
			} else {
				tracked.GPUPowerLimitW = nil
			}
		case "thinking_budget_tokens":
			if prev != nil && prev.ThinkingBudgetTokens != nil {
				v := *prev.ThinkingBudgetTokens
				tracked.ThinkingBudgetTokens = &v
			} else {
				tracked.ThinkingBudgetTokens = nil
			}
		case "speculative_decoding":
			if prev != nil {
				tracked.SpeculativeDecoding = prev.SpeculativeDecoding
				tracked.SpeculativeDrafter = prev.SpeculativeDrafter
			} else {
				tracked.SpeculativeDecoding = ""
				tracked.SpeculativeDrafter = ""
			}
		case "lora_adapter":
			if prev != nil {
				tracked.LoRAAdapter = prev.LoRAAdapter
			} else {
				tracked.LoRAAdapter = ""
			}
		case "moe_offload_enabled":
			if prev != nil && prev.MoEOffloadEnabled != nil {
				v := *prev.MoEOffloadEnabled
				tracked.MoEOffloadEnabled = &v
			} else {
				tracked.MoEOffloadEnabled = nil
			}
		case "additional_aliases":
			if prev != nil {
				tracked.AdditionalAliases = cloneStringSlice(prev.AdditionalAliases)
			} else {
				tracked.AdditionalAliases = nil
			}
		}
	}
	b.recordAppliedV2State(modelID, tracked, report.AppliedFields, nil)
	return report, nil
}

// ApplyModelPresetV2SettingsWithDegradation applies managed oMLX v0.8.9 preset
// settings for modelID, retrying supported subsets on HTTP 422 extra_forbidden
// and recording tracked state and degraded capabilities for this backend.
// Unsupported fields are cleared (never fallback-restored) in tracked state so
// subsequent loads never re-send rejected keys.
func (b *OMLXBackend) ApplyModelPresetV2SettingsWithDegradation(
	ctx context.Context,
	modelID string,
	target *ModelPreset,
	prev *ModelPreset,
	clears OMLXV2ExplicitClears,
) (OMLXSettingsApplyReport, error) {
	return b.ApplyModelPresetV2SettingsForGeneration(ctx, modelID, target, prev, clears, 0, false)
}

// ApplyModelPresetV2SettingsForGeneration applies managed oMLX v0.8.9/Wave-2
// preset settings pinned to pinnedGen (when hasPinnedGen is true) so an
// intervening recovery or tuning restart aborts with errOMLXGenerationChanged
// before issuing any HTTP PUT against an unvalidated new process generation.
func (b *OMLXBackend) ApplyModelPresetV2SettingsForGeneration(
	ctx context.Context,
	modelID string,
	target *ModelPreset,
	prev *ModelPreset,
	clears OMLXV2ExplicitClears,
	pinnedGen uint64,
	hasPinnedGen bool,
) (OMLXSettingsApplyReport, error) {
	if b == nil || !b.IsManaged() {
		return OMLXSettingsApplyReport{}, nil
	}
	effectivePrev := prev
	if effectivePrev == nil {
		if tracked, ok := b.trackedAppliedV2Preset(modelID); ok {
			copied := cloneModelPreset(tracked)
			effectivePrev = &copied
		}
	}
	groups := BuildOMLXModelSettingsGroups(target, effectivePrev, clears)
	if len(groups) == 0 {
		return OMLXSettingsApplyReport{}, nil
	}
	report, err := b.ConfigureModelSettingsWithDegradationForGeneration(ctx, modelID, groups, pinnedGen, hasPinnedGen)
	if err != nil {
		return report, err
	}
	var applied ModelPreset
	if target != nil {
		applied = StripUnsupportedPresetFields(*target, nil, report.UnsupportedFields)
	}
	b.recordAppliedV2State(modelID, applied, report.AppliedFields, report.UnsupportedFields)
	return report, nil
}

// ApplyModelKVCacheCompressionWithDegradation pushes ONLY the
// kv_cache_compression settings group to managed oMLX without re-sending or
// clobbering unrelated v0.8.9 preset fields (such as gpu_power_limit_w or
// thinking_budget_tokens).
func (b *OMLXBackend) ApplyModelKVCacheCompressionWithDegradation(
	ctx context.Context,
	modelID string,
	targetKV string,
	clearKV bool,
) (OMLXSettingsApplyReport, error) {
	if b == nil || !b.IsManaged() {
		return OMLXSettingsApplyReport{}, ErrReadOnlyEngine
	}
	target := &ModelPreset{KVCacheCompression: targetKV}
	clears := OMLXV2ExplicitClears{ClearKVCacheCompression: clearKV}
	groups := BuildOMLXModelSettingsGroups(target, nil, clears)
	if len(groups) == 0 {
		return OMLXSettingsApplyReport{}, nil
	}
	report, err := b.ConfigureModelSettingsWithDegradation(ctx, modelID, groups)
	if err != nil {
		return report, err
	}
	applied, _ := b.trackedAppliedV2Preset(modelID)
	if slices.Contains(report.UnsupportedFields, "kv_cache_compression") {
		applied.KVCacheCompression = ""
	} else {
		applied.KVCacheCompression = targetKV
	}
	b.recordAppliedV2State(modelID, applied, report.AppliedFields, report.UnsupportedFields)
	return report, nil
}

func (b *OMLXBackend) trackedAppliedV2Preset(modelID string) (ModelPreset, bool) {
	if b == nil {
		return ModelPreset{}, false
	}
	key := omlxV2StateKey(b.BaseURL())
	id := strings.TrimSpace(modelID)
	if key == "" || id == "" {
		return ModelPreset{}, false
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st, ok := omlxV2States[key]
	if !ok {
		return ModelPreset{}, false
	}
	preset, found := st.appliedByModel[id]
	if !found {
		return ModelPreset{}, false
	}
	return cloneModelPreset(preset), true
}

func (b *OMLXBackend) recordAppliedV2State(modelID string, applied ModelPreset, appliedFields []string, unsupportedFields []string) {
	if b == nil {
		return
	}
	key := omlxV2StateKey(b.BaseURL())
	id := strings.TrimSpace(modelID)
	if key == "" {
		return
	}
	gen := b.lifecycleSnapshot().processGeneration
	now := time.Now().UTC()
	if b.now != nil {
		now = b.now().UTC()
	}
	cleanedApplied := StripUnsupportedPresetFields(applied, nil, unsupportedFields)

	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st := getOrCreateOMLXV2StateLocked(key, now)
	if len(st.degradedFields) > 0 && st.degradedGeneration != gen {
		clear(st.degradedFields)
		st.degradedGeneration = 0
	}
	if id != "" {
		if cleanedApplied.HasOMLXV2Settings() {
			if len(st.appliedByModel) >= maxOMLXV2TrackedModelsPerBackend {
				clear(st.appliedByModel)
			}
			st.appliedByModel[id] = cloneModelPreset(cleanedApplied)
		} else {
			delete(st.appliedByModel, id)
		}
	}
	for _, field := range appliedFields {
		if field != "" {
			delete(st.degradedFields, field)
		}
	}
	for _, field := range unsupportedFields {
		if field != "" {
			if st.degradedFields == nil {
				st.degradedFields = make(map[string]bool)
			}
			st.degradedFields[field] = true
			st.degradedGeneration = gen
		}
	}
	if len(st.degradedFields) == 0 {
		st.degradedFields = nil
		st.degradedGeneration = 0
	}
}

// DegradedPresetCapabilities returns any v0.8.9 preset fields previously
// rejected with HTTP 422 extra_forbidden by the current oMLX backend process
// generation. Tokens are cleared automatically after a later successful apply
// or when the backend restarts/upgrades (process generation change).
func (b *OMLXBackend) DegradedPresetCapabilities() []string {
	if b == nil {
		return nil
	}
	key := omlxV2StateKey(b.BaseURL())
	if key == "" {
		return nil
	}
	gen := b.lifecycleSnapshot().processGeneration
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st, ok := omlxV2States[key]
	if !ok || len(st.degradedFields) == 0 {
		return nil
	}
	if st.degradedGeneration != gen {
		st.degradedFields = nil
		st.degradedGeneration = 0
		return nil
	}
	out := make([]string, 0, len(st.degradedFields))
	for field := range st.degradedFields {
		out = append(out, field)
	}
	slices.Sort(out)
	return out
}

// InvalidateOMLXRuntimeProbe clears any cached runtime probe snapshot for this
// oMLX backend (for example when the managed backend stops, closes, or becomes
// unreachable).
func (b *OMLXBackend) InvalidateOMLXRuntimeProbe() {
	if b == nil {
		return
	}
	key := omlxV2StateKey(b.BaseURL())
	if key == "" {
		return
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	if st, ok := omlxV2States[key]; ok {
		st.probe = nil
		st.probeGeneration = 0
		st.probeRecordedRun = false
	}
}

// RecordOMLXRuntimeProbe caches a sanitized runtime probe snapshot for this
// oMLX backend without performing network I/O.
func (b *OMLXBackend) RecordOMLXRuntimeProbe(snap OMLXRuntimeProbeSnapshot) {
	if b == nil {
		return
	}
	lc := b.lifecycleSnapshot()
	if lc.closed || lc.deliberateStop || lc.unexpectedExit {
		b.InvalidateOMLXRuntimeProbe()
		return
	}
	key := omlxV2StateKey(b.BaseURL())
	if key == "" {
		return
	}
	now := snap.ObservedAt
	if now.IsZero() {
		now = time.Now().UTC()
		if b.now != nil {
			now = b.now().UTC()
		}
		snap.ObservedAt = now
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st := getOrCreateOMLXV2StateLocked(key, now)
	copied := snap
	st.probe = &copied
	st.probeGeneration = lc.processGeneration
	st.probeRecordedRun = lc.running
}

// CachedOMLXRuntimeProbe returns the most recently cached version and
// custom-kernel probe snapshot for this oMLX backend without network I/O.
// Probes are invalidated automatically if the backend stopped, closed, changed
// process generation, or exceeded the freshness TTL.
func (b *OMLXBackend) CachedOMLXRuntimeProbe() (OMLXRuntimeProbeSnapshot, bool) {
	if b == nil {
		return OMLXRuntimeProbeSnapshot{}, false
	}
	lc := b.lifecycleSnapshot()
	if lc.closed || lc.deliberateStop || lc.unexpectedExit {
		b.InvalidateOMLXRuntimeProbe()
		return OMLXRuntimeProbeSnapshot{}, false
	}
	key := omlxV2StateKey(b.BaseURL())
	if key == "" {
		return OMLXRuntimeProbeSnapshot{}, false
	}
	now := time.Now().UTC()
	if b.now != nil {
		now = b.now().UTC()
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st, ok := omlxV2States[key]
	if !ok || st.probe == nil {
		return OMLXRuntimeProbeSnapshot{}, false
	}
	if st.probeGeneration != lc.processGeneration || (st.probeRecordedRun && !lc.running) {
		st.probe = nil
		st.probeGeneration = 0
		st.probeRecordedRun = false
		return OMLXRuntimeProbeSnapshot{}, false
	}
	if st.probe.ObservedAt.IsZero() || now.Sub(st.probe.ObservedAt) >= defaultOMLXRuntimeProbeCacheTTL {
		st.probe = nil
		st.probeGeneration = 0
		st.probeRecordedRun = false
		return OMLXRuntimeProbeSnapshot{}, false
	}
	return *st.probe, true
}

// RefreshOMLXRuntimeProbe performs a bounded, read-only loopback probe of
// GET /api/status (for version and custom_kernels presence/count) and optional
// GET /admin/api/update-check (read-only version comparison; never downloads or
// executes binaries), caching the sanitized result for subsequent local-health
// evaluations.
func (b *OMLXBackend) RefreshOMLXRuntimeProbe(ctx context.Context) (OMLXRuntimeProbeSnapshot, error) {
	if b == nil {
		return OMLXRuntimeProbeSnapshot{}, errors.New("omlx backend is nil")
	}
	if b.IsExplicitlyStoppedOrClosed() {
		b.InvalidateOMLXRuntimeProbe()
		return OMLXRuntimeProbeSnapshot{}, errors.New("omlx backend is stopped")
	}
	baseURL := omlxV2StateKey(b.BaseURL())
	if validatedLoopbackURL(baseURL) == "" {
		b.InvalidateOMLXRuntimeProbe()
		return OMLXRuntimeProbeSnapshot{}, errors.New("refusing non-loopback omlx status probe")
	}
	now := time.Now().UTC()
	if b.now != nil {
		now = b.now().UTC()
	}
	probeCtx, cancel := context.WithTimeout(ctx, defaultOMLXUpdateCheckTimeout)
	defer cancel()

	client := wrapOneShotDirectLoopbackHTTPClient(b.client, defaultOMLXUpdateCheckTimeout)
	defer closeOwnedHTTPTransport(client)
	statusBody, statusCode, err := getLoopbackJSON(probeCtx, client, baseURL+"/api/status", b.apiKey, maxOMLXAdminResponseBytes)
	if err != nil {
		b.InvalidateOMLXRuntimeProbe()
		return OMLXRuntimeProbeSnapshot{}, err
	}
	var snap OMLXRuntimeProbeSnapshot
	if statusCode == http.StatusOK {
		parsed, parseErr := ParseOMLXStatusProbe(statusBody, now)
		if parseErr != nil {
			b.InvalidateOMLXRuntimeProbe()
			return OMLXRuntimeProbeSnapshot{}, parseErr
		}
		snap = parsed
	} else if statusCode != http.StatusNotFound && statusCode != http.StatusNotImplemented && statusCode != http.StatusUnauthorized {
		b.InvalidateOMLXRuntimeProbe()
		return OMLXRuntimeProbeSnapshot{}, fmt.Errorf("omlx status probe returned HTTP %d", statusCode)
	}

	if updateSnap, updErr := FetchOMLXUpdateCheck(probeCtx, omlxPublishedOpenAIBaseURL(baseURL), b.apiKey, client, defaultOMLXUpdateCheckTimeout); updErr == nil {
		if snap.Version == "" && updateSnap.CurrentVersion != "" {
			snap.Version = updateSnap.CurrentVersion
		}
		snap.LatestVersion = updateSnap.LatestVersion
		snap.UpdateAvailable = updateSnap.UpdateAvailable
		snap.ReleaseURL = updateSnap.ReleaseURL
	}
	if snap.ObservedAt.IsZero() {
		snap.ObservedAt = now
	}
	b.RecordOMLXRuntimeProbe(snap)
	return snap, nil
}

// RefreshOMLXRuntimeProbeIfStale refreshes the cached loopback probe only when
// absent or older than ttl (defaulting to 5 minutes). Stopped or closed
// backends invalidate cached probe state and fail without network I/O.
func (b *OMLXBackend) RefreshOMLXRuntimeProbeIfStale(ctx context.Context, ttl time.Duration) (OMLXRuntimeProbeSnapshot, error) {
	if b == nil {
		return OMLXRuntimeProbeSnapshot{}, errors.New("omlx backend is nil")
	}
	if b.IsExplicitlyStoppedOrClosed() {
		b.InvalidateOMLXRuntimeProbe()
		return OMLXRuntimeProbeSnapshot{}, errors.New("omlx backend is stopped")
	}
	if ttl <= 0 {
		ttl = defaultOMLXRuntimeProbeCacheTTL
	}
	now := time.Now().UTC()
	if b.now != nil {
		now = b.now().UTC()
	}
	if cached, ok := b.CachedOMLXRuntimeProbe(); ok && !cached.ObservedAt.IsZero() && now.Sub(cached.ObservedAt) < ttl {
		return cached, nil
	}
	return b.RefreshOMLXRuntimeProbe(ctx)
}

// ParseOMLXStatusProbe decodes version and custom_kernels presence/count from
// GET /api/status without false-alarming when older oMLX responses omit
// custom_kernels or encode it as null.
func ParseOMLXStatusProbe(body []byte, now time.Time) (OMLXRuntimeProbeSnapshot, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXRuntimeProbeSnapshot{}, errors.New("invalid omlx status payload")
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return OMLXRuntimeProbeSnapshot{}, errors.New("invalid omlx status payload")
	}
	snap := OMLXRuntimeProbeSnapshot{
		ObservedAt: now,
	}
	if vRaw, ok := raw["version"]; ok {
		var ver string
		if json.Unmarshal(vRaw, &ver) == nil {
			snap.Version = clip(strings.TrimSpace(ver), 64)
		}
	}
	if ckRaw, exists := raw["custom_kernels"]; exists {
		ckTrim := bytes.TrimSpace(ckRaw)
		if len(ckTrim) > 0 && string(ckTrim) != "null" {
			reported, avail, total := parseOMLXCustomKernelsField(ckTrim)
			snap.CustomKernelsReported = reported
			snap.CustomKernelsAvailable = avail
			snap.CustomKernelsTotal = total
		}
	}
	return snap, nil
}

func parseOMLXCustomKernelsField(raw []byte) (reported bool, available int, total int) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false, 0, 0
	}
	// Strict non-negative integer count: e.g. 0 or 3 (rejects negative ints and floats).
	if trimmed[0] >= '0' && trimmed[0] <= '9' {
		count, err := strconv.Atoi(string(trimmed))
		if err == nil && count >= 0 {
			return true, count, count
		}
		return false, 0, 0
	}
	// Boolean flag: e.g. false or true (strictly non-null).
	var flag *bool
	if err := json.Unmarshal(trimmed, &flag); err == nil && flag != nil {
		if *flag {
			return true, 1, 1
		}
		return true, 0, 0
	}
	// Array of kernel names or valid kernel entries: e.g. [] or ["paged_attention"].
	var list []json.RawMessage
	if err := json.Unmarshal(trimmed, &list); err == nil && list != nil {
		avail := 0
		for _, elem := range list {
			elemTrim := bytes.TrimSpace(elem)
			if len(elemTrim) == 0 || bytes.Equal(elemTrim, []byte("null")) {
				return false, 0, 0
			}
			var name *string
			if json.Unmarshal(elemTrim, &name) == nil && name != nil {
				if strings.TrimSpace(*name) == "" {
					return false, 0, 0
				}
				avail++
				continue
			}
			active, valid := parseOMLXCustomKernelMapValue(elemTrim)
			if !valid {
				return false, 0, 0
			}
			if active {
				avail++
			}
		}
		return true, avail, len(list)
	}
	// Map of kernel name -> bool or {"available": bool} / {"enabled": bool}.
	// Any unrecognized, null, or mixed value shape returns reported=false so
	// malformed payloads never trigger a false omlx_missing_native_kernels finding.
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err == nil && obj != nil {
		avail := 0
		for _, val := range obj {
			active, valid := parseOMLXCustomKernelMapValue(val)
			if !valid {
				return false, 0, 0
			}
			if active {
				avail++
			}
		}
		return true, avail, len(obj)
	}
	return false, 0, 0
}

func parseOMLXCustomKernelMapValue(raw []byte) (active bool, valid bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false, false
	}
	var bp *bool
	if json.Unmarshal(trimmed, &bp) == nil && bp != nil {
		return *bp, true
	}
	var nested map[string]json.RawMessage
	if json.Unmarshal(trimmed, &nested) != nil || nested == nil {
		return false, false
	}
	// Strictly reject any unknown keys outside {"available", "enabled"}.
	for key := range nested {
		if key != "available" && key != "enabled" {
			return false, false
		}
	}
	avRaw, hasAv := nested["available"]
	enRaw, hasEn := nested["enabled"]
	if !hasAv && !hasEn {
		return false, false
	}
	var avPtr, enPtr *bool
	if hasAv {
		if bytes.Equal(bytes.TrimSpace(avRaw), []byte("null")) || json.Unmarshal(avRaw, &avPtr) != nil || avPtr == nil {
			return false, false
		}
	}
	if hasEn {
		if bytes.Equal(bytes.TrimSpace(enRaw), []byte("null")) || json.Unmarshal(enRaw, &enPtr) != nil || enPtr == nil {
			return false, false
		}
	}
	if hasAv && hasEn && *avPtr != *enPtr {
		return false, false
	}
	if hasAv {
		return *avPtr, true
	}
	return *enPtr, true
}

// FetchUpdateCheck performs a strictly read-only, bounded loopback request to
// GET /admin/api/update-check on the telemetry client's loopback oMLX server.
func (c *OMLXTelemetryClient) FetchUpdateCheck(ctx context.Context) (OMLXUpdateCheckSnapshot, error) {
	if c == nil {
		return OMLXUpdateCheckSnapshot{}, errors.New("omlx telemetry client is nil")
	}
	return FetchOMLXUpdateCheck(ctx, omlxPublishedOpenAIBaseURL(c.baseURL), c.apiKey, c.client, defaultOMLXUpdateCheckTimeout)
}

// FetchOMLXUpdateCheck reads GET /admin/api/update-check from a validated
// loopback oMLX server for read-only version comparison. Non-loopback URLs are
// rejected fail-closed, redirects are disabled, and no binary is ever fetched
// or executed.
func FetchOMLXUpdateCheck(
	ctx context.Context,
	baseURL string,
	apiKey string,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXUpdateCheckSnapshot, error) {
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXUpdateCheckSnapshot{}, errors.New("omlx update-check requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	if timeout <= 0 {
		timeout = defaultOMLXUpdateCheckTimeout
	}
	if timeout > maxOMLXUpdateCheckTimeout {
		timeout = maxOMLXUpdateCheckTimeout
	}
	client := wrapOneShotDirectLoopbackHTTPClient(httpClient, timeout)
	defer closeOwnedHTTPTransport(client)
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	body, statusCode, err := getLoopbackJSON(reqCtx, client, normalized+"/admin/api/update-check", strings.TrimSpace(apiKey), maxOMLXUpdateCheckBodyBytes)
	if err != nil {
		return OMLXUpdateCheckSnapshot{}, err
	}
	if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented || statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXUpdateCheckSnapshot{}, ErrOMLXUpdateCheckUnsupported
	}
	if statusCode != http.StatusOK {
		return OMLXUpdateCheckSnapshot{}, fmt.Errorf("omlx update-check returned HTTP %d", statusCode)
	}
	return ParseOMLXUpdateCheck(body, time.Now().UTC())
}

// ParseOMLXUpdateCheck decodes a read-only update-check JSON response and
// validates release URLs against official GitHub HTTPS links only.
func ParseOMLXUpdateCheck(body []byte, now time.Time) (OMLXUpdateCheckSnapshot, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXUpdateCheckSnapshot{}, errors.New("invalid omlx update-check payload")
	}
	var raw struct {
		CurrentVersion  string `json:"current_version"`
		Version         string `json:"version"`
		LatestVersion   string `json:"latest_version"`
		Latest          string `json:"latest"`
		UpdateAvailable *bool  `json:"update_available"`
		ReleaseURL      string `json:"release_url"`
		DownloadURL     string `json:"download_url"`
	}
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return OMLXUpdateCheckSnapshot{}, errors.New("invalid omlx update-check payload")
	}
	cur := strings.TrimSpace(raw.CurrentVersion)
	if cur == "" {
		cur = strings.TrimSpace(raw.Version)
	}
	latest := strings.TrimSpace(raw.LatestVersion)
	if latest == "" {
		latest = strings.TrimSpace(raw.Latest)
	}
	updateAvail := false
	if curVer, okCur := lh.ParseOMLXSemver(cur); okCur {
		if latestVer, okLatest := lh.ParseOMLXSemver(latest); okLatest {
			updateAvail = lh.CompareOMLXSemver(curVer, latestVer) < 0
		} else if raw.UpdateAvailable != nil {
			updateAvail = *raw.UpdateAvailable
		}
	} else if raw.UpdateAvailable != nil {
		updateAvail = *raw.UpdateAvailable
	}
	releaseURL := lh.SanitizeOfficialOMLXReleaseURL(raw.ReleaseURL)
	if releaseURL == "" {
		releaseURL = lh.SanitizeOfficialOMLXReleaseURL(raw.DownloadURL)
	}
	return OMLXUpdateCheckSnapshot{
		CurrentVersion:  clip(cur, 64),
		LatestVersion:   clip(latest, 64),
		UpdateAvailable: updateAvail,
		ReleaseURL:      releaseURL,
		CheckedAt:       now,
	}, nil
}

func getLoopbackJSON(ctx context.Context, client *http.Client, rawURL, apiKey string, maxBytes int64) ([]byte, int, error) {
	if validatedLoopbackURL(rawURL) == "" {
		return nil, 0, errors.New("refusing non-loopback omlx request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, 0, errors.New("failed to construct omlx request")
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, errors.New("omlx loopback endpoint unreachable")
	}
	defer func() {
		_ = resp.Body.Close()
	}()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, resp.StatusCode, errors.New("failed reading omlx response")
	}
	if int64(len(body)) > maxBytes {
		return nil, resp.StatusCode, errors.New("omlx response exceeded size cap")
	}
	return body, resp.StatusCode, nil
}

func parsePutModelPresetPatch(raw []byte, req putModelPresetRequest) (ModelPreset, ModelPresetFieldPresence, OMLXV2ExplicitClears, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("preset request body must be a JSON object")
	}
	var nested map[string]json.RawMessage
	if presetRaw, ok := top["preset"]; ok {
		trimmedPreset := bytes.TrimSpace(presetRaw)
		if string(trimmedPreset) != "null" {
			if err := json.Unmarshal(trimmedPreset, &nested); err != nil {
				return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("preset field must be a JSON object")
			}
		}
	}

	isExplicitNull := func(m map[string]json.RawMessage, key string) bool {
		if m == nil {
			return false
		}
		v, ok := m[key]
		return ok && string(bytes.TrimSpace(v)) == "null"
	}
	hasKey := func(m map[string]json.RawMessage, key string) bool {
		if m == nil {
			return false
		}
		_, ok := m[key]
		return ok
	}

	// Non-nullable fields MUST reject explicit JSON null fail-closed, matching
	// Desktop Zod schemas and docs/omlx-wave1-contract.md.
	if isExplicitNull(nested, "skip_vision_encoder") || isExplicitNull(top, "skip_vision_encoder") {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("skip_vision_encoder must be a boolean and cannot be null")
	}
	if isExplicitNull(nested, "kv_cache_compression") || isExplicitNull(top, "kv_cache_compression") {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("kv_cache_compression must be a string (\"\", \"off\", \"affine8\", or \"affine4\") and cannot be null")
	}
	if isExplicitNull(nested, "speculative_decoding") || isExplicitNull(top, "speculative_decoding") {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("speculative_decoding must be a string (\"\", \"off\", \"dflash\", or \"mtp\") and cannot be null")
	}
	if isExplicitNull(nested, "speculative_drafter") || isExplicitNull(top, "speculative_drafter") {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("speculative_drafter must be a string and cannot be null")
	}
	if isExplicitNull(nested, "lora_adapter") || isExplicitNull(top, "lora_adapter") {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("lora_adapter must be a string and cannot be null")
	}
	if isExplicitNull(nested, "moe_offload_enabled") || isExplicitNull(top, "moe_offload_enabled") {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, errors.New("moe_offload_enabled must be a boolean and cannot be null")
	}

	var (
		incoming ModelPreset
		presence ModelPresetFieldPresence
		clears   OMLXV2ExplicitClears
	)

	if hasKey(nested, "context_length") {
		presence.ContextLength = true
		if req.Preset != nil && req.Preset.ContextLength != nil {
			v := *req.Preset.ContextLength
			incoming.ContextLength = &v
		}
	} else if hasKey(top, "context_length") {
		presence.ContextLength = true
		if req.ContextLength != nil {
			v := *req.ContextLength
			incoming.ContextLength = &v
		}
	}

	if hasKey(nested, "temperature") {
		presence.Temperature = true
		if req.Preset != nil && req.Preset.Temperature != nil {
			v := *req.Preset.Temperature
			incoming.Temperature = &v
		}
	} else if hasKey(top, "temperature") {
		presence.Temperature = true
		if req.Temperature != nil {
			v := *req.Temperature
			incoming.Temperature = &v
		}
	}

	if hasKey(nested, "max_tokens") {
		presence.MaxTokens = true
		if req.Preset != nil && req.Preset.MaxTokens != nil {
			v := *req.Preset.MaxTokens
			incoming.MaxTokens = &v
		}
	} else if hasKey(top, "max_tokens") {
		presence.MaxTokens = true
		if req.MaxTokens != nil {
			v := *req.MaxTokens
			incoming.MaxTokens = &v
		}
	}
	if hasKey(nested, "idle_ttl_seconds") || hasKey(top, "idle_ttl_seconds") {
		presence.IdleTTLSeconds = true
		if req.Preset != nil && req.Preset.IdleTTLSeconds != nil {
			v := *req.Preset.IdleTTLSeconds
			incoming.IdleTTLSeconds = &v
		} else if req.IdleTTLSeconds != nil {
			v := *req.IdleTTLSeconds
			incoming.IdleTTLSeconds = &v
		}
	}
	if hasKey(nested, "memory_guard_gb") {
		presence.MemoryGuardGB = true
		if req.Preset != nil && req.Preset.MemoryGuardGB != nil {
			v := *req.Preset.MemoryGuardGB
			incoming.MemoryGuardGB = &v
		}
	} else if hasKey(top, "memory_guard_gb") {
		presence.MemoryGuardGB = true
		if req.MemoryGuardGB != nil {
			v := *req.MemoryGuardGB
			incoming.MemoryGuardGB = &v
		}
	}

	if hasKey(nested, "hot_cache_max_size") {
		presence.HotCacheMaxSize = true
		if req.Preset != nil {
			incoming.HotCacheMaxSize = strings.TrimSpace(req.Preset.HotCacheMaxSize)
		}
	} else if hasKey(top, "hot_cache_max_size") {
		presence.HotCacheMaxSize = true
		incoming.HotCacheMaxSize = strings.TrimSpace(req.HotCacheMaxSize)
	} else if hasKey(top, "hot_cache_max_mb") {
		presence.HotCacheMaxSize = true
		if req.HotCacheMaxMB != nil && *req.HotCacheMaxMB > 0 {
			incoming.HotCacheMaxSize = FormatPresetHotCacheMB(*req.HotCacheMaxMB)
		}
	}

	if hasKey(nested, "paged_ssd_cache_max_size") {
		presence.PagedSSDCacheMaxSize = true
		if req.Preset != nil {
			incoming.PagedSSDCacheMaxSize = strings.TrimSpace(req.Preset.PagedSSDCacheMaxSize)
		}
	} else if hasKey(top, "paged_ssd_cache_max_size") {
		presence.PagedSSDCacheMaxSize = true
		incoming.PagedSSDCacheMaxSize = strings.TrimSpace(req.PagedSSDCacheMaxSize)
	} else if hasKey(top, "paged_ssd_cache_max_gb") {
		presence.PagedSSDCacheMaxSize = true
		if req.PagedSSDCacheMaxGB != nil && *req.PagedSSDCacheMaxGB > 0 {
			incoming.PagedSSDCacheMaxSize = FormatPresetSSDCacheGB(*req.PagedSSDCacheMaxGB)
		}
	}

	// Preserve exact raw kv_cache_compression spelling (no whitespace/case
	// normalization) so invalid spellings fail closed in NormalizeKVCacheCompression.
	if hasKey(nested, "kv_cache_compression") {
		presence.KVCacheCompression = true
		if req.Preset != nil {
			incoming.KVCacheCompression = req.Preset.KVCacheCompression
		}
		if incoming.KVCacheCompression == "" {
			clears.ClearKVCacheCompression = true
		}
	} else if hasKey(top, "kv_cache_compression") {
		presence.KVCacheCompression = true
		incoming.KVCacheCompression = req.KVCacheCompression
		if incoming.KVCacheCompression == "" {
			clears.ClearKVCacheCompression = true
		}
	}

	if hasKey(nested, "skip_vision_encoder") {
		presence.SkipVisionEncoder = true
		if req.Preset != nil && req.Preset.SkipVisionEncoder != nil {
			v := *req.Preset.SkipVisionEncoder
			incoming.SkipVisionEncoder = &v
		}
	} else if hasKey(top, "skip_vision_encoder") {
		presence.SkipVisionEncoder = true
		if req.SkipVisionEncoder != nil {
			v := *req.SkipVisionEncoder
			incoming.SkipVisionEncoder = &v
		}
	}

	if hasKey(nested, "gpu_power_limit_w") {
		presence.GPUPowerLimitW = true
		if isExplicitNull(nested, "gpu_power_limit_w") {
			clears.ClearGPUPowerLimitW = true
		} else if req.Preset != nil && req.Preset.GPUPowerLimitW != nil {
			v := *req.Preset.GPUPowerLimitW
			incoming.GPUPowerLimitW = &v
		}
	} else if hasKey(top, "gpu_power_limit_w") {
		presence.GPUPowerLimitW = true
		if isExplicitNull(top, "gpu_power_limit_w") {
			clears.ClearGPUPowerLimitW = true
		} else if req.GPUPowerLimitW != nil {
			v := *req.GPUPowerLimitW
			incoming.GPUPowerLimitW = &v
		}
	}

	if hasKey(nested, "thinking_budget_tokens") {
		presence.ThinkingBudgetTokens = true
		if isExplicitNull(nested, "thinking_budget_tokens") {
			clears.ClearThinkingBudgetTokens = true
		} else if req.Preset != nil && req.Preset.ThinkingBudgetTokens != nil {
			v := *req.Preset.ThinkingBudgetTokens
			incoming.ThinkingBudgetTokens = &v
		}
	} else if hasKey(top, "thinking_budget_tokens") {
		presence.ThinkingBudgetTokens = true
		if isExplicitNull(top, "thinking_budget_tokens") {
			clears.ClearThinkingBudgetTokens = true
		} else if req.ThinkingBudgetTokens != nil {
			v := *req.ThinkingBudgetTokens
			incoming.ThinkingBudgetTokens = &v
		}
	}

	if hasKey(nested, "speculative_decoding") {
		presence.SpeculativeDecoding = true
		if req.Preset != nil {
			incoming.SpeculativeDecoding = req.Preset.SpeculativeDecoding
		}
		if incoming.SpeculativeDecoding == "" || incoming.SpeculativeDecoding == ModelPresetSpeculativeDecodingOff {
			clears.ClearSpeculativeDecoding = true
		}
	} else if hasKey(top, "speculative_decoding") {
		presence.SpeculativeDecoding = true
		incoming.SpeculativeDecoding = req.SpeculativeDecoding
		if incoming.SpeculativeDecoding == "" || incoming.SpeculativeDecoding == ModelPresetSpeculativeDecodingOff {
			clears.ClearSpeculativeDecoding = true
		}
	}

	if hasKey(nested, "speculative_drafter") {
		presence.SpeculativeDrafter = true
		if req.Preset != nil {
			incoming.SpeculativeDrafter = req.Preset.SpeculativeDrafter
		}
		if incoming.SpeculativeDrafter == "" {
			clears.ClearSpeculativeDrafter = true
		}
	} else if hasKey(top, "speculative_drafter") {
		presence.SpeculativeDrafter = true
		incoming.SpeculativeDrafter = req.SpeculativeDrafter
		if incoming.SpeculativeDrafter == "" {
			clears.ClearSpeculativeDrafter = true
		}
	}

	if hasKey(nested, "lora_adapter") {
		presence.LoRAAdapter = true
		if req.Preset != nil {
			incoming.LoRAAdapter = req.Preset.LoRAAdapter
		}
		if incoming.LoRAAdapter == "" {
			clears.ClearLoRAAdapter = true
		}
	} else if hasKey(top, "lora_adapter") {
		presence.LoRAAdapter = true
		incoming.LoRAAdapter = req.LoRAAdapter
		if incoming.LoRAAdapter == "" {
			clears.ClearLoRAAdapter = true
		}
	}

	if hasKey(nested, "moe_offload_enabled") {
		presence.MoEOffloadEnabled = true
		if req.Preset != nil && req.Preset.MoEOffloadEnabled != nil {
			v := *req.Preset.MoEOffloadEnabled
			incoming.MoEOffloadEnabled = &v
			if !v {
				clears.ClearMoEOffloadEnabled = true
			}
		}
	} else if hasKey(top, "moe_offload_enabled") {
		presence.MoEOffloadEnabled = true
		if req.MoEOffloadEnabled != nil {
			v := *req.MoEOffloadEnabled
			incoming.MoEOffloadEnabled = &v
			if !v {
				clears.ClearMoEOffloadEnabled = true
			}
		}
	}

	if err := parseOMLXAdditionalAliasesPatch(nested, top, req, &incoming, &presence, &clears); err != nil {
		return ModelPreset{}, ModelPresetFieldPresence{}, OMLXV2ExplicitClears{}, err
	}

	return incoming, presence, clears, nil
}
