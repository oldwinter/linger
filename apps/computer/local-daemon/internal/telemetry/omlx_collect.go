package telemetry

import (
	"context"
	"math"
	"strings"

	lm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// EngineTelemetryScraper scrapes live loopback engine telemetry (e.g. oMLX).
type EngineTelemetryScraper = func(ctx context.Context) (lm.EngineTelemetrySnapshot, error)

type engineTelemetrySnapshot = lm.EngineTelemetrySnapshot
type omlxClient = lm.OMLXTelemetryClient
type modelHeaderGeometry = lm.ModelHeaderGeometry

func inspectModelHeader(path string) (modelHeaderGeometry, bool) {
	return lm.InspectModelHeader(path)
}

type omlxModelSample struct {
	ActualSizeBytes        uint64
	ResidentEstimatedBytes uint64
	DiskSizeBytes          uint64
	HotCacheUsedBytes      uint64
	HotCacheMaxBytes       uint64
	PagedSSDCacheUsedBytes uint64
	PagedSSDCacheMaxBytes  uint64
	CacheEfficiency        float64
	HasCacheEfficiency     bool
	AvgPrefillTPS          float64
	AvgGenerationTPS       float64
	ANEPrefillAvailable    *bool
	NativeKernelActive     *bool
	CustomKernelsAvailable *uint64
	CustomKernelsTotal     *uint64
	WaitingRequests        uint64
	HasWaitingRequests     bool
	PrefillingRequests     uint64
	HasPrefillingRequests  bool
	GeneratingRequests     uint64
	HasGeneratingRequests  bool
	ActiveRequests         uint64
	ActiveSlots            uint64
	PreflightRejections    *uint64
	OldestActiveSeconds    *float64
	Stalled                *bool
	MemoryGuardMode        string
	MemoryGuardGB          *uint64
	MemoryPressureLevel    string
}

func (c *Collector) sampleOMLXModelTelemetry(
	ctx context.Context,
	model wire.LocalModel,
	engineSnap *engineTelemetrySnapshot,
) *omlxModelSample {
	if engineSnap != nil {
		if sample := extractOMLXSampleFromEngineSnapshot(model, engineSnap); sample != nil {
			return sample
		}
	}
	if model.Endpoint == nil || strings.TrimSpace(model.Endpoint.BaseURL) == "" {
		return nil
	}
	baseURL, ok := loopbackRootURL(model.Endpoint.BaseURL)
	if !ok {
		return nil
	}
	apiKey := c.loopbackAPIKey(model)
	key := baseURL + "|" + apiKey
	client := c.getOrCreateOMLXClient(baseURL, apiKey)
	if client == nil {
		return nil
	}
	defer c.closeOMLXClientIfEvicted(key, client)

	scrapeCtx, cancel := context.WithTimeout(ctx, omlxScrapeTimeout)
	defer cancel()

	assessment := client.AssessHealth(scrapeCtx)
	if !assessment.HealthEndpointOK {
		return nil
	}
	stats, statsErr := client.FetchStats(scrapeCtx)
	sample := &omlxModelSample{}
	if statsErr == nil {
		populateOMLXSampleFromStats(sample, &stats)
	}
	if assessment.Activity != nil {
		populateOMLXSampleFromActivity(sample, assessment.Activity)
	}
	stalled := assessment.Stalled
	sample.Stalled = &stalled
	return sample
}

func (c *Collector) getOrCreateOMLXClient(baseURL, apiKey string) *omlxClient {
	key := baseURL + "|" + apiKey
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	if existing, ok := c.omlxClients[key]; ok {
		c.mu.Unlock()
		return existing
	}
	c.mu.Unlock()

	client, err := lm.NewOMLXTelemetryClient(lm.OMLXTelemetryOptions{
		BaseURL:    baseURL,
		APIKey:     apiKey,
		HTTPClient: c.httpClient,
		Timeout:    omlxScrapeTimeout,
		Now:        c.now,
	})
	if err != nil {
		return nil
	}

	var evicted []*omlxClient
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		client.CloseIdleConnections()
		return nil
	}
	if existing, ok := c.omlxClients[key]; ok {
		c.mu.Unlock()
		client.CloseIdleConnections()
		return existing
	}
	if c.omlxClients == nil {
		c.omlxClients = make(map[string]*omlxClient)
	}
	if len(c.omlxClients) >= 16 {
		evicted = make([]*omlxClient, 0, len(c.omlxClients))
		for _, old := range c.omlxClients {
			if old != nil {
				evicted = append(evicted, old)
			}
		}
		clear(c.omlxClients)
	}
	c.omlxClients[key] = client
	c.mu.Unlock()

	for _, old := range evicted {
		old.CloseIdleConnections()
	}
	return client
}

