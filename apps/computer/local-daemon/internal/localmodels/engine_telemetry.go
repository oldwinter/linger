package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// EngineTelemetrySchema is the snapshot document id for direct loopback
	// engine scrapes.
	EngineTelemetrySchema = "localmodels.engine-telemetry/v1"

	// EngineTelemetryBasisRuntimeIndex means slots and metrics URLs came from
	// runtime-index.json.
	EngineTelemetryBasisRuntimeIndex = "runtime-index"
	// EngineTelemetryBasisLibraryRecord means slots and metrics paths came from
	// a library model plan.endpoint.
	EngineTelemetryBasisLibraryRecord = "library-record"
	// EngineTelemetryBasisDerivedLlama means /slots and /metrics were derived
	// for llama.cpp because the on-disk plan omitted them.
	EngineTelemetryBasisDerivedLlama = "derived-llama"
	// EngineTelemetryBasisDerivedOMLX means /admin/api/activity and
	// /admin/api/stats were derived for oMLX because the on-disk record omitted them.
	EngineTelemetryBasisDerivedOMLX = "derived-omlx"
	// EngineTelemetryBasisOMLXBackend means telemetry came directly from a
	// configured loopback OMLXBackend without spawning Python.
	EngineTelemetryBasisOMLXBackend = "omlx-backend"

	engineTelemetryScrapeTimeout = 500 * time.Millisecond
	engineTelemetryAuthBackoff   = 60 * time.Second
	maxEngineTelemetryBody       = 1 << 20
	maxEngineTelemetrySlots      = 64
	maxEngineTelemetryModels     = 32
)

type engineAuthSource string

const (
	engineAuthSourceIndex  engineAuthSource = "index"
	engineAuthSourceDeploy engineAuthSource = "deploy"
)

type engineAuthBackoffEntry struct {
	failedIndex   string
	hasIndexFail  bool
	failedDeploy  string
	hasDeployFail bool
	until         time.Time
}

type enginePreferredAuthEntry struct {
	source  engineAuthSource
	keyPath string
}

// EngineTelemetrySnapshot is a privacy-safe scrape of loaded local engines.
// Slot prompt and completion text is never copied into this document.
type EngineTelemetrySnapshot struct {
	Schema     string                     `json:"schema"`
	ObservedAt string                     `json:"observed_at"`
	Available  bool                       `json:"available"`
	HostMemory *EngineHostMemoryTelemetry `json:"host_memory,omitempty"`
	OMLX       *EngineOMLXRuntimeStatus   `json:"omlx,omitempty"`
	Models     []EngineModelTelemetry     `json:"models"`
}

// EngineHostMemoryTelemetry summarizes Apple Silicon unified memory capacity
// and 24 GiB safety watermarks collected in pure Go without spawning Python.
type EngineHostMemoryTelemetry struct {
	Platform               string `json:"platform"`
	Arch                   string `json:"arch"`
	UnifiedMemory          bool   `json:"unified_memory"`
	TotalBytes             uint64 `json:"total_bytes,omitempty"`
	MetalWorkingSetBytes   uint64 `json:"metal_working_set_bytes,omitempty"`
	SafeCeilingBytes       uint64 `json:"safe_ceiling_bytes,omitempty"`
	SafeRedlineBytes       uint64 `json:"safe_redline_bytes,omitempty"`
	LoadedModelBytes       uint64 `json:"loaded_model_bytes,omitempty"`
	AvailableEstimateBytes uint64 `json:"available_estimate_bytes,omitempty"`
	Constrained24GB        bool   `json:"constrained_24gb"`
	OMLXMemoryGuardMode    string `json:"omlx_memory_guard_mode,omitempty"`
	OMLXMemoryGuardGB      int    `json:"omlx_memory_guard_gb,omitempty"`
	OMLXMaxConcurrency     int    `json:"omlx_max_concurrency,omitempty"`
}

// EngineOMLXRuntimeStatus summarizes zero-Python detection and loopback
// telemetry for a configured or running local oMLX engine instance.
type EngineOMLXRuntimeStatus struct {
	Configured              bool                  `json:"configured"`
	BinaryFound             bool                  `json:"binary_found"`
	Running                 bool                  `json:"running"`
	ProcessRunning          bool                  `json:"process_running,omitempty"`
	Healthy                 bool                  `json:"healthy"`
	Stalled                 bool                  `json:"stalled,omitempty"`
	BaseURL                 string                `json:"base_url,omitempty"`
	Reason                  string                `json:"reason,omitempty"`
	LoadedModelCount        int                   `json:"loaded_model_count"`
	LoadedModelBytes        uint64                `json:"loaded_model_bytes,omitempty"`
	RetrievalTelemetryKnown bool                  `json:"retrieval_telemetry_known,omitempty"`
	LoadedRetrievalBytes    uint64                `json:"loaded_retrieval_bytes,omitempty"`
	LoadedRetrievalMeasured bool                  `json:"loaded_retrieval_measured,omitempty"`
	LoadedRetrievalModels   []string              `json:"loaded_retrieval_models,omitempty"`
	MemoryGuardMode         string                `json:"memory_guard_mode,omitempty"`
	MemoryGuardGB           int                   `json:"memory_guard_gb,omitempty"`
	MaxConcurrency          int                   `json:"max_concurrency,omitempty"`
	HotCacheMaxSize         string                `json:"hot_cache_max_size,omitempty"`
	PagedSSDCacheSize       string                `json:"paged_ssd_cache_max_size,omitempty"`
	Stats                   *OMLXStatsSnapshot    `json:"stats,omitempty"`
	Activity                *OMLXActivitySnapshot `json:"activity,omitempty"`
}

// EngineOMLXModelTelemetry holds sanitized oMLX runtime counters for one
// loaded model scraped over loopback without spawning Python.
type EngineOMLXModelTelemetry struct {
	ServedModel            string                `json:"served_model,omitempty"`
	MemoryBytes            uint64                `json:"memory_bytes,omitempty"`
	ActualSizeBytes        uint64                `json:"actual_size_bytes,omitempty"`
	ResidentEstimatedBytes uint64                `json:"resident_estimated_bytes,omitempty"`
	DiskSizeBytes          uint64                `json:"disk_size_bytes,omitempty"`
	ContextTokens          uint64                `json:"context_tokens,omitempty"`
	Quantization           string                `json:"quantization,omitempty"`
	CacheEfficiency        *float64              `json:"cache_efficiency,omitempty"`
	AvgPrefillTPS          *float64              `json:"avg_prefill_tps,omitempty"`
	AvgGenerationTPS       *float64              `json:"avg_generation_tps,omitempty"`
	Stats                  *OMLXStatsSnapshot    `json:"stats,omitempty"`
	Activity               *OMLXActivitySnapshot `json:"activity,omitempty"`
}

// EngineModelTelemetry is one loaded model's loopback scrape.
type EngineModelTelemetry struct {
	ID               string                    `json:"id"`
	Engine           string                    `json:"engine,omitempty"`
	Pool             string                    `json:"pool,omitempty"`
	Basis            string                    `json:"basis"`
	BaseURL          string                    `json:"base_url,omitempty"`
	HealthURL        string                    `json:"health_url,omitempty"`
	SlotsURL         string                    `json:"slots_url,omitempty"`
	MetricsURL       string                    `json:"metrics_url,omitempty"`
	SlotsAvailable   bool                      `json:"slots_available"`
	MetricsAvailable bool                      `json:"metrics_available"`
	SlotsReason      string                    `json:"slots_reason,omitempty"`
	MetricsReason    string                    `json:"metrics_reason,omitempty"`
	Slots            *EngineSlotsSnapshot      `json:"slots,omitempty"`
	Metrics          *EngineMetricsSnapshot    `json:"metrics,omitempty"`
	OMLX             *EngineOMLXModelTelemetry `json:"omlx,omitempty"`
}

// EngineSlotsSnapshot is sanitized llama-server /slots state.
type EngineSlotsSnapshot struct {
	TotalSlots int                  `json:"total_slots"`
	BusySlots  int                  `json:"busy_slots"`
	IdleSlots  int                  `json:"idle_slots"`
	Slots      []EngineSlotSnapshot `json:"slots"`
}

// EngineSlotSnapshot keeps occupancy counters and drops prompt text.
type EngineSlotSnapshot struct {
	ID               int      `json:"id"`
	IsProcessing     bool     `json:"is_processing"`
	NCtx             *int     `json:"n_ctx,omitempty"`
	NPast            *int     `json:"n_past,omitempty"`
	NDecoded         *int     `json:"n_decoded,omitempty"`
	TTokenGeneration *float64 `json:"t_token_generation,omitempty"`
}

// EngineMetricsSnapshot holds named llama.cpp Prometheus series or sanitized
// oMLX numeric counters. Pointer fields are nil when a series was absent.
type EngineMetricsSnapshot struct {
	RequestsProcessing          *float64 `json:"requests_processing,omitempty"`
	RequestsDeferred            *float64 `json:"requests_deferred,omitempty"`
	PromptTokensTotal           *float64 `json:"prompt_tokens_total,omitempty"`
	TokensPredictedTotal        *float64 `json:"tokens_predicted_total,omitempty"`
	PromptSecondsTotal          *float64 `json:"prompt_seconds_total,omitempty"`
	TokensPredictedSecondsTotal *float64 `json:"tokens_predicted_seconds_total,omitempty"`
	KVCacheUsageRatio           *float64 `json:"kv_cache_usage_ratio,omitempty"`
	NBusySlotsPerDecode         *float64 `json:"n_busy_slots_per_decode,omitempty"`
	CacheEfficiency             *float64 `json:"cache_efficiency,omitempty"`
	AvgPrefillTPS               *float64 `json:"avg_prefill_tps,omitempty"`
	AvgGenerationTPS            *float64 `json:"avg_generation_tps,omitempty"`
}

type engineTelemetryTarget struct {
	id             string
	piModel        string
	engine         string
	pool           string
	basis          string
	baseURL        string
	healthURL      string
	slotsURL       string
	metricsURL     string
	stateDir       string
	apiKeyFile     string
	indexKey       string
	deployKeyFile  string
	deployKey      string
	activeSource   engineAuthSource
	activeKeyPath  string
	apiKey         string
	maxConcurrency int
	skipReason     string
}

