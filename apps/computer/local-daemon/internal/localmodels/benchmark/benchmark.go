// Package benchmark provides deterministic 24 GiB Apple Silicon unified-memory
// arbitration stress tests, oMLX prefix-warmup / two-level stall-detection
// verification, and structured benchmark report types for Phase 3 validation.
package benchmark

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

const (
	// DefaultStressRounds is the Phase 3 continuous multimodal arbitration
	// regression loop count (chat LLM <-> mflux SoftYield <-> idle teardown <->
	// Wan2.1 ExclusiveLease <-> 14B OOM rejection).
	DefaultStressRounds = 10
	// Default24GBHostMemoryBytes represents an Apple Silicon 24 GiB host.
	Default24GBHostMemoryBytes uint64 = 24 << 30
	// Default24GBMetalWorkingSetBytes represents macOS Metal recommended max
	// working set size (~17.76 GiB) on a 24 GiB Apple Silicon Mac.
	Default24GBMetalWorkingSetBytes uint64 = 19069657088
	// DefaultLLMHardCeilingBytes is the Phase 3 active-peak hard redline (16.0 GiB).
	DefaultLLMHardCeilingBytes uint64 = 16 << 30
	// DefaultCacheHitRateTarget is the Phase 3 multi-turn KV prefix cache hit
	// rate target (85%).
	DefaultCacheHitRateTarget = 0.85
)

// LatencySummary summarizes observed latencies in milliseconds.
type LatencySummary struct {
	Count int     `json:"count"`
	MinMs float64 `json:"min_ms"`
	P50Ms float64 `json:"p50_ms"`
	P95Ms float64 `json:"p95_ms"`
	MaxMs float64 `json:"max_ms"`
	AvgMs float64 `json:"avg_ms"`
}

// SummarizeLatencies computes min/p50/p95/max/avg statistics in milliseconds
// from a slice of durations.
func SummarizeLatencies(samples []time.Duration) LatencySummary {
	if len(samples) == 0 {
		return LatencySummary{}
	}
	ms := make([]float64, len(samples))
	sum := 0.0
	for i, d := range samples {
		v := float64(d) / float64(time.Millisecond)
		ms[i] = v
		sum += v
	}
	slices.Sort(ms)
	return LatencySummary{
		Count: len(ms),
		MinMs: roundMillis(ms[0]),
		P50Ms: roundMillis(percentileSorted(ms, 0.50)),
		P95Ms: roundMillis(percentileSorted(ms, 0.95)),
		MaxMs: roundMillis(ms[len(ms)-1]),
		AvgMs: roundMillis(sum / float64(len(ms))),
	}
}

func percentileSorted(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	if len(sorted) == 1 {
		return sorted[0]
	}
	rank := p * float64(len(sorted)-1)
	lo := int(math.Floor(rank))
	hi := int(math.Ceil(rank))
	if lo == hi {
		return sorted[lo]
	}
	weight := rank - float64(lo)
	return sorted[lo]*(1-weight) + sorted[hi]*weight
}

func roundMillis(v float64) float64 {
	return math.Round(v*1000) / 1000
}

// MemorySample records one unified-memory residency observation during a stress round.
type MemorySample struct {
	Round       int    `json:"round"`
	Phase       string `json:"phase"`
	ActiveBytes uint64 `json:"active_bytes"`
	WithinLimit bool   `json:"within_limit"`
}

// ArbitrationRoundResult records outcomes and timings for one multimodal stress round.
type ArbitrationRoundResult struct {
	Round                 int                 `json:"round"`
	ImageModel            string              `json:"image_model"`
	ImageStrategy         multimodal.Strategy `json:"image_strategy"`
	VideoStrategy         multimodal.Strategy `json:"video_strategy"`
	SoftYieldDurationMs   float64             `json:"soft_yield_duration_ms"`
	LLMRecoveryDurationMs float64             `json:"llm_recovery_duration_ms"`
	VideoLeaseDurationMs  float64             `json:"video_lease_duration_ms"`
	RejectedHeavyModel    string              `json:"rejected_heavy_model"`
	PeakBytes             uint64              `json:"peak_bytes"`
	IdleReclaimed         bool                `json:"idle_reclaimed"`
}

