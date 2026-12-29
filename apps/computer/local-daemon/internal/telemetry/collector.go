package telemetry

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	mm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultSampleCacheTTL  = 400 * time.Millisecond
	defaultCacheWalkTTL    = 30 * time.Second
	loopbackHTTPTimeout    = 1500 * time.Millisecond
	omlxScrapeTimeout      = 800 * time.Millisecond
	llamaAuthBackoffTTL    = 60 * time.Second
	maxMetricsResponseSize = 256 << 10
	maxSlotsResponseSize   = 8 << 20
	maxDeployFileSize      = 1 << 20
	maxDeployKeySize       = 64 << 10
)

// CompanionMemorySample holds point-in-time non-LLM local AI memory footprints
// reconciled into SystemTelemetryMemory without double-counting against OS/app pages.
type CompanionMemorySample struct {
	PinnedRetrievalBytes  uint64
	PinnedRetrievalSource string
	ONNXRetrievalBytes    uint64
	MultimodalBytes       uint64
	VoiceVRAMBytes        uint64
	VoiceRAMBytes         uint64
	OMLXRunning           bool
	OMLXConfigured        bool
}

// VoiceFallbackState captures device fallback metadata from local Speech (STT)
// or TTS runtimes for rising-edge incident event recording.
type VoiceFallbackState struct {
	Subsystem       string
	ModelID         string
	RequestedDevice string
	EffectiveDevice string
	FallbackReason  string
}

// Options configures a Collector.
type Options struct {
	// SnapshotLocalModels returns the latest local-models library snapshot when installed.
	SnapshotLocalModels func() *wire.LocalModelsSnapshot
	// ScrapeEngineTelemetry returns live loopback engine telemetry (including oMLX
	// cache, kernel, and activity metrics) when available.
	ScrapeEngineTelemetry EngineTelemetryScraper
	// SnapshotCompanionMemory returns reconciled companion memory footprints
	// (arbiter pinned retrieval, active multimodal leases, local STT/TTS).
	SnapshotCompanionMemory func() CompanionMemorySample
	// SnapshotCompanionMemoryContext is the caller-context-aware counterpart of
	// SnapshotCompanionMemory; when set it takes precedence so companion probes
	// honor caller deadlines.
	SnapshotCompanionMemoryContext func(ctx context.Context) CompanionMemorySample
	// SnapshotVoiceFallbacks returns current local STT/TTS runtime fallback states
	// so device_fallback transitions are captured in the structured incident ring.
	SnapshotVoiceFallbacks func() []VoiceFallbackState
	// LocalModelsStateDir is the localmodels state directory holding library/models/*.json
	// deploy records.
	LocalModelsStateDir string
	// LocalModelsBaseDir is the localmodels base directory (--base-dir) holding
	// downloaded model weights.
	LocalModelsBaseDir string
	// DiskPath selects the filesystem checked for disk total/free bytes; defaults to "/".
	DiskPath string
	// Tracker records in-flight and completed local inference requests; if nil a new one is created.
	Tracker *Tracker
	// HistoryCapacity overrides the 5-minute circular history sample ring capacity (default 150).
	HistoryCapacity int
	// HistoryMinInterval overrides the minimum spacing between stored history samples (default 1.5s).
	HistoryMinInterval time.Duration
	// EventCapacity overrides the structured incident event ring capacity (default 64).
	EventCapacity int
	// PerfRollupStore injects an already-opened persistent SQLite rollup store.
	PerfRollupStore *PerfRollupStore
	// PerfRollupPath opens a SQLite rollup store at this path when PerfRollupStore is nil.
	PerfRollupPath string
	// Now overrides the clock in tests.
	Now func() time.Time
	// HTTPClient overrides the loopback HTTP client in tests.
	HTTPClient *http.Client
	// SampleCacheTTL coalesces concurrent sample calls within this window.
	SampleCacheTTL time.Duration
}

type llamaAuthBackoffEntry struct {
	failedIndex   string
	hasIndexFail  bool
	failedDeploy  string
	hasDeployFail bool
	until         time.Time
}

type llamaPreferredAuthEntry struct {
	source  loopbackAuthSourceKind
	keyPath string
}

type llamaAuthAttemptResult struct {
	failedIndex   string
	hasIndexFail  bool
	failedDeploy  string
	hasDeployFail bool
	winningSource loopbackAuthSourceKind
	winningPath   string
}

type metricsObservation struct {
	counters                LlamaCounters
	observedAt              time.Time
	trackedTokens           uint64
	pendingLlamaTokens      uint64
	pendingTrackedTokens    uint64
	pendingTrackedIdleTicks int
}

// Collector samples rootless host hardware and live local LLM inference metrics.
type Collector struct {
	snapshotLocalModels            func() *wire.LocalModelsSnapshot
	scrapeEngineTelemetry          EngineTelemetryScraper
	snapshotCompanionMemory        func() CompanionMemorySample
	snapshotCompanionMemoryContext func(ctx context.Context) CompanionMemorySample
	snapshotVoiceFallbacks         func() []VoiceFallbackState
	localModelsStateDir            string
	localModelsBaseDir             string
	diskPath                       string
	tracker                        *Tracker
	history                        *HistoryRing
	historyMinInterval             time.Duration
	events                         *EventRing
	perfRollup                     *PerfRollupStore
	ownsPerfRollup                 bool
	now                            func() time.Time
	httpClient                     *http.Client
	ownsHTTPClient                 bool
	apiKeys                        *loopbackAPIKeyCache
	host                           *hostSampler
	sampleHost                     func(ctx context.Context, diskPath string, now time.Time) rawHostSample
	sampleCacheTTL                 time.Duration

	mu                    sync.Mutex
	closed                bool
	cachedSnapshot        *wire.SystemTelemetrySnapshot
	cachedAt              time.Time
	lastSampleAt          time.Time
	lastHistoryAt         time.Time
	prevMetrics           map[string]metricsObservation
	llamaAuthBackoff      map[string]llamaAuthBackoffEntry
	llamaPreferredAuth    map[string]llamaPreferredAuthEntry
	omlxClients           map[string]*omlxClient
	cachedModelBytes      *uint64
	cachedModelAt         time.Time
	prevThermalThrottling bool
	prevThrottleReason    string
	prevOMLXStalled       map[string]bool
	prevModelOOMRetries   map[string]uint64
	prevModelForced       map[string]bool
	prevVoiceFallbacks    map[string]string
	healthHooks           *collectorHealthHooks
}