func engineTelemetryAuthKey(id, baseURL string) string {
	return strings.TrimSpace(id) + "\x00" + normalizeEndpointURL(baseURL)
}

func (l *Library) prepareEngineTelemetryAuth(target engineTelemetryTarget, now time.Time) (prepared engineTelemetryTarget, backedOff bool) {
	prepared = target
	if l == nil || target.baseURL == "" || target.skipReason != "" {
		return prepared, false
	}
	authKey := engineTelemetryAuthKey(target.id, target.baseURL)
	l.mu.Lock()
	defer l.mu.Unlock()

	pref, hasPref := l.engineTelemetryPreferredAuth[authKey]
	if hasPref {
		switch pref.source {
		case engineAuthSourceDeploy:
			if prepared.deployKey != "" && (pref.keyPath == "" || filepath.Clean(prepared.deployKeyFile) == filepath.Clean(pref.keyPath)) {
				prepared.activeSource = engineAuthSourceDeploy
				prepared.activeKeyPath = prepared.deployKeyFile
				prepared.apiKey = prepared.deployKey
			}
		case engineAuthSourceIndex:
			if prepared.indexKey != "" && (pref.keyPath == "" || filepath.Clean(prepared.apiKeyFile) == filepath.Clean(pref.keyPath)) {
				prepared.activeSource = engineAuthSourceIndex
				prepared.activeKeyPath = prepared.apiKeyFile
				prepared.apiKey = prepared.indexKey
			}
		}
	}

	entry, ok := l.engineTelemetryAuthBackoff[authKey]
	if !ok {
		return prepared, false
	}
	if !now.Before(entry.until) {
		delete(l.engineTelemetryAuthBackoff, authKey)
		return prepared, false
	}
	indexFresh := prepared.indexKey != "" && (!entry.hasIndexFail || entry.failedIndex != prepared.indexKey)
	deployFresh := prepared.deployKey != "" && (!entry.hasDeployFail || entry.failedDeploy != prepared.deployKey)
	if !indexFresh && !deployFresh {
		// Neither credential source rotated since the last 401 round; stay backed off.
		return prepared, true
	}
	// At least one source rotated on disk: lift backoff immediately and start
	// directly with the rotated credential source (avoiding a wasted 401 on an
	// unrotated stale source).
	delete(l.engineTelemetryAuthBackoff, authKey)
	switch {
	case deployFresh && !indexFresh:
		prepared.activeSource = engineAuthSourceDeploy
		prepared.activeKeyPath = prepared.deployKeyFile
		prepared.apiKey = prepared.deployKey
	case indexFresh && !deployFresh:
		prepared.activeSource = engineAuthSourceIndex
		prepared.activeKeyPath = prepared.apiKeyFile
		prepared.apiKey = prepared.indexKey
	}
	return prepared, false
}

type engineAuthAttemptResult struct {
	failedIndex   string
	hasIndexFail  bool
	failedDeploy  string
	hasDeployFail bool
	winningSource engineAuthSource
	winningPath   string
}

func (l *Library) recordEngineTelemetryAuthBackoff(id, baseURL string, attempt engineAuthAttemptResult, now time.Time) {
	if l == nil || baseURL == "" {
		return
	}
	authKey := engineTelemetryAuthKey(id, baseURL)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.engineTelemetryAuthBackoff == nil {
		l.engineTelemetryAuthBackoff = make(map[string]engineAuthBackoffEntry)
	}
	entry, ok := l.engineTelemetryAuthBackoff[authKey]
	if !ok || !now.Before(entry.until) {
		entry = engineAuthBackoffEntry{}
	}
	if attempt.hasIndexFail {
		entry.failedIndex = attempt.failedIndex
		entry.hasIndexFail = true
	}
	if attempt.hasDeployFail {
		entry.failedDeploy = attempt.failedDeploy
		entry.hasDeployFail = true
	}
	entry.until = now.Add(engineTelemetryAuthBackoff)
	l.engineTelemetryAuthBackoff[authKey] = entry
}

func (l *Library) recordEngineTelemetryAuthSuccess(id, baseURL string, source engineAuthSource, keyPath string) {
	if l == nil || baseURL == "" {
		return
	}
	authKey := engineTelemetryAuthKey(id, baseURL)
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.engineTelemetryAuthBackoff, authKey)
	if source != "" {
		if l.engineTelemetryPreferredAuth == nil {
			l.engineTelemetryPreferredAuth = make(map[string]enginePreferredAuthEntry)
		}
		l.engineTelemetryPreferredAuth[authKey] = enginePreferredAuthEntry{
			source:  source,
			keyPath: keyPath,
		}
	}
}

func engineTargetMatchesModel(cand, target engineTelemetryTarget) bool {
	candID := strings.TrimSpace(cand.id)
	targetID := strings.TrimSpace(target.id)
	if candID == "" || targetID == "" {
		return false
	}
	if candID == targetID {
		return true
	}
	candPi := strings.TrimSpace(cand.piModel)
	targetPi := strings.TrimSpace(target.piModel)
	return (candPi != "" && (candPi == targetID || (targetPi != "" && candPi == targetPi))) ||
		(targetPi != "" && candID == targetPi)
}

func cleanOptionalEnginePath(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(trimmed)
}

// refreshEngineTargetAPIKey re-verifies against the latest on-disk index that
// exact model/registered alias, normalized loopback endpoint, AND key file
// paths all still match the current scrape target before selecting a refreshed
// or alternate-source API key. If the model moved ports or its bound key file
// path shifted, it aborts the current retry immediately so new credentials are
// never sent to a stale endpoint.
func refreshEngineTargetAPIKey(target engineTelemetryTarget) (refreshedKey string, source engineAuthSource, keyPath string) {
	if target.stateDir == "" {
		if strings.TrimSpace(target.activeKeyPath) != "" {
			if key := readTelemetryAPIKey(target.activeKeyPath); key != "" && key != target.apiKey {
				return key, target.activeSource, target.activeKeyPath
			}
		}
		return "", "", ""
	}
	latestTargets := resolveEngineTelemetryTargets(target.stateDir)
	var matched *engineTelemetryTarget
	for i := range latestTargets {
		cand := &latestTargets[i]
		if !engineTargetMatchesModel(*cand, target) {
			continue
		}
		if !sameEndpointRoot(cand.baseURL, target.baseURL) {
			continue
		}
		matched = cand
		break
	}
	if matched == nil {
		// Model no longer served at this endpoint (e.g. redeployed on a new port).
		return "", "", ""
	}
	// Require key file path stability for every bound source (including nested
	// pi_spec.api_key_file and temporarily empty files); any path drift cancels
	// this round's retry cleanly so the next poll re-resolves from scratch.
	if cleanOptionalEnginePath(target.apiKeyFile) != cleanOptionalEnginePath(matched.apiKeyFile) {
		return "", "", ""
	}
	if cleanOptionalEnginePath(target.deployKeyFile) != cleanOptionalEnginePath(matched.deployKeyFile) {
		return "", "", ""
	}
	// 1. Check whether the active source's key rotated in place at the exact same path.
	switch target.activeSource {
	case engineAuthSourceIndex:
		if matched.indexKey != "" && matched.indexKey != target.apiKey {
			return matched.indexKey, engineAuthSourceIndex, matched.apiKeyFile
		}
		if matched.deployKey != "" && matched.deployKey != target.apiKey {
			return matched.deployKey, engineAuthSourceDeploy, matched.deployKeyFile
		}
	case engineAuthSourceDeploy:
		if matched.deployKey != "" && matched.deployKey != target.apiKey {
			return matched.deployKey, engineAuthSourceDeploy, matched.deployKeyFile
		}
		if matched.indexKey != "" && matched.indexKey != target.apiKey {
			return matched.indexKey, engineAuthSourceIndex, matched.apiKeyFile
		}
	default:
		if matched.indexKey != "" && matched.indexKey != target.apiKey {
			return matched.indexKey, engineAuthSourceIndex, matched.apiKeyFile
		}
		if matched.deployKey != "" && matched.deployKey != target.apiKey {
			return matched.deployKey, engineAuthSourceDeploy, matched.deployKeyFile
		}
	}
	return "", "", ""
}

// ScrapeEngineTelemetry reads loaded engine endpoints from runtime-index.json
// (falling back to library/models/*.json) and any registered loopback oMLX
// backends, then scrapes loopback /slots, /metrics, /admin/api/activity, and
// /admin/api/stats. It never spawns Python, never retains prompt text, reports
// Apple Silicon unified memory safety watermarks, and returns a partial
// snapshot when an engine is stopped or does not expose those routes.
func (l *Library) ScrapeEngineTelemetry(ctx context.Context) (EngineTelemetrySnapshot, error) {
	return l.ScrapeEngineTelemetryWithSelectedOMLX(ctx, nil)
}

// ScrapeEngineTelemetryWithSelectedOMLX scrapes non-oMLX library endpoints
// alongside the authoritative oMLX backend. When selected is non-nil, it is
// scraped as the sole oMLX source (ignoring stale startup-registered oMLX
// backends and runtime-index oMLX targets); when selected is nil, registered
// library oMLX backends are scraped as fallback.
func (l *Library) ScrapeEngineTelemetryWithSelectedOMLX(ctx context.Context, selected *OMLXBackend) (EngineTelemetrySnapshot, error) {
	return l.scrapeEngineTelemetry(ctx, selected, nil)
}

