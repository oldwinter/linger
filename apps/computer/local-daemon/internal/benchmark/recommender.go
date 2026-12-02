package benchmark

import (
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	recommendationCacheSchema     = "linger.local-benchmark-recommendations/v1"
	recommendationCacheFileName   = "benchmark-recommendations.json"
	recommendationCacheTempPrefix = ".benchmark-recommendations-"
)

// PeerSample summarizes one anonymized hardware-peer benchmark entry used to
// compute local "Copy My Config" recommendations.
type PeerSample struct {
	HardwareClass       HardwareClass `json:"hardware_class"`
	GPUModel            string        `json:"gpu_model"`
	MemoryTotalGB       uint64        `json:"memory_total_gb"`
	ModelID             string        `json:"model_id"`
	Quant               string        `json:"quant"`
	Engine              string        `json:"engine"`
	Slots               uint64        `json:"slots"`
	ContextWindow       uint64        `json:"context_window"`
	KVQuant             string        `json:"kv_quant,omitempty"`
	DecodeTokS          float64       `json:"decode_tok_s"`
	PrefillTokS         float64       `json:"prefill_tok_s"`
	AgentCompositeScore float64       `json:"agent_composite_score"`
	ThermalThrottled    bool          `json:"thermal_throttled"`
}

// PeerConfigRecommendation captures the "Copy My Config" recommendation for a
// user's hardware tier.
type PeerConfigRecommendation struct {
	HardwareClass            HardwareClass `json:"hardware_class"`
	GPUModel                 string        `json:"gpu_model"`
	MemoryTierGB             uint64        `json:"memory_tier_gb"`
	MatchScope               string        `json:"match_scope"`
	SampleCount              int           `json:"sample_count"`
	MedianDecodeTokS         float64       `json:"median_decode_tok_s"`
	P90DecodeTokS            float64       `json:"p90_decode_tok_s"`
	BestQuant                string        `json:"best_quant"`
	RecommendedEngine        string        `json:"recommended_engine"`
	RecommendedSlots         uint64        `json:"recommended_slots"`
	RecommendedContextWindow uint64        `json:"recommended_context_window"`
	RecommendedKVQuant       string        `json:"recommended_kv_quant"`
	PercentileRank           *float64      `json:"percentile_rank,omitempty"`
	CachedAt                 string        `json:"cached_at"`
}

type recommendationCacheFile struct {
	Schema    string       `json:"schema"`
	UpdatedAt string       `json:"updated_at"`
	Samples   []PeerSample `json:"samples"`
}

// PeerRecommender caches anonymized hardware-peer benchmark observations on
// disk atomically and computes median tok/s, best quant, recommended slots, and
// context window for any local hardware profile.
type PeerRecommender struct {
	path string
	now  func() time.Time

	mu      sync.Mutex
	loaded  bool
	samples []PeerSample
}

// NewPeerRecommender constructs a disk-cached recommender rooted in cacheDir.
// Passing an empty cacheDir keeps recommendations in memory only.
func NewPeerRecommender(cacheDir string, now func() time.Time) *PeerRecommender {
	if now == nil {
		now = time.Now
	}
	rec := &PeerRecommender{now: now}
	if strings.TrimSpace(cacheDir) != "" {
		if entries, err := os.ReadDir(cacheDir); err == nil {
			for _, entry := range entries {
				if strings.HasPrefix(entry.Name(), recommendationCacheTempPrefix) {
					_ = os.Remove(filepath.Join(cacheDir, entry.Name()))
				}
			}
		}
		rec.path = filepath.Join(cacheDir, recommendationCacheFileName)
	}
	return rec
}

// ReplaceSamples atomically updates the cached peer sample set on disk.
func (p *PeerRecommender) ReplaceSamples(samples []PeerSample) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loaded = true
	copied := make([]PeerSample, len(samples))
	copy(copied, samples)
	p.samples = copied
	if p.path == "" {
		return nil
	}
	return p.writeLocked()
}