// ArbitrationStressHooks provides callbacks used by Run24GBMultimodalStress to
// drive real adapters and observe unified-memory residency at every transition.
type ArbitrationStressHooks struct {
	// EnsureLLMLoaded loads or reloads the target LLM into oMLX and returns the
	// elapsed recovery time (for example SSD KV restore latency).
	EnsureLLMLoaded func(ctx context.Context, modelID string, memoryBytes uint64) error
	// GenerateImage invokes MFluxAdapter.Generate for the given preset ID.
	GenerateImage func(ctx context.Context, presetID string) (multimodal.ImageGenerateResult, error)
	// WaitIdleReclaimed waits until the managed image sidecar tears down after
	// its idle TTL (returning true when Metal RAM was reclaimed cleanly).
	WaitIdleReclaimed func(ctx context.Context) (bool, error)
	// GenerateVideo invokes WanVideoAdapter.Generate for the given model ID.
	GenerateVideo func(ctx context.Context, modelID string) (multimodal.VideoGenerateResult, error)
	// CurrentMemoryBytes returns the current total unified memory footprint
	// (pinned + resident LLM + active multimodal peak).
	CurrentMemoryBytes func() uint64
}

// ArbitrationStressConfig configures Run24GBMultimodalStress.
type ArbitrationStressConfig struct {
	Rounds          int
	SafeBudgetBytes uint64
	HeavyLLMModelID string
	HeavyLLMBytes   uint64
	LightLLMModelID string
	LightLLMBytes   uint64
	HeavyOOMModels  []string
	Hooks           ArbitrationStressHooks
}

// ArbitrationStressResult summarizes all rounds of the 24 GiB multimodal stress suite.
type ArbitrationStressResult struct {
	RoundsCompleted       int                      `json:"rounds_completed"`
	SafeBudgetBytes       uint64                   `json:"safe_budget_bytes"`
	PeakObservedBytes     uint64                   `json:"peak_observed_bytes"`
	PeakBreaches          int                      `json:"peak_breaches"`
	SoftYieldCount        int                      `json:"soft_yield_count"`
	CoexistCount          int                      `json:"coexist_count"`
	ExclusiveLeaseCount   int                      `json:"exclusive_lease_count"`
	IdleReclamations      int                      `json:"idle_reclamations"`
	RejectedHeavyModels   int                      `json:"rejected_heavy_models"`
	SoftYieldLatency      LatencySummary           `json:"soft_yield_latency"`
	LLMRecoveryLatency    LatencySummary           `json:"llm_recovery_latency"`
	ExclusiveLeaseLatency LatencySummary           `json:"exclusive_lease_latency"`
	Rounds                []ArbitrationRoundResult `json:"rounds"`
	Samples               []MemorySample           `json:"samples"`
	Passed                bool                     `json:"passed"`
}