func (l *Library) scrapeEngineTelemetry(ctx context.Context, selected *OMLXBackend, directOMLX []*OMLXBackend) (EngineTelemetrySnapshot, error) {
	snapshot := EngineTelemetrySnapshot{
		Schema:     EngineTelemetrySchema,
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Models:     []EngineModelTelemetry{},
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return snapshot, err
	}
	var stateDir string
	var omlxBackends []*OMLXBackend
	var budgetOMLXBackends []*OMLXBackend
	if l != nil {
		stateDir = l.effectiveStateDir()
	}
	switch {
	case selected != nil:
		// Controller-selected current oMLX backend is the sole authoritative
		// oMLX source; never mix in or let stale startup backends override it.
		omlxBackends = []*OMLXBackend{selected}
		budgetOMLXBackends = omlxBackends
	case len(directOMLX) > 0:
		omlxBackends = mergeUniqueOMLXBackends(directOMLX, nil)
		budgetOMLXBackends = directOMLX
	case l != nil:
		registered := l.registeredOMLXBackends()
		omlxBackends = mergeUniqueOMLXBackends(registered, nil)
		budgetOMLXBackends = registered
	}
	if stateDir == "" && len(omlxBackends) == 0 {
		if l != nil {
			snapshot.HostMemory = l.collectHostMemoryTelemetry(nil, nil)
		}
		return snapshot, nil
	}

	var targets []engineTelemetryTarget
	if stateDir != "" {
		rawTargets := resolveEngineTelemetryTargets(stateDir)
		if selected != nil {
			targets = make([]engineTelemetryTarget, 0, len(rawTargets))
			for _, t := range rawTargets {
				if t.engine == EngineOMLX {
					continue
				}
				targets = append(targets, t)
			}
		} else {
			targets = rawTargets
		}
	}
	client := newEngineTelemetryClient()
	defer client.CloseIdleConnections()
	now := time.Now()
	if l != nil && l.now != nil {
		now = l.now()
	}

	diskResults := make([]EngineModelTelemetry, len(targets))
	backendStatuses := make([]EngineOMLXRuntimeStatus, len(omlxBackends))
	backendModels := make([][]EngineModelTelemetry, len(omlxBackends))

	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i := range targets {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				diskResults[i] = targetToModelTelemetry(targets[i])
				diskResults[i].SlotsReason = "unreachable"
				diskResults[i].MetricsReason = "unreachable"
				return
			}
			target, backedOff := l.prepareEngineTelemetryAuth(targets[i], now)
			if backedOff {
				model := targetToModelTelemetry(target)
				model.SlotsReason = "unauthorized"
				model.MetricsReason = "unauthorized"
				diskResults[i] = model
				return
			}
			result, authAttempt := scrapeEngineTargetWithAuthRefresh(ctx, client, target)
			if result.SlotsReason == "unauthorized" || result.MetricsReason == "unauthorized" {
				l.recordEngineTelemetryAuthBackoff(target.id, target.baseURL, authAttempt, now)
			} else if result.SlotsAvailable || result.MetricsAvailable {
				l.recordEngineTelemetryAuthSuccess(target.id, target.baseURL, authAttempt.winningSource, authAttempt.winningPath)
			}
			diskResults[i] = result
		}(i)
	}
	for i, backend := range omlxBackends {
		wg.Add(1)
		go func(i int, backend *OMLXBackend) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				backendStatuses[i] = EngineOMLXRuntimeStatus{
					Configured: true,
					Running:    true,
					BaseURL:    backend.BaseURL(),
					Reason:     "timeout",
				}
				return
			}
			backendStatuses[i], backendModels[i] = probeOMLXBackendTelemetry(ctx, backend, client)
		}(i, backend)
	}
	wg.Wait()

	merged := make([]EngineModelTelemetry, 0, len(diskResults)+len(omlxBackends)*2)
	seenIDs := make(map[string]struct{}, len(diskResults)+len(omlxBackends)*2)
	for _, models := range backendModels {
		for _, m := range models {
			if len(merged) >= maxEngineTelemetryModels {
				break
			}
			if _, dup := seenIDs[m.ID]; dup {
				continue
			}
			seenIDs[m.ID] = struct{}{}
			merged = append(merged, m)
		}
	}
	for _, m := range diskResults {
		if len(merged) >= maxEngineTelemetryModels {
			break
		}
		if _, dup := seenIDs[m.ID]; dup {
			continue
		}
		seenIDs[m.ID] = struct{}{}
		merged = append(merged, m)
	}
	sort.Slice(merged, func(i, j int) bool { return merged[i].ID < merged[j].ID })
	snapshot.Models = merged

	var omlxStallTimeout time.Duration
	for _, backend := range omlxBackends {
		if backend != nil {
			if st := backend.Config().StallTimeout; st > 0 {
				omlxStallTimeout = st
				break
			}
		}
	}
	snapshot.OMLX = aggregateOMLXRuntimeStatus(backendStatuses, merged, omlxStallTimeout)
	if l != nil {
		snapshot.HostMemory = l.collectHostMemoryTelemetry(budgetOMLXBackends, merged)
	}

	for i := range merged {
		if merged[i].SlotsAvailable || merged[i].MetricsAvailable {
			snapshot.Available = true
			break
		}
	}
	if !snapshot.Available && snapshot.OMLX != nil && snapshot.OMLX.Healthy &&
		(snapshot.OMLX.Stats != nil || snapshot.OMLX.Activity != nil) {
		snapshot.Available = true
	}
	return snapshot, ctx.Err()
}

// ScrapeOMLXBackendsTelemetry probes one or more loopback OMLXBackend instances
// directly when no Library instance is attached.
func ScrapeOMLXBackendsTelemetry(ctx context.Context, backends ...*OMLXBackend) (EngineTelemetrySnapshot, error) {
	var nilLib *Library
	return nilLib.scrapeEngineTelemetry(ctx, nil, backends)
}

func mergeUniqueOMLXBackends(primary, extra []*OMLXBackend) []*OMLXBackend {
	if len(primary) == 0 && len(extra) == 0 {
		return nil
	}
	out := make([]*OMLXBackend, 0, len(primary)+len(extra))
	seenPtr := make(map[*OMLXBackend]struct{}, len(primary)+len(extra))
	seenURL := make(map[string]struct{}, len(primary)+len(extra))
	add := func(b *OMLXBackend) {
		if b == nil {
			return
		}
		if _, ok := seenPtr[b]; ok {
			return
		}
		normURL := normalizeEndpointURL(b.BaseURL())
		if normURL != "" {
			if _, ok := seenURL[normURL]; ok {
				return
			}
			seenURL[normURL] = struct{}{}
		}
		seenPtr[b] = struct{}{}
		out = append(out, b)
	}
	for _, b := range primary {
		add(b)
	}
	for _, b := range extra {
		add(b)
	}
	return out
}

// ProbeOMLXEngineTelemetry performs a bounded, zero-Python loopback probe of a
// local oMLX server configured by cfg. When oMLX is not installed or not
// running, it fails open in milliseconds without blocking callers or leaking
// credentials or prompt text.
func ProbeOMLXEngineTelemetry(ctx context.Context, cfg OMLXConfig) (EngineOMLXRuntimeStatus, []EngineModelTelemetry) {
	if ctx == nil {
		ctx = context.Background()
	}
	guard := cfg.EffectiveMemoryGuard()
	status := EngineOMLXRuntimeStatus{
		Configured:        true,
		BinaryFound:       detectOMLXBinary(cfg.BinaryPath),
		MemoryGuardMode:   guard.Mode,
		MemoryGuardGB:     guard.LimitGB,
		MaxConcurrency:    guard.MaxConcurrentRequests,
		HotCacheMaxSize:   guard.HotCacheMaxSize,
		PagedSSDCacheSize: guard.PagedSSDCacheMaxSize,
	}
	baseURL, err := cfg.EffectiveBaseURL()
	if err != nil {
		status.Reason = OMLXHealthReasonInvalidEndpoint
		return status, nil
	}
	status.BaseURL = baseURL

	apiKey := strings.TrimSpace(cfg.APIKey)
	if apiKey == "" && strings.TrimSpace(cfg.APIKeyFile) != "" {
		apiKey = readTelemetryAPIKey(cfg.APIKeyFile)
	}
	client := wrapEngineTelemetryClient(cfg.HTTPClient)
	defer closeOwnedHTTPTransport(client)
	return probeOMLXEndpointTelemetry(ctx, client, status, omlxPublishedOpenAIBaseURL(baseURL), apiKey, guard, cfg.StallTimeout)
}

func probeOMLXBackendTelemetry(ctx context.Context, backend *OMLXBackend, sharedClient *http.Client) (EngineOMLXRuntimeStatus, []EngineModelTelemetry) {
	if backend == nil {
		return EngineOMLXRuntimeStatus{Reason: OMLXHealthReasonInvalidEndpoint}, nil
	}
	cfg := backend.Config()
	guard := cfg.EffectiveMemoryGuard()
	procRunning := backend.Running()
	status := EngineOMLXRuntimeStatus{
		Configured:        true,
		BinaryFound:       detectOMLXBinary(cfg.BinaryPath),
		Running:           procRunning,
		ProcessRunning:    procRunning,
		BaseURL:           backend.BaseURL(),
		MemoryGuardMode:   guard.Mode,
		MemoryGuardGB:     guard.LimitGB,
		MaxConcurrency:    guard.MaxConcurrentRequests,
		HotCacheMaxSize:   guard.HotCacheMaxSize,
		PagedSSDCacheSize: guard.PagedSSDCacheMaxSize,
	}
	client := sharedClient
	if cfg.HTTPClient != nil {
		client = wrapEngineTelemetryClient(cfg.HTTPClient)
		defer closeOwnedHTTPTransport(client)
	}
	return probeOMLXEndpointTelemetry(ctx, client, status, omlxPublishedOpenAIBaseURL(backend.BaseURL()), backend.apiKey, guard, cfg.StallTimeout)
}