func (c *Collector) closeOMLXClientIfEvicted(key string, client *omlxClient) {
	if c == nil || client == nil {
		return
	}
	c.mu.Lock()
	stillCached := !c.closed && c.omlxClients[key] == client
	c.mu.Unlock()
	if !stillCached {
		client.CloseIdleConnections()
	}
}

func extractOMLXSampleFromEngineSnapshot(
	model wire.LocalModel,
	snap *engineTelemetrySnapshot,
) *omlxModelSample {
	if snap == nil {
		return nil
	}
	var matched *lm.EngineModelTelemetry
	for i := range snap.Models {
		m := &snap.Models[i]
		if m.Engine != lm.EngineOMLX {
			continue
		}
		if m.ID == model.ID || (m.OMLX != nil && strings.EqualFold(m.OMLX.ServedModel, model.ID)) {
			matched = m
			break
		}
	}
	if matched == nil && snap.OMLX == nil {
		return nil
	}
	if matched == nil && snap.OMLX != nil && !snap.OMLX.Running && !snap.OMLX.Healthy {
		return nil
	}

	sample := &omlxModelSample{}
	var stats *lm.OMLXStatsSnapshot
	var activity *lm.OMLXActivitySnapshot

	if matched != nil && matched.OMLX != nil {
		sample.ActualSizeBytes = matched.OMLX.ActualSizeBytes
		sample.ResidentEstimatedBytes = matched.OMLX.ResidentEstimatedBytes
		sample.DiskSizeBytes = matched.OMLX.DiskSizeBytes
		if matched.OMLX.Stats != nil {
			stats = matched.OMLX.Stats
		}
		if matched.OMLX.Activity != nil {
			activity = matched.OMLX.Activity
		}
	}
	if snap.OMLX != nil {
		if stats == nil && snap.OMLX.Stats != nil {
			stats = snap.OMLX.Stats
		}
		if activity == nil && snap.OMLX.Activity != nil {
			activity = snap.OMLX.Activity
		}
		if snap.OMLX.MemoryGuardMode != "" {
			sample.MemoryGuardMode = snap.OMLX.MemoryGuardMode
		}
		if snap.OMLX.MemoryGuardGB > 0 {
			gb := uint64(snap.OMLX.MemoryGuardGB)
			sample.MemoryGuardGB = &gb
		}
		if snap.OMLX.HotCacheMaxSize != "" {
			sample.HotCacheMaxBytes = lm.ParseByteSizeString(snap.OMLX.HotCacheMaxSize)
		}
		if snap.OMLX.PagedSSDCacheSize != "" {
			sample.PagedSSDCacheMaxBytes = lm.ParseByteSizeString(snap.OMLX.PagedSSDCacheSize)
		}
		stalled := snap.OMLX.Stalled
		sample.Stalled = &stalled
	}
	if stats != nil {
		populateOMLXSampleFromStats(sample, stats)
	}
	if activity != nil {
		populateOMLXSampleFromActivity(sample, activity)
	}
	if snap.HostMemory != nil {
		if sample.MemoryGuardMode == "" && snap.HostMemory.OMLXMemoryGuardMode != "" {
			sample.MemoryGuardMode = snap.HostMemory.OMLXMemoryGuardMode
		}
		if sample.MemoryGuardGB == nil && snap.HostMemory.OMLXMemoryGuardGB > 0 {
			gb := uint64(snap.HostMemory.OMLXMemoryGuardGB)
			sample.MemoryGuardGB = &gb
		}
	}
	return sample
}