// Run24GBMultimodalStress executes a multi-round deterministic stress loop
// covering chat LLM <-> mflux SoftYield/Coexist <-> idle teardown reclamation
// <-> LLM SSD KV recovery <-> Wan2.1 ExclusiveLease <-> 14B OOM rejection while
// asserting zero breaches of the 15.5 GiB safe unified-memory ceiling.
func Run24GBMultimodalStress(ctx context.Context, cfg ArbitrationStressConfig) (ArbitrationStressResult, error) {
	rounds := cfg.Rounds
	if rounds <= 0 {
		rounds = DefaultStressRounds
	}
	safeBudget := cfg.SafeBudgetBytes
	if safeBudget == 0 {
		safeBudget = multimodal.Default24GBSafeBudgetBytes
	}
	heavyLLM := cfg.HeavyLLMModelID
	if heavyLLM == "" {
		heavyLLM = "gpt-oss-20b-MXFP4-Q8"
	}
	heavyLLMBytes := cfg.HeavyLLMBytes
	if heavyLLMBytes == 0 {
		heavyLLMBytes = (uint64(137) << 30) / 10
	}
	lightLLM := cfg.LightLLMModelID
	if lightLLM == "" {
		lightLLM = "Qwen3.5-9B-oQ4e"
	}
	lightLLMBytes := cfg.LightLLMBytes
	if lightLLMBytes == 0 {
		lightLLMBytes = (uint64(75) << 30) / 10
	}
	heavyOOM := cfg.HeavyOOMModels
	if len(heavyOOM) == 0 {
		heavyOOM = []string{"wan2.1-t2v-14b", "wan2.2-14b", "hunyuanvideo", "skyreels-14b"}
	}
	if cfg.Hooks.EnsureLLMLoaded == nil || cfg.Hooks.GenerateImage == nil || cfg.Hooks.GenerateVideo == nil || cfg.Hooks.CurrentMemoryBytes == nil {
		return ArbitrationStressResult{}, errors.New("arbitration stress hooks require EnsureLLMLoaded, GenerateImage, GenerateVideo, and CurrentMemoryBytes")
	}

	result := ArbitrationStressResult{
		SafeBudgetBytes: safeBudget,
		Rounds:          make([]ArbitrationRoundResult, 0, rounds),
		Samples:         make([]MemorySample, 0, rounds*6),
	}
	var softYieldDurations []time.Duration
	var recoveryDurations []time.Duration
	var videoDurations []time.Duration

	recordSample := func(round int, phase string) uint64 {
		active := cfg.Hooks.CurrentMemoryBytes()
		within := active <= safeBudget
		if active > result.PeakObservedBytes {
			result.PeakObservedBytes = active
		}
		if !within {
			result.PeakBreaches++
		}
		result.Samples = append(result.Samples, MemorySample{
			Round:       round,
			Phase:       phase,
			ActiveBytes: active,
			WithinLimit: within,
		})
		return active
	}

	for round := 1; round <= rounds; round++ {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		roundPeak := uint64(0)
		trackPeak := func(bytes uint64) {
			if bytes > roundPeak {
				roundPeak = bytes
			}
		}

		// Alternate between heavy LLM (SoftYield with FLUX.2 Klein 4B) and light
		// LLM (Coexist with Z-Image-Turbo on every 3rd round) while ensuring
		// SoftYield dominates the 10-round stress run.
		coexistRound := round%3 == 0
		llmID := heavyLLM
		llmBytes := heavyLLMBytes
		imagePreset := multimodal.PresetFlux2Klein4BID
		if coexistRound {
			llmID = lightLLM
			llmBytes = lightLLMBytes
			imagePreset = multimodal.PresetZImageTurboID
		}

		// 1. Load chat LLM and observe memory within safe budget.
		if err := cfg.Hooks.EnsureLLMLoaded(ctx, llmID, llmBytes); err != nil {
			return result, fmt.Errorf("round %d ensure LLM loaded: %w", round, err)
		}
		trackPeak(recordSample(round, "llm_ready"))

		// 2. Run mflux image generation (SoftYield for 20B + FLUX.2, Coexist for 9B + Z-Image).
		imgStart := time.Now()
		imgRes, err := cfg.Hooks.GenerateImage(ctx, imagePreset)
		imgElapsed := time.Since(imgStart)
		if err != nil {
			return result, fmt.Errorf("round %d generate image %s: %w", round, imagePreset, err)
		}
		trackPeak(recordSample(round, "after_image"))

		switch imgRes.ArbiterStrategy {
		case multimodal.StrategySoftYield:
			result.SoftYieldCount++
			softYieldDurations = append(softYieldDurations, imgElapsed)
		case multimodal.StrategyCoexist:
			result.CoexistCount++
		}

		// 3. Reclaim managed image sidecar after idle TTL (representing 60s idle teardown).
		idleReclaimed := false
		if cfg.Hooks.WaitIdleReclaimed != nil {
			reclaimed, reclaimErr := cfg.Hooks.WaitIdleReclaimed(ctx)
			if reclaimErr != nil {
				return result, fmt.Errorf("round %d wait idle reclaim: %w", round, reclaimErr)
			}
			idleReclaimed = reclaimed
			if reclaimed {
				result.IdleReclamations++
			}
		}
		trackPeak(recordSample(round, "after_idle_reclaim"))

		// 4. Restore chat LLM via SSD KV reload and measure recovery latency.
		recoverStart := time.Now()
		if err := cfg.Hooks.EnsureLLMLoaded(ctx, llmID, llmBytes); err != nil {
			return result, fmt.Errorf("round %d recover LLM after image: %w", round, err)
		}
		recoverElapsed := time.Since(recoverStart)
		recoveryDurations = append(recoveryDurations, recoverElapsed)
		trackPeak(recordSample(round, "llm_recovered"))

		// 5. Reject 14B OOM video model BEFORE unloading any active LLM.
		oomModel := heavyOOM[(round-1)%len(heavyOOM)]
		_, oomErr := cfg.Hooks.GenerateVideo(ctx, oomModel)
		if !errors.Is(oomErr, multimodal.ErrUnsupportedHeavyVideoModel) {
			return result, fmt.Errorf("round %d expected ErrUnsupportedHeavyVideoModel for %q, got %w", round, oomModel, oomErr)
		}
		result.RejectedHeavyModels++
		trackPeak(recordSample(round, "after_oom_rejection"))

		// 6. Run Wan2.1-T2V-1.3B under ExclusiveLease (unloads LLM, exits immediately).
		videoStart := time.Now()
		videoRes, err := cfg.Hooks.GenerateVideo(ctx, multimodal.PresetWan21T2V13BID)
		videoElapsed := time.Since(videoStart)
		if err != nil {
			return result, fmt.Errorf("round %d generate video %s: %w", round, multimodal.PresetWan21T2V13BID, err)
		}
		if videoRes.ArbiterStrategy != multimodal.StrategyExclusiveLease {
			return result, fmt.Errorf("round %d video strategy = %q, want %q", round, videoRes.ArbiterStrategy, multimodal.StrategyExclusiveLease)
		}
		result.ExclusiveLeaseCount++
		videoDurations = append(videoDurations, videoElapsed)
		trackPeak(recordSample(round, "after_video_exclusive"))

		roundRec := ArbitrationRoundResult{
			Round:                 round,
			ImageModel:            imagePreset,
			ImageStrategy:         imgRes.ArbiterStrategy,
			VideoStrategy:         videoRes.ArbiterStrategy,
			SoftYieldDurationMs:   roundMillis(float64(imgElapsed) / float64(time.Millisecond)),
			LLMRecoveryDurationMs: roundMillis(float64(recoverElapsed) / float64(time.Millisecond)),
			VideoLeaseDurationMs:  roundMillis(float64(videoElapsed) / float64(time.Millisecond)),
			RejectedHeavyModel:    oomModel,
			PeakBytes:             roundPeak,
			IdleReclaimed:         idleReclaimed,
		}
		result.Rounds = append(result.Rounds, roundRec)
		result.RoundsCompleted = round
	}

	result.SoftYieldLatency = SummarizeLatencies(softYieldDurations)
	result.LLMRecoveryLatency = SummarizeLatencies(recoveryDurations)
	result.ExclusiveLeaseLatency = SummarizeLatencies(videoDurations)
	result.Passed = result.RoundsCompleted == rounds &&
		result.PeakBreaches == 0 &&
		result.PeakObservedBytes <= safeBudget &&
		result.SoftYieldCount > 0 &&
		result.ExclusiveLeaseCount == rounds &&
		result.RejectedHeavyModels == rounds

	return result, nil
}