func probeOMLXEndpointTelemetry(
	ctx context.Context,
	client *http.Client,
	status EngineOMLXRuntimeStatus,
	baseURL, apiKey string,
	guard OMLXMemoryGuard,
	stallTimeout time.Duration,
) (EngineOMLXRuntimeStatus, []EngineModelTelemetry) {
	if validatedLoopbackURL(baseURL) == "" {
		status.Reason = OMLXHealthReasonInvalidEndpoint
		return status, nil
	}
	baseRoot := strings.TrimSuffix(validatedLoopbackURL(baseURL), "/v1")
	status.BaseURL = baseRoot

	target := engineTelemetryTarget{
		engine:         EngineOMLX,
		baseURL:        baseRoot,
		healthURL:      baseRoot + "/health",
		slotsURL:       baseRoot + "/admin/api/activity",
		metricsURL:     baseRoot + "/admin/api/stats",
		apiKey:         apiKey,
		maxConcurrency: guard.MaxConcurrentRequests,
	}
	_, healthReason := scrapeLoopback(ctx, client, target.healthURL, target)
	if healthReason != "" {
		status.Healthy = false
		switch healthReason {
		case "unreachable":
			// Only an explicit connection failure with no running managed process
			// confirms the engine is stopped; timeouts and HTTP errors leave
			// running/residency unknown so callers report unavailable.
			status.Reason = OMLXHealthReasonUnreachable
		case "timeout":
			status.Running = true
			status.Reason = "timeout"
		default:
			status.Running = true
			status.Reason = healthReason
		}
		return status, nil
	}
	status.Running = true
	status.Healthy = true
	status.Reason = OMLXHealthReasonOK

	var (
		modelsEntries             []omlxTelemetryCatalogEntry
		hasLoadedFlag             bool
		hasIncompleteUnidentified bool
		slotsPiece                telemetryPiece
		metricsPiece              telemetryPiece
		statusSnap                *OMLXStatsSnapshot
		wg                        sync.WaitGroup
	)
	wg.Add(4)
	go func() {
		defer wg.Done()
		if body, reason := scrapeLoopback(ctx, client, baseRoot+"/v1/models/status", target); reason == "" {
			if entries, incompleteUnidentified, ok := decodeOMLXModelsStatusTelemetry(body); ok {
				modelsEntries = entries
				hasLoadedFlag = true
				hasIncompleteUnidentified = incompleteUnidentified
				return
			}
		}
		body, reason := scrapeLoopback(ctx, client, baseRoot+"/v1/models", target)
		if reason != "" {
			return
		}
		if entries, ok := decodeOMLXLegacyModelsList(body); ok {
			wrapped := make([]omlxTelemetryCatalogEntry, len(entries))
			for idx, item := range entries {
				wrapped[idx] = omlxTelemetryCatalogEntry{entry: item, loadStateKnown: false}
			}
			modelsEntries = wrapped
		}
	}()
	go func() {
		defer wg.Done()
		slotsPiece = scrapeSlots(ctx, client, target)
	}()
	go func() {
		defer wg.Done()
		metricsPiece = scrapeMetrics(ctx, client, target)
	}()
	go func() {
		defer wg.Done()
		body, reason := scrapeLoopback(ctx, client, baseRoot+"/api/status", target)
		if reason != "" {
			return
		}
		if decoded, err := decodeOMLXStats(body, time.Now().UTC()); err == nil {
			statusSnap = &decoded
		}
	}()
	wg.Wait()

	if slotsPiece.omlxActivity != nil {
		copied := cloneOMLXActivitySnapshot(slotsPiece.omlxActivity)
		status.Activity = copied
		// Single-scrape telemetry must only flag a stall from explicit
		// executing-request idle age; wall-clock OldestActiveSeconds is
		// informational elapsed duration and must not false-trigger on healthy
		// >60s generations.
		if isOMLXActivityExplicitlyStalled(*copied, stallTimeout) {
			status.Stalled = true
			status.Healthy = false
			status.Reason = OMLXHealthReasonActivityStalled
		}
	}
	if metricsPiece.omlxStats != nil {
		copied := *metricsPiece.omlxStats
		if statusSnap != nil {
			mergeOMLXStatusIntoStats(&copied, *statusSnap)
		}
		status.Stats = &copied
		metricsPiece.omlxStats = &copied
	} else if statusSnap != nil {
		copied := *statusSnap
		status.Stats = &copied
		metrics := omlxStatsToMetricsSnapshot(copied)
		metricsPiece.available = true
		metricsPiece.reason = ""
		metricsPiece.metrics = &metrics
		metricsPiece.omlxStats = &copied
	}

	poolID := "unified"
	if runtime.GOOS != "darwin" {
		poolID = "system"
	}

	models := make([]EngineModelTelemetry, 0, len(modelsEntries))
	seen := make(map[string]struct{}, len(modelsEntries))
	seenRetrieval := make(map[string]struct{}, 4)
	var retrievalModels []string
	var retrievalBytes uint64
	retrievalTelemetryComplete := hasLoadedFlag && !hasIncompleteUnidentified
	allRetrievalMeasured := true
	var totalBytes uint64
	for _, row := range modelsEntries {
		entry := row.entry
		role := classifyOMLXModelRole(entry.ModelType, entry.EngineType, entry.ID)
		if role == "embedding" || role == "reranker" {
			if !hasLoadedFlag || !row.loadStateKnown || entry.IsLoading {
				retrievalTelemetryComplete = false
				continue
			}
			if entry.Loaded {
				served := strings.TrimSpace(entry.ID)
				if served != "" {
					if _, dup := seenRetrieval[served]; dup {
						continue
					}
					seenRetrieval[served] = struct{}{}
					retrievalModels = append(retrievalModels, served)
				}
				sizeSample := resolveOMLXRetrievalMemory(entry)
				if !sizeSample.known {
					retrievalTelemetryComplete = false
					continue
				}
				retrievalBytes += sizeSample.bytes
				if !sizeSample.measured {
					allRetrievalMeasured = false
				}
			}
			continue
		}
		if len(models) >= maxEngineTelemetryModels {
			continue
		}
		if role != "llm" && role != "vlm" {
			continue
		}
		if hasLoadedFlag && !entry.Loaded {
			continue
		}
		served := strings.TrimSpace(entry.ID)
		wireID := normalizeOMLXWireModelID(served)
		if wireID == "" {
			continue
		}
		if _, dup := seen[wireID]; dup {
			continue
		}
		seen[wireID] = struct{}{}
		memBytes := entry.effectiveMemoryBytes(true)
		totalBytes += memBytes

		ctxTokens := entry.effectiveContextTokens()
		metricsSnap := combineOMLXMetricsSnapshot(metricsPiece.metrics, slotsPiece.omlxActivity)
		omlxMeta := buildOMLXModelTelemetry(served, memBytes, ctxTokens, entry.Quantization, metricsPiece.omlxStats, slotsPiece.omlxActivity)
		omlxMeta.ActualSizeBytes = entry.ActualSize
		omlxMeta.ResidentEstimatedBytes = entry.ResidentEstimatedSize
		omlxMeta.DiskSizeBytes = entry.DiskSize

		models = append(models, EngineModelTelemetry{
			ID:               wireID,
			Engine:           EngineOMLX,
			Pool:             poolID,
			Basis:            EngineTelemetryBasisOMLXBackend,
			BaseURL:          baseRoot,
			HealthURL:        target.healthURL,
			SlotsURL:         target.slotsURL,
			MetricsURL:       target.metricsURL,
			SlotsAvailable:   slotsPiece.available,
			MetricsAvailable: metricsPiece.available,
			SlotsReason:      slotsPiece.reason,
			MetricsReason:    metricsPiece.reason,
			Slots:            cloneSlotsSnapshot(slotsPiece.slots),
			Metrics:          metricsSnap,
			OMLX:             omlxMeta,
		})
	}
	sort.Strings(retrievalModels)
	status.LoadedRetrievalModels = retrievalModels
	if hasLoadedFlag && retrievalTelemetryComplete {
		status.RetrievalTelemetryKnown = true
		status.LoadedRetrievalBytes = retrievalBytes
		status.LoadedRetrievalMeasured = allRetrievalMeasured
	} else {
		status.RetrievalTelemetryKnown = false
		status.LoadedRetrievalBytes = 0
		status.LoadedRetrievalMeasured = false
	}
	status.LoadedModelBytes = totalBytes
	status.LoadedModelCount = len(models)
	if status.LoadedModelCount == 0 && status.Stats != nil && status.Stats.LoadedModelCount > 0 {
		status.LoadedModelCount = status.Stats.LoadedModelCount
	}
	return status, models
}

func (l *Library) registeredOMLXBackends() []*OMLXBackend {
	if l == nil || len(l.backends) == 0 {
		return nil
	}
	out := make([]*OMLXBackend, 0, len(l.backends))
	for _, backend := range l.backends {
		if omlx, ok := backend.(*OMLXBackend); ok && omlx != nil {
			out = append(out, omlx)
		}
	}
	return out
}

func (l *Library) collectHostMemoryTelemetry(omlxBackends []*OMLXBackend, models []EngineModelTelemetry) *EngineHostMemoryTelemetry {
	resolved := resolveOMLXBackendsUnifiedMemory(omlxBackends)
	totalBytes := resolved.totalBytes
	metalBytes := resolved.metalWorkingSetBytes
	if l != nil && l.hostTotalMemoryBytes > 0 {
		totalBytes = tightenPositiveUint64(totalBytes, l.hostTotalMemoryBytes)
		metalBytes = tightenPositiveUint64(metalBytes, l.hostMetalWorkingSetBytes)
	}
	var currentLoadedBytes uint64
	if l != nil {
		l.mu.Lock()
		snap := l.current
		if snap != nil {
			if totalBytes == 0 {
				for _, pool := range snap.Pools {
					if pool.Kind == "unified" && pool.TotalBytes > 0 {
						totalBytes = pool.TotalBytes
						break
					}
				}
				if totalBytes == 0 && snap.Host != nil && snap.Host.RamTotalBytes > 0 {
					totalBytes = snap.Host.RamTotalBytes
				}
			}
			for _, row := range snap.Models {
				if row.State == "loaded" {
					currentLoadedBytes += row.MemoryBytes
				}
			}
		}
		l.mu.Unlock()
	}
	if !resolved.suppressLiveHostProbe {
		if totalBytes == 0 && runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
			detTotal, detMetal := detectLiveHostUnifiedMemory()
			totalBytes = detTotal
			if detTotal > 0 {
				metalBytes = tightenPositiveUint64(metalBytes, detMetal)
			}
		} else if totalBytes > 0 && metalBytes == 0 {
			detTotal, detMetal := detectLiveHostUnifiedMemory()
			metalBytes = tightenPositiveUint64(metalBytes, liveHostMetalForTotal(totalBytes, detTotal, detMetal))
		}
	}
	if totalBytes == 0 {
		return nil
	}

	var scrapedLoadedBytes uint64
	for _, m := range models {
		if m.OMLX != nil && m.OMLX.MemoryBytes > 0 {
			scrapedLoadedBytes += m.OMLX.MemoryBytes
		}
	}
	loadedBytes := max(scrapedLoadedBytes, currentLoadedBytes)
	budget := ComputeUnifiedMemoryBudget(totalBytes, metalBytes)
	redline := tightenPositiveUint64(computeOMLXSafeBudgetBytes(totalBytes, metalBytes), resolved.safeBudgetBytes)
	if l != nil && l.hostTotalMemoryBytes > 0 {
		redline = tightenPositiveUint64(redline, computeOMLXSafeBudgetBytes(l.hostTotalMemoryBytes, l.hostMetalWorkingSetBytes))
	}
	if redline > 0 && budget.SafeCeiling > redline {
		budget.SafeCeiling = redline
	}
	guard := AdaptiveOMLXMemoryGuard(totalBytes)
	if resolved.hasGuard {
		guard = resolved.guard
	}
	var availableEstimate uint64
	if loadedBytes < redline {
		availableEstimate = redline - loadedBytes
	}
	return &EngineHostMemoryTelemetry{
		Platform:               runtime.GOOS,
		Arch:                   runtime.GOARCH,
		UnifiedMemory:          runtime.GOOS == "darwin" && runtime.GOARCH == "arm64",
		TotalBytes:             totalBytes,
		MetalWorkingSetBytes:   metalBytes,
		SafeCeilingBytes:       budget.SafeCeiling,
		SafeRedlineBytes:       redline,
		LoadedModelBytes:       loadedBytes,
		AvailableEstimateBytes: availableEstimate,
		Constrained24GB:        budget.Constrained24GB,
		OMLXMemoryGuardMode:    guard.Mode,
		OMLXMemoryGuardGB:      guard.LimitGB,
		OMLXMaxConcurrency:     guard.MaxConcurrentRequests,
	}
}