// NewCollector builds a rootless telemetry Collector.
func NewCollector(options Options) *Collector {
	now := options.Now
	if now == nil {
		now = time.Now
	}
	tracker := options.Tracker
	if tracker == nil {
		tracker = NewTracker(now)
	}
	client := options.HTTPClient
	ownsHTTPClient := false
	if client == nil {
		ownsHTTPClient = true
		client = &http.Client{
			Timeout: loopbackHTTPTimeout,
			Transport: &http.Transport{
				Proxy:               nil,
				MaxIdleConns:        8,
				MaxIdleConnsPerHost: 4,
				IdleConnTimeout:     15 * time.Second,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	ttl := options.SampleCacheTTL
	if ttl <= 0 {
		ttl = defaultSampleCacheTTL
	}
	histMin := options.HistoryMinInterval
	if histMin <= 0 {
		histMin = DefaultHistoryMinInterval
	}
	rollupStore := options.PerfRollupStore
	ownsRollup := false
	if rollupStore == nil && strings.TrimSpace(options.PerfRollupPath) != "" {
		opened, err := OpenPerfRollupStore(strings.TrimSpace(options.PerfRollupPath), now)
		if err != nil {
			slog.Warn("telemetry.perf_rollup_open_failed", "error", err)
		} else {
			rollupStore = opened
			ownsRollup = true
		}
	}
	c := &Collector{
		snapshotLocalModels:            options.SnapshotLocalModels,
		scrapeEngineTelemetry:          options.ScrapeEngineTelemetry,
		snapshotCompanionMemory:        options.SnapshotCompanionMemory,
		snapshotCompanionMemoryContext: options.SnapshotCompanionMemoryContext,
		snapshotVoiceFallbacks:         options.SnapshotVoiceFallbacks,
		localModelsStateDir:            strings.TrimSpace(options.LocalModelsStateDir),
		localModelsBaseDir:             strings.TrimSpace(options.LocalModelsBaseDir),
		diskPath:                       strings.TrimSpace(options.DiskPath),
		tracker:                        tracker,
		history:                        NewHistoryRing(options.HistoryCapacity),
		historyMinInterval:             histMin,
		events:                         NewEventRing(options.EventCapacity, now),
		perfRollup:                     rollupStore,
		ownsPerfRollup:                 ownsRollup,
		now:                            now,
		httpClient:                     client,
		ownsHTTPClient:                 ownsHTTPClient,
		apiKeys:                        newLoopbackAPIKeyCache(),
		host:                           newHostSampler(),
		sampleCacheTTL:                 ttl,
		prevMetrics:                    make(map[string]metricsObservation),
		llamaAuthBackoff:               make(map[string]llamaAuthBackoffEntry),
		omlxClients:                    make(map[string]*omlxClient),
		prevOMLXStalled:                make(map[string]bool),
		prevModelOOMRetries:            make(map[string]uint64),
		prevModelForced:                make(map[string]bool),
		prevVoiceFallbacks:             make(map[string]string),
	}
	if rollupStore != nil {
		tracker.SetOnRequestCompleted(func(metric CompletedRequestMetric) {
			metric.Engine = c.resolveModelEngineForRollup(metric.ModelID, metric.Engine, metric.Client)
			if err := rollupStore.RecordRequest(metric); err != nil {
				slog.Debug("telemetry.perf_rollup_record_failed", "model_id", metric.ModelID, "error", err)
			}
		})
	}
	return c
}

// Close releases resources owned by the Collector (such as the SQLite rollup DB
// and idle loopback HTTP connections, including cached oMLX telemetry clients).
func (c *Collector) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	c.closed = true
	var cachedOMLX []*omlxClient
	if len(c.omlxClients) > 0 {
		cachedOMLX = make([]*omlxClient, 0, len(c.omlxClients))
		for _, client := range c.omlxClients {
			if client != nil {
				cachedOMLX = append(cachedOMLX, client)
			}
		}
		clear(c.omlxClients)
	}
	c.mu.Unlock()
	for _, client := range cachedOMLX {
		client.CloseIdleConnections()
	}
	if c.ownsHTTPClient && c.httpClient != nil {
		c.httpClient.CloseIdleConnections()
	}
	if !c.ownsPerfRollup || c.perfRollup == nil {
		return nil
	}
	return c.perfRollup.Close()
}

// RecordEvent appends a structured lifecycle or incident event into the 64-entry ring.
func (c *Collector) RecordEvent(input IncidentEventInput) {
	if c == nil || c.events == nil {
		return
	}
	if input.Timestamp.IsZero() {
		input.Timestamp = c.now()
	}
	c.events.Record(input)
	c.notifyHealthIncident(input)
}

// RecordModelEviction records a model eviction in the persistent rollup store.
func (c *Collector) RecordModelEviction(modelID, engine string) {
	if c == nil || c.perfRollup == nil || strings.TrimSpace(modelID) == "" {
		return
	}
	engine = c.resolveModelEngineForRollup(modelID, engine, "")
	_ = c.perfRollup.RecordEviction(modelID, engine, c.now())
}

// RecordModelError records a model inference error in the persistent rollup store.
func (c *Collector) RecordModelError(modelID, engine string) {
	if c == nil || c.perfRollup == nil || strings.TrimSpace(modelID) == "" {
		return
	}
	engine = c.resolveModelEngineForRollup(modelID, engine, "")
	_ = c.perfRollup.RecordError(modelID, engine, c.now())
}

// PerfRollupSummary returns persistent 7d or 30d per-model inference aggregates.
func (c *Collector) PerfRollupSummary(windowDays int) (PerfRollupSummary, error) {
	if c == nil || c.perfRollup == nil {
		if windowDays != 30 {
			windowDays = 7
		}
		windowLabel := "7d"
		if windowDays == 30 {
			windowLabel = "30d"
		}
		now := time.Now()
		if c != nil && c.now != nil {
			now = c.now()
		}
		return PerfRollupSummary{
			Window:      windowLabel,
			WindowDays:  windowDays,
			GeneratedAt: now.UTC().Format(time.RFC3339),
			Models:      []ModelPerfRollup{},
		}, nil
	}
	var snap *wire.LocalModelsSnapshot
	if c.snapshotLocalModels != nil {
		snap = c.snapshotLocalModels()
	}
	return c.perfRollup.SummaryWithEngineResolver(windowDays, func(modelID, storedEngine string) string {
		return resolveModelEngineWithSnapshot(snap, modelID, storedEngine, "")
	})
}

func (c *Collector) resolveModelEngineForRollup(modelID, explicitEngine, client string) string {
	var snap *wire.LocalModelsSnapshot
	if c != nil && c.snapshotLocalModels != nil {
		snap = c.snapshotLocalModels()
	}
	return resolveModelEngineWithSnapshot(snap, modelID, explicitEngine, client)
}

func resolveModelEngineWithSnapshot(snap *wire.LocalModelsSnapshot, modelID, explicitEngine, client string) string {
	engine := normalizeRollupEngine(modelID, explicitEngine, client)
	// Catalog aliases can overlap remote model names. Only fill gaps, never
	// replace a resolved engine or a persisted proxy attribution on read.
	if isConcreteRollupEngine(engine) || strings.EqualFold(strings.TrimSpace(explicitEngine), "proxy") {
		return engine
	}
	if _, reserved := reservedNonLocalEngineFromModelID(modelID); snap != nil && !reserved {
		needle := strings.TrimSpace(modelID)
		targetKey := normalizeTelemetryModelKey(modelID)
		for _, m := range snap.Models {
			if matchesLocalModelForRollup(m, needle, targetKey) {
				if localEng := canonicalizeKnownLocalEngine(m.Engine); localEng != "" {
					return localEng
				}
				return "local"
			}
		}
	}
	return engine
}

func matchesLocalModelForRollup(m wire.LocalModel, rawNeedle, normalizedKey string) bool {
	if rawNeedle != "" && (m.ID == rawNeedle || m.PiModel == rawNeedle || m.Name == rawNeedle) {
		return true
	}
	if normalizedKey == "" {
		return false
	}
	for _, alias := range localModelTelemetryAliases(m) {
		if alias == normalizedKey {
			return true
		}
	}
	return false
}

// SetSyntheticUnifiedHost replaces the live host hardware probe with a
// deterministic unified-memory host sample. Used by tests that verify UMA
// retrieval accounting independently of host GPUs; no-op outside `go test`.
func (c *Collector) SetSyntheticUnifiedHost(ramTotalBytes uint64) {
	if c == nil || flag.Lookup("test.v") == nil {
		return
	}
	if ramTotalBytes == 0 {
		ramTotalBytes = 24 << 30
	}
	c.mu.Lock()
	c.sampleHost = func(context.Context, string, time.Time) rawHostSample {
		return rawHostSample{
			Architecture:            "unified",
			Platform:                "darwin",
			Arch:                    "arm64",
			SystemRAMTotalBytes:     ramTotalBytes,
			SystemRAMAvailableBytes: ramTotalBytes / 2,
			OSWiredBytes:            ramTotalBytes / 8,
			ActiveAppsBytes:         ramTotalBytes / 4,
			MemoryPressure:          "normal",
		}
	}
	c.mu.Unlock()
}

// Tracker returns the Collector's privacy-safe inference request tracker.
func (c *Collector) Tracker() *Tracker {
	if c == nil {
		return nil
	}
	return c.tracker
}

// Sample captures a fresh rootless hardware + local LLM inference telemetry snapshot.
func (c *Collector) Sample(ctx context.Context) (wire.SystemTelemetrySnapshot, error) {
	now := c.now()
	c.mu.Lock()
	if c.cachedSnapshot != nil && now.Sub(c.cachedAt) < c.sampleCacheTTL {
		snap := *c.cachedSnapshot
		c.mu.Unlock()
		if c.history != nil {
			snap.History = c.history.Snapshot()
		}
		if c.events != nil {
			snap.Events = c.events.Snapshot()
		}
		return snap, nil
	}
	var sampleIntervalMs *uint64
	if !c.lastSampleAt.IsZero() && now.After(c.lastSampleAt) {
		ms := uint64(now.Sub(c.lastSampleAt).Milliseconds())
		sampleIntervalMs = &ms
	}
	sampleHostFn := c.sampleHost
	c.mu.Unlock()

	var library *wire.LocalModelsSnapshot
	if c.snapshotLocalModels != nil {
		library = c.snapshotLocalModels()
	}
	trackerSummary := c.tracker.Summary()

	var (
		rawHost                                               rawHostSample
		inf                                                   wire.SystemTelemetryInference
		loadedWeightsBytes, loadedKVBytes, loadedComputeBytes uint64
		modelCacheBytes                                       *uint64
		companion                                             CompanionMemorySample
		sampleWG                                              sync.WaitGroup
	)
	sampleWG.Add(1)
	go func() {
		defer sampleWG.Done()
		if sampleHostFn != nil {
			rawHost = sampleHostFn(ctx, c.effectiveDiskPath(), now)
		} else {
			rawHost = c.host.sample(ctx, c.effectiveDiskPath(), now)
		}
	}()
	modelCacheBytes = c.modelCacheBytes(now)
	switch {
	case c.snapshotCompanionMemoryContext != nil:
		companion = c.snapshotCompanionMemoryContext(ctx)
	case c.snapshotCompanionMemory != nil:
		companion = c.snapshotCompanionMemory()
	}
	var omlxObs mm.OMLXRetrievalObservation
	inf, loadedWeightsBytes, loadedKVBytes, loadedComputeBytes, omlxObs = c.sampleInferenceWithRetrieval(ctx, library, trackerSummary, companion.OMLXRunning, companion.OMLXConfigured, now)
	reconciled := mm.ReconcilePinnedRetrieval(omlxObs, mm.ONNXResidentMemoryBreakdown{
		RetrievalBytes: companion.ONNXRetrievalBytes,
	})
	if reconciled.Basis == mm.PinnedResidentBasisUnavailable {
		// Move pending ONNX retrieval bytes (and any pre-populated partial
		// retrieval subtotal) back into MultimodalBytes once so Hardware Monitor
		// never double-counts or presents a partial ONNX subtotal as complete retrieval.
		companion.MultimodalBytes += reconciled.ONNXUnclaimedBytes + companion.PinnedRetrievalBytes
		companion.PinnedRetrievalBytes = 0
		companion.PinnedRetrievalSource = mm.PinnedResidentBasisUnavailable
	} else {
		var reconciledBytes uint64
		if reconciled.ResidentBytes != nil {
			reconciledBytes = *reconciled.ResidentBytes
		}
		switch {
		case reconciledBytes > 0 && companion.PinnedRetrievalBytes == 0:
			companion.PinnedRetrievalBytes = reconciledBytes
			companion.PinnedRetrievalSource = reconciled.Basis
		case reconciledBytes > 0 && companion.PinnedRetrievalBytes > 0:
			companion.PinnedRetrievalBytes += reconciledBytes
			if companion.PinnedRetrievalSource != mm.PinnedResidentBasisMeasured || reconciled.Basis != mm.PinnedResidentBasisMeasured {
				companion.PinnedRetrievalSource = mm.PinnedResidentBasisEstimated
			}
		}
	}
	sampleWG.Wait()

	// Merge host, library, and reconciled companion memory facts cleanly.
	hw := buildHardwareTelemetryWithCompanion(rawHost, library, modelCacheBytes, loadedWeightsBytes, loadedKVBytes, loadedComputeBytes, companion, inf.DecodeTokS)

	// Fill theoretical decode ceiling and bandwidth efficiency when active weights + ceiling exist.
	if hw.Bandwidth.TheoreticalGbS != nil && *hw.Bandwidth.TheoreticalGbS > 0 && loadedWeightsBytes > 0 {
		activeWeightsGB := float64(loadedWeightsBytes) / 1e9
		if activeWeightsGB > 0 {
			ceilingTokS := round1(*hw.Bandwidth.TheoreticalGbS / activeWeightsGB)
			inf.TheoreticalDecodeCeilingTokS = &ceilingTokS
			if inf.DecodeTokS > 0 && ceilingTokS > 0 {
				eff := round1(clampFloat((inf.DecodeTokS/ceilingTokS)*100, 0, 100))
				inf.BandwidthEfficiencyPct = &eff
			}
		}
	}

	inf.Bottleneck = DiagnoseBottleneck(hw, inf)

	c.observeIncidentTransitions(now, hw, inf, library)

	shouldPushHistory := false
	c.mu.Lock()
	if c.history != nil && (c.lastHistoryAt.IsZero() || now.Sub(c.lastHistoryAt) >= c.historyMinInterval) {
		c.lastHistoryAt = now
		shouldPushHistory = true
	}
	c.mu.Unlock()
	if shouldPushHistory {
		c.history.Push(BuildHistorySample(now, hw, inf))
	}

	var historySnap []wire.SystemTelemetryHistorySample
	if c.history != nil {
		historySnap = c.history.Snapshot()
	}
	var eventsSnap []wire.SystemTelemetryEvent
	if c.events != nil {
		eventsSnap = c.events.Snapshot()
	}

	snapshot := wire.SystemTelemetrySnapshot{
		ObservedAt:       now.UTC().Format(time.RFC3339Nano),
		SampleIntervalMs: sampleIntervalMs,
		Hardware:         hw,
		Inference:        inf,
		History:          historySnap,
		Events:           eventsSnap,
	}

	c.mu.Lock()
	c.cachedSnapshot = &snapshot
	c.cachedAt = now
	c.lastSampleAt = now
	c.mu.Unlock()
	c.notifyHealthSnapshot(snapshot)

	return snapshot, nil
}

func (c *Collector) observeIncidentTransitions(
	now time.Time,
	hw wire.SystemTelemetryHardware,
	inf wire.SystemTelemetryInference,
	library *wire.LocalModelsSnapshot,
) {
	if c == nil || c.events == nil {
		return
	}
	var voiceFallbacks []VoiceFallbackState
	if c.snapshotVoiceFallbacks != nil {
		voiceFallbacks = c.snapshotVoiceFallbacks()
	}

	type pendingEvent struct {
		input           IncidentEventInput
		evictionModelID string
		evictionEngine  string
	}
	var pending []pendingEvent

	c.mu.Lock()
	// 1. Thermal throttling rising edge or reason change.
	reason := strings.TrimSpace(hw.Thermal.ThrottleReason)
	if hw.Thermal.Throttling && (!c.prevThermalThrottling || (reason != "" && reason != c.prevThrottleReason)) {
		sev := EventSeverityWarn
		if hw.Thermal.State == "critical" {
			sev = EventSeverityError
		}
		summary := "Thermal throttling engaged on host silicon"
		if reason != "" {
			summary = fmt.Sprintf("Thermal throttling engaged (%s)", reason)
		}
		detail := map[string]any{"thermal_state": hw.Thermal.State}
		if reason != "" {
			detail["throttle_reason"] = reason
		}
		if hw.Thermal.GpuTempC != nil {
			detail["gpu_temp_c"] = round1(*hw.Thermal.GpuTempC)
		}
		if hw.Thermal.CpuSpeedLimitPct != nil {
			detail["cpu_speed_limit_pct"] = round1(*hw.Thermal.CpuSpeedLimitPct)
		}
		pending = append(pending, pendingEvent{
			input: IncidentEventInput{
				Timestamp: now,
				Kind:      EventKindThermalThrottle,
				Severity:  sev,
				Subsystem: "telemetry",
				Summary:   summary,
				Detail:    detail,
			},
		})
	}
	c.prevThermalThrottling = hw.Thermal.Throttling
	c.prevThrottleReason = reason

	// 2. oMLX inference stall rising edge.
	seenStalled := make(map[string]struct{}, len(inf.LoadedModels))
	for _, m := range inf.LoadedModels {
		seenStalled[m.ID] = struct{}{}
		isStalled := m.Stalled != nil && *m.Stalled
		wasStalled := c.prevOMLXStalled[m.ID]
		if isStalled && !wasStalled {
			detail := map[string]any{"engine": m.Engine}
			summary := fmt.Sprintf("oMLX detected a stalled inference loop on %s", m.Name)
			if m.OldestActiveSeconds != nil {
				detail["oldest_active_seconds"] = round1(*m.OldestActiveSeconds)
				summary = fmt.Sprintf("oMLX stall on %s (oldest request %.0fs)", m.Name, *m.OldestActiveSeconds)
			}
			pending = append(pending, pendingEvent{
				input: IncidentEventInput{
					Timestamp: now,
					Kind:      EventKindOMLXStall,
					Severity:  EventSeverityError,
					ModelID:   m.ID,
					Subsystem: "telemetry",
					Summary:   summary,
					Detail:    detail,
				},
			})
		}
		c.prevOMLXStalled[m.ID] = isStalled
	}
	for id := range c.prevOMLXStalled {
		if _, ok := seenStalled[id]; !ok {
			delete(c.prevOMLXStalled, id)
		}
	}

	// 3. Local models OOM posture step-downs & forced overcommits.
	if library != nil && library.Available {
		for _, m := range library.Models {
			retries := uint64(0)
			if m.OomRetries != nil {
				retries = *m.OomRetries
			}
			prevRetries := c.prevModelOOMRetries[m.ID]
			if retries > prevRetries {
				detail := map[string]any{"oom_retries": retries}
				if m.DegradationReason != "" {
					detail["degradation_reason"] = m.DegradationReason
				}
				pending = append(pending, pendingEvent{
					input: IncidentEventInput{
						Timestamp: now,
						Kind:      EventKindOOMStepdown,
						Severity:  EventSeverityWarn,
						ModelID:   m.ID,
						Subsystem: "localmodels",
						Summary:   fmt.Sprintf("Model %s stepped down posture after OOM retry #%d", m.Name, retries),
						Detail:    detail,
					},
					evictionModelID: m.ID,
					evictionEngine:  normalizeModelEngine(m.Engine),
				})
			}
			c.prevModelOOMRetries[m.ID] = retries

			isForced := m.State == "loaded" && m.Forced != nil && *m.Forced
			wasForced := c.prevModelForced[m.ID]
			if isForced && !wasForced {
				pending = append(pending, pendingEvent{
					input: IncidentEventInput{
						Timestamp: now,
						Kind:      EventKindForcedOvercommit,
						Severity:  EventSeverityWarn,
						ModelID:   m.ID,
						Subsystem: "localmodels",
						Summary:   fmt.Sprintf("Model %s loaded with forced memory overcommit", m.Name),
						Detail:    map[string]any{"engine": normalizeModelEngine(m.Engine), "memory_bytes": m.MemoryBytes},
					},
				})
			}
			c.prevModelForced[m.ID] = isForced
		}
	}

	// 4. Local Speech (STT) & TTS device fallbacks (e.g., CUDA -> CPU).
	for _, vf := range voiceFallbacks {
		sub := strings.TrimSpace(vf.Subsystem)
		if sub == "" {
			sub = "speech"
		}
		fbReason := strings.TrimSpace(vf.FallbackReason)
		key := sub + ":" + strings.TrimSpace(vf.ModelID)
		sig := ""
		if fbReason != "" {
			sig = strings.ToLower(strings.TrimSpace(vf.RequestedDevice)) + "->" + strings.ToLower(strings.TrimSpace(vf.EffectiveDevice)) + ":" + fbReason
		}
		if sig != "" && sig != c.prevVoiceFallbacks[key] {
			reqDev := strings.ToUpper(strings.TrimSpace(vf.RequestedDevice))
			effDev := strings.ToUpper(strings.TrimSpace(vf.EffectiveDevice))
			if reqDev == "" {
				reqDev = "GPU"
			}
			if effDev == "" {
				effDev = "CPU"
			}
			pending = append(pending, pendingEvent{
				input: IncidentEventInput{
					Timestamp: now,
					Kind:      EventKindDeviceFallback,
					Severity:  EventSeverityWarn,
					ModelID:   vf.ModelID,
					Subsystem: sub,
					Summary:   fmt.Sprintf("%s fell back %s -> %s (%s)", strings.ToUpper(sub), reqDev, effDev, fbReason),
					Detail: map[string]any{
						"requested_device": vf.RequestedDevice,
						"effective_device": vf.EffectiveDevice,
						"fallback_reason":  fbReason,
					},
				},
			})
		}
		if sig == "" {
			delete(c.prevVoiceFallbacks, key)
		} else {
			c.prevVoiceFallbacks[key] = sig
		}
	}
	c.mu.Unlock()

	for _, p := range pending {
		c.events.Record(p.input)
		c.notifyHealthIncident(p.input)
		if p.evictionModelID != "" && c.perfRollup != nil {
			_ = c.perfRollup.RecordEviction(p.evictionModelID, p.evictionEngine, now)
		}
	}
}

func buildHardwareTelemetry(
	raw rawHostSample,
	library *wire.LocalModelsSnapshot,
	modelCacheBytes *uint64,
	loadedWeightsBytes, loadedKVBytes, loadedComputeBytes uint64,
	liveDecodeTokS float64,
) wire.SystemTelemetryHardware {
	return buildHardwareTelemetryWithCompanion(
		raw,
		library,
		modelCacheBytes,
		loadedWeightsBytes,
		loadedKVBytes,
		loadedComputeBytes,
		CompanionMemorySample{},
		liveDecodeTokS,
	)
}

func buildHardwareTelemetryWithCompanion(
	raw rawHostSample,
	library *wire.LocalModelsSnapshot,
	modelCacheBytes *uint64,
	loadedWeightsBytes, loadedKVBytes, loadedComputeBytes uint64,
	companion CompanionMemorySample,
	liveDecodeTokS float64,
) wire.SystemTelemetryHardware {
	// Fall back to localmodels host facts when the platform probe omitted them.
	if library != nil && library.Host != nil {
		if raw.OSLabel == "" {
			raw.OSLabel = library.Host.OsLabel
		}
		if raw.SystemRAMTotalBytes == 0 && library.Host.RamTotalBytes > 0 {
			raw.SystemRAMTotalBytes = library.Host.RamTotalBytes
		}
		if raw.DiskFreeBytes == nil && library.Host.DiskFreeBytes > 0 {
			free := library.Host.DiskFreeBytes
			raw.DiskFreeBytes = &free
		}
		if raw.GPUName == "" && len(library.Host.Gpus) > 0 {
			raw.GPUName = library.Host.Gpus[0].Name
			if raw.VRAMTotalBytes == nil && library.Host.Gpus[0].TotalBytes > 0 {
				t := library.Host.Gpus[0].TotalBytes
				f := library.Host.Gpus[0].FreeBytes
				raw.VRAMTotalBytes = &t
				raw.VRAMFreeBytes = &f
				if t >= f {
					u := t - f
					raw.VRAMUsedBytes = &u
				}
				if raw.Platform != "darwin" {
					raw.Architecture = "discrete"
				}
			}
		}
	}

	systemTotal := raw.SystemRAMTotalBytes
	systemAvail := min(raw.SystemRAMAvailableBytes, systemTotal)
	systemUsed := uint64(0)
	if systemTotal > systemAvail {
		systemUsed = systemTotal - systemAvail
	}

	inferenceTotal := loadedWeightsBytes + loadedKVBytes + loadedComputeBytes

	mem := wire.SystemTelemetryMemory{
		RecommendedWorkingSetBytes: raw.RecommendedWorkingSetBytes,
		ModelWeightsBytes:          loadedWeightsBytes,
		KvCacheBytes:               loadedKVBytes,
		ComputeBufferBytes:         loadedComputeBytes,
		SystemRamTotalBytes:        systemTotal,
		SystemRamUsedBytes:         systemUsed,
		SystemRamAvailableBytes:    systemAvail,
		VramTotalBytes:             raw.VRAMTotalBytes,
		VramUsedBytes:              raw.VRAMUsedBytes,
		VramFreeBytes:              raw.VRAMFreeBytes,
		MemoryPressure:             raw.MemoryPressure,
		SwapUsedBytes:              raw.SwapUsedBytes,
		SwapTotalBytes:             raw.SwapTotalBytes,
		SwapIoMbS:                  raw.SwapIOMBs,
	}

	if raw.Architecture == "discrete" && raw.VRAMTotalBytes != nil && *raw.VRAMTotalBytes > 0 {
		mem.TotalBytes = *raw.VRAMTotalBytes
		voiceVRAM := companion.VoiceVRAMBytes
		// Guard against divergence when localmodels memory_bytes exceeds WDDM-reported VRAM.
		totalAI := inferenceTotal + voiceVRAM
		if totalAI > mem.TotalBytes {
			overflow := totalAI - mem.TotalBytes
			if voiceVRAM >= overflow {
				voiceVRAM -= overflow
				overflow = 0
			} else {
				overflow -= voiceVRAM
				voiceVRAM = 0
			}
			if overflow > 0 {
				if mem.ComputeBufferBytes >= overflow {
					mem.ComputeBufferBytes -= overflow
					overflow = 0
				} else {
					overflow -= mem.ComputeBufferBytes
					mem.ComputeBufferBytes = 0
				}
			}
			if overflow > 0 {
				if mem.KvCacheBytes >= overflow {
					mem.KvCacheBytes -= overflow
					overflow = 0
				} else {
					overflow -= mem.KvCacheBytes
					mem.KvCacheBytes = 0
				}
			}
			if overflow > 0 {
				if mem.ModelWeightsBytes >= overflow {
					mem.ModelWeightsBytes -= overflow
				} else {
					mem.ModelWeightsBytes = 0
				}
			}
			inferenceTotal = mem.ModelWeightsBytes + mem.KvCacheBytes + mem.ComputeBufferBytes
			totalAI = inferenceTotal + voiceVRAM
		}
		if voiceVRAM > 0 {
			v := voiceVRAM
			mem.VoiceBytes = &v
		}
		var vramUsed uint64
		if raw.VRAMUsedBytes != nil {
			vramUsed = min(*raw.VRAMUsedBytes, mem.TotalBytes)
		} else {
			vramUsed = min(totalAI, mem.TotalBytes)
		}
		if totalAI > vramUsed {
			vramUsed = min(totalAI, mem.TotalBytes)
		}
		mem.UsedBytes = vramUsed
		if vramUsed > totalAI {
			mem.ActiveAppsBytes = vramUsed - totalAI
		} else {
			mem.ActiveAppsBytes = 0
		}
		if mem.TotalBytes > mem.UsedBytes {
			mem.FreeHeadroomBytes = mem.TotalBytes - mem.UsedBytes
		}
	} else {
		mem.TotalBytes = systemTotal
		compressed := min(raw.CompressedBytes, systemTotal)
		pinned := companion.PinnedRetrievalBytes
		multimodal := companion.MultimodalBytes
		voice := companion.VoiceVRAMBytes + companion.VoiceRAMBytes

		// Guard against companion + inference exceeding physical RAM.
		aiTotal := inferenceTotal + pinned + multimodal + voice
		if aiTotal > mem.TotalBytes {
			overflow := aiTotal - mem.TotalBytes
			if voice >= overflow {
				voice -= overflow
				overflow = 0
			} else {
				overflow -= voice
				voice = 0
			}
			if overflow > 0 {
				if multimodal >= overflow {
					multimodal -= overflow
					overflow = 0
				} else {
					overflow -= multimodal
					multimodal = 0
				}
			}
			if overflow > 0 {
				if pinned >= overflow {
					pinned -= overflow
					overflow = 0
				} else {
					overflow -= pinned
					pinned = 0
				}
			}
			if overflow > 0 {
				if mem.ComputeBufferBytes >= overflow {
					mem.ComputeBufferBytes -= overflow
					overflow = 0
				} else {
					overflow -= mem.ComputeBufferBytes
					mem.ComputeBufferBytes = 0
				}
			}
			if overflow > 0 {
				if mem.KvCacheBytes >= overflow {
					mem.KvCacheBytes -= overflow
					overflow = 0
				} else {
					overflow -= mem.KvCacheBytes
					mem.KvCacheBytes = 0
				}
			}
			if overflow > 0 {
				if mem.ModelWeightsBytes >= overflow {
					mem.ModelWeightsBytes -= overflow
				} else {
					mem.ModelWeightsBytes = 0
				}
			}
			inferenceTotal = mem.ModelWeightsBytes + mem.KvCacheBytes + mem.ComputeBufferBytes
			aiTotal = inferenceTotal + pinned + multimodal + voice
		}

		if pinned > 0 {
			v := pinned
			mem.PinnedRetrievalBytes = &v
			if companion.PinnedRetrievalSource == "measured" || companion.PinnedRetrievalSource == "estimated" {
				mem.PinnedRetrievalSource = companion.PinnedRetrievalSource
			}
		} else if companion.PinnedRetrievalSource == "unavailable" {
			mem.PinnedRetrievalSource = "unavailable"
		}
		if multimodal > 0 {
			v := multimodal
			mem.MultimodalBytes = &v
		}
		if voice > 0 {
			v := voice
			mem.VoiceBytes = &v
		}

		// Subtract GPU-pinned LLM + companion AI memory from raw OS wired/active pages to prevent double counting.
		remainingAI := aiTotal
		wired := raw.OSWiredBytes
		if wired >= remainingAI {
			wired -= remainingAI
			remainingAI = 0
		} else {
			remainingAI -= wired
			wired = 0
		}
		apps := raw.ActiveAppsBytes
		if apps >= remainingAI {
			apps -= remainingAI
		} else {
			apps = 0
		}
		mem.ActiveAppsBytes = apps
		sumUsed := aiTotal + wired + mem.ActiveAppsBytes + compressed
		if sumUsed > mem.TotalBytes {
			// Cap active apps first so bar segments never overflow total RAM.
			overflow := sumUsed - mem.TotalBytes
			if mem.ActiveAppsBytes >= overflow {
				mem.ActiveAppsBytes -= overflow
			} else {
				overflow -= mem.ActiveAppsBytes
				mem.ActiveAppsBytes = 0
				if wired >= overflow {
					wired -= overflow
				} else {
					overflow -= wired
					wired = 0
					if compressed >= overflow {
						compressed -= overflow
					} else {
						compressed = 0
					}
				}
			}
			sumUsed = min(aiTotal+wired+mem.ActiveAppsBytes+compressed, mem.TotalBytes)
		}
		if raw.Architecture == "uma" || raw.Platform != "windows" {
			mem.OsWiredBytes = &wired
			mem.CompressedBytes = &compressed
		}
		mem.UsedBytes = sumUsed
		if mem.TotalBytes > mem.UsedBytes {
			mem.FreeHeadroomBytes = mem.TotalBytes - mem.UsedBytes
		}
	}

	bw := wire.SystemTelemetryBandwidth{Source: "unavailable"}
	if peak, ok := TheoreticalBandwidthGBs(raw.ChipName, raw.GPUName); ok {
		bw.TheoreticalGbS = &peak
		if loadedWeightsBytes > 0 && liveDecodeTokS > 0 {
			bw.Source = "estimated"
			activeWeightsGB := float64(loadedWeightsBytes) / 1e9
			eff := round1(activeWeightsGB * liveDecodeTokS)
			bw.EffectiveDecodeGbS = &eff
			if peak > 0 {
				util := round1(clampFloat((eff/peak)*100, 0, 100))
				bw.UtilizationPct = &util
			}
		} else {
			bw.Source = "spec"
		}
	}

	clusters := raw.CPUClusters
	if clusters == nil {
		clusters = []wire.SystemTelemetryCpuCluster{}
	}

	return wire.SystemTelemetryHardware{
		Architecture: raw.Architecture,
		Platform:     raw.Platform,
		Arch:         raw.Arch,
		Hostname:     raw.Hostname,
		ChipName:     raw.ChipName,
		OsLabel:      raw.OSLabel,
		GpuName:      raw.GPUName,
		GpuCoreCount: raw.GPUCoreCount,
		AneCores:     raw.ANECores,
		Memory:       mem,
		Bandwidth:    bw,
		Disk: wire.SystemTelemetryDisk{
			TotalBytes:      raw.DiskTotalBytes,
			FreeBytes:       raw.DiskFreeBytes,
			ModelCacheBytes: modelCacheBytes,
		},
		Cpu: wire.SystemTelemetryCpu{
			TotalCores:     raw.CPUTotalCores,
			LogicalThreads: raw.CPULogicalThreads,
			LoadPct:        raw.CPULoadPct,
			LoadAvg:        raw.LoadAvg,
			Clusters:       clusters,
		},
		Gpu:     raw.GPU,
		Power:   raw.Power,
		Thermal: raw.Thermal,
	}
}

func (c *Collector) sampleInference(
	ctx context.Context,
	library *wire.LocalModelsSnapshot,
	tracker TrackerSummary,
	now time.Time,
) (inf wire.SystemTelemetryInference, weightsBytes, kvBytes, computeBytes uint64) {
	inf, weightsBytes, kvBytes, computeBytes, _ = c.sampleInferenceWithRetrieval(ctx, library, tracker, false, false, now)
	return inf, weightsBytes, kvBytes, computeBytes
}

func (c *Collector) sampleInferenceWithRetrieval(
	ctx context.Context,
	library *wire.LocalModelsSnapshot,
	tracker TrackerSummary,
	omlxRunning bool,
	omlxConfigured bool,
	now time.Time,
) (inf wire.SystemTelemetryInference, weightsBytes, kvBytes, computeBytes uint64, omlxObs mm.OMLXRetrievalObservation) {
	inf = wire.SystemTelemetryInference{
		TtftLiveMs:          tracker.TTFTLiveMs,
		TtftP50Ms:           tracker.TTFTP50Ms,
		TtftP95Ms:           tracker.TTFTP95Ms,
		TotalTokensSession:  tracker.TotalTokensSession,
		ActiveRequestsCount: tracker.ActiveCount,
		LoadedModels:        []wire.SystemTelemetryLoadedModel{},
		Slots:               []wire.SystemTelemetrySlot{},
		Requests:            tracker.Requests,
	}
	if inf.Requests == nil {
		inf.Requests = []wire.SystemTelemetryRequest{}
	}
	var engineSnap *engineTelemetrySnapshot
	var scrapeFailed bool
	hasLoadedOMLX := false
	if library != nil && library.Available {
		for _, model := range library.Models {
			if model.State == "loaded" && normalizeModelEngine(model.Engine) == "omlx" {
				hasLoadedOMLX = true
				break
			}
		}
	}
	probeOMLX := hasLoadedOMLX || omlxRunning || omlxConfigured
	if probeOMLX && c.scrapeEngineTelemetry != nil {
		scrapeCtx, cancel := context.WithTimeout(ctx, omlxScrapeTimeout)
		if snap, err := c.scrapeEngineTelemetry(scrapeCtx); err == nil {
			engineSnap = &snap
		} else {
			scrapeFailed = true
		}
		cancel()
	}
	switch {
	case scrapeFailed:
		omlxObs = mm.OMLXRetrievalObservation{Known: false}
	case engineSnap != nil && engineSnap.OMLX != nil:
		omlxObs = mm.ObserveOMLXRetrievalFromStatus(engineSnap.OMLX)
	case omlxRunning:
		omlxObs = mm.OMLXRetrievalObservation{Known: false}
	default:
		omlxObs = mm.OMLXRetrievalObservation{Known: true, Bytes: 0, Measured: true}
	}
	if library == nil || !library.Available {
		return inf, 0, 0, 0, omlxObs
	}

	var aggPrefillTokS, aggDecodeTokS float64
	var externalTokensDelta uint64
	var totalPromptTokens, totalCachedTokens uint64
	var kvUsedTokens, kvCapTokens uint64
	var serverProcessing uint64
	var totalRequestsDeferred uint64
	var hasRequestsDeferred bool
	var maxKVCacheRatio float64
	var hasKVCacheRatio bool
	var bestOMLXCacheEfficiency float64
	var hasOMLXCacheEfficiency bool

	loadedIndices := make([]int, 0, len(library.Models))
	for i := range library.Models {
		if library.Models[i].State == "loaded" {
			loadedIndices = append(loadedIndices, i)
		}
	}

	type loadedModelScrape struct {
		headerGeom       modelHeaderGeometry
		hasHeaderGeom    bool
		omlxDeep         *omlxModelSample
		llamaCounters    LlamaCounters
		hasLlamaCounters bool
		polledSlots      []wire.SystemTelemetrySlot
		hasPolledSlots   bool
	}
	scrapes := make([]loadedModelScrape, len(loadedIndices))
	scrapeOne := func(slot int, model wire.LocalModel) {
		var out loadedModelScrape
		if model.Storage != nil {
			for _, candidate := range []string{model.Storage.PrimaryPath, model.Storage.Dir} {
				if candidate != "" {
					if g, ok := inspectModelHeader(candidate); ok {
						out.headerGeom = g
						out.hasHeaderGeom = true
						break
					}
				}
			}
		}
		engine := normalizeModelEngine(model.Engine)
		if engine == "omlx" {
			out.omlxDeep = c.sampleOMLXModelTelemetry(ctx, model, engineSnap)
		} else if model.Endpoint != nil && strings.TrimSpace(model.Endpoint.BaseURL) != "" {
			if baseURL, ok := loopbackRootURL(model.Endpoint.BaseURL); ok {
				sources := c.loopbackAuthSources(model)
				apiKey, activeSource, activePath, backedOff := c.prepareLlamaAuth(model.ID, baseURL, sources, now)
				if !backedOff {
					var (
						metricsStatus int
						slotsStatus   int
						llamaWG       sync.WaitGroup
					)
					llamaWG.Add(2)
					go func() {
						defer llamaWG.Done()
						out.llamaCounters, metricsStatus, out.hasLlamaCounters = c.fetchLlamaMetricsWithStatus(ctx, baseURL, apiKey)
					}()
					go func() {
						defer llamaWG.Done()
						out.polledSlots, slotsStatus, out.hasPolledSlots = c.fetchLlamaSlotsWithStatus(ctx, baseURL, apiKey, model.ID)
					}()
					llamaWG.Wait()
					attempt := llamaAuthAttemptResult{
						winningSource: activeSource,
						winningPath:   activePath,
					}
					if metricsStatus == http.StatusUnauthorized || slotsStatus == http.StatusUnauthorized {
						if activeSource != "" {
							recordLlamaAttemptFailure(&attempt, activeSource, apiKey)
						} else {
							if sources.indexKeyPath != "" {
								recordLlamaAttemptFailure(&attempt, loopbackAuthSourceIndex, sources.indexKey)
							}
							if sources.deployKeyPath != "" {
								recordLlamaAttemptFailure(&attempt, loopbackAuthSourceDeploy, sources.deployKey)
							}
						}
						if activeSource == loopbackAuthSourceIndex && sources.deployKey != "" && sources.deployKey == apiKey {
							recordLlamaAttemptFailure(&attempt, loopbackAuthSourceDeploy, sources.deployKey)
						} else if activeSource == loopbackAuthSourceDeploy && sources.indexKey != "" && sources.indexKey == apiKey {
							recordLlamaAttemptFailure(&attempt, loopbackAuthSourceIndex, sources.indexKey)
						}
						// Invalidate cached keys and re-read strictly bound sources;
						// abort retry immediately if any bound key file path drifted!
						if c.apiKeys != nil {
							c.apiKeys.invalidate()
						}
						latestSources := c.loopbackAuthSources(model)
						refreshedKey, refreshedSource, refreshedPath := selectLlamaRetryAuth(sources, latestSources, activeSource, apiKey)
						if refreshedKey != "" && refreshedKey != apiKey {
							var retryWG sync.WaitGroup
							if metricsStatus == http.StatusUnauthorized {
								retryWG.Add(1)
								go func() {
									defer retryWG.Done()
									out.llamaCounters, metricsStatus, out.hasLlamaCounters = c.fetchLlamaMetricsWithStatus(ctx, baseURL, refreshedKey)
								}()
							}
							if slotsStatus == http.StatusUnauthorized {
								retryWG.Add(1)
								go func() {
									defer retryWG.Done()
									out.polledSlots, slotsStatus, out.hasPolledSlots = c.fetchLlamaSlotsWithStatus(ctx, baseURL, refreshedKey, model.ID)
								}()
							}
							retryWG.Wait()
							if metricsStatus == http.StatusUnauthorized || slotsStatus == http.StatusUnauthorized {
								recordLlamaAttemptFailure(&attempt, refreshedSource, refreshedKey)
								c.recordLlamaAuthBackoff(model.ID, baseURL, attempt, now)
							} else if out.hasLlamaCounters || out.hasPolledSlots {
								c.recordLlamaAuthSuccess(model.ID, baseURL, refreshedSource, refreshedPath)
							}
						} else {
							c.recordLlamaAuthBackoff(model.ID, baseURL, attempt, now)
						}
					} else if out.hasLlamaCounters || out.hasPolledSlots {
						c.recordLlamaAuthSuccess(model.ID, baseURL, attempt.winningSource, attempt.winningPath)
					}
				}
			}
		}
		scrapes[slot] = out
	}

	if len(loadedIndices) == 1 {
		scrapeOne(0, library.Models[loadedIndices[0]])
	} else if len(loadedIndices) > 1 {
		sem := make(chan struct{}, min(len(loadedIndices), 4))
		var wg sync.WaitGroup
		for slot, idx := range loadedIndices {
			wg.Add(1)
			go func(slot int, model wire.LocalModel) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				scrapeOne(slot, model)
			}(slot, library.Models[idx])
		}
		wg.Wait()
	}

	trackerAfter := c.tracker.Summary()
	inf.TtftLiveMs = trackerAfter.TTFTLiveMs
	inf.TtftP50Ms = trackerAfter.TTFTP50Ms
	inf.TtftP95Ms = trackerAfter.TTFTP95Ms
	inf.TotalTokensSession = trackerAfter.TotalTokensSession
	inf.ActiveRequestsCount = trackerAfter.ActiveCount
	inf.Requests = trackerAfter.Requests
	if inf.Requests == nil {
		inf.Requests = []wire.SystemTelemetryRequest{}
	}

	for slot, idx := range loadedIndices {
		model := library.Models[idx]
		scraped := scrapes[slot]
		engine := normalizeModelEngine(model.Engine)
		configuredSlots := uint64(1)
		if model.Concurrency != nil && *model.Concurrency > 0 {
			configuredSlots = *model.Concurrency
		}
		var modelSlots []wire.SystemTelemetrySlot
		var modelActiveSlots uint64
		var modelPrefill, modelDecode float64
		var modelProcessing uint64
		headerGeom, hasHeaderGeom := scraped.headerGeom, scraped.hasHeaderGeom
		llamaCounters, hasLlamaCounters := scraped.llamaCounters, scraped.hasLlamaCounters
		omlxDeep := scraped.omlxDeep

		if engine == "omlx" {
			if omlxDeep != nil {
				if omlxDeep.ActiveSlots > 0 {
					modelActiveSlots = min(omlxDeep.ActiveSlots, configuredSlots)
				}
				if omlxDeep.ActiveRequests > 0 {
					modelProcessing = omlxDeep.ActiveRequests
				}
				if omlxDeep.AvgPrefillTPS > 0 && (omlxDeep.PrefillingRequests > 0 || omlxDeep.ActiveRequests > 0) {
					modelPrefill = omlxDeep.AvgPrefillTPS
				}
				if omlxDeep.AvgGenerationTPS > 0 && (omlxDeep.GeneratingRequests > 0 || omlxDeep.ActiveRequests > 0) {
					modelDecode = omlxDeep.AvgGenerationTPS
				}
				if omlxDeep.WaitingRequests > 0 {
					totalRequestsDeferred += omlxDeep.WaitingRequests
					hasRequestsDeferred = true
				}
				if omlxDeep.HasCacheEfficiency {
					if !hasOMLXCacheEfficiency || omlxDeep.CacheEfficiency > bestOMLXCacheEfficiency {
						bestOMLXCacheEfficiency = omlxDeep.CacheEfficiency
						hasOMLXCacheEfficiency = true
					}
				}
			}
		} else if model.Endpoint != nil && strings.TrimSpace(model.Endpoint.BaseURL) != "" {
			if hasLlamaCounters {
				aliases := localModelTelemetryAliases(model)
				trackedForModel := sumTrackedModelTokens(trackerAfter.TrackedModelTokens, aliases)
				modelActive := trackerHasActiveForLocalModel(tracker, aliases) ||
					trackerHasActiveForLocalModel(trackerAfter, aliases)
				preRate, decRate, deltaTokens := c.diffMetrics(model.ID, llamaCounters, trackedForModel, modelActive, now)
				modelPrefill, modelDecode = preRate, decRate
				externalTokensDelta += deltaTokens
				if llamaCounters.Processing > 0 {
					modelProcessing = uint64(llamaCounters.Processing)
				}
				if llamaCounters.HasRequestsDeferred {
					deferred := uint64(math.Round(llamaCounters.RequestsDeferred))
					totalRequestsDeferred += deferred
					hasRequestsDeferred = true
				}
				if llamaCounters.HasKVCacheRatio {
					if !hasKVCacheRatio || llamaCounters.KVCacheUsageRatio > maxKVCacheRatio {
						maxKVCacheRatio = llamaCounters.KVCacheUsageRatio
						hasKVCacheRatio = true
					}
				}
			}
			if scraped.hasPolledSlots && len(scraped.polledSlots) > 0 {
				modelSlots = scraped.polledSlots
				configuredSlots = uint64(len(modelSlots))
				for i := range modelSlots {
					if modelSlots[i].Busy {
						modelActiveSlots++
					}
					if modelSlots[i].NCtx != nil {
						kvCapTokens += *modelSlots[i].NCtx
					}
					var used uint64
					if modelSlots[i].PromptProcessed != nil {
						used += *modelSlots[i].PromptProcessed
					} else if modelSlots[i].PromptTokens != nil {
						used += *modelSlots[i].PromptTokens
					}
					if modelSlots[i].DecodedTokens != nil {
						used += *modelSlots[i].DecodedTokens
					}
					kvUsedTokens += used
					if modelSlots[i].PromptTokens != nil && *modelSlots[i].PromptTokens > 0 {
						totalPromptTokens += *modelSlots[i].PromptTokens
						if modelSlots[i].CachedPromptTokens != nil {
							totalCachedTokens += min(*modelSlots[i].CachedPromptTokens, *modelSlots[i].PromptTokens)
						}
					}
				}
			}
		}

		if len(modelSlots) == 0 && configuredSlots > 0 {
			kvCapTokens += configuredSlots * model.ContextTokens
		}

		aggPrefillTokS += modelPrefill
		aggDecodeTokS += modelDecode
		serverProcessing += modelProcessing
		inf.TotalSlots += configuredSlots
		inf.ActiveSlots += modelActiveSlots
		for _, s := range modelSlots {
			if len(inf.Slots) < 64 {
				inf.Slots = append(inf.Slots, s)
			}
		}

		// Compute model weights, KV cache, and compute buffers from live metrics & geometry.
		kvQuant := ""
		if model.EffectivePosture != nil && model.EffectivePosture.KvCacheQuant != "" {
			kvQuant = model.EffectivePosture.KvCacheQuant
		}
		modelWeights, modelKV, modelCompute := estimateLoadedModelMemorySplit(
			model.MemoryBytes,
			model.ContextTokens,
			configuredSlots,
			kvQuant,
			headerGeom,
			hasHeaderGeom,
			llamaCounters,
			hasLlamaCounters,
			omlxDeep,
		)
		weightsBytes += modelWeights
		kvBytes += modelKV
		computeBytes += modelCompute

		status := "idle"
		switch {
		case modelDecode > 0.1 || (omlxDeep != nil && omlxDeep.GeneratingRequests > 0):
			status = "decoding"
		case modelPrefill > 0.1 || (omlxDeep != nil && omlxDeep.PrefillingRequests > 0):
			status = "prefilling"
		case modelActiveSlots > 0 || modelProcessing > 0:
			status = "serving"
		}

		var keepAlive *uint64
		if lastAct, ok := trackerAfter.LastModelActivity[model.ID]; ok {
			keepAlive = computeKeepAliveRemaining(now, lastAct, c.effectiveKeepAliveSeconds())
		}

		kvCopy := modelKV
		loadedModel := wire.SystemTelemetryLoadedModel{
			ID:                    model.ID,
			Name:                  model.Name,
			Engine:                engine,
			Quant:                 model.Quant,
			VramBytes:             model.MemoryBytes,
			KvBytes:               &kvCopy,
			RamBytes:              model.HostRamBytes,
			ContextWindow:         model.ContextTokens,
			Slots:                 configuredSlots,
			ActiveSlots:           modelActiveSlots,
			KeepAliveRemainingSec: keepAlive,
			Status:                status,
			WarmDecodeTokS:        cloneFloatPtr(model.TokensPerSecond),
			WarmPrefillTokS:       cloneFloatPtr(model.PromptTokensPerSecond),
		}
		if hasHeaderGeom && headerGeom.ContextLength > 0 {
			trained := headerGeom.ContextLength
			loadedModel.TrainedContextTokens = &trained
		}
		if hasLlamaCounters {
			if llamaCounters.HasKVCacheRatio {
				r := round3(llamaCounters.KVCacheUsageRatio)
				loadedModel.KvCacheUsageRatio = &r
			}
			if llamaCounters.HasRequestsDeferred {
				d := uint64(math.Round(llamaCounters.RequestsDeferred))
				loadedModel.RequestsDeferred = &d
			}
		}
		if omlxDeep != nil {
			applyOMLXSampleToLoadedModel(&loadedModel, omlxDeep)
		}
		inf.LoadedModels = append(inf.LoadedModels, loadedModel)
		if len(inf.LoadedModels) >= 32 {
			break
		}
	}

	if externalTokensDelta > 0 {
		// Record tokens from loopback callers that bypassed Daemon hooks,
		// already deduplicated per-model and per-interval against Tracker.
		c.tracker.AddSessionTokens(externalTokensDelta)
		inf.TotalTokensSession += externalTokensDelta
	}

	inf.PrefillTokS = round1(aggPrefillTokS)
	inf.DecodeTokS = round1(aggDecodeTokS)
	if serverProcessing > inf.ActiveRequestsCount {
		inf.ActiveRequestsCount = serverProcessing
	}
	if inf.ActiveRequestsCount > inf.TotalSlots && inf.TotalSlots > 0 {
		inf.QueuedRequestsCount = inf.ActiveRequestsCount - inf.TotalSlots
	}
	if hasRequestsDeferred {
		d := totalRequestsDeferred
		inf.RequestsDeferred = &d
		if d > inf.QueuedRequestsCount {
			inf.QueuedRequestsCount = d
		}
	}
	if hasKVCacheRatio {
		r := round3(maxKVCacheRatio)
		inf.KvCacheUsageRatio = &r
	}
	inf.KvCacheTokensUsed = kvUsedTokens
	inf.KvCacheTokensCapacity = kvCapTokens
	if kvCapTokens > 0 && kvUsedTokens > 0 {
		pct := round1(clampFloat((float64(kvUsedTokens)/float64(kvCapTokens))*100, 0, 100))
		inf.KvCacheUsedPct = &pct
	} else if hasKVCacheRatio {
		pct := round1(clampFloat(maxKVCacheRatio*100, 0, 100))
		inf.KvCacheUsedPct = &pct
	} else if kvCapTokens > 0 {
		pct := round1(clampFloat((float64(kvUsedTokens)/float64(kvCapTokens))*100, 0, 100))
		inf.KvCacheUsedPct = &pct
	}
	if totalPromptTokens > 0 {
		hit := round1(clampFloat((float64(totalCachedTokens)/float64(totalPromptTokens))*100, 0, 100))
		inf.PrefixCacheHitRatePct = &hit
	} else if hasOMLXCacheEfficiency {
		hit := round1(clampFloat(bestOMLXCacheEfficiency*100, 0, 100))
		inf.PrefixCacheHitRatePct = &hit
	} else {
		// Fall back to recent tracked requests if slots have no active prompt counters.
		var reqIn, reqCache uint64
		for _, r := range inf.Requests {
			reqIn += r.PromptTokens
			reqCache += r.CachedPromptTokens
		}
		if reqIn > 0 {
			hit := round1(clampFloat((float64(reqCache)/float64(reqIn))*100, 0, 100))
			inf.PrefixCacheHitRatePct = &hit
		}
	}
	return inf, weightsBytes, kvBytes, computeBytes, omlxObs
}

func llamaAuthTargetKey(modelID, baseURL string) string {
	return strings.TrimSpace(modelID) + "\x00" + normalizeLoopbackKeyURL(baseURL)
}

func recordLlamaAttemptFailure(attempt *llamaAuthAttemptResult, source loopbackAuthSourceKind, key string) {
	switch source {
	case loopbackAuthSourceDeploy:
		attempt.failedDeploy = key
		attempt.hasDeployFail = true
	default:
		attempt.failedIndex = key
		attempt.hasIndexFail = true
	}
}

func cleanOptionalPath(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(trimmed)
}

func selectLlamaRetryAuth(
	initial, latest loopbackAuthSources,
	activeSource loopbackAuthSourceKind,
	failedKey string,
) (key string, source loopbackAuthSourceKind, keyPath string) {
	// Abort retry immediately when any bound key file path drifted on disk
	// (including when the initial key file existed in config but was temporarily
	// empty, or when a newly configured path appeared mid-401). Only in-place
	// rotation within the originally bound path(s) may retry this round; path
	// changes wait for the next poll to re-bind cleanly.
	initIndexPath := cleanOptionalPath(initial.indexKeyPath)
	latestIndexPath := cleanOptionalPath(latest.indexKeyPath)
	initDeployPath := cleanOptionalPath(initial.deployKeyPath)
	latestDeployPath := cleanOptionalPath(latest.deployKeyPath)
	if initIndexPath != latestIndexPath {
		return "", "", ""
	}
	if initDeployPath != latestDeployPath {
		return "", "", ""
	}
	if latest.indexKey == "" && latest.deployKey == "" {
		return "", "", ""
	}
	switch activeSource {
	case loopbackAuthSourceIndex:
		if initIndexPath != "" && latest.indexKey != "" && latest.indexKey != failedKey {
			return latest.indexKey, loopbackAuthSourceIndex, latestIndexPath
		}
		if initDeployPath != "" && latest.deployKey != "" && latest.deployKey != failedKey {
			return latest.deployKey, loopbackAuthSourceDeploy, latestDeployPath
		}
	case loopbackAuthSourceDeploy:
		if initDeployPath != "" && latest.deployKey != "" && latest.deployKey != failedKey {
			return latest.deployKey, loopbackAuthSourceDeploy, latestDeployPath
		}
		if initIndexPath != "" && latest.indexKey != "" && latest.indexKey != failedKey {
			return latest.indexKey, loopbackAuthSourceIndex, latestIndexPath
		}
	default:
		if initIndexPath != "" && latest.indexKey != "" && latest.indexKey != failedKey {
			return latest.indexKey, loopbackAuthSourceIndex, latestIndexPath
		}
		if initDeployPath != "" && latest.deployKey != "" && latest.deployKey != failedKey {
			return latest.deployKey, loopbackAuthSourceDeploy, latestDeployPath
		}
	}
	return "", "", ""
}

func (c *Collector) prepareLlamaAuth(
	modelID, baseURL string,
	sources loopbackAuthSources,
	now time.Time,
) (apiKey string, source loopbackAuthSourceKind, keyPath string, backedOff bool) {
	if sources.indexKey != "" {
		apiKey = sources.indexKey
		source = loopbackAuthSourceIndex
		keyPath = sources.indexKeyPath
	} else if sources.deployKey != "" {
		apiKey = sources.deployKey
		source = loopbackAuthSourceDeploy
		keyPath = sources.deployKeyPath
	}

	authKey := llamaAuthTargetKey(modelID, baseURL)
	c.mu.Lock()
	defer c.mu.Unlock()

	if pref, ok := c.llamaPreferredAuth[authKey]; ok {
		switch pref.source {
		case loopbackAuthSourceDeploy:
			if sources.deployKey != "" && (pref.keyPath == "" || filepath.Clean(sources.deployKeyPath) == filepath.Clean(pref.keyPath)) {
				apiKey = sources.deployKey
				source = loopbackAuthSourceDeploy
				keyPath = sources.deployKeyPath
			}
		case loopbackAuthSourceIndex:
			if sources.indexKey != "" && (pref.keyPath == "" || filepath.Clean(sources.indexKeyPath) == filepath.Clean(pref.keyPath)) {
				apiKey = sources.indexKey
				source = loopbackAuthSourceIndex
				keyPath = sources.indexKeyPath
			}
		}
	}

	entry, ok := c.llamaAuthBackoff[authKey]
	if !ok {
		return apiKey, source, keyPath, false
	}
	if !now.Before(entry.until) {
		delete(c.llamaAuthBackoff, authKey)
		return apiKey, source, keyPath, false
	}
	indexFresh := sources.indexKey != "" && (!entry.hasIndexFail || entry.failedIndex != sources.indexKey)
	deployFresh := sources.deployKey != "" && (!entry.hasDeployFail || entry.failedDeploy != sources.deployKey)
	if !indexFresh && !deployFresh {
		return apiKey, source, keyPath, true
	}
	delete(c.llamaAuthBackoff, authKey)
	switch {
	case deployFresh && !indexFresh:
		return sources.deployKey, loopbackAuthSourceDeploy, sources.deployKeyPath, false
	case indexFresh && !deployFresh:
		return sources.indexKey, loopbackAuthSourceIndex, sources.indexKeyPath, false
	}
	return apiKey, source, keyPath, false
}

func (c *Collector) recordLlamaAuthBackoff(modelID, baseURL string, attempt llamaAuthAttemptResult, now time.Time) {
	authKey := llamaAuthTargetKey(modelID, baseURL)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.llamaAuthBackoff == nil {
		c.llamaAuthBackoff = make(map[string]llamaAuthBackoffEntry)
	}
	entry, ok := c.llamaAuthBackoff[authKey]
	if !ok || !now.Before(entry.until) {
		entry = llamaAuthBackoffEntry{}
	}
	if attempt.hasIndexFail {
		entry.failedIndex = attempt.failedIndex
		entry.hasIndexFail = true
	}
	if attempt.hasDeployFail {
		entry.failedDeploy = attempt.failedDeploy
		entry.hasDeployFail = true
	}
	entry.until = now.Add(llamaAuthBackoffTTL)
	c.llamaAuthBackoff[authKey] = entry
}

func (c *Collector) recordLlamaAuthSuccess(modelID, baseURL string, source loopbackAuthSourceKind, keyPath string) {
	authKey := llamaAuthTargetKey(modelID, baseURL)
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.llamaAuthBackoff, authKey)
	if source != "" {
		if c.llamaPreferredAuth == nil {
			c.llamaPreferredAuth = make(map[string]llamaPreferredAuthEntry)
		}
		c.llamaPreferredAuth[authKey] = llamaPreferredAuthEntry{
			source:  source,
			keyPath: keyPath,
		}
	}
}

