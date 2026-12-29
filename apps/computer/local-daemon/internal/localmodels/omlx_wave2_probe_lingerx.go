package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// OMLXCacheProbeRequest carries the bounded prompt payload sent to read-only
// POST /admin/api/cache/probe. Raw Prompt text must NEVER be logged or echoed.
type OMLXCacheProbeRequest struct {
	Prompt  string `json:"prompt"`
	ModelID string `json:"model_id,omitempty"`
}

// OMLXCacheProbeResult holds the privacy-safe 3-state cache diagnostic summary
// (RAM hot blocks / SSD cold blocks / cache miss counts and ratios).
type OMLXCacheProbeResult struct {
	Supported     bool    `json:"supported"`
	Reason        string  `json:"reason,omitempty"`
	ModelID       string  `json:"model_id,omitempty"`
	TotalTokens   int64   `json:"total_tokens"`
	TotalBlocks   int64   `json:"total_blocks"`
	HotRAMBlocks  int64   `json:"hot_ram_blocks"`
	HotRAMTokens  int64   `json:"hot_ram_tokens"`
	HotRAMRatio   float64 `json:"hot_ram_ratio"`
	ColdSSDBlocks int64   `json:"cold_ssd_blocks"`
	ColdSSDTokens int64   `json:"cold_ssd_tokens"`
	ColdSSDRatio  float64 `json:"cold_ssd_ratio"`
	MissBlocks    int64   `json:"miss_blocks"`
	MissTokens    int64   `json:"miss_tokens"`
	MissRatio     float64 `json:"miss_ratio"`
	CacheHitRatio float64 `json:"cache_hit_ratio"`
	ObservedAt    string  `json:"observed_at,omitempty"`
}

// OMLXConflictProbeStatus is the explicit tri-state outcome for probing one
// live oMLX mutual-exclusion setting (LoRA, MoE SSD offload, or speculative
// decoding). Failed or unavailable probes stay Unknown instead of false.
type OMLXConflictProbeStatus string

// Tri-state status constants for OMLXLiveConflictSnapshot.
const (
	OMLXConflictStatusUnknown OMLXConflictProbeStatus = "unknown"
	OMLXConflictStatusFalse   OMLXConflictProbeStatus = "false"
	OMLXConflictStatusTrue    OMLXConflictProbeStatus = "true"
)

// OMLXLiveConflictSnapshot captures the explicit tri-state result of reading
// loopback GET /admin/api/models/{id}/settings for bidirectional DFlash/MTP
// vs LoRA/MoE SSD offload mutual-exclusion enforcement, bound to the exact
// managed processGeneration observed during the probe.
type OMLXLiveConflictSnapshot struct {
	Readable          bool
	Reason            string
	ActiveLoRA        OMLXConflictProbeStatus
	MoEOffload        OMLXConflictProbeStatus
	ActiveSpeculative OMLXConflictProbeStatus
	SpeculativeMode   string
	ProcessGeneration uint64
}

func unknownOMLXLiveConflictSnapshot(reason string) OMLXLiveConflictSnapshot {
	return OMLXLiveConflictSnapshot{
		Readable:          false,
		Reason:            reason,
		ActiveLoRA:        OMLXConflictStatusUnknown,
		MoEOffload:        OMLXConflictStatusUnknown,
		ActiveSpeculative: OMLXConflictStatusUnknown,
	}
}