// WarmupPolicyDecision captures the resolved prefix-warmup and memory-guard
// policy for a given host unified-memory capacity, pool, engine, and model size.
type WarmupPolicyDecision struct {
	Engine               string                          `json:"engine"`
	Pool                 string                          `json:"pool"`
	HostTotalMemoryBytes uint64                          `json:"host_total_memory_bytes"`
	WarmupMode           string                          `json:"warmup_mode"`
	Constrained24GB      bool                            `json:"constrained_24gb"`
	WarmupEntries        []string                        `json:"warmup_entries"`
	MemoryBudget         localmodels.UnifiedMemoryBudget `json:"memory_budget"`
	MaxSafeConcurrency   uint64                          `json:"max_safe_concurrency"`
	MemoryGuard          localmodels.OMLXMemoryGuard     `json:"memory_guard"`
}

// EvaluatePrefixWarmupPolicy resolves the Phase 2A/3 prefix-warmup entry list,
// unified-memory safety ceiling, safe request concurrency, and adaptive oMLX
// memory guard for a host configuration. On <=24 GiB unified memory hosts it
// warms only "linger-meta" to avoid doubling KV allocation pressure.
func EvaluatePrefixWarmupPolicy(
	engine string,
	pool string,
	hostTotalBytes uint64,
	metalWorkingSetBytes uint64,
	modelBytes uint64,
	configuredConcurrency uint64,
) WarmupPolicyDecision {
	mode := localmodels.PrefixWarmupModeForEngine(engine)
	budget := localmodels.ComputeUnifiedMemoryBudget(hostTotalBytes, metalWorkingSetBytes)
	constrained24GB := pool == "unified" && (hostTotalBytes == 0 || hostTotalBytes <= localmodels.UnifiedMemory24GiBThresholdBytes)
	entries := []string{"linger-meta"}
	if !constrained24GB {
		entries = append(entries, "linger-alter-ego")
	}
	return WarmupPolicyDecision{
		Engine:               engine,
		Pool:                 pool,
		HostTotalMemoryBytes: hostTotalBytes,
		WarmupMode:           mode,
		Constrained24GB:      constrained24GB,
		WarmupEntries:        entries,
		MemoryBudget:         budget,
		MaxSafeConcurrency:   budget.MaxSafeConcurrency(modelBytes, configuredConcurrency),
		MemoryGuard:          localmodels.AdaptiveOMLXMemoryGuard(hostTotalBytes),
	}
}

