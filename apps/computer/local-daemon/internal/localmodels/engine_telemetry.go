package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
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

type engineAuthBackoffEntry struct {
	failedKeys map[string]struct{}
	until      time.Time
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
	Configured        bool                  `json:"configured"`
	BinaryFound       bool                  `json:"binary_found"`
	Running           bool                  `json:"running"`
	Healthy           bool                  `json:"healthy"`
	Stalled           bool                  `json:"stalled,omitempty"`
	BaseURL           string                `json:"base_url,omitempty"`
	Reason            string                `json:"reason,omitempty"`
	LoadedModelCount  int                   `json:"loaded_model_count"`
	LoadedModelBytes  uint64                `json:"loaded_model_bytes,omitempty"`
	MemoryGuardMode   string                `json:"memory_guard_mode,omitempty"`
	MemoryGuardGB     int                   `json:"memory_guard_gb,omitempty"`
	MaxConcurrency    int                   `json:"max_concurrency,omitempty"`
	HotCacheMaxSize   string                `json:"hot_cache_max_size,omitempty"`
	PagedSSDCacheSize string                `json:"paged_ssd_cache_max_size,omitempty"`
	Stats             *OMLXStatsSnapshot    `json:"stats,omitempty"`
	Activity          *OMLXActivitySnapshot `json:"activity,omitempty"`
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
	engine         string
	pool           string
	basis          string
	baseURL        string
	healthURL      string
	slotsURL       string
	metricsURL     string
	stateDir       string
	apiKeyFile     string
	apiKey         string
	maxConcurrency int
	skipReason     string
}

func (l *Library) isEngineTelemetryAuthBackedOff(baseURL, apiKey string, now time.Time) bool {
	if l == nil || baseURL == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	entry, ok := l.engineTelemetryAuthBackoff[baseURL]
	if !ok {
		return false
	}
	if !now.Before(entry.until) {
		delete(l.engineTelemetryAuthBackoff, baseURL)
		return false
	}
	_, failed := entry.failedKeys[apiKey]
	return failed
}

func (l *Library) recordEngineTelemetryAuthBackoff(baseURL string, failedKeys []string, now time.Time) {
	if l == nil || baseURL == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.engineTelemetryAuthBackoff == nil {
		l.engineTelemetryAuthBackoff = make(map[string]engineAuthBackoffEntry)
	}
	entry, ok := l.engineTelemetryAuthBackoff[baseURL]
	if !ok || !now.Before(entry.until) || entry.failedKeys == nil {
		entry.failedKeys = make(map[string]struct{}, len(failedKeys))
	}
	for _, key := range failedKeys {
		entry.failedKeys[key] = struct{}{}
	}
	entry.until = now.Add(engineTelemetryAuthBackoff)
	l.engineTelemetryAuthBackoff[baseURL] = entry
}

func (l *Library) clearEngineTelemetryAuthBackoff(baseURL string) {
	if l == nil || baseURL == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.engineTelemetryAuthBackoff, baseURL)
}

func engineTargetMatchesModel(candidateID, targetID string) bool {
	c := strings.TrimSpace(candidateID)
	t := strings.TrimSpace(targetID)
	if t == "" {
		return true
	}
	if c == "" {
		return false
	}
	return c == t || sanitizeModelFilename(c) == sanitizeModelFilename(t)
}