// Recommend returns the median peer config recommendation for hw (and optional
// modelID filter). If userDecodeTokS > 0, PercentileRank is computed against
// matched peers. When no cached peers match, it falls back cleanly to a
// bandwidth- and memory-tier heuristic so offline machines still get guidance.
func (p *PeerRecommender) Recommend(hw HardwareProfile, modelID string, userDecodeTokS float64) PeerConfigRecommendation {
	p.mu.Lock()
	p.ensureLoadedLocked()
	allSamples := make([]PeerSample, len(p.samples))
	copy(allSamples, p.samples)
	p.mu.Unlock()

	normTargetGPU := telemetry.NormalizeGPUName(hw.GPUModel)
	wantModel := strings.ToLower(strings.TrimSpace(modelID))

	matched, scope := filterPeerSamples(allSamples, hw.HardwareClass, normTargetGPU, hw.MemoryTotalGB, wantModel)
	nowStr := p.now().UTC().Format(time.RFC3339Nano)
	if len(matched) == 0 {
		return heuristicRecommendation(hw, nowStr)
	}

	decodes := make([]float64, 0, len(matched))
	for _, s := range matched {
		if s.DecodeTokS > 0 {
			decodes = append(decodes, s.DecodeTokS)
		}
	}
	sort.Float64s(decodes)

	medianTokS := round1(percentileSorted(decodes, 0.50))
	p90TokS := round1(percentileSorted(decodes, 0.90))

	best := selectBestPeerConfig(matched)

	var pctRank *float64
	if userDecodeTokS > 0 && len(decodes) > 0 {
		belowOrEqual := 0
		for _, v := range decodes {
			if v <= userDecodeTokS {
				belowOrEqual++
			}
		}
		pct := round1((float64(belowOrEqual) / float64(len(decodes))) * 100.0)
		pctRank = &pct
	}

	kvQuant := best.KVQuant
	if kvQuant == "" {
		kvQuant = "q8_0"
	}

	return PeerConfigRecommendation{
		HardwareClass:            hw.HardwareClass,
		GPUModel:                 hw.GPUModel,
		MemoryTierGB:             hw.MemoryTotalGB,
		MatchScope:               scope,
		SampleCount:              len(matched),
		MedianDecodeTokS:         medianTokS,
		P90DecodeTokS:            p90TokS,
		BestQuant:                best.Quant,
		RecommendedEngine:        best.Engine,
		RecommendedSlots:         max(uint64(1), best.Slots),
		RecommendedContextWindow: max(uint64(4096), best.ContextWindow),
		RecommendedKVQuant:       kvQuant,
		PercentileRank:           pctRank,
		CachedAt:                 nowStr,
	}
}

func filterPeerSamples(
	samples []PeerSample,
	hwClass HardwareClass,
	normGPU string,
	memoryGB uint64,
	wantModel string,
) ([]PeerSample, string) {
	modelFilter := func(s PeerSample) bool {
		if wantModel == "" {
			return true
		}
		return strings.EqualFold(strings.TrimSpace(s.ModelID), wantModel)
	}

	var exactGPU []PeerSample
	var tierMatched []PeerSample
	for _, s := range samples {
		if !modelFilter(s) {
			continue
		}
		if normGPU != "" && telemetry.NormalizeGPUName(s.GPUModel) == normGPU {
			exactGPU = append(exactGPU, s)
		}
		if s.HardwareClass == hwClass && withinMemoryTier(s.MemoryTotalGB, memoryGB) {
			tierMatched = append(tierMatched, s)
		}
	}
	if len(exactGPU) > 0 {
		return exactGPU, "exact_gpu"
	}
	if len(tierMatched) > 0 {
		return tierMatched, "hardware_tier"
	}
	return nil, "fallback_heuristic"
}

func withinMemoryTier(sampleGB, targetGB uint64) bool {
	if targetGB == 0 || sampleGB == 0 {
		return true
	}
	diff := float64(sampleGB) - float64(targetGB)
	if diff < 0 {
		diff = -diff
	}
	return diff/float64(targetGB) <= 0.35
}

func selectBestPeerConfig(matched []PeerSample) PeerSample {
	best := matched[0]
	bestScore := -1.0
	for _, s := range matched {
		// Balance raw decode throughput and real Linger agent fidelity while penalizing throttling.
		score := s.DecodeTokS + (s.AgentCompositeScore * 0.6)
		if s.ThermalThrottled {
			score *= 0.75
		}
		if score > bestScore {
			bestScore = score
			best = s
		}
	}
	return best
}

