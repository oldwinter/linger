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
)

// Server-enforced validation bounds and canonical values for managed oMLX
// v0.8.6-v0.8.9 runtime preset extensions.
const (
	ModelPresetKVCacheCompressionOff     = "off"
	ModelPresetKVCacheCompressionAffine8 = "affine8"
	ModelPresetKVCacheCompressionAffine4 = "affine4"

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
)

// OMLXV2ExplicitClears records v0.8.9 preset fields that a caller explicitly
// cleared (for example via JSON null or empty string) so PUT /admin/api/models/{id}/settings
// receives the corresponding reset value even when no prior local preset existed.
type OMLXV2ExplicitClears struct {
	ClearKVCacheCompression   bool
	ClearSkipVisionEncoder    bool
	ClearGPUPowerLimitW       bool
	ClearThinkingBudgetTokens bool
}

// OMLXSettingsFieldGroup binds one LingerX preset field name and capability
// token to the exact upstream oMLX PUT /admin/api/models/{id}/settings keys it owns.
type OMLXSettingsFieldGroup struct {
	PresetField string
	Capability  string
	APIKeys     []string
	Patch       map[string]any
}

// OMLXSettingsApplyReport summarizes the outcome of pushing managed oMLX v0.8.9
// preset settings, including any older-oMLX HTTP 422 extra_forbidden degradation.
type OMLXSettingsApplyReport struct {
	AppliedFields        []string `json:"applied_fields,omitempty"`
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
	appliedByModel map[string]ModelPreset
	degradedFields map[string]bool
	probe          *OMLXRuntimeProbeSnapshot
	updatedAt      time.Time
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

// NormalizeKVCacheCompression validates and normalizes kv_cache_compression to
// "", "off", "affine8", or "affine4", failing closed on any unknown value.
func NormalizeKVCacheCompression(raw string) (string, error) {
	norm := strings.ToLower(strings.TrimSpace(raw))
	switch norm {
	case "", ModelPresetKVCacheCompressionOff, ModelPresetKVCacheCompressionAffine8, ModelPresetKVCacheCompressionAffine4:
		return norm, nil
	default:
		return "", fmt.Errorf("invalid kv_cache_compression %q (expected off, affine8, or affine4)", raw)
	}
}

// HasOMLXV2Settings reports whether preset configures any of the four managed
// oMLX v0.8.9 preset extension fields.
func (p ModelPreset) HasOMLXV2Settings() bool {
	return strings.TrimSpace(p.KVCacheCompression) != "" ||
		p.SkipVisionEncoder != nil ||
		p.GPUPowerLimitW != nil ||
		p.ThinkingBudgetTokens != nil
}

// ApplyModelVisionCapability sets VLM vision capability flags on caps while
// preserving read-only and non-oMLX engine restrictions.
func ApplyModelVisionCapability(caps ModelPresetCapabilities, isVLM bool) ModelPresetCapabilities {
	caps.IsVLM = isVLM
	caps.SupportsSkipVisionEncoder = !caps.ReadOnly && caps.Managed && caps.Engine == EngineOMLX && isVLM
	return caps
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
		}
	}
	return out
}

func (b *OMLXBackend) putModelSettingsRaw(ctx context.Context, servedID string, patch map[string]any) (int, []byte, error) {
	if b == nil {
		return 0, nil, errors.New("omlx backend is nil")
	}
	endpoint := b.baseURL + "/admin/api/models/" + url.PathEscape(servedID) + "/settings"
	if validatedLoopbackURL(endpoint) == "" {
		return 0, nil, errors.New("refusing non-loopback omlx settings request")
	}
	encoded, err := json.Marshal(patch)
	if err != nil {
		return 0, nil, errors.New("encode omlx model settings")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, bytes.NewReader(encoded))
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
		return 0, nil, errors.New("omlx settings request failed")
	}
	defer func() {
		_ = resp.Body.Close()
	}()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxOMLXSettings422BodyBytes+1))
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