// refreshEngineTargetAPIKey re-verifies against the latest on-disk index that
// the model, normalized loopback endpoint, and key file path all still match
// before reading a fresh API key. If the model moved to a new port or dropped
// out of the index, it returns "" immediately so credentials for a redeployed
// server are never sent to the stale endpoint.
func refreshEngineTargetAPIKey(target engineTelemetryTarget) string {
	if target.stateDir != "" {
		latestTargets := resolveEngineTelemetryTargets(target.stateDir)
		var matched *engineTelemetryTarget
		for i := range latestTargets {
			cand := &latestTargets[i]
			if !engineTargetMatchesModel(cand.id, target.id) {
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
			return ""
		}
		// Require key file path consistency when both old and latest index carry one,
		// preventing stale path reads if the deployment metadata shifted.
		if matched.apiKeyFile != "" {
			if target.apiKeyFile == "" || filepath.Clean(matched.apiKeyFile) == filepath.Clean(target.apiKeyFile) {
				if key := readTelemetryAPIKey(matched.apiKeyFile); key != "" && key != target.apiKey {
					return key
				}
			} else if key := readTelemetryAPIKey(matched.apiKeyFile); key != "" && key != target.apiKey {
				return key
			}
		}
		if _, fallbackKey := lookupEndpointBoundDeployAuth(target.stateDir, target.id, target.baseURL); fallbackKey != "" && fallbackKey != target.apiKey {
			return fallbackKey
		}
		return ""
	}
	if strings.TrimSpace(target.apiKeyFile) != "" {
		if key := readTelemetryAPIKey(target.apiKeyFile); key != "" && key != target.apiKey {
			return key
		}
	}
	return ""
}

// ScrapeEngineTelemetry reads loaded engine endpoints from runtime-index.json
// (falling back to library/models/*.json) and any registered loopback oMLX
// backends, then scrapes loopback /slots, /metrics, /admin/api/activity, and
// /admin/api/stats. It never spawns Python, never retains prompt text, reports
// Apple Silicon unified memory safety watermarks, and returns a partial
// snapshot when an engine is stopped or does not expose those routes.
func (l *Library) ScrapeEngineTelemetry(ctx context.Context) (EngineTelemetrySnapshot, error) {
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
	if l == nil {
		return snapshot, nil
	}
	stateDir := l.effectiveStateDir()
	omlxBackends := l.registeredOMLXBackends()
	if stateDir == "" && len(omlxBackends) == 0 {
		snapshot.HostMemory = l.collectHostMemoryTelemetry(nil, nil)
		return snapshot, nil
	}

	var targets []engineTelemetryTarget
	if stateDir != "" {
		targets = resolveEngineTelemetryTargets(stateDir)
	}
	client := newEngineTelemetryClient()
	defer client.CloseIdleConnections()
	now := time.Now()
	if l.now != nil {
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
			target := targets[i]
			if target.skipReason == "" && l.isEngineTelemetryAuthBackedOff(target.baseURL, target.apiKey, now) {
				model := targetToModelTelemetry(target)
				model.SlotsReason = "unauthorized"
				model.MetricsReason = "unauthorized"
				diskResults[i] = model
				return
			}
			result, failedKeys := scrapeEngineTargetWithAuthRefresh(ctx, client, target)
			if result.SlotsReason == "unauthorized" || result.MetricsReason == "unauthorized" {
				l.recordEngineTelemetryAuthBackoff(target.baseURL, failedKeys, now)
			} else if result.SlotsAvailable || result.MetricsAvailable {
				l.clearEngineTelemetryAuthBackoff(target.baseURL)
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
					BaseURL:    backend.BaseURL(),
					Reason:     OMLXHealthReasonUnreachable,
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

	snapshot.OMLX = aggregateOMLXRuntimeStatus(backendStatuses, merged)
	snapshot.HostMemory = l.collectHostMemoryTelemetry(omlxBackends, merged)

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
	if cfg.HTTPClient == nil {
		defer client.CloseIdleConnections()
	}
	return probeOMLXEndpointTelemetry(ctx, client, status, baseURL, apiKey, guard)
}

func probeOMLXBackendTelemetry(ctx context.Context, backend *OMLXBackend, sharedClient *http.Client) (EngineOMLXRuntimeStatus, []EngineModelTelemetry) {
	if backend == nil {
		return EngineOMLXRuntimeStatus{Reason: OMLXHealthReasonInvalidEndpoint}, nil
	}
	cfg := backend.Config()
	guard := cfg.EffectiveMemoryGuard()
	status := EngineOMLXRuntimeStatus{
		Configured:        true,
		BinaryFound:       detectOMLXBinary(cfg.BinaryPath),
		Running:           backend.Running(),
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
	}
	return probeOMLXEndpointTelemetry(ctx, client, status, backend.BaseURL(), backend.apiKey, guard)
}

func probeOMLXEndpointTelemetry(
	ctx context.Context,
	client *http.Client,
	status EngineOMLXRuntimeStatus,
	baseURL, apiKey string,
	guard OMLXMemoryGuard,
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
		if healthReason == "unreachable" {
			status.Running = false
			status.Reason = OMLXHealthReasonUnreachable
		} else {
			status.Running = true
			status.Reason = healthReason
		}
		return status, nil
	}
	status.Running = true
	status.Healthy = true
	status.Reason = OMLXHealthReasonOK

	var (
		modelsEntries []omlxCatalogEntry
		hasLoadedFlag bool
		slotsPiece    telemetryPiece
		metricsPiece  telemetryPiece
		statusSnap    *OMLXStatsSnapshot
		wg            sync.WaitGroup
	)
	wg.Add(4)
	go func() {
		defer wg.Done()
		if body, reason := scrapeLoopback(ctx, client, baseRoot+"/v1/models/status", target); reason == "" {
			if entries, _, ok := decodeOMLXModelsStatus(body); ok {
				modelsEntries = entries
				hasLoadedFlag = true
				return
			}
		}
		body, reason := scrapeLoopback(ctx, client, baseRoot+"/v1/models", target)
		if reason != "" {
			return
		}
		if entries, ok := decodeOMLXLegacyModelsList(body); ok {
			modelsEntries = entries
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
		copied := *slotsPiece.omlxActivity
		status.Activity = &copied
		if copied.ActiveRequests > 0 && copied.OldestActiveSeconds >= defaultOMLXStallTimeout.Seconds() {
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
	var totalBytes uint64
	for _, entry := range modelsEntries {
		if len(models) >= maxEngineTelemetryModels {
			break
		}
		role := classifyOMLXModelRole(entry.ModelType, entry.EngineType, entry.ID)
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
	var totalBytes, metalBytes uint64
	if l != nil {
		totalBytes = l.hostTotalMemoryBytes
		metalBytes = l.hostMetalWorkingSetBytes
	}
	if totalBytes == 0 {
		for _, backend := range omlxBackends {
			if cfgTotal := backend.Config().TotalMemoryBytes; cfgTotal > 0 {
				totalBytes = cfgTotal
				break
			}
		}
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
	if totalBytes == 0 && runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		totalBytes, metalBytes = DetectHostUnifiedMemory()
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
	redline := computeUnifiedMemorySafeRedlineBytes(totalBytes, metalBytes)
	guard := AdaptiveOMLXMemoryGuard(totalBytes)
	if len(omlxBackends) > 0 {
		guard = omlxBackends[0].Config().EffectiveMemoryGuard()
	}
	var availableEstimate uint64
	if redline > loadedBytes {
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

func aggregateOMLXRuntimeStatus(statuses []EngineOMLXRuntimeStatus, models []EngineModelTelemetry) *EngineOMLXRuntimeStatus {
	for i := range statuses {
		if statuses[i].Healthy {
			copied := statuses[i]
			return &copied
		}
	}
	if len(statuses) > 0 {
		copied := statuses[0]
		return &copied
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
				copied := *m.OMLX.Activity
				summary.Activity = &copied
			}
		}
		if m.SlotsAvailable || m.MetricsAvailable {
			summary.Running = true
			summary.Healthy = true
			summary.Reason = OMLXHealthReasonOK
		}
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
	return wrapDirectLoopbackHTTPClient(base, engineTelemetryScrapeTimeout)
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
		target := buildEngineTelemetryTarget(
			rec.ID,
			rec.Engine,
			rec.Pool,
			basis,
			rec.BaseURL,
			rec.HealthURL,
			rec.SlotsURL,
			rec.MetricsURL,
			rec.APIKeyFile,
		)
		target.stateDir = stateDir
		target.apiKeyFile = strings.TrimSpace(rec.APIKeyFile)
		if target.apiKey == "" && target.skipReason == "" && stateDir != "" {
			if _, fallbackKey := lookupEndpointBoundDeployAuth(stateDir, rec.ID, rec.BaseURL); fallbackKey != "" {
				target.apiKey = fallbackKey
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
	if strings.TrimSpace(keyFile) != "" {
		target.apiKey = readTelemetryAPIKey(keyFile)
	}
	return target
}

func loopbackSameHost(raw, baseHost string) bool {
	parsed, ok := parseLoopbackHTTPURL(raw, true)
	if !ok {
		return false
	}
	if baseHost == "" {
		return true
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

func scrapeEngineTargetWithAuthRefresh(ctx context.Context, client *http.Client, target engineTelemetryTarget) (EngineModelTelemetry, []string) {
	model := targetToModelTelemetry(target)
	if target.skipReason != "" {
		model.SlotsReason = target.skipReason
		model.MetricsReason = target.skipReason
		return model, nil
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

	var failedKeys []string
	if slotsPiece.reason == "unauthorized" || metricsPiece.reason == "unauthorized" {
		failedKeys = append(failedKeys, target.apiKey)
		refreshedKey := refreshEngineTargetAPIKey(target)
		if refreshedKey != "" && refreshedKey != target.apiKey {
			retryTarget := target
			retryTarget.apiKey = refreshedKey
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
				failedKeys = append(failedKeys, refreshedKey)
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
	return model, failedKeys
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
		copied := *activity
		meta.Activity = &copied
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

func scrapeLoopback(ctx context.Context, client *http.Client, rawURL string, target engineTelemetryTarget) ([]byte, string) {
	if _, ok := parseLoopbackHTTPURL(rawURL, true); !ok {
		return nil, "non_loopback"
	}
	reqCtx, cancel := context.WithTimeout(ctx, engineTelemetryScrapeTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "unreachable"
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
		return nil, "unreachable"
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
		return nil, "unreachable"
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
		Build   string `json:"build"`
		Binary  string `json:"binary"`
		Runtime string `json:"runtime"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return engineFromLaunch(launchRuntime)
	}
	build := strings.ToLower(strings.TrimSpace(doc.Build))
	binary := strings.ToLower(strings.TrimSpace(doc.Binary))
	runtimeNorm := normalizeEngineName(doc.Runtime)
	switch {
	case strings.HasPrefix(build, "strata-poly"):
		return "polystrata"
	case strings.HasPrefix(build, "strata"):
		return "strata"
	case strings.HasPrefix(build, "omlx") || strings.HasPrefix(build, "o-mlx") || strings.Contains(binary, "omlx") || runtimeNorm == EngineOMLX:
		return EngineOMLX
	case strings.HasPrefix(build, "mlx") || strings.Contains(binary, "mlx"):
		return EngineMLX
	}
	if strings.TrimSpace(doc.Runtime) != "" {
		return runtimeNorm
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