func aggregateOMLXRuntimeStatus(statuses []EngineOMLXRuntimeStatus, models []EngineModelTelemetry, stallTimeout time.Duration) *EngineOMLXRuntimeStatus {
	for i := range statuses {
		if statuses[i].Healthy {
			copied := statuses[i]
			return &copied
		}
	}
	for i := range statuses {
		if statuses[i].Running {
			copied := statuses[i]
			return &copied
		}
	}
	if len(statuses) > 0 {
		copied := statuses[0]
		return &copied
	}
	if stallTimeout <= 0 {
		stallTimeout = defaultOMLXStallTimeout
	}
	var summary *EngineOMLXRuntimeStatus
	for i := range models {
		m := models[i]
		if m.Engine != EngineOMLX {
			continue
		}
		if summary == nil {
			summary = &EngineOMLXRuntimeStatus{
				Configured: true,
				BaseURL:    m.BaseURL,
				Reason:     OMLXHealthReasonUnreachable,
			}
		}
		summary.LoadedModelCount++
		if m.OMLX != nil {
			summary.LoadedModelBytes += m.OMLX.MemoryBytes
			if summary.Stats == nil && m.OMLX.Stats != nil {
				copied := *m.OMLX.Stats
				summary.Stats = &copied
			}
			if summary.Activity == nil && m.OMLX.Activity != nil {
				summary.Activity = cloneOMLXActivitySnapshot(m.OMLX.Activity)
			}
		}
		if m.SlotsAvailable || m.MetricsAvailable {
			summary.Running = true
			summary.Healthy = true
			summary.Reason = OMLXHealthReasonOK
		}
	}
	if summary != nil && summary.Healthy && summary.Activity != nil && isOMLXActivityExplicitlyStalled(*summary.Activity, stallTimeout) {
		summary.Stalled = true
		summary.Healthy = false
		summary.Reason = OMLXHealthReasonActivityStalled
	}
	return summary
}

func detectOMLXBinary(configuredPath string) bool {
	if trimmed := strings.TrimSpace(configuredPath); trimmed != "" {
		if filepath.IsAbs(trimmed) {
			info, err := os.Stat(trimmed)
			return err == nil && !info.IsDir()
		}
		_, err := exec.LookPath(trimmed)
		return err == nil
	}
	return resolveOMLXBinaryPath("", "") != ""
}