// ProbeOMLXCache invokes read-only POST /admin/api/cache/probe on a validated
// loopback oMLX server and returns a privacy-safe 3-state cache diagnostic
// summary. Raw prompt text is strictly bounded (<= 65536 UTF-8 bytes) and is
// NEVER logged, traced, echoed in errors, or persisted.
func ProbeOMLXCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	req OMLXCacheProbeRequest,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheProbeResult, error) {
	if len(req.Prompt) > MaxOMLXCacheProbePromptBytes {
		return OMLXCacheProbeResult{}, ErrOMLXCacheProbePromptTooLarge
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXCacheProbeRequest
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID != "" && !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXModelPathSegment
	}
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXCacheProbeResult{}, errors.New("omlx cache/probe requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")

	payload := map[string]any{
		"prompt": req.Prompt,
	}
	if modelID != "" {
		payload["model"] = modelID
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OMLXCacheProbeResult{}, errors.New("failed to encode omlx cache/probe request")
	}
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodPost,
		normalized+"/admin/api/cache/probe",
		apiKey,
		encoded,
		httpClient,
		timeout,
		maxOMLXCacheOpResponseBytes,
	)
	if err != nil {
		return OMLXCacheProbeResult{}, err
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
			ModelID:   modelID,
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonAdminAuthRequired,
			ModelID:   modelID,
		}, nil
	}
	if statusCode != http.StatusOK {
		return OMLXCacheProbeResult{}, &omlxHTTPStatusError{op: "cache/probe", statusCode: statusCode}
	}
	return ParseOMLXCacheProbe(body, modelID, time.Now().UTC())
}