func populateOMLXSampleFromStats(dst *omlxModelSample, stats *lm.OMLXStatsSnapshot) {
	if dst == nil || stats == nil {
		return
	}
	if stats.HotCacheUsedBytes > 0 {
		dst.HotCacheUsedBytes = stats.HotCacheUsedBytes
	}
	if stats.HotCacheMaxBytes > 0 {
		dst.HotCacheMaxBytes = stats.HotCacheMaxBytes
	}
	if stats.PagedSSDCacheUsedBytes > 0 {
		dst.PagedSSDCacheUsedBytes = stats.PagedSSDCacheUsedBytes
	}
	if stats.PagedSSDCacheMaxBytes > 0 {
		dst.PagedSSDCacheMaxBytes = stats.PagedSSDCacheMaxBytes
	}
	if stats.CacheEfficiency > 0 {
		dst.CacheEfficiency = clampFloat(stats.CacheEfficiency, 0, 1)
		dst.HasCacheEfficiency = true
	}
	if stats.AvgPrefillTPS > 0 {
		dst.AvgPrefillTPS = round1(stats.AvgPrefillTPS)
	}
	if stats.AvgGenerationTPS > 0 {
		dst.AvgGenerationTPS = round1(stats.AvgGenerationTPS)
	}
	if stats.ANEPrefillAvailable != nil {
		v := *stats.ANEPrefillAvailable
		dst.ANEPrefillAvailable = &v
	}
	if stats.NativeKernelActive != nil {
		v := *stats.NativeKernelActive
		dst.NativeKernelActive = &v
	}
	if stats.CustomKernelsTotal > 0 {
		avail := uint64(max(stats.CustomKernelsAvailable, 0))
		total := uint64(stats.CustomKernelsTotal)
		dst.CustomKernelsAvailable = &avail
		dst.CustomKernelsTotal = &total
	}
	if stats.PreflightRejections > 0 {
		rej := stats.PreflightRejections
		dst.PreflightRejections = &rej
	}
	if stats.MemoryGuardMode != "" {
		dst.MemoryGuardMode = stats.MemoryGuardMode
	}
	if stats.MemoryGuardGB > 0 {
		gb := uint64(stats.MemoryGuardGB)
		dst.MemoryGuardGB = &gb
	}
}

func populateOMLXSampleFromActivity(dst *omlxModelSample, act *lm.OMLXActivitySnapshot) {
	if dst == nil || act == nil {
		return
	}
	dst.WaitingRequests = uint64(max(act.WaitingRequests, 0))
	dst.HasWaitingRequests = true
	dst.PrefillingRequests = uint64(max(act.PrefillingRequests, 0))
	dst.HasPrefillingRequests = true
	dst.GeneratingRequests = uint64(max(act.GeneratingRequests, 0))
	dst.HasGeneratingRequests = true
	dst.ActiveRequests = uint64(max(act.ActiveRequests, 0))
	activeSlots := dst.PrefillingRequests + dst.GeneratingRequests
	if activeSlots == 0 && dst.ActiveRequests > dst.WaitingRequests {
		activeSlots = dst.ActiveRequests - dst.WaitingRequests
	}
	dst.ActiveSlots = activeSlots
	if act.OldestActiveSeconds > 0 {
		sec := round1(act.OldestActiveSeconds)
		dst.OldestActiveSeconds = &sec
	}
	if act.MemoryPressureLevel != "" {
		dst.MemoryPressureLevel = act.MemoryPressureLevel
	}
}

func applyOMLXSampleToLoadedModel(dst *wire.SystemTelemetryLoadedModel, src *omlxModelSample) {
	if dst == nil || src == nil {
		return
	}
	if src.HotCacheUsedBytes > 0 {
		v := src.HotCacheUsedBytes
		dst.HotCacheUsedBytes = &v
	}
	if src.HotCacheMaxBytes > 0 {
		v := src.HotCacheMaxBytes
		dst.HotCacheMaxBytes = &v
	}
	if src.PagedSSDCacheUsedBytes > 0 {
		v := src.PagedSSDCacheUsedBytes
		dst.PagedSsdCacheUsedBytes = &v
	}
	if src.PagedSSDCacheMaxBytes > 0 {
		v := src.PagedSSDCacheMaxBytes
		dst.PagedSsdCacheMaxBytes = &v
	}
	if src.HasCacheEfficiency {
		v := round3(src.CacheEfficiency)
		dst.CacheEfficiency = &v
	}
	if src.AvgPrefillTPS > 0 {
		v := src.AvgPrefillTPS
		dst.AvgPrefillTps = &v
	}
	if src.AvgGenerationTPS > 0 {
		v := src.AvgGenerationTPS
		dst.AvgGenerationTps = &v
	}
	dst.AnePrefillAvailable = src.ANEPrefillAvailable
	dst.NativeKernelActive = src.NativeKernelActive
	dst.CustomKernelsAvailable = src.CustomKernelsAvailable
	dst.CustomKernelsTotal = src.CustomKernelsTotal
	if src.HasWaitingRequests {
		v := src.WaitingRequests
		dst.WaitingRequests = &v
	}
	if src.HasPrefillingRequests {
		v := src.PrefillingRequests
		dst.PrefillingRequests = &v
	}
	if src.HasGeneratingRequests {
		v := src.GeneratingRequests
		dst.GeneratingRequests = &v
	}
	dst.PreflightRejections = src.PreflightRejections
	dst.OldestActiveSeconds = src.OldestActiveSeconds
	dst.Stalled = src.Stalled
	dst.MemoryGuardMode = src.MemoryGuardMode
	dst.MemoryGuardGb = src.MemoryGuardGB
	dst.MemoryPressureLevel = src.MemoryPressureLevel
}