func (c *Collector) fetchLlamaMetricsWithStatus(ctx context.Context, baseURL, apiKey string) (LlamaCounters, int, bool) {
	body, status, ok := c.loopbackGetWithStatus(ctx, baseURL+"/metrics", apiKey, maxMetricsResponseSize)
	if !ok {
		return LlamaCounters{}, status, false
	}
	counters, parsed := ParseLlamaMetrics(string(body))
	return counters, status, parsed
}

func (c *Collector) fetchLlamaSlotsWithStatus(ctx context.Context, baseURL, apiKey, modelID string) ([]wire.SystemTelemetrySlot, int, bool) {
	body, status, ok := c.loopbackGetWithStatus(ctx, baseURL+"/slots", apiKey, maxSlotsResponseSize)
	if !ok {
		return nil, status, false
	}
	slots, parsed := ParseLlamaSlots(body, modelID)
	return slots, status, parsed
}

func (c *Collector) loopbackGetWithStatus(ctx context.Context, rawURL, apiKey string, limit int64) ([]byte, int, bool) {
	reqCtx, cancel := context.WithTimeout(ctx, loopbackHTTPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, 0, false
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, 0, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, resp.StatusCode, false
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(body)) > limit {
		return nil, resp.StatusCode, false
	}
	return body, resp.StatusCode, true
}