func newEngineTelemetryClient() *http.Client {
	return &http.Client{
		Timeout: engineTelemetryScrapeTimeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DisableKeepAlives:     true,
			ResponseHeaderTimeout: engineTelemetryScrapeTimeout,
			DialContext:           dialDirectLoopbackWithTimeout(engineTelemetryScrapeTimeout),
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func wrapEngineTelemetryClient(base *http.Client) *http.Client {
	if base == nil {
		return newEngineTelemetryClient()
	}
	return wrapOneShotDirectLoopbackHTTPClient(base, engineTelemetryScrapeTimeout)
}

func resolveEngineTelemetryTargets(stateDir string) []engineTelemetryTarget {
	// A valid runtime-index is authoritative. Library files are read only when
	// that index is absent or invalid, so a stale loaded record cannot be scraped
	// after the index dropped the model.
	scan := readDiskModelRecords(stateDir)
	raw := make([]engineTelemetryTarget, 0, len(scan.records))
	seen := map[string]struct{}{}
	for _, rec := range scan.records {
		if _, ok := seen[rec.ID]; ok || strings.TrimSpace(rec.State) != "loaded" {
			continue
		}
		seen[rec.ID] = struct{}{}
		basis := EngineTelemetryBasisLibraryRecord
		if scan.fromRuntimeIndex {
			basis = EngineTelemetryBasisRuntimeIndex
		}
		resolvedBaseURL, resolvedKeyFile := rec.resolvePrimaryEndpointAuth()
		target := buildEngineTelemetryTarget(
			rec.ID,
			rec.Engine,
			rec.Pool,
			basis,
			resolvedBaseURL,
			rec.HealthURL,
			rec.SlotsURL,
			rec.MetricsURL,
			resolvedKeyFile,
		)
		target.piModel = strings.TrimSpace(rec.PiModel)
		target.stateDir = stateDir
		target.apiKeyFile = resolvedKeyFile
		target.indexKey = target.apiKey
		if target.indexKey != "" {
			target.activeSource = engineAuthSourceIndex
			target.activeKeyPath = target.apiKeyFile
		}
		if target.skipReason == "" && target.baseURL != "" && stateDir != "" {
			_, fallbackKey, fallbackPath := lookupEndpointBoundDeployAuthWithPath(stateDir, rec.ID, target.baseURL)
			if fallbackPath != "" {
				target.deployKeyFile = fallbackPath
			}
			if fallbackKey != "" {
				target.deployKey = fallbackKey
				if target.apiKey == "" {
					target.apiKey = fallbackKey
					target.activeSource = engineAuthSourceDeploy
					target.activeKeyPath = fallbackPath
				}
			}
		}
		raw = append(raw, target)
	}
	if len(raw) > maxEngineTelemetryModels {
		raw = raw[:maxEngineTelemetryModels]
	}
	return raw
}

func buildEngineTelemetryTarget(id, engine, pool, basis, baseURL, healthURL, slots, metrics, keyFile string) engineTelemetryTarget {
	target := engineTelemetryTarget{
		id:     id,
		engine: engine,
		pool:   pool,
		basis:  basis,
	}
	base := strings.TrimSpace(baseURL)
	var baseHost string
	if base != "" {
		parsed, ok := parseLoopbackHTTPURL(base, true)
		if !ok {
			target.skipReason = "non_loopback"
			return target
		}
		baseHost = parsed.Host
		target.baseURL = parsed.Scheme + "://" + parsed.Host + strings.TrimSuffix(parsed.Path, "/v1")
	} else {
		// When base_url is omitted, anchor to a single loopback host from the
		// first explicit absolute URL so health/slots/metrics cannot span
		// different loopback ports under one shared credential.
		for _, candidate := range []string{healthURL, slots, metrics} {
			trimmed := strings.TrimSpace(candidate)
			if trimmed == "" || !strings.Contains(trimmed, "://") {
				continue
			}
			parsed, ok := parseLoopbackHTTPURL(trimmed, true)
			if !ok {
				target.skipReason = "non_loopback"
				return target
			}
			baseHost = parsed.Host
			target.baseURL = parsed.Scheme + "://" + parsed.Host
			break
		}
	}
	if health := strings.TrimSpace(healthURL); health != "" {
		if !loopbackSameHost(health, baseHost) {
			target.skipReason = "host_mismatch"
			return target
		}
		target.healthURL = validatedLoopbackURL(health)
	}
	normalizedEngine := normalizeEngineName(engine)
	target.engine = normalizedEngine
	deriveLlama := normalizedEngine == "llama.cpp"
	deriveOMLX := normalizedEngine == EngineOMLX
	slotsDerivePath := "/slots"
	metricsDerivePath := "/metrics"
	if deriveOMLX {
		slotsDerivePath = "/admin/api/activity"
		metricsDerivePath = "/admin/api/stats"
		if target.healthURL == "" && base != "" {
			target.healthURL = loopbackEngineURL(base, "/health")
		}
	}
	derive := deriveLlama || deriveOMLX
	slotsURL, slotsReject := resolveTelemetryEndpoint(base, baseHost, slots, slotsDerivePath, derive && slots == "")
	metricsURL, metricsReject := resolveTelemetryEndpoint(base, baseHost, metrics, metricsDerivePath, derive && metrics == "")
	if slotsReject != "" || metricsReject != "" {
		target.skipReason = slotsReject
		if target.skipReason == "" {
			target.skipReason = metricsReject
		}
		return target
	}
	target.slotsURL = slotsURL
	target.metricsURL = metricsURL
	if target.slotsURL == "" && target.metricsURL == "" && target.skipReason == "" {
		target.skipReason = "not_exposed"
	}
	if (slots == "" && slotsURL != "") || (metrics == "" && metricsURL != "") {
		if deriveOMLX {
			target.basis = EngineTelemetryBasisDerivedOMLX
		} else {
			target.basis = EngineTelemetryBasisDerivedLlama
		}
	}
	if target.skipReason == "" && target.baseURL != "" && strings.TrimSpace(keyFile) != "" {
		target.apiKey = readTelemetryAPIKey(keyFile)
	}
	return target
}

func loopbackSameHost(raw, baseHost string) bool {
	if strings.TrimSpace(baseHost) == "" {
		return false
	}
	parsed, ok := parseLoopbackHTTPURL(raw, true)
	if !ok {
		return false
	}
	return strings.EqualFold(parsed.Host, baseHost)
}

func resolveTelemetryEndpoint(base, baseHost, explicit, derivePath string, derive bool) (string, string) {
	explicit = strings.TrimSpace(explicit)
	if explicit != "" {
		if strings.Contains(explicit, "://") {
			if !loopbackSameHost(explicit, baseHost) {
				if validatedLoopbackURL(explicit) == "" {
					return "", "non_loopback"
				}
				return "", "host_mismatch"
			}
			return validatedLoopbackURL(explicit), ""
		}
		if !strings.HasPrefix(explicit, "/") {
			explicit = "/" + explicit
		}
		resolved := loopbackEngineURL(base, explicit)
		if resolved == "" {
			return "", "non_loopback"
		}
		return resolved, ""
	}
	if !derive {
		return "", ""
	}
	resolved := loopbackEngineURL(base, derivePath)
	if resolved == "" {
		if strings.TrimSpace(base) == "" {
			return "", ""
		}
		return "", "non_loopback"
	}
	return resolved, ""
}

func loopbackEngineURL(base, path string) string {
	parsed, ok := parseLoopbackHTTPURL(base, true)
	if !ok {
		return ""
	}
	root := strings.TrimSuffix(parsed.Path, "/v1")
	if path == "" {
		return parsed.Scheme + "://" + parsed.Host + root
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return parsed.Scheme + "://" + parsed.Host + root + path
}

const maxDeployAPIKeyBytes = 64 << 10

type deployRecord struct {
	ID      string `json:"id"`
	PiModel string `json:"pi_model"`
	Plan    *struct {
		Endpoint *struct {
			BaseURL      string `json:"base_url"`
			Model        string `json:"model"`
			GatewayModel string `json:"gateway_model"`
			PiModel      string `json:"pi_model"`
		} `json:"endpoint"`
		Service *struct {
			DeployDir string `json:"deploy_dir"`
		} `json:"service"`
	} `json:"plan"`
	Registration *struct {
		PiModel string `json:"pi_model"`
		Model   string `json:"model"`
	} `json:"registration"`
}

func deployRecordMatchesModelAlias(rec deployRecord, modelID string) bool {
	trimmedTarget := strings.TrimSpace(modelID)
	if trimmedTarget == "" {
		return false
	}
	if rec.ID != "" && rec.ID == trimmedTarget {
		return true
	}
	if rec.PiModel != "" && rec.PiModel == trimmedTarget {
		return true
	}
	if rec.Registration != nil {
		if rec.Registration.PiModel != "" && rec.Registration.PiModel == trimmedTarget {
			return true
		}
		if rec.Registration.Model != "" && rec.Registration.Model == trimmedTarget {
			return true
		}
	}
	if rec.Plan != nil && rec.Plan.Endpoint != nil {
		if rec.Plan.Endpoint.PiModel != "" && rec.Plan.Endpoint.PiModel == trimmedTarget {
			return true
		}
		if rec.Plan.Endpoint.GatewayModel != "" && rec.Plan.Endpoint.GatewayModel == trimmedTarget {
			return true
		}
		if rec.Plan.Endpoint.Model != "" && rec.Plan.Endpoint.Model == trimmedTarget {
			return true
		}
	}
	return false
}

func lookupDeployRecord(toolStateDir, modelID, baseURL string) *deployRecord {
	if toolStateDir == "" || strings.TrimSpace(modelID) == "" || strings.TrimSpace(baseURL) == "" {
		return nil
	}
	modelsDir := filepath.Join(toolStateDir, "library", "models")
	entries, err := os.ReadDir(modelsDir)
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		path := filepath.Join(modelsDir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		raw, err := readBounded(path, maxDeployRecordBytes)
		if err != nil {
			continue
		}
		var rec deployRecord
		if err := json.Unmarshal(raw, &rec); err != nil {
			continue
		}
		if rec.Plan == nil || rec.Plan.Endpoint == nil || !sameEndpointRoot(rec.Plan.Endpoint.BaseURL, baseURL) {
			continue
		}
		if !deployRecordMatchesModelAlias(rec, modelID) {
			continue
		}
		copied := rec
		return &copied
	}
	return nil
}

func deployRecordAuthPair(rec *deployRecord) (primaryPath, pinnedPath string, ok bool) {
	if rec == nil || rec.Plan == nil || rec.Plan.Service == nil {
		return "", "", false
	}
	deployDir := strings.TrimSpace(rec.Plan.Service.DeployDir)
	if !isSafeAbsolutePath(deployDir) {
		return "", "", false
	}
	return filepath.Clean(filepath.Join(deployDir, "api-key")),
		filepath.Clean(filepath.Join(deployDir, ".pinned-api-key")),
		true
}

func readDeployRecordAPIKeyWithPath(rec *deployRecord) (keyPath, apiKey string) {
	primaryPath, pinnedPath, ok := deployRecordAuthPair(rec)
	if !ok {
		return "", ""
	}
	if key := readTelemetryAPIKey(primaryPath); key != "" {
		return primaryPath, key
	}
	if key := readTelemetryAPIKey(pinnedPath); key != "" {
		return pinnedPath, key
	}
	return primaryPath, ""
}

// lookupEndpointBoundDeployAuthWithPath resolves the deploy record's endpoint
// model, bearer token, and cleaned key file path strictly bound to BOTH exact
// model/registered alias AND normalized loopback endpoint root.
func lookupEndpointBoundDeployAuthWithPath(toolStateDir, modelID, baseURL string) (requestModel, apiKey, keyPath string) {
	requestModel = modelID
	bestRecord := lookupDeployRecord(toolStateDir, modelID, baseURL)
	if bestRecord == nil || bestRecord.Plan == nil {
		return requestModel, "", ""
	}
	if bestRecord.Plan.Endpoint != nil {
		if m := strings.TrimSpace(bestRecord.Plan.Endpoint.Model); m != "" {
			requestModel = m
		}
	}
	keyPath, apiKey = readDeployRecordAPIKeyWithPath(bestRecord)
	return requestModel, apiKey, keyPath
}

func lookupDeployAuth(toolStateDir, modelID, baseURL string) (requestModel, apiKey string) {
	requestModel, apiKey, _ = lookupEndpointBoundDeployAuthWithPath(toolStateDir, modelID, baseURL)
	return requestModel, apiKey
}

func lookupEndpointBoundDeployAuth(toolStateDir, modelID, baseURL string) (requestModel, apiKey string) {
	requestModel, apiKey, _ = lookupEndpointBoundDeployAuthWithPath(toolStateDir, modelID, baseURL)
	return requestModel, apiKey
}

func readTelemetryAPIKey(path string) string {
	if !isSafeAbsolutePath(path) {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDeployAPIKeyBytes {
		return ""
	}
	raw, err := readBounded(path, maxDeployAPIKeyBytes)
	if err != nil {
		return ""
	}
	key := strings.TrimSpace(string(raw))
	if key == "" || strings.ContainsAny(key, "\r\n\x00") {
		return ""
	}
	return key
}

func recordAttemptFailure(attempt *engineAuthAttemptResult, source engineAuthSource, key string) {
	switch source {
	case engineAuthSourceDeploy:
		attempt.failedDeploy = key
		attempt.hasDeployFail = true
	default:
		attempt.failedIndex = key
		attempt.hasIndexFail = true
	}
}

func scrapeEngineTargetWithAuthRefresh(ctx context.Context, client *http.Client, target engineTelemetryTarget) (EngineModelTelemetry, engineAuthAttemptResult) {
	model := targetToModelTelemetry(target)
	if target.skipReason != "" {
		model.SlotsReason = target.skipReason
		model.MetricsReason = target.skipReason
		return model, engineAuthAttemptResult{}
	}
	var slotsPiece, metricsPiece telemetryPiece
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		slotsPiece = scrapeSlots(ctx, client, target)
	}()
	go func() {
		defer wg.Done()
		metricsPiece = scrapeMetrics(ctx, client, target)
	}()
	wg.Wait()

	attempt := engineAuthAttemptResult{
		winningSource: target.activeSource,
		winningPath:   target.activeKeyPath,
	}
	if slotsPiece.reason == "unauthorized" || metricsPiece.reason == "unauthorized" {
		recordAttemptFailure(&attempt, target.activeSource, target.apiKey)
		// Also mark identical alternate source key as failed so backoff doesn't
		// immediately loop on a duplicate key value.
		if target.activeSource == engineAuthSourceIndex && target.deployKey != "" && target.deployKey == target.apiKey {
			recordAttemptFailure(&attempt, engineAuthSourceDeploy, target.deployKey)
		} else if target.activeSource == engineAuthSourceDeploy && target.indexKey != "" && target.indexKey == target.apiKey {
			recordAttemptFailure(&attempt, engineAuthSourceIndex, target.indexKey)
		}
		refreshedKey, refreshedSource, refreshedPath := refreshEngineTargetAPIKey(target)
		if refreshedKey != "" && refreshedKey != target.apiKey {
			retryTarget := target
			retryTarget.apiKey = refreshedKey
			retryTarget.activeSource = refreshedSource
			retryTarget.activeKeyPath = refreshedPath
			var retryWG sync.WaitGroup
			if slotsPiece.reason == "unauthorized" {
				retryWG.Add(1)
				go func() {
					defer retryWG.Done()
					slotsPiece = scrapeSlots(ctx, client, retryTarget)
				}()
			}
			if metricsPiece.reason == "unauthorized" {
				retryWG.Add(1)
				go func() {
					defer retryWG.Done()
					metricsPiece = scrapeMetrics(ctx, client, retryTarget)
				}()
			}
			retryWG.Wait()
			if slotsPiece.reason == "unauthorized" || metricsPiece.reason == "unauthorized" {
				recordAttemptFailure(&attempt, refreshedSource, refreshedKey)
			} else if slotsPiece.available || metricsPiece.available {
				attempt.winningSource = refreshedSource
				attempt.winningPath = refreshedPath
			}
		}
	}

	model.SlotsAvailable = slotsPiece.available
	model.SlotsReason = slotsPiece.reason
	model.Slots = slotsPiece.slots
	model.MetricsAvailable = metricsPiece.available
	model.MetricsReason = metricsPiece.reason
	model.Metrics = metricsPiece.metrics
	if target.engine == EngineOMLX {
		model.Metrics = combineOMLXMetricsSnapshot(metricsPiece.metrics, slotsPiece.omlxActivity)
		model.OMLX = buildOMLXModelTelemetry("", 0, 0, "", metricsPiece.omlxStats, slotsPiece.omlxActivity)
	}
	return model, attempt
}

type telemetryPiece struct {
	available    bool
	reason       string
	slots        *EngineSlotsSnapshot
	metrics      *EngineMetricsSnapshot
	omlxActivity *OMLXActivitySnapshot
	omlxStats    *OMLXStatsSnapshot
}

func scrapeSlots(ctx context.Context, client *http.Client, target engineTelemetryTarget) telemetryPiece {
	if target.slotsURL == "" {
		return telemetryPiece{reason: "not_exposed"}
	}
	body, reason := scrapeLoopback(ctx, client, target.slotsURL, target)
	if reason != "" {
		return telemetryPiece{reason: reason}
	}
	if target.engine == EngineOMLX {
		if activity, err := decodeOMLXActivity(body, time.Now().UTC()); err == nil {
			slots := omlxActivityToSlotsSnapshot(activity, target.maxConcurrency)
			return telemetryPiece{available: true, slots: &slots, omlxActivity: &activity}
		}
	}
	slots, ok := parseSlotsBody(body)
	if !ok {
		return telemetryPiece{reason: "parse_error"}
	}
	return telemetryPiece{available: true, slots: &slots}
}

func scrapeMetrics(ctx context.Context, client *http.Client, target engineTelemetryTarget) telemetryPiece {
	if target.metricsURL == "" {
		return telemetryPiece{reason: "not_exposed"}
	}
	body, reason := scrapeLoopback(ctx, client, target.metricsURL, target)
	if reason != "" {
		return telemetryPiece{reason: reason}
	}
	if target.engine == EngineOMLX {
		if stats, err := decodeOMLXStats(body, time.Now().UTC()); err == nil {
			metrics := omlxStatsToMetricsSnapshot(stats)
			return telemetryPiece{available: true, metrics: &metrics, omlxStats: &stats}
		}
	}
	metrics, ok := parseLlamaMetrics(body)
	if !ok {
		return telemetryPiece{reason: "parse_error"}
	}
	return telemetryPiece{available: true, metrics: &metrics}
}

func omlxActivityToSlotsSnapshot(activity OMLXActivitySnapshot, maxConcurrency int) EngineSlotsSnapshot {
	busy := activity.PrefillingRequests + activity.GeneratingRequests
	if busy == 0 && activity.ActiveRequests > activity.WaitingRequests {
		busy = activity.ActiveRequests - activity.WaitingRequests
	}
	if maxConcurrency <= 0 {
		maxConcurrency = OMLXDefaultMaxConcurrentRequests
	}
	total := max(maxConcurrency, busy)
	idle := max(0, total-busy)
	return EngineSlotsSnapshot{
		TotalSlots: total,
		BusySlots:  busy,
		IdleSlots:  idle,
		Slots:      []EngineSlotSnapshot{},
	}
}

func omlxStatsToMetricsSnapshot(stats OMLXStatsSnapshot) EngineMetricsSnapshot {
	var metrics EngineMetricsSnapshot
	if stats.CacheEfficiency > 0 {
		setFloat(&metrics.CacheEfficiency, stats.CacheEfficiency)
	}
	if stats.AvgPrefillTPS > 0 {
		setFloat(&metrics.AvgPrefillTPS, stats.AvgPrefillTPS)
	}
	if stats.AvgGenerationTPS > 0 {
		setFloat(&metrics.AvgGenerationTPS, stats.AvgGenerationTPS)
	}
	return metrics
}

func combineOMLXMetricsSnapshot(base *EngineMetricsSnapshot, activity *OMLXActivitySnapshot) *EngineMetricsSnapshot {
	if base == nil && activity == nil {
		return nil
	}
	var merged EngineMetricsSnapshot
	if base != nil {
		merged = *base
	}
	if activity != nil {
		processing := float64(activity.PrefillingRequests + activity.GeneratingRequests)
		deferred := float64(activity.WaitingRequests)
		setFloat(&merged.RequestsProcessing, processing)
		setFloat(&merged.RequestsDeferred, deferred)
		if activity.TotalGeneratedTokens > 0 {
			setFloat(&merged.TokensPredictedTotal, float64(activity.TotalGeneratedTokens))
		}
	}
	return &merged
}

func buildOMLXModelTelemetry(
	servedModel string,
	memoryBytes, contextTokens uint64,
	quantization string,
	stats *OMLXStatsSnapshot,
	activity *OMLXActivitySnapshot,
) *EngineOMLXModelTelemetry {
	if servedModel == "" && memoryBytes == 0 && contextTokens == 0 && quantization == "" && stats == nil && activity == nil {
		return nil
	}
	meta := &EngineOMLXModelTelemetry{
		ServedModel:   servedModel,
		MemoryBytes:   memoryBytes,
		ContextTokens: contextTokens,
		Quantization:  clip(strings.TrimSpace(quantization), 64),
	}
	if stats != nil {
		copied := *stats
		meta.Stats = &copied
		if stats.CacheEfficiency > 0 {
			v := stats.CacheEfficiency
			meta.CacheEfficiency = &v
		}
		if stats.AvgPrefillTPS > 0 {
			v := stats.AvgPrefillTPS
			meta.AvgPrefillTPS = &v
		}
		if stats.AvgGenerationTPS > 0 {
			v := stats.AvgGenerationTPS
			meta.AvgGenerationTPS = &v
		}
	}
	if activity != nil {
		meta.Activity = cloneOMLXActivitySnapshot(activity)
	}
	return meta
}

func cloneSlotsSnapshot(src *EngineSlotsSnapshot) *EngineSlotsSnapshot {
	if src == nil {
		return nil
	}
	copied := *src
	if src.Slots != nil {
		copied.Slots = append([]EngineSlotSnapshot(nil), src.Slots...)
	}
	return &copied
}

type omlxTelemetryCatalogEntry struct {
	entry          omlxCatalogEntry
	loadStateKnown bool
}

type omlxRetrievalSizeSample struct {
	bytes    uint64
	measured bool
	known    bool
}

func rawEntryHasExplicitLoadState(r rawOMLXCatalogEntry) bool {
	if r.Loaded != nil || r.IsLoaded != nil {
		return true
	}
	statusLower := strings.ToLower(strings.TrimSpace(r.Status))
	if statusLower == "" {
		statusLower = strings.ToLower(strings.TrimSpace(r.State))
	}
	switch statusLower {
	case "loaded", "ready", "running", "idle", "unloaded", "loading", "stopped":
		return true
	default:
		return false
	}
}

// resolveOMLXRetrievalMemory prefers directly measured memory fields
// (actual_size, memory_bytes) over estimated fields (resident_estimated_size,
// estimated_size, disk_size) and binds exact provenance to the selected field.
func resolveOMLXRetrievalMemory(entry omlxCatalogEntry) omlxRetrievalSizeSample {
	if entry.ActualSize > 0 {
		return omlxRetrievalSizeSample{bytes: entry.ActualSize, measured: true, known: true}
	}
	if entry.MemoryBytes > 0 {
		return omlxRetrievalSizeSample{bytes: entry.MemoryBytes, measured: true, known: true}
	}
	for _, candidate := range []uint64{entry.ResidentEstimatedSize, entry.EstimatedSize, entry.DiskSize} {
		if candidate > 0 {
			return omlxRetrievalSizeSample{bytes: candidate, measured: false, known: true}
		}
	}
	return omlxRetrievalSizeSample{}
}

func decodeOMLXModelsStatusTelemetry(body []byte) ([]omlxTelemetryCatalogEntry, bool, bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, false, false
	}
	var rawEntries []rawOMLXCatalogEntry
	switch trimmed[0] {
	case '[':
		if err := json.Unmarshal(trimmed, &rawEntries); err != nil {
			return nil, false, false
		}
	case '{':
		var doc struct {
			Models json.RawMessage `json:"models"`
			Data   json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(trimmed, &doc); err != nil {
			return nil, false, false
		}
		var listRaw []byte
		if m := bytes.TrimSpace(doc.Models); len(m) > 0 && string(m) != "null" {
			listRaw = m
		} else if d := bytes.TrimSpace(doc.Data); len(d) > 0 && string(d) != "null" {
			listRaw = d
		} else {
			return nil, false, false
		}
		if err := json.Unmarshal(listRaw, &rawEntries); err != nil {
			return nil, false, false
		}
	default:
		return nil, false, false
	}
	entries := make([]omlxTelemetryCatalogEntry, 0, len(rawEntries))
	incompleteUnidentified := false
	for _, raw := range rawEntries {
		entry := raw.toCatalogEntry(false)
		loadKnown := rawEntryHasExplicitLoadState(raw)
		if entry.ID == "" {
			// An unnamed row whose load state is active or unknown makes the
			// snapshot incomplete so callers must report unavailable rather than
			// silently dropping it into a false measured 0.
			if !loadKnown || entry.Loaded || entry.IsLoading {
				incompleteUnidentified = true
			}
			continue
		}
		entries = append(entries, omlxTelemetryCatalogEntry{
			entry:          entry,
			loadStateKnown: loadKnown,
		})
	}
	return entries, incompleteUnidentified, true
}

func isDialConnectionRefused(err error) bool {
	if err == nil {
		return false
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op != "" && opErr.Op != "dial" {
		return false
	}
	return isConnectionRefused(err)
}

func classifyLoopbackTransportErr(ctx context.Context, err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return "timeout"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "timeout"
	}
	if ctx != nil && ctx.Err() != nil {
		return "timeout"
	}
	if isDialConnectionRefused(err) {
		return "unreachable"
	}
	return "transport_error"
}

func classifyLoopbackReadErr(ctx context.Context, err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return "timeout"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "timeout"
	}
	if ctx != nil && ctx.Err() != nil {
		return "timeout"
	}
	return "read_error"
}

func scrapeLoopback(ctx context.Context, client *http.Client, rawURL string, target engineTelemetryTarget) ([]byte, string) {
	if _, ok := parseLoopbackHTTPURL(rawURL, true); !ok {
		return nil, "non_loopback"
	}
	reqCtx, cancel := context.WithTimeout(ctx, engineTelemetryScrapeTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "invalid_request"
	}
	request.Header.Set("Accept", "application/json, text/plain")
	request.Header.Set("User-Agent", "linger-computer-daemon")
	if target.engine == EngineOMLX {
		ApplyOMLXCacheStoreOffHeader(request.Header)
	}
	if target.apiKey != "" {
		request.Header.Set("Authorization", "Bearer "+target.apiKey)
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, classifyLoopbackTransportErr(reqCtx, err)
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusNotFound, http.StatusNotImplemented:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, "not_supported"
	case http.StatusUnauthorized, http.StatusForbidden:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, "unauthorized"
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, "http_error"
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxEngineTelemetryBody+1))
	if err != nil {
		return nil, classifyLoopbackReadErr(reqCtx, err)
	}
	if len(body) > maxEngineTelemetryBody {
		return nil, "response_too_large"
	}
	return body, ""
}

func parseSlotsBody(body []byte) (EngineSlotsSnapshot, bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] == 'n' {
		return EngineSlotsSnapshot{}, false
	}
	if trimmed[0] == '[' {
		var slots []rawEngineSlot
		if err := json.Unmarshal(trimmed, &slots); err != nil {
			return EngineSlotsSnapshot{}, false
		}
		return slotsSnapshot(slots, nil, nil, nil), true
	}
	if trimmed[0] != '{' {
		return EngineSlotsSnapshot{}, false
	}
	var doc struct {
		TotalSlots *int            `json:"total_slots"`
		BusySlots  *int            `json:"busy_slots"`
		IdleSlots  *int            `json:"idle_slots"`
		Slots      []rawEngineSlot `json:"slots"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return EngineSlotsSnapshot{}, false
	}
	if doc.Slots == nil && doc.TotalSlots == nil {
		return EngineSlotsSnapshot{}, false
	}
	return slotsSnapshot(doc.Slots, doc.TotalSlots, doc.BusySlots, doc.IdleSlots), true
}

type rawEngineSlot struct {
	ID               any      `json:"id"`
	IsProcessing     bool     `json:"is_processing"`
	NCtx             *float64 `json:"n_ctx"`
	NPast            *float64 `json:"n_past"`
	NDecoded         *float64 `json:"n_decoded"`
	TTokenGeneration *float64 `json:"t_token_generation"`
}

func slotsSnapshot(raw []rawEngineSlot, total, busy, idle *int) EngineSlotsSnapshot {
	if len(raw) > maxEngineTelemetrySlots {
		raw = raw[:maxEngineTelemetrySlots]
	}
	slots := make([]EngineSlotSnapshot, 0, len(raw))
	computedBusy := 0
	for i, slot := range raw {
		item := EngineSlotSnapshot{
			ID:           slotID(slot.ID, i),
			IsProcessing: slot.IsProcessing,
			NCtx:         floatToIntPtr(slot.NCtx),
			NPast:        floatToIntPtr(slot.NPast),
			NDecoded:     floatToIntPtr(slot.NDecoded),
		}
		if slot.TTokenGeneration != nil && !math.IsNaN(*slot.TTokenGeneration) && !math.IsInf(*slot.TTokenGeneration, 0) {
			copied := *slot.TTokenGeneration
			item.TTokenGeneration = &copied
		}
		if item.IsProcessing {
			computedBusy++
		}
		slots = append(slots, item)
	}
	snapshot := EngineSlotsSnapshot{
		TotalSlots: len(slots),
		BusySlots:  computedBusy,
		IdleSlots:  len(slots) - computedBusy,
		Slots:      slots,
	}
	if total != nil && *total >= 0 {
		snapshot.TotalSlots = *total
	}
	if busy != nil && *busy >= 0 {
		snapshot.BusySlots = *busy
	}
	if idle != nil && *idle >= 0 {
		snapshot.IdleSlots = *idle
	}
	return snapshot
}

func parseLlamaMetrics(body []byte) (EngineMetricsSnapshot, bool) {
	text := string(body)
	if strings.TrimSpace(text) == "" {
		return EngineMetricsSnapshot{}, false
	}
	var metrics EngineMetricsSnapshot
	found := false
	for _, line := range strings.Split(text, "\n") {
		name, value, ok := parsePrometheusSample(line)
		if !ok {
			continue
		}
		if assignLlamaMetric(&metrics, name, value) {
			found = true
		}
	}
	if !found {
		return EngineMetricsSnapshot{}, false
	}
	return metrics, true
}

func parsePrometheusSample(line string) (string, float64, bool) {
	line = strings.TrimSpace(strings.TrimRight(line, "\r"))
	if line == "" || strings.HasPrefix(line, "#") {
		return "", 0, false
	}
	nameEnd := 0
	for nameEnd < len(line) {
		c := line[nameEnd]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == ':' {
			nameEnd++
			continue
		}
		break
	}
	if nameEnd == 0 || line[0] >= '0' && line[0] <= '9' {
		return "", 0, false
	}
	name := line[:nameEnd]
	rest := strings.TrimSpace(line[nameEnd:])
	if strings.HasPrefix(rest, "{") {
		end := strings.IndexByte(rest, '}')
		if end < 0 {
			return "", 0, false
		}
		rest = strings.TrimSpace(rest[end+1:])
	}
	fields := strings.Fields(rest)
	if len(fields) == 0 {
		return "", 0, false
	}
	value, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return "", 0, false
	}
	return name, value, true
}

func assignLlamaMetric(metrics *EngineMetricsSnapshot, name string, value float64) bool {
	switch name {
	case "llamacpp:requests_processing":
		setFloat(&metrics.RequestsProcessing, value)
	case "llamacpp:requests_deferred":
		setFloat(&metrics.RequestsDeferred, value)
	case "llamacpp:prompt_tokens_total":
		setFloat(&metrics.PromptTokensTotal, value)
	case "llamacpp:tokens_predicted_total":
		setFloat(&metrics.TokensPredictedTotal, value)
	case "llamacpp:prompt_seconds_total":
		setFloat(&metrics.PromptSecondsTotal, value)
	case "llamacpp:tokens_predicted_seconds_total":
		setFloat(&metrics.TokensPredictedSecondsTotal, value)
	case "llamacpp:kv_cache_usage_ratio":
		setFloat(&metrics.KVCacheUsageRatio, value)
	case "llamacpp:n_busy_slots_per_decode":
		setFloat(&metrics.NBusySlotsPerDecode, value)
	default:
		return false
	}
	return true
}

func setFloat(dst **float64, value float64) {
	if *dst != nil {
		return
	}
	copied := value
	*dst = &copied
}

func targetToModelTelemetry(target engineTelemetryTarget) EngineModelTelemetry {
	return EngineModelTelemetry{
		ID:         target.id,
		Engine:     target.engine,
		Pool:       target.pool,
		Basis:      target.basis,
		BaseURL:    target.baseURL,
		HealthURL:  target.healthURL,
		SlotsURL:   target.slotsURL,
		MetricsURL: target.metricsURL,
	}
}

func engineFromPlan(raw json.RawMessage, launchRuntime string) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return engineFromLaunch(launchRuntime)
	}
	if trimmed[0] == '"' {
		var name string
		if err := json.Unmarshal(trimmed, &name); err == nil {
			return normalizeEngineName(name)
		}
	}
	var doc struct {
		Build      string `json:"build"`
		Binary     string `json:"binary"`
		BinaryName string `json:"binary_name"`
		Name       string `json:"name"`
		Runtime    string `json:"runtime"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return engineFromLaunch(launchRuntime)
	}
	build := strings.ToLower(strings.TrimSpace(doc.Build))
	binary := strings.ToLower(strings.TrimSpace(doc.Binary + " " + doc.BinaryName + " " + doc.Name))
	runtimeNorm := normalizeEngineName(doc.Runtime)
	switch {
	case strings.HasPrefix(build, "strata-poly") || strings.Contains(binary, "polystrata") || strings.Contains(binary, "strata-poly"):
		return "polystrata"
	case strings.HasPrefix(build, "strata") || strings.Contains(binary, "strata"):
		return "strata"
	case strings.HasPrefix(build, "omlx") || strings.HasPrefix(build, "o-mlx") || strings.Contains(binary, "omlx") || runtimeNorm == EngineOMLX:
		return EngineOMLX
	case strings.HasPrefix(build, "mlx") || strings.Contains(binary, "mlx"):
		return EngineMLX
	}
	if strings.TrimSpace(doc.Runtime) != "" {
		return runtimeNorm
	}
	if strings.Contains(binary, "llama") {
		return "llama.cpp"
	}
	return engineFromLaunch(launchRuntime)
}

func engineFromLaunch(runtime string) string {
	if strings.TrimSpace(runtime) == "" {
		return "llama.cpp"
	}
	return normalizeEngineName(runtime)
}

func normalizeEngineName(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "llama.cpp", "llamacpp", "llama-cpp", "llama":
		return "llama.cpp"
	case "polystrata", "strata-poly":
		return "polystrata"
	case "strata":
		return "strata"
	case "omlx", "o-mlx", "omlx-server", "omlx-serve":
		return EngineOMLX
	case "mlx", "mlx-lm":
		return EngineMLX
	default:
		return strings.TrimSpace(raw)
	}
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return strings.TrimSpace(*value)
}

func slotID(value any, fallback int) int {
	switch typed := value.(type) {
	case float64:
		if typed >= 0 && typed <= float64(math.MaxInt) {
			return int(typed)
		}
	case json.Number:
		if parsed, err := typed.Int64(); err == nil && parsed >= 0 {
			return int(parsed)
		}
	case string:
		if parsed, err := strconv.Atoi(strings.TrimSpace(typed)); err == nil && parsed >= 0 {
			return parsed
		}
	}
	return fallback
}

func floatToIntPtr(value *float64) *int {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 {
		return nil
	}
	converted := int(*value)
	return &converted
}