// ParseOMLXCacheProbe parses a bounded POST /admin/api/cache/probe response
// into a privacy-safe 3-state (hot RAM / cold SSD / miss) diagnostic summary
// that strips any raw prompt or token text. Missing per-tier counters are
// derived separately from block entries without double-counting explicit
// top-level counters, and explicit total counters take precedence.
func ParseOMLXCacheProbe(body []byte, fallbackModelID string, now time.Time) (OMLXCacheProbeResult, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXCacheProbeResult{}, errors.New("invalid omlx cache/probe payload")
	}
	var doc struct {
		ModelID       string   `json:"model_id"`
		Model         string   `json:"model"`
		TotalTokens   int64    `json:"total_tokens"`
		PromptTokens  int64    `json:"prompt_tokens"`
		TotalBlocks   int64    `json:"total_blocks"`
		HotRAMBlocks  int64    `json:"hot_ram_blocks"`
		HotBlocks     int64    `json:"hot_blocks"`
		RAMBlocks     int64    `json:"ram_blocks"`
		HotRAMTokens  int64    `json:"hot_ram_tokens"`
		HotTokens     int64    `json:"hot_tokens"`
		RAMTokens     int64    `json:"ram_tokens"`
		HotRAMRatio   *float64 `json:"hot_ram_ratio"`
		HotRatio      *float64 `json:"hot_ratio"`
		ColdSSDBlocks int64    `json:"cold_ssd_blocks"`
		SSDBlocks     int64    `json:"ssd_blocks"`
		ColdBlocks    int64    `json:"cold_blocks"`
		ColdSSDTokens int64    `json:"cold_ssd_tokens"`
		SSDTokens     int64    `json:"ssd_tokens"`
		ColdTokens    int64    `json:"cold_tokens"`
		ColdSSDRatio  *float64 `json:"cold_ssd_ratio"`
		SSDRatio      *float64 `json:"ssd_ratio"`
		MissBlocks    int64    `json:"miss_blocks"`
		UncachedBlks  int64    `json:"uncached_blocks"`
		MissTokens    int64    `json:"miss_tokens"`
		UncachedToks  int64    `json:"uncached_tokens"`
		MissRatio     *float64 `json:"miss_ratio"`
		CacheHitRatio *float64 `json:"cache_hit_ratio"`
		HitRatio      *float64 `json:"hit_ratio"`
		Blocks        []struct {
			State  string `json:"state"`
			Tier   string `json:"tier"`
			Status string `json:"status"`
			Tokens int64  `json:"tokens"`
		} `json:"blocks"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXCacheProbeResult{}, errors.New("invalid omlx cache/probe payload")
	}

	firstPositiveInt := func(vals ...int64) int64 {
		for _, v := range vals {
			if v > 0 {
				return v
			}
		}
		return 0
	}

	hotBlocks := firstPositiveInt(doc.HotRAMBlocks, doc.HotBlocks, doc.RAMBlocks)
	coldBlocks := firstPositiveInt(doc.ColdSSDBlocks, doc.SSDBlocks, doc.ColdBlocks)
	missBlocks := firstPositiveInt(doc.MissBlocks, doc.UncachedBlks)
	hotTokens := firstPositiveInt(doc.HotRAMTokens, doc.HotTokens, doc.RAMTokens)
	coldTokens := firstPositiveInt(doc.ColdSSDTokens, doc.SSDTokens, doc.ColdTokens)
	missTokens := firstPositiveInt(doc.MissTokens, doc.UncachedToks)

	hotBlockWeight := float64(hotBlocks)
	coldBlockWeight := float64(coldBlocks)
	missBlockWeight := float64(missBlocks)
	hotTokenWeight := float64(hotTokens)
	coldTokenWeight := float64(coldTokens)
	missTokenWeight := float64(missTokens)

	if len(doc.Blocks) > 0 {
		var (
			aggHotBlocks, aggColdBlocks, aggMissBlocks                int64
			aggHotTokens, aggColdTokens, aggMissTokens                int64
			aggHotBlockWeight, aggColdBlockWeight, aggMissBlockWeight float64
			aggHotTokenWeight, aggColdTokenWeight, aggMissTokenWeight float64
		)
		for _, blk := range doc.Blocks {
			state := strings.ToLower(strings.TrimSpace(blk.State))
			if state == "" {
				state = strings.ToLower(strings.TrimSpace(blk.Tier))
			}
			if state == "" {
				state = strings.ToLower(strings.TrimSpace(blk.Status))
			}
			toks := max(blk.Tokens, 0)
			tokWeight := float64(toks)
			switch state {
			case "hot", "ram", "hot_ram", "memory", "hit_ram":
				aggHotBlocks = saturatingAddInt64(aggHotBlocks, 1)
				aggHotTokens = saturatingAddInt64(aggHotTokens, toks)
				aggHotBlockWeight++
				aggHotTokenWeight += tokWeight
			case "ssd", "cold", "cold_ssd", "disk", "paged_ssd", "hit_ssd":
				aggColdBlocks = saturatingAddInt64(aggColdBlocks, 1)
				aggColdTokens = saturatingAddInt64(aggColdTokens, toks)
				aggColdBlockWeight++
				aggColdTokenWeight += tokWeight
			default:
				aggMissBlocks = saturatingAddInt64(aggMissBlocks, 1)
				aggMissTokens = saturatingAddInt64(aggMissTokens, toks)
				aggMissBlockWeight++
				aggMissTokenWeight += tokWeight
			}
		}
		if hotBlocks == 0 {
			hotBlocks = aggHotBlocks
			hotBlockWeight = aggHotBlockWeight
		}
		if coldBlocks == 0 {
			coldBlocks = aggColdBlocks
			coldBlockWeight = aggColdBlockWeight
		}
		if missBlocks == 0 {
			missBlocks = aggMissBlocks
			missBlockWeight = aggMissBlockWeight
		}
		if hotTokens == 0 {
			hotTokens = aggHotTokens
			hotTokenWeight = aggHotTokenWeight
		}
		if coldTokens == 0 {
			coldTokens = aggColdTokens
			coldTokenWeight = aggColdTokenWeight
		}
		if missTokens == 0 {
			missTokens = aggMissTokens
			missTokenWeight = aggMissTokenWeight
		}
	}

	explicitTotalBlocks := firstPositiveInt(doc.TotalBlocks)
	totalBlocks := explicitTotalBlocks
	if totalBlocks == 0 {
		totalBlocks = saturatingAddInt64(hotBlocks, coldBlocks, missBlocks)
	}
	explicitTotalTokens := firstPositiveInt(doc.TotalTokens, doc.PromptTokens)
	totalTokens := explicitTotalTokens
	if totalTokens == 0 {
		totalTokens = saturatingAddInt64(hotTokens, coldTokens, missTokens)
	}

	computeRatio := func(explicit ...*float64) (float64, bool) {
		for _, p := range explicit {
			if p != nil {
				return clampRatio01(*p), true
			}
		}
		return 0, false
	}

	hotRatio, hasHotRatio := computeRatio(doc.HotRAMRatio, doc.HotRatio)
	coldRatio, hasColdRatio := computeRatio(doc.ColdSSDRatio, doc.SSDRatio)
	missRatio, hasMissRatio := computeRatio(doc.MissRatio)
	hitRatio, hasHitRatio := computeRatio(doc.CacheHitRatio, doc.HitRatio)

	switch {
	case hotTokenWeight > 0 || coldTokenWeight > 0 || missTokenWeight > 0:
		tokenSum := hotTokenWeight + coldTokenWeight + missTokenWeight
		denom := max(float64(explicitTotalTokens), tokenSum)
		if denom > 0 && !math.IsNaN(denom) && !math.IsInf(denom, 0) {
			if !hasHotRatio {
				hotRatio = clampRatio01(hotTokenWeight / denom)
			}
			if !hasColdRatio {
				coldRatio = clampRatio01(coldTokenWeight / denom)
			}
			if !hasMissRatio {
				missRatio = clampRatio01(missTokenWeight / denom)
			}
			if !hasHitRatio && !hasHotRatio && !hasColdRatio {
				hitRatio = clampRatio01((hotTokenWeight + coldTokenWeight) / denom)
			}
		}
	case hotBlockWeight > 0 || coldBlockWeight > 0 || missBlockWeight > 0:
		blockSum := hotBlockWeight + coldBlockWeight + missBlockWeight
		denom := max(float64(explicitTotalBlocks), blockSum)
		if denom > 0 && !math.IsNaN(denom) && !math.IsInf(denom, 0) {
			if !hasHotRatio {
				hotRatio = clampRatio01(hotBlockWeight / denom)
			}
			if !hasColdRatio {
				coldRatio = clampRatio01(coldBlockWeight / denom)
			}
			if !hasMissRatio {
				missRatio = clampRatio01(missBlockWeight / denom)
			}
			if !hasHitRatio && !hasHotRatio && !hasColdRatio {
				hitRatio = clampRatio01((hotBlockWeight + coldBlockWeight) / denom)
			}
		}
	}
	if !hasHitRatio && (hasHotRatio || hasColdRatio) {
		hitRatio = clampRatio01(hotRatio + coldRatio)
	}

	modelID := sanitizeOMLXDisplayString(doc.ModelID, 256)
	if modelID == "" {
		modelID = sanitizeOMLXDisplayString(doc.Model, 256)
	}
	if modelID == "" {
		modelID = sanitizeOMLXDisplayString(fallbackModelID, 256)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return OMLXCacheProbeResult{
		Supported:     true,
		ModelID:       modelID,
		TotalTokens:   totalTokens,
		TotalBlocks:   totalBlocks,
		HotRAMBlocks:  hotBlocks,
		HotRAMTokens:  hotTokens,
		HotRAMRatio:   hotRatio,
		ColdSSDBlocks: coldBlocks,
		ColdSSDTokens: coldTokens,
		ColdSSDRatio:  coldRatio,
		MissBlocks:    missBlocks,
		MissTokens:    missTokens,
		MissRatio:     missRatio,
		CacheHitRatio: hitRatio,
		ObservedAt:    now.UTC().Format(time.RFC3339),
	}, nil
}

// ProbeCache queries read-only POST /admin/api/cache/probe on the telemetry
// client's loopback oMLX server without logging or echoing raw prompt text.
func (c *OMLXTelemetryClient) ProbeCache(ctx context.Context, req OMLXCacheProbeRequest) (OMLXCacheProbeResult, error) {
	if c == nil {
		return OMLXCacheProbeResult{}, errors.New("omlx telemetry client is nil")
	}
	return ProbeOMLXCache(ctx, omlxPublishedOpenAIBaseURL(c.baseURL), c.apiKey, req, c.client, c.timeout)
}

// ProbeCache queries read-only POST /admin/api/cache/probe on this backend.
func (b *OMLXBackend) ProbeCache(ctx context.Context, req OMLXCacheProbeRequest) (OMLXCacheProbeResult, error) {
	if len(req.Prompt) > MaxOMLXCacheProbePromptBytes {
		return OMLXCacheProbeResult{}, ErrOMLXCacheProbePromptTooLarge
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXCacheProbeRequest
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID != "" && !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXModelPathSegment
	}
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   modelID,
		}, nil
	}
	servedReq := req
	if modelID != "" {
		if resolved := b.resolveServedModelID(modelID); ValidOMLXServedModelPathSegment(resolved) {
			servedReq.ModelID = resolved
		}
	}
	res, err := ProbeOMLXCache(ctx, omlxPublishedOpenAIBaseURL(b.currentBaseURL()), b.apiKey, servedReq, b.client, defaultOMLXWave2Timeout)
	if res.ModelID == "" && modelID != "" {
		res.ModelID = modelID
	}
	return res, err
}

// ProbeModelLiveConflicts inspects live loopback
// GET /admin/api/models/{id}/settings on this oMLX backend and returns an
// explicit tri-state conflict snapshot (active LoRA, MoE SSD offload, and
// active speculative decoding) bound to the observed processGeneration. Any
// transport, auth, HTTP, generation-change, JSON decode, or invalid field-type
// failure returns Readable=false with Unknown statuses so callers never
// collapse unknown live state to false.
func (b *OMLXBackend) ProbeModelLiveConflicts(ctx context.Context, modelID string) OMLXLiveConflictSnapshot {
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return unknownOMLXLiveConflictSnapshot(OMLXDegradeReasonNotRunning)
	}
	served := b.resolveServedModelID(modelID)
	if !ValidOMLXServedModelPathSegment(served) {
		return unknownOMLXLiveConflictSnapshot("invalid_model_id")
	}
	reqCtx, expectGen, exited, rawBaseURL, done, reqErr := b.beginCurrentManagedRequest(ctx)
	if reqErr != nil {
		return unknownOMLXLiveConflictSnapshot(OMLXDegradeReasonNotRunning)
	}
	defer done()
	baseURL := validatedLoopbackURL(rawBaseURL)
	if baseURL == "" {
		return unknownOMLXLiveConflictSnapshot(OMLXDegradeReasonNotRunning)
	}
	endpoint := baseURL + "/admin/api/models/" + url.PathEscape(served) + "/settings"
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		reqCtx,
		http.MethodGet,
		endpoint,
		b.apiKey,
		nil,
		b.client,
		defaultOMLXUpdateCheckTimeout,
		maxOMLXMoEFitResponseBytes,
	)
	if cause := b.terminationCauseForBaseURL(expectGen, exited, rawBaseURL); cause != nil {
		return unknownOMLXLiveConflictSnapshot("omlx_generation_changed")
	}
	if err != nil {
		if errors.Is(err, ErrOMLXRedirectBlocked) {
			return unknownOMLXLiveConflictSnapshot("upstream_redirect_blocked")
		}
		return unknownOMLXLiveConflictSnapshot("live_settings_unreachable")
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return unknownOMLXLiveConflictSnapshot(OMLXDegradeReasonAdminAuthRequired)
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return unknownOMLXLiveConflictSnapshot(OMLXDegradeReasonEndpointUnsupported)
	}
	if statusCode != http.StatusOK {
		return unknownOMLXLiveConflictSnapshot(fmt.Sprintf("live_settings_http_%d", statusCode))
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return unknownOMLXLiveConflictSnapshot("live_settings_invalid_json")
	}
	var settings map[string]any
	if json.Unmarshal(trimmed, &settings) != nil {
		return unknownOMLXLiveConflictSnapshot("live_settings_invalid_json")
	}
	snap := DetectOMLXSettingsLiveConflicts(settings)
	if snap.Readable {
		snap.ProcessGeneration = expectGen
	}
	return snap
}

// DetectModelSpeculativeConflicts inspects live loopback settings and returns
// known-true LoRA and MoE SSD offload booleans. Callers enforcing mutual
// exclusion should prefer ProbeModelLiveConflicts to handle unknown states
// explicitly.
func (b *OMLXBackend) DetectModelSpeculativeConflicts(ctx context.Context, modelID string) (hasActiveLoRA bool, moeOffloadEnabled bool) {
	snap := b.ProbeModelLiveConflicts(ctx, modelID)
	return snap.ActiveLoRA == OMLXConflictStatusTrue, snap.MoEOffload == OMLXConflictStatusTrue
}

// DetectOMLXSettingsLiveConflicts inspects an upstream oMLX model settings
// object for active LoRA adapters, enabled MoE SSD offload flags, and active
// DFlash/MTP speculative decoding. Present conflict-relevant keys with
// unexpected JSON types or unrecognized representations fail closed as Unknown
// (Readable=false) rather than silently collapsing to false.
func DetectOMLXSettingsLiveConflicts(settings map[string]any) OMLXLiveConflictSnapshot {
	snap := OMLXLiveConflictSnapshot{
		Readable:          true,
		ActiveLoRA:        OMLXConflictStatusFalse,
		MoEOffload:        OMLXConflictStatusFalse,
		ActiveSpeculative: OMLXConflictStatusFalse,
	}
	if len(settings) == 0 {
		return snap
	}
	if rawLoRAEnabled, ok := settings["lora_enabled"]; ok {
		enabled, isBool := rawLoRAEnabled.(bool)
		if !isBool {
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:lora_enabled")
		}
		if enabled {
			snap.ActiveLoRA = OMLXConflictStatusTrue
		}
	}
	for _, key := range []string{"lora_adapter", "lora_path", "adapter_path", "active_lora", "lora"} {
		raw, ok := settings[key]
		if !ok || raw == nil {
			continue
		}
		switch v := raw.(type) {
		case string:
			trimmed := strings.TrimSpace(v)
			if trimmed != "" && !strings.EqualFold(trimmed, "none") && !strings.EqualFold(trimmed, "off") {
				snap.ActiveLoRA = OMLXConflictStatusTrue
			}
		case bool:
			if v {
				snap.ActiveLoRA = OMLXConflictStatusTrue
			}
		default:
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:" + key)
		}
	}
	if rawList, ok := settings["lora_adapters"]; ok && rawList != nil {
		list, ok := rawList.([]any)
		if !ok {
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:lora_adapters")
		}
		for _, elem := range list {
			switch item := elem.(type) {
			case string:
				trimmed := strings.TrimSpace(item)
				if trimmed == "" {
					return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_value:lora_adapters")
				}
				if !strings.EqualFold(trimmed, "none") && !strings.EqualFold(trimmed, "off") {
					snap.ActiveLoRA = OMLXConflictStatusTrue
				}
			case map[string]any:
				active, valid := parseOMLXLoRAAdapterObject(item)
				if !valid {
					return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_value:lora_adapters")
				}
				if active {
					snap.ActiveLoRA = OMLXConflictStatusTrue
				}
			default:
				return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:lora_adapters")
			}
		}
	}
	for _, key := range []string{"moe_offload_enabled", "ssd_offload_enabled"} {
		raw, ok := settings[key]
		if !ok {
			continue
		}
		v, isBool := raw.(bool)
		if !isBool {
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:" + key)
		}
		if v {
			snap.MoEOffload = OMLXConflictStatusTrue
		}
	}
	for _, key := range []string{"moe_offload", "moe_ssd_offload", "expert_offload", "expert_ssd_offload"} {
		raw, ok := settings[key]
		if !ok || raw == nil {
			continue
		}
		switch v := raw.(type) {
		case bool:
			if v {
				snap.MoEOffload = OMLXConflictStatusTrue
			}
		case string:
			switch strings.ToLower(strings.TrimSpace(v)) {
			case "", "off", "false", "none", "disabled":
			case "on", "true", "enabled", "ssd", "auto", "disk", "paged":
				snap.MoEOffload = OMLXConflictStatusTrue
			default:
				return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_value:" + key)
			}
		default:
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:" + key)
		}
	}
	specDisabledExplicit := false
	if rawEnabled, ok := settings["speculative_enabled"]; ok {
		enabled, isBool := rawEnabled.(bool)
		if !isBool {
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:speculative_enabled")
		}
		if enabled {
			snap.ActiveSpeculative = OMLXConflictStatusTrue
		} else {
			specDisabledExplicit = true
		}
	}
	if rawDrafter, ok := settings["speculative_drafter"]; ok && rawDrafter != nil {
		if _, isStr := rawDrafter.(string); !isStr {
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:speculative_drafter")
		}
	}
	for _, key := range []string{"speculative_decoding", "speculative_mode", "speculative_method"} {
		raw, ok := settings[key]
		if !ok || raw == nil {
			continue
		}
		mode, isStr := raw.(string)
		if !isStr {
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_type:" + key)
		}
		lower := strings.ToLower(strings.TrimSpace(mode))
		switch lower {
		case "", "off", "false", "none", "disabled":
		case "dflash", "mtp", "ngram", "draft", "eagle", "medusa", "on", "true", "enabled":
			if !specDisabledExplicit {
				snap.ActiveSpeculative = OMLXConflictStatusTrue
				if snap.SpeculativeMode == "" {
					snap.SpeculativeMode = lower
				}
			}
		default:
			return unknownOMLXLiveConflictSnapshot("live_settings_invalid_field_value:" + key)
		}
	}
	return snap
}

func parseOMLXLoRAAdapterObject(item map[string]any) (active bool, valid bool) {
	if len(item) == 0 {
		return false, false
	}
	hasRecognizedName := false
	adapterActiveByName := false
	for _, key := range []string{"id", "name", "path", "adapter", "lora_adapter", "lora_path", "adapter_path"} {
		raw, ok := item[key]
		if !ok {
			continue
		}
		s, isStr := raw.(string)
		if !isStr {
			return false, false
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			return false, false
		}
		hasRecognizedName = true
		if !strings.EqualFold(trimmed, "none") && !strings.EqualFold(trimmed, "off") {
			adapterActiveByName = true
		}
	}
	if !hasRecognizedName {
		return false, false
	}
	explicitEnabled := true
	for _, flagKey := range []string{"enabled", "active"} {
		if rawFlag, ok := item[flagKey]; ok {
			b, isBool := rawFlag.(bool)
			if !isBool {
				return false, false
			}
			if !b {
				explicitEnabled = false
			}
		}
	}
	return adapterActiveByName && explicitEnabled, true
}

// saturatingAddInt64 sums non-negative int64 counters, clamping negative values
// to zero and saturating at math.MaxInt64 without signed overflow.
func saturatingAddInt64(vals ...int64) int64 {
	var total int64
	for _, v := range vals {
		if v <= 0 {
			continue
		}
		if total > math.MaxInt64-v {
			return math.MaxInt64
		}
		total += v
	}
	return total
}

// DetectOMLXSettingsSpeculativeConflicts inspects an upstream oMLX model
// settings object for active LoRA adapters or enabled MoE SSD offload flags.
func DetectOMLXSettingsSpeculativeConflicts(settings map[string]any) (hasActiveLoRA bool, moeOffloadEnabled bool) {
	snap := DetectOMLXSettingsLiveConflicts(settings)
	return snap.ActiveLoRA == OMLXConflictStatusTrue, snap.MoEOffload == OMLXConflictStatusTrue
}