func (c *Collector) modelCacheBytes(now time.Time) *uint64 {
	modelsDir := c.resolveModelCacheDir()
	if modelsDir == "" {
		return nil
	}
	c.mu.Lock()
	if c.cachedModelBytes != nil && now.Sub(c.cachedModelAt) < defaultCacheWalkTTL {
		v := *c.cachedModelBytes
		c.mu.Unlock()
		return &v
	}
	c.mu.Unlock()

	total := sumRegularFileBytes(modelsDir)
	c.mu.Lock()
	c.cachedModelBytes = &total
	c.cachedModelAt = now
	c.mu.Unlock()
	return &total
}

func (c *Collector) effectiveDiskPath() string {
	if c.diskPath != "" {
		return c.diskPath
	}
	if c.localModelsBaseDir != "" {
		return c.localModelsBaseDir
	}
	return ""
}

func (c *Collector) resolveModelCacheDir() string {
	candidates := make([]string, 0, 3)
	if c.localModelsBaseDir != "" {
		candidates = append(candidates, c.localModelsBaseDir)
	}
	if c.localModelsStateDir != "" {
		candidates = append(
			candidates,
			filepath.Clean(filepath.Join(c.localModelsStateDir, "..", "models")),
			filepath.Join(c.localModelsStateDir, "models"),
		)
	}
	for _, dir := range candidates {
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return dir
		}
	}
	return ""
}