// estimateLoadedModelMemorySplit partitions a loaded model's memory footprint
// into (weights, kv, compute) using exact live telemetry and GGUF/MLX header
// geometry when available, falling back to 82%/12%/6% only when neither exists.
func estimateLoadedModelMemorySplit(
	totalMem uint64,
	contextTokens uint64,
	slots uint64,
	kvQuant string,
	geom modelHeaderGeometry,
	hasGeom bool,
	llama LlamaCounters,
	hasLlama bool,
	omlx *omlxModelSample,
) (weights, kv, compute uint64) {
	if totalMem == 0 {
		return 0, 0, 0
	}

	// 1. oMLX exact telemetry: prefer live hot RAM KV cache bytes or the delta
	// between actual resident memory and base model estimate.
	if omlx != nil {
		var exactKV uint64
		var usedExact bool
		if omlx.HotCacheUsedBytes > 0 {
			exactKV = min(omlx.HotCacheUsedBytes, totalMem)
			usedExact = true
		} else if omlx.ActualSizeBytes > 0 && omlx.ResidentEstimatedBytes > 0 && omlx.ActualSizeBytes > omlx.ResidentEstimatedBytes {
			exactKV = min(omlx.ActualSizeBytes-omlx.ResidentEstimatedBytes, totalMem)
			usedExact = true
		} else if omlx.ActualSizeBytes > 0 && omlx.DiskSizeBytes > 0 && omlx.ActualSizeBytes > omlx.DiskSizeBytes {
			// Remainder above on-disk weights holds KV + Metal activation workspace.
			delta := min(omlx.ActualSizeBytes-omlx.DiskSizeBytes, totalMem)
			exactKV = (delta * 70) / 100
			usedExact = true
		}
		if usedExact {
			remaining := totalMem - exactKV
			compute = min(remaining, uint64(math.Round(float64(totalMem)*0.05)))
			weights = totalMem - exactKV - compute
			return weights, exactKV, compute
		}
	}

	// 2. GGUF / MLX header geometry combined with live llama.cpp KV usage ratio.
	var geomKVCap uint64
	if hasGeom {
		geomKVCap = geom.EstimateKVCacheCapacityBytes(contextTokens, slots, kvQuant)
	}
	if geomKVCap > 0 {
		// Cap theoretical KV capacity against total model memory so degenerate headers never overflow.
		maxKVShare := (totalMem * 50) / 100
		if geomKVCap > maxKVShare {
			geomKVCap = maxKVShare
		}
		if hasLlama && llama.HasKVCacheRatio {
			kv = min(totalMem, uint64(math.Round(float64(geomKVCap)*clampFloat(llama.KVCacheUsageRatio, 0, 1))))
		} else {
			kv = geomKVCap
		}
		remaining := totalMem - kv
		compute = min(remaining, uint64(math.Round(float64(totalMem)*0.05)))
		weights = totalMem - kv - compute
		return weights, kv, compute
	}

	// 3. Live llama.cpp KV usage ratio without local file geometry.
	if hasLlama && llama.HasKVCacheRatio {
		ratio := clampFloat(llama.KVCacheUsageRatio, 0, 1)
		kv = min(totalMem, uint64(math.Round(float64(totalMem)*0.25*ratio)))
		remaining := totalMem - kv
		compute = min(remaining, uint64(math.Round(float64(totalMem)*0.05)))
		weights = totalMem - kv - compute
		return weights, kv, compute
	}

	// 4. Legacy fallback when no live metrics or file headers are available.
	kv = uint64(float64(totalMem) * 0.12)
	compute = uint64(float64(totalMem) * 0.06)
	weights = totalMem - kv - compute
	return weights, kv, compute
}

func round3(v float64) float64 {
	return math.Round(v*1000) / 1000
}