// ConfigureModelSettingsWithDegradation sends grouped settings patches to
// loopback PUT /admin/api/models/{id}/settings and gracefully degrades on
// older oMLX HTTP 422 (extra_forbidden) or 404/501 responses by retrying the
// supported subset without blocking model loads.
func (b *OMLXBackend) ConfigureModelSettingsWithDegradation(
	ctx context.Context,
	modelID string,
	groups []OMLXSettingsFieldGroup,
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
	if served == "" {
		return report, errors.New("omlx settings requires a model ID")
	}

	remaining := slices.Clone(groups)
	maxAttempts := len(groups) + 1
	for attempt := 0; attempt < maxAttempts && len(remaining) > 0; attempt++ {
		patch := mergeOMLXSettingsGroups(remaining)
		statusCode, body, err := b.putModelSettingsRaw(ctx, served, patch)
		report.StatusCode = statusCode
		if err != nil {
			return report, err
		}
		if statusCode >= 200 && statusCode < 300 {
			for _, g := range remaining {
				report.AppliedFields = appendUniqueSorted(report.AppliedFields, g.PresetField)
			}
			report.Degraded = len(report.UnsupportedFields) > 0
			return report, nil
		}
		if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
			for _, g := range remaining {
				report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, g.PresetField)
				report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, g.Capability)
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
			rejected := false
			for _, apiKey := range g.APIKeys {
				if _, hit := rejectedSet[apiKey]; hit {
					rejected = true
					break
				}
			}
			if rejected {
				matchedAny = true
				report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, g.PresetField)
				report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, g.Capability)
				continue
			}
			nextRemaining = append(nextRemaining, g)
		}
		if matchedAny {
			remaining = nextRemaining
			continue
		}

		// Older or custom 422 response without parseable Pydantic extra_forbidden
		// field locs: probe each remaining group individually so supported fields
		// still succeed while rejected fields degrade cleanly.
		if len(remaining) == 1 {
			report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, remaining[0].PresetField)
			report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, remaining[0].Capability)
			report.Degraded = len(report.UnsupportedFields) > 0
			return report, nil
		}
		for _, g := range remaining {
			subCode, _, subErr := b.putModelSettingsRaw(ctx, served, g.Patch)
			report.StatusCode = subCode
			if subErr != nil {
				return report, subErr
			}
			switch {
			case subCode >= 200 && subCode < 300:
				report.AppliedFields = appendUniqueSorted(report.AppliedFields, g.PresetField)
			case subCode == http.StatusUnprocessableEntity || subCode == http.StatusNotFound || subCode == http.StatusNotImplemented:
				report.UnsupportedFields = appendUniqueSorted(report.UnsupportedFields, g.PresetField)
				report.DegradedCapabilities = appendUniqueSorted(report.DegradedCapabilities, g.Capability)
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

// ApplyModelPresetV2SettingsWithDegradation applies managed oMLX v0.8.9 preset
// settings for modelID, retrying supported subsets on HTTP 422 extra_forbidden
// and recording tracked state and degraded capabilities for this backend.
func (b *OMLXBackend) ApplyModelPresetV2SettingsWithDegradation(
	ctx context.Context,
	modelID string,
	target *ModelPreset,
	prev *ModelPreset,
	clears OMLXV2ExplicitClears,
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
	report, err := b.ConfigureModelSettingsWithDegradation(ctx, modelID, groups)
	if err != nil {
		return report, err
	}
	var applied ModelPreset
	if target != nil {
		applied = StripUnsupportedPresetFields(*target, effectivePrev, report.UnsupportedFields)
	}
	b.recordAppliedV2State(modelID, applied, report.UnsupportedFields)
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

func (b *OMLXBackend) recordAppliedV2State(modelID string, applied ModelPreset, unsupportedFields []string) {
	if b == nil {
		return
	}
	key := omlxV2StateKey(b.BaseURL())
	id := strings.TrimSpace(modelID)
	if key == "" {
		return
	}
	now := time.Now().UTC()
	if b.now != nil {
		now = b.now().UTC()
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st := getOrCreateOMLXV2StateLocked(key, now)
	if id != "" {
		if applied.HasOMLXV2Settings() {
			if len(st.appliedByModel) >= maxOMLXV2TrackedModelsPerBackend {
				clear(st.appliedByModel)
			}
			st.appliedByModel[id] = cloneModelPreset(applied)
		} else {
			delete(st.appliedByModel, id)
		}
	}
	for _, field := range unsupportedFields {
		if field != "" {
			st.degradedFields[field] = true
		}
	}
}

// DegradedPresetCapabilities returns any v0.8.9 preset fields previously
// rejected with HTTP 422 extra_forbidden by this oMLX server.
func (b *OMLXBackend) DegradedPresetCapabilities() []string {
	if b == nil {
		return nil
	}
	key := omlxV2StateKey(b.BaseURL())
	if key == "" {
		return nil
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st, ok := omlxV2States[key]
	if !ok || len(st.degradedFields) == 0 {
		return nil
	}
	out := make([]string, 0, len(st.degradedFields))
	for field := range st.degradedFields {
		out = append(out, field)
	}
	slices.Sort(out)
	return out
}

// RecordOMLXRuntimeProbe caches a sanitized runtime probe snapshot for this
// oMLX backend without performing network I/O.
func (b *OMLXBackend) RecordOMLXRuntimeProbe(snap OMLXRuntimeProbeSnapshot) {
	if b == nil {
		return
	}
	key := omlxV2StateKey(b.BaseURL())
	if key == "" {
		return
	}
	now := snap.ObservedAt
	if now.IsZero() {
		now = time.Now().UTC()
		snap.ObservedAt = now
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st := getOrCreateOMLXV2StateLocked(key, now)
	copied := snap
	st.probe = &copied
}

// CachedOMLXRuntimeProbe returns the most recently cached version and
// custom-kernel probe snapshot for this oMLX backend without network I/O.
func (b *OMLXBackend) CachedOMLXRuntimeProbe() (OMLXRuntimeProbeSnapshot, bool) {
	if b == nil {
		return OMLXRuntimeProbeSnapshot{}, false
	}
	key := omlxV2StateKey(b.BaseURL())
	if key == "" {
		return OMLXRuntimeProbeSnapshot{}, false
	}
	omlxV2StateMu.Lock()
	defer omlxV2StateMu.Unlock()
	st, ok := omlxV2States[key]
	if !ok || st.probe == nil {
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
	baseURL := omlxV2StateKey(b.BaseURL())
	if validatedLoopbackURL(baseURL) == "" {
		return OMLXRuntimeProbeSnapshot{}, errors.New("refusing non-loopback omlx status probe")
	}
	now := time.Now().UTC()
	if b.now != nil {
		now = b.now().UTC()
	}
	probeCtx, cancel := context.WithTimeout(ctx, defaultOMLXUpdateCheckTimeout)
	defer cancel()

	client := wrapDirectLoopbackHTTPClient(b.client, defaultOMLXUpdateCheckTimeout)
	statusBody, statusCode, err := getLoopbackJSON(probeCtx, client, baseURL+"/api/status", b.apiKey, maxOMLXAdminResponseBytes)
	if err != nil {
		return OMLXRuntimeProbeSnapshot{}, err
	}
	var snap OMLXRuntimeProbeSnapshot
	if statusCode == http.StatusOK {
		parsed, parseErr := ParseOMLXStatusProbe(statusBody, now)
		if parseErr != nil {
			return OMLXRuntimeProbeSnapshot{}, parseErr
		}
		snap = parsed
	} else if statusCode != http.StatusNotFound && statusCode != http.StatusNotImplemented && statusCode != http.StatusUnauthorized {
		return OMLXRuntimeProbeSnapshot{}, fmt.Errorf("omlx status probe returned HTTP %d", statusCode)
	}

	if updateSnap, updErr := FetchOMLXUpdateCheck(probeCtx, baseURL, b.apiKey, client, defaultOMLXUpdateCheckTimeout); updErr == nil {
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
// absent or older than ttl (defaulting to 5 minutes).
func (b *OMLXBackend) RefreshOMLXRuntimeProbeIfStale(ctx context.Context, ttl time.Duration) (OMLXRuntimeProbeSnapshot, error) {
	if b == nil {
		return OMLXRuntimeProbeSnapshot{}, errors.New("omlx backend is nil")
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
	// Integer count: e.g. 0 or 3.
	var count int
	if err := json.Unmarshal(raw, &count); err == nil {
		if count < 0 {
			count = 0
		}
		return true, count, count
	}
	// Boolean flag: e.g. false or true.
	var flag bool
	if err := json.Unmarshal(raw, &flag); err == nil {
		if flag {
			return true, 1, 1
		}
		return true, 0, 0
	}
	// Array of kernel names or objects: e.g. [] or ["paged_attention"].
	var list []json.RawMessage
	if err := json.Unmarshal(raw, &list); err == nil {
		return true, len(list), len(list)
	}
	// Map of kernel name -> {"available": bool} or bool.
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err == nil {
		avail := 0
		for _, val := range obj {
			var b bool
			if json.Unmarshal(val, &b) == nil {
				if b {
					avail++
				}
				continue
			}
			var entry struct {
				Available *bool `json:"available"`
				Enabled   *bool `json:"enabled"`
			}
			if json.Unmarshal(val, &entry) == nil {
				if entry.Available != nil && *entry.Available {
					avail++
				} else if entry.Available == nil && entry.Enabled != nil && *entry.Enabled {
					avail++
				}
			}
		}
		return true, avail, len(obj)
	}
	return false, 0, 0
}

// FetchUpdateCheck performs a strictly read-only, bounded loopback request to
// GET /admin/api/update-check on the telemetry client's loopback oMLX server.
func (c *OMLXTelemetryClient) FetchUpdateCheck(ctx context.Context) (OMLXUpdateCheckSnapshot, error) {
	if c == nil {
		return OMLXUpdateCheckSnapshot{}, errors.New("omlx telemetry client is nil")
	}
	return FetchOMLXUpdateCheck(ctx, c.baseURL, c.apiKey, c.client, defaultOMLXUpdateCheckTimeout)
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
	client := wrapDirectLoopbackHTTPClient(httpClient, timeout)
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
	if curVer, okCur := parseOMLXPresetSemver(cur); okCur {
		if latestVer, okLatest := parseOMLXPresetSemver(latest); okLatest {
			updateAvail = compareOMLXPresetSemver(curVer, latestVer) < 0
		} else if raw.UpdateAvailable != nil {
			updateAvail = *raw.UpdateAvailable
		}
	} else if raw.UpdateAvailable != nil {
		updateAvail = *raw.UpdateAvailable
	}
	releaseURL := sanitizeOfficialOMLXReleaseURL(raw.ReleaseURL)
	if releaseURL == "" {
		releaseURL = sanitizeOfficialOMLXReleaseURL(raw.DownloadURL)
	}
	return OMLXUpdateCheckSnapshot{
		CurrentVersion:  clip(cur, 64),
		LatestVersion:   clip(latest, 64),
		UpdateAvailable: updateAvail,
		ReleaseURL:      releaseURL,
		CheckedAt:       now,
	}, nil
}

func sanitizeOfficialOMLXReleaseURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 256 {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "https" {
		return ""
	}
	if !strings.EqualFold(parsed.Hostname(), "github.com") {
		return ""
	}
	if !strings.HasPrefix(strings.ToLower(parsed.Path), "/jundot/omlx/") {
		return ""
	}
	return parsed.String()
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

type omlxPresetSemver struct {
	major      int
	minor      int
	patch      int
	prerelease string
}

func parseOMLXPresetSemver(raw string) (omlxPresetSemver, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return omlxPresetSemver{}, false
	}
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	if core, _, found := strings.Cut(s, "+"); found {
		s = core
	}
	core, pre, _ := strings.Cut(s, "-")
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return omlxPresetSemver{}, false
	}
	maj, err1 := strconv.Atoi(parts[0])
	minVal, err2 := strconv.Atoi(parts[1])
	pat, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil || maj < 0 || minVal < 0 || pat < 0 {
		return omlxPresetSemver{}, false
	}
	return omlxPresetSemver{
		major:      maj,
		minor:      minVal,
		patch:      pat,
		prerelease: strings.TrimSpace(pre),
	}, true
}

func compareOMLXPresetSemver(a, b omlxPresetSemver) int {
	if a.major != b.major {
		if a.major < b.major {
			return -1
		}
		return 1
	}
	if a.minor != b.minor {
		if a.minor < b.minor {
			return -1
		}
		return 1
	}
	if a.patch != b.patch {
		if a.patch < b.patch {
			return -1
		}
		return 1
	}
	if a.prerelease == b.prerelease {
		return 0
	}
	if a.prerelease == "" {
		return 1
	}
	if b.prerelease == "" {
		return -1
	}
	return strings.Compare(a.prerelease, b.prerelease)
}

func detectOMLXV2ExplicitClears(raw []byte) OMLXV2ExplicitClears {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return OMLXV2ExplicitClears{}
	}
	var nested map[string]json.RawMessage
	if presetRaw, ok := top["preset"]; ok {
		_ = json.Unmarshal(presetRaw, &nested)
	}
	isExplicitNull := func(m map[string]json.RawMessage, key string) bool {
		if m == nil {
			return false
		}
		v, ok := m[key]
		return ok && string(bytes.TrimSpace(v)) == "null"
	}
	isExplicitEmptyString := func(m map[string]json.RawMessage, key string) bool {
		if m == nil {
			return false
		}
		v, ok := m[key]
		if !ok {
			return false
		}
		var s string
		return json.Unmarshal(v, &s) == nil && strings.TrimSpace(s) == ""
	}
	return OMLXV2ExplicitClears{
		ClearKVCacheCompression:   isExplicitNull(nested, "kv_cache_compression") || isExplicitEmptyString(nested, "kv_cache_compression") || isExplicitNull(top, "kv_cache_compression"),
		ClearSkipVisionEncoder:    isExplicitNull(nested, "skip_vision_encoder") || isExplicitNull(top, "skip_vision_encoder"),
		ClearGPUPowerLimitW:       isExplicitNull(nested, "gpu_power_limit_w") || isExplicitNull(top, "gpu_power_limit_w"),
		ClearThinkingBudgetTokens: isExplicitNull(nested, "thinking_budget_tokens") || isExplicitNull(top, "thinking_budget_tokens"),
	}
}