// OMLXHealthBenchResult summarizes verification of OMLXBackend prefix warmup,
// micro-probe cache isolation, /admin/api/stats telemetry, and two-level
// /admin/api/activity stall detection.
type OMLXHealthBenchResult struct {
	WarmupSucceeded       bool                          `json:"warmup_succeeded"`
	MicroProbeSucceeded   bool                          `json:"micro_probe_succeeded"`
	Stats                 localmodels.OMLXStatsSnapshot `json:"stats"`
	HealthyBeforeStall    bool                          `json:"healthy_before_stall"`
	StalledDetected       bool                          `json:"stalled_detected"`
	StallReason           string                        `json:"stall_reason"`
	RecoveredAfterAdvance bool                          `json:"recovered_after_advance"`
	CacheEfficiencyOK     bool                          `json:"cache_efficiency_ok"`
	Passed                bool                          `json:"passed"`
}

// OMLXStallController lets a benchmark test drive a mock oMLX server through
// healthy -> wedged (/health 200 but /admin/api/activity stuck) -> recovered
// transitions while advancing deterministic virtual time.
type OMLXStallController interface {
	SetStalled(stalled bool)
	AdvanceClock(delta time.Duration)
}

// RunOMLXWarmupAndStallSuite exercises real OMLXBackend methods against an
// attached loopback oMLX server (real or mock) to verify prefix warmup,
// cache-store-off micro-probe, /admin/api/stats parsing, and secondary
// /admin/api/activity stall detection.
func RunOMLXWarmupAndStallSuite(
	ctx context.Context,
	backend *localmodels.OMLXBackend,
	modelID string,
	systemPrompt string,
	stallTimeout time.Duration,
	controller OMLXStallController,
) (OMLXHealthBenchResult, error) {
	if backend == nil {
		return OMLXHealthBenchResult{}, errors.New("omlx backend is nil")
	}
	var out OMLXHealthBenchResult

	// 1. Standard OpenAI max_tokens=1 prefix warmup (no strata_pin, stores KV).
	if err := backend.WarmupPrefix(ctx, modelID, systemPrompt); err != nil {
		return out, fmt.Errorf("omlx WarmupPrefix: %w", err)
	}
	out.WarmupSucceeded = true

	// 2. Micro-probe with X-oMLX-Cache-Store: off (does not pollute KV cache).
	if err := backend.MicroProbe(ctx, modelID); err != nil {
		return out, fmt.Errorf("omlx MicroProbe: %w", err)
	}
	out.MicroProbeSucceeded = true

	// 3. Fetch sanitized /admin/api/stats metrics.
	stats, err := backend.Telemetry().FetchStats(ctx)
	if err != nil {
		return out, fmt.Errorf("omlx FetchStats: %w", err)
	}
	out.Stats = stats
	out.CacheEfficiencyOK = stats.CacheEfficiency >= DefaultCacheHitRateTarget

	// 4. Two-level health check: baseline healthy -> stall detected -> recovered.
	initial := backend.AssessHealth(ctx)
	out.HealthyBeforeStall = initial.Healthy && initial.HealthEndpointOK && initial.ActivityChecked && !initial.Stalled

	if controller != nil {
		controller.SetStalled(true)
		// First sample sets watermark; advancing past stallTimeout must trip stall.
		_ = backend.AssessHealth(ctx)
		controller.AdvanceClock(stallTimeout + time.Second)
		wedged := backend.AssessHealth(ctx)
		out.StalledDetected = !wedged.Healthy && wedged.HealthEndpointOK && wedged.Stalled && wedged.Reason == localmodels.OMLXHealthReasonActivityStalled
		out.StallReason = wedged.Reason

		controller.SetStalled(false)
		controller.AdvanceClock(2 * time.Second)
		recovered := backend.AssessHealth(ctx)
		out.RecoveredAfterAdvance = recovered.Healthy && !recovered.Stalled && recovered.Reason == localmodels.OMLXHealthReasonOK
	}

	out.Passed = out.WarmupSucceeded &&
		out.MicroProbeSucceeded &&
		out.CacheEfficiencyOK &&
		out.HealthyBeforeStall &&
		(controller == nil || (out.StalledDetected && out.RecoveredAfterAdvance))

	return out, nil
}