func heuristicRecommendation(hw HardwareProfile, nowStr string) PeerConfigRecommendation {
	memGB := hw.MemoryTotalGB
	if hw.VRAMTotalGB > 0 && hw.HardwareClass != HardwareClassAppleSiliconUMA {
		memGB = hw.VRAMTotalGB
	}

	bestQuant := "Q4_K_M"
	slots := uint64(1)
	ctxWindow := uint64(8192)
	kvQuant := "q8_0"
	engine := "llama.cpp"

	switch {
	case memGB >= 64:
		bestQuant = "Q8_0"
		slots = 4
		ctxWindow = 65536
		kvQuant = "f16"
	case memGB >= 32:
		bestQuant = "Q6_K"
		slots = 2
		ctxWindow = 32768
		kvQuant = "q8_0"
	case memGB >= 16:
		bestQuant = "Q4_K_M"
		slots = 2
		ctxWindow = 16384
		kvQuant = "q8_0"
	default:
		bestQuant = "Q4_K_M"
		slots = 1
		ctxWindow = 8192
		kvQuant = "q4_0"
	}
	if hw.HardwareClass == HardwareClassAppleSiliconUMA {
		engine = "mlx"
	}

	// Estimate realistic median decode tok/s for an ~5 GB active weight budget.
	medianTokS := 24.0
	if hw.TheoreticalBWGbS != nil && *hw.TheoreticalBWGbS > 0 {
		medianTokS = round1((*hw.TheoreticalBWGbS / 5.5) * 0.72)
	}
	return PeerConfigRecommendation{
		HardwareClass:            hw.HardwareClass,
		GPUModel:                 hw.GPUModel,
		MemoryTierGB:             hw.MemoryTotalGB,
		MatchScope:               "fallback_heuristic",
		SampleCount:              0,
		MedianDecodeTokS:         medianTokS,
		P90DecodeTokS:            round1(medianTokS * 1.18),
		BestQuant:                bestQuant,
		RecommendedEngine:        engine,
		RecommendedSlots:         slots,
		RecommendedContextWindow: ctxWindow,
		RecommendedKVQuant:       kvQuant,
		CachedAt:                 nowStr,
	}
}

func percentileSorted(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	if len(sorted) == 1 {
		return sorted[0]
	}
	idx := p * float64(len(sorted)-1)
	lo := int(idx)
	hi := min(lo+1, len(sorted)-1)
	frac := idx - float64(lo)
	return sorted[lo]*(1-frac) + sorted[hi]*frac
}

func (p *PeerRecommender) ensureLoadedLocked() {
	if p.loaded {
		return
	}
	p.loaded = true
	if p.path == "" {
		return
	}
	raw, err := os.ReadFile(p.path)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	var doc recommendationCacheFile
	if err == nil {
		err = json.Unmarshal(raw, &doc)
	}
	if err == nil && doc.Schema != recommendationCacheSchema {
		err = errors.New("unknown recommendation cache schema")
	}
	if err != nil {
		slog.Warn("benchmark.recommendation_cache_invalid", "error", err)
		return
	}
	p.samples = doc.Samples
}

func (p *PeerRecommender) writeLocked() error {
	dir := filepath.Dir(p.path)
	encoded, err := json.Marshal(recommendationCacheFile{
		Schema:    recommendationCacheSchema,
		UpdatedAt: p.now().UTC().Format(time.RFC3339Nano),
		Samples:   p.samples,
	})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	temp, err := os.CreateTemp(dir, recommendationCacheTempPrefix+"*")
	if err != nil {
		return err
	}
	_, err = temp.Write(encoded)
	if err == nil {
		err = temp.Sync()
	}
	if closeErr := temp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Chmod(temp.Name(), 0o600)
	}
	if err == nil {
		err = os.Rename(temp.Name(), p.path)
	}
	if err != nil {
		_ = os.Remove(temp.Name())
		return err
	}
	if handle, openErr := os.Open(dir); openErr == nil {
		_ = handle.Sync()
		_ = handle.Close()
	}
	return nil
}