func sumRegularFileBytes(dir string) uint64 {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	var total uint64
	for _, entry := range entries {
		if entry.IsDir() {
			total += sumRegularFileBytes(filepath.Join(dir, entry.Name()))
			continue
		}
		if info, infoErr := entry.Info(); infoErr == nil && info.Mode().IsRegular() && info.Size() > 0 {
			total += uint64(info.Size())
		}
	}
	return total
}

// loopbackRootURL validates that raw points at an HTTP loopback endpoint and
// returns scheme://host (stripping /v1 or any path) so /metrics and /slots work.
func loopbackRootURL(raw string) (string, bool) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	host := parsed.Hostname()
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return "", false
		}
	}
	return parsed.Scheme + "://" + parsed.Host, true
}

func normalizeModelEngine(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "llama.cpp":
		return "llama.cpp"
	case "polystrata":
		return "polystrata"
	case "strata":
		return "strata"
	case "omlx":
		return "omlx"
	case "mlx":
		return "mlx"
	default:
		return "other"
	}
}

func (c *Collector) loopbackAPIKey(model wire.LocalModel) string {
	if model.Endpoint == nil {
		return ""
	}
	if c.apiKeys == nil {
		return lookupLoopbackAPIKey(c.localModelsStateDir, model.ID, model.Endpoint.BaseURL)
	}
	return c.apiKeys.lookup(c.localModelsStateDir, model.ID, model.Endpoint.BaseURL)
}

func (c *Collector) loopbackAuthSources(model wire.LocalModel) loopbackAuthSources {
	if model.Endpoint == nil {
		return loopbackAuthSources{}
	}
	cache := c.apiKeys
	if cache == nil {
		cache = newLoopbackAPIKeyCache()
	}
	return cache.lookupSources(c.localModelsStateDir, model.ID, model.PiModel, model.Endpoint.BaseURL)
}
