package localhealth

import (
	"fmt"
	"strconv"
	"time"
)

// ModelContext describes one local or BYOK model known to the Daemon.
type ModelContext struct {
	ModelID                string
	PiModel                string
	Name                   string
	GroupID                string
	Engine                 string
	State                  string
	Quant                  string
	BitsPerWeight          float64
	QualityScore           float64
	EstimatedTokS          float64
	ContextTokens          uint64
	Concurrency            int
	FitsNow                bool
	BestForHost            bool
	SupportedEfforts       []string
	IsBYOK                 bool
	BYOKProvider           string
	AvgIdleResidentMinutes float64
}

// HostContext describes point-in-time hardware and runtime tuning knobs on the Computer.
type HostContext struct {
	HostPlatform                string
	HostArch                    string
	TotalMemoryGB               float64
	FreeMemoryGB                float64
	MemoryPressure              string
	SwapMB                      float64
	ExternalHolders             []ExternalHolder
	IdleUnloadTTLSec            int
	ForegroundQuietMs           uint64
	StandbyPolicy               string
	OMLXMaxContextTokens        uint64
	OMLXMaxConcurrentReqs       int
	OMLXMemoryGuardGB           int
	OMLXA8PrefillEnabled        bool
	OMLXRuntimeActive           bool
	OMLXVersion                 string
	OMLXLatestVersion           string
	OMLXUpdateAvailable         bool
	OMLXReleaseURL              string
	OMLXCustomKernelsReported   bool
	OMLXCustomKernelsAvailable  int
	OMLXKVCacheCompression      string
	PiCompactionReserve         int
	PiCompactionKeepRecent      int
	BenchmarkEnduranceThrottled bool
}

// EvalInput is the pure, immutable input snapshot to the deterministic rule engine.
type EvalInput struct {
	ComputerID                   string
	HardwareFingerprint          string
	Now                          time.Time
	TriggerMode                  string
	Force                        bool
	Policy                       Policy
	ActiveVerificationCollecting bool
	EngineKind                   string
	ActiveModel                  ModelContext
	CatalogModels                []ModelContext
	Host                         HostContext
	Window2h                     WindowAggregate
	Window6h                     WindowAggregate
	Window24h                    WindowAggregate
	Window7d                     WindowAggregate
	Window14d                    WindowAggregate
	TeamHub                      *TeamHubContext
}

type plannedFinding struct {
	finding       Finding
	steps         []MutationStep
	primaryMetric float64
}

// EvalResult holds the deterministic report plus its internal Saga step plans.
type EvalResult struct {
	Report           Report
	FindingPlans     map[string][]MutationStep
	ReloadMeta       map[string]ReloadMeta
	PrimaryMetrics   map[string]float64
	SamplingProgress SamplingProgress
}

// EvaluateCheckup runs all 12 deterministic diagnostic rules, applies sample
// gates and conflict resolution, and builds a canonical Report.
// It makes zero network calls and performs zero I/O.
func EvaluateCheckup(in EvalInput) EvalResult {
	now := in.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	minTurns := max(in.Policy.MinSampleTurns, 1)
	minActiveHours := 24.0
	valid7d := int(in.Window7d.Metrics.ValidTurns)
	sampleReady := valid7d >= minTurns && (in.Window7d.ActiveHours >= minActiveHours || valid7d >= 40)
	progress := SamplingProgress{
		ValidTurns:     valid7d,
		MinSampleTurns: minTurns,
		ActiveHours:    round1(in.Window7d.ActiveHours),
		MinActiveHours: minActiveHours,
		Ready:          sampleReady,
		WindowDays:     7,
	}

	allowAdvisory := in.Force || (sampleReady && !in.ActiveVerificationCollecting)
	if in.TriggerMode == TriggerCriticalEvent && !in.Force {
		allowAdvisory = false
	}

	var candidates []plannedFinding
	if f, ok := evalOMLXSecurityVersion(in); ok {
		candidates = append(candidates, f)
	}
	if in.Force || (in.TriggerMode != TriggerCriticalEvent && !in.ActiveVerificationCollecting) {
		if f, ok := evalOMLXMissingNativeKernels(in); ok {
			candidates = append(candidates, f)
		}
	}
	if f, ok := evalR01OOMStepdown(in); ok {
		candidates = append(candidates, f)
	}
	if f, ok := evalR02ExternalVRAMContention(in); ok {
		if f.finding.Severity == FindingSeverityCritical || allowAdvisory {
			candidates = append(candidates, f)
		}
	}
	if f, ok := evalR03QueueContention(in, minTurns); ok {
		if f.finding.Severity == FindingSeverityCritical || allowAdvisory {
			candidates = append(candidates, f)
		}
	}
	if allowAdvisory {
		if f, ok := evalR04KVCacheThrash(in); ok {
			candidates = append(candidates, f)
		}
		if f, ok := evalOMLXRecommendKVAffine8(in); ok {
			candidates = append(candidates, f)
		}
	}
	if f, ok := evalR05DecodeTooSlow(in, minTurns); ok {
		if f.finding.Severity == FindingSeverityCritical || allowAdvisory {
			candidates = append(candidates, f)
		}
	}
	if allowAdvisory {
		if f, ok := evalR06ReasoningBloat(in); ok {
			candidates = append(candidates, f)
		}
		if f, ok := evalR07TTLTooShort(in); ok {
			candidates = append(candidates, f)
		}
		if f, ok := evalR08TTLTooLong(in); ok {
			candidates = append(candidates, f)
		}
	}
	if f, ok := evalR09StandbyStarvation(in); ok {
		if f.finding.Severity == FindingSeverityCritical || allowAdvisory {
			candidates = append(candidates, f)
		}
	}
	if f, ok := evalR10OMLXStallOrErrorSpike(in); ok {
		candidates = append(candidates, f)
	}
	if f, ok := evalR11ThermalThrottle(in); ok {
		if f.finding.Severity == FindingSeverityCritical || allowAdvisory {
			candidates = append(candidates, f)
		}
	}
	if allowAdvisory {
		if f, ok := evalR12HeadroomUpgrade(in); ok {
			candidates = append(candidates, f)
		}
	}

	resolved := resolveRuleConflicts(candidates, in)
	top, secondary := splitAndAssignFindingIDs(resolved, in.ComputerID)

	plans := make(map[string][]MutationStep, len(top)+len(secondary))
	reloadMeta := make(map[string]ReloadMeta, len(top)+len(secondary))
	primaryMetrics := make(map[string]float64, len(top)+len(secondary))
	findings := make([]Finding, 0, len(top))
	secFindings := make([]Finding, 0, len(secondary))

	for _, pf := range top {
		f := normalizeFinding(pf.finding)
		findings = append(findings, f)
		plans[f.FindingID] = pf.steps
		reloadMeta[f.FindingID] = ReloadMeta{RequiresReload: f.RequiresReload, EstimatedReloadSec: f.EstimatedReloadSec}
		primaryMetrics[f.DedupFingerprint] = pf.primaryMetric
	}
	for _, pf := range secondary {
		f := normalizeFinding(pf.finding)
		secFindings = append(secFindings, f)
		plans[f.FindingID] = pf.steps
		reloadMeta[f.FindingID] = ReloadMeta{RequiresReload: f.RequiresReload, EstimatedReloadSec: f.EstimatedReloadSec}
		primaryMetrics[f.DedupFingerprint] = pf.primaryMetric
	}

	severity := ReportSeverityHealthy
	primaryBottleneck := "healthy"
	if len(findings) > 0 {
		primaryBottleneck = findings[0].BottleneckCode
		severity = ReportSeverityAdvisory
		for _, f := range findings {
			if f.Severity == FindingSeverityCritical {
				severity = ReportSeverityCritical
				break
			}
		}
	}
	score := computeHealthScore(findings, secFindings, in.Window7d.Metrics)
	winEnd := now.UnixMilli()
	winStart := now.Add(-7 * 24 * time.Hour).UnixMilli()
	trigger := in.TriggerMode
	if trigger == "" {
		trigger = TriggerPeriodic
	}

	rep := normalizeReport(Report{
		ReportID:            deterministicReportID(in.ComputerID, winEnd, trigger),
		ComputerID:          in.ComputerID,
		HardwareFingerprint: in.HardwareFingerprint,
		TriggerMode:         trigger,
		Severity:            severity,
		HealthScore:         score,
		WindowStartMs:       winStart,
		WindowEndMs:         winEnd,
		SampleTurns:         valid7d,
		LowSampleWarning:    in.Force && !sampleReady,
		Status:              ReportStatusReady,
		PrimaryBottleneck:   primaryBottleneck,
		Findings:            findings,
		SecondaryFindings:   secFindings,
		Metrics:             in.Window7d.Metrics,
		CreatedAtMs:         winEnd,
	})

	return EvalResult{
		Report:           rep,
		FindingPlans:     plans,
		ReloadMeta:       reloadMeta,
		PrimaryMetrics:   primaryMetrics,
		SamplingProgress: progress,
	}
}

func defaultAutoRollbackGuard(windowSec, minTurns int) AutoRollbackGuard {
	return AutoRollbackGuard{
		WindowSec:                 windowSec,
		MinTurns:                  minTurns,
		MaxErrorRateDeltaPct:      8.0,
		MaxDecodeTokSDropPct:      20.0,
		MaxTTFTMsIncreasePct:      35.0,
		MaxNewOOMStepdowns:        2,
		MaxUserCancelRateDeltaPct: 10.0,
	}
}

func isExternalReadOnlyEngine(kind string) bool {
	switch kind {
	case EngineKindOllama, EngineKindLMStudio, EngineKindByokOther, EngineKindOMLXAttached:
		return true
	default:
		return false
	}
}

func isManagedOMLX(kind string) bool {
	return kind == EngineKindOMLXManaged
}

func evalR01OOMStepdown(in EvalInput) (plannedFinding, bool) {
	oom24 := in.Window24h.Metrics.OOMStepdownCount
	over24 := in.Window24h.ForcedOvercommit
	evict24 := in.Window24h.EvictionCount
	if oom24 < 2 && !(over24 >= 1 && evict24 >= 2) {
		return plannedFinding{}, false
	}
	model := in.ActiveModel
	thOOM := 2.0
	metrics := []EvidenceMetric{
		{Key: "oom_stepdown_24h", Value: float64(oom24), Unit: "count", Threshold: &thOOM},
		{Key: "eviction_count_24h", Value: float64(evict24), Unit: "count"},
	}

	var diffs []ParamDiff
	var steps []MutationStep
	var manuals []ManualCommand
	actionKind := ActionKindApplyTuning
	writable := true
	requiresReload := false
	estReload := 0
	risk := RiskLow
	applyPolicy := ApplyPolicyAutoEligible

	if isExternalReadOnlyEngine(in.EngineKind) {
		actionKind = ActionKindManualGuide
		writable = false
		risk = RiskMedium
		applyPolicy = ApplyPolicyConfirmRequired
		diffs = append(diffs, ParamDiff{
			KnobKey:     KnobExternalOllamaNumParallel,
			Layer:       LayerExternal,
			BeforeValue: strconv.Itoa(max(model.Concurrency, 2)),
			AfterValue:  "1",
		})
		manuals = buildExternalOOMCommands(in.EngineKind)
	} else {
		if model.Concurrency > 1 {
			k := KnobMaxConcurrencyPrefix + model.ModelID
			diffs = append(diffs, ParamDiff{
				KnobKey: k, Layer: LayerDaemon, TargetID: ptrString(model.ModelID),
				BeforeValue: strconv.Itoa(model.Concurrency), AfterValue: "1", Unit: ptrString("slots"),
			})
			steps = append(steps, MutationStep{
				KnobKey: k, Layer: LayerDaemon, TargetID: model.ModelID,
				BeforeValue: strconv.Itoa(model.Concurrency), AfterValue: "1", Unit: "slots",
				Payload: map[string]any{"model_id": model.ModelID, "max_concurrency": 1},
			})
		}
		targetReserve, targetKeep := tightenedCompactionThresholds(model.ContextTokens)
		beforeComp := formatCompactionValue(in.Host.PiCompactionReserve, in.Host.PiCompactionKeepRecent)
		afterComp := formatCompactionValue(targetReserve, targetKeep)
		compDiff, compStep := buildPiCompactionChange(model.ModelID, beforeComp, afterComp, targetReserve, targetKeep)
		diffs = append(diffs, compDiff)
		steps = append(steps, compStep)
		if isManagedOMLX(in.EngineKind) && in.Host.OMLXMaxContextTokens > 16384 {
			nextCtx := max(uint64(8192), in.Host.OMLXMaxContextTokens/2)
			diffs = append(diffs, ParamDiff{
				KnobKey: KnobOMLXMaxContextTokens, Layer: LayerDaemon,
				BeforeValue: strconv.FormatUint(in.Host.OMLXMaxContextTokens, 10),
				AfterValue:  strconv.FormatUint(nextCtx, 10), Unit: ptrString("tokens"),
			})
			steps = append(steps, MutationStep{
				KnobKey: KnobOMLXMaxContextTokens, Layer: LayerDaemon,
				BeforeValue: strconv.FormatUint(in.Host.OMLXMaxContextTokens, 10),
				AfterValue:  strconv.FormatUint(nextCtx, 10), Unit: "tokens",
				Payload: map[string]any{"max_context_tokens": nextCtx},
			})
		}
		if isManagedOMLX(in.EngineKind) && in.Host.OMLXMemoryGuardGB > 10 {
			nextGuard := max(8, in.Host.OMLXMemoryGuardGB-2)
			diffs = append(diffs, ParamDiff{
				KnobKey: KnobOMLXMemoryGuardGB, Layer: LayerDaemon,
				BeforeValue: strconv.Itoa(in.Host.OMLXMemoryGuardGB),
				AfterValue:  strconv.Itoa(nextGuard), Unit: ptrString("GB"),
			})
			steps = append(steps, MutationStep{
				KnobKey: KnobOMLXMemoryGuardGB, Layer: LayerDaemon,
				BeforeValue: strconv.Itoa(in.Host.OMLXMemoryGuardGB),
				AfterValue:  strconv.Itoa(nextGuard), Unit: "GB",
				Payload: map[string]any{"memory_guard_gb": nextGuard},
			})
			requiresReload = true
			estReload = 12
			risk = RiskMedium
			applyPolicy = ApplyPolicyConfirmRequired
		}
	}

	guard := defaultAutoRollbackGuard(3600, 5)
	guard.MaxNewOOMStepdowns = 1
	return plannedFinding{
		finding: Finding{
			RuleID:             RuleR01OOMStepdown,
			Severity:           FindingSeverityCritical,
			Confidence:         ConfidenceHigh,
			ImpactCategory:     ImpactStability,
			ModelID:            model.ModelID,
			Engine:             in.EngineKind,
			EvidenceRuleIDs:    []string{RuleR01OOMStepdown},
			BottleneckCode:     "oom_stepdown",
			ActionKind:         actionKind,
			Writable:           writable,
			RequiresReload:     requiresReload,
			EstimatedReloadSec: estReload,
			RiskLevel:          risk,
			ApplyPolicy:        applyPolicy,
			AutoRollbackGuard:  guard,
			EvidenceMetrics:    metrics,
			SparklinePoints:    in.Window7d.HourlyDecodeSeries,
			ParamDiffs:         diffs,
			ManualCommands:     manuals,
			BenefitCode:        "local_health.benefit.reduce_oom_stepdowns",
			BenefitParams:      map[string]any{"oom_count": oom24},
			CostCode:           "local_health.cost.lower_parallelism_or_context",
			CostParams:         map[string]any{"model": model.ModelID},
		},
		steps:         steps,
		primaryMetric: float64(max(oom24, evict24)),
	}, true
}

func evalR02ExternalVRAMContention(in EvalInput) (plannedFinding, bool) {
	if in.Host.TotalMemoryGB <= 0 || len(in.Host.ExternalHolders) == 0 {
		return plannedFinding{}, false
	}
	var holderGB float64
	for _, h := range in.Host.ExternalHolders {
		holderGB += h.MemoryGB
	}
	sharePct := (holderGB / in.Host.TotalMemoryGB) * 100.0
	if sharePct < 20.0 {
		return plannedFinding{}, false
	}
	hasOOM := in.Window24h.Metrics.OOMStepdownCount >= 1
	speedDrop := false
	if in.ActiveModel.EstimatedTokS > 0 && in.Window7d.Metrics.DecodeTokSP50 != nil {
		if *in.Window7d.Metrics.DecodeTokSP50 <= in.ActiveModel.EstimatedTokS*0.65 {
			speedDrop = true
		}
	}
	if !hasOOM && !speedDrop {
		return plannedFinding{}, false
	}

	sev := FindingSeverityAdvisory
	if hasOOM {
		sev = FindingSeverityCritical
	}
	thShare := 20.0
	diffs := []ParamDiff{{
		KnobKey: KnobExternalHoldersCloseApps, Layer: LayerExternal,
		BeforeValue: fmt.Sprintf("%.1fGB", holderGB), AfterValue: "free_memory",
	}}
	actionKind := ActionKindManualGuide
	writable := false
	var steps []MutationStep
	if !isExternalReadOnlyEngine(in.EngineKind) && (in.Host.IdleUnloadTTLSec == 0 || in.Host.IdleUnloadTTLSec > 600) {
		actionKind = ActionKindApplyTuning
		writable = true
		beforeTTL := strconv.Itoa(in.Host.IdleUnloadTTLSec)
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon,
			BeforeValue: beforeTTL, AfterValue: "600", Unit: ptrString("s"),
		})
		steps = append(steps, MutationStep{
			KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon,
			BeforeValue: beforeTTL, AfterValue: "600", Unit: "s",
			Payload: map[string]any{"idle_unload_ttl_sec": 600},
		})
	}
	holders := append([]ExternalHolder(nil), in.Host.ExternalHolders...)
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR02ExternalVRAMContention,
			Severity:          sev,
			Confidence:        ConfidenceHigh,
			ImpactCategory:    ImpactMemory,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR02ExternalVRAMContention},
			BottleneckCode:    "vram_contention",
			ActionKind:        actionKind,
			Writable:          writable,
			RiskLevel:         RiskLow,
			ApplyPolicy:       ApplyPolicyConfirmRequired,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "external_vram_share_pct", Value: round1(sharePct), Unit: "%", Threshold: &thShare},
				{Key: "external_vram_gb", Value: round1(holderGB), Unit: "GB"},
			},
			SparklinePoints: in.Window7d.HourlyDecodeSeries,
			ExternalHolders: holders,
			ParamDiffs:      diffs,
			BenefitCode:     "local_health.benefit.reclaim_shared_memory",
			BenefitParams:   map[string]any{"reclaim_gb": round1(holderGB)},
			CostCode:        "local_health.cost.close_heavy_apps_or_shorter_ttl",
			CostParams:      map[string]any{"holder_count": len(holders)},
		},
		steps:         steps,
		primaryMetric: sharePct,
	}, true
}

func evalR03QueueContention(in EvalInput, minTurns int) (plannedFinding, bool) {
	if !in.Force && in.Window7d.Metrics.ValidTurns < int64(minTurns) {
		return plannedFinding{}, false
	}
	conf := ConfidenceHigh
	queuedP95 := 0.0
	if in.Window7d.Metrics.QueuedMsP95 != nil {
		queuedP95 = *in.Window7d.Metrics.QueuedMsP95
		if queuedP95 < 3000.0 || (in.Window7d.QueueYieldCount < 5 && in.ActiveModel.Concurrency <= 1) {
			return plannedFinding{}, false
		}
	} else {
		conf = ConfidenceMedium
		if in.Window7d.QueueYieldCount < 10 || in.ActiveModel.Concurrency <= 1 {
			return plannedFinding{}, false
		}
	}
	sev := FindingSeverityAdvisory
	if queuedP95 >= 8000.0 {
		sev = FindingSeverityCritical
	}

	var diffs []ParamDiff
	var steps []MutationStep
	var manuals []ManualCommand
	actionKind := ActionKindApplyTuning
	writable := true

	if isExternalReadOnlyEngine(in.EngineKind) {
		actionKind = ActionKindManualGuide
		writable = false
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobExternalOllamaNumParallel, Layer: LayerExternal,
			BeforeValue: strconv.Itoa(max(in.ActiveModel.Concurrency, 2)), AfterValue: "1",
		})
		manuals = []ManualCommand{{
			Engine:    in.EngineKind,
			LabelCode: "local_health.manual.set_parallel_1",
			Command:   "export OLLAMA_NUM_PARALLEL=1",
			Kind:      ManualCommandKindShell,
		}}
	} else {
		if in.ActiveModel.Concurrency > 1 {
			targetConc := max(1, in.ActiveModel.Concurrency-1)
			k := KnobMaxConcurrencyPrefix + in.ActiveModel.ModelID
			diffs = append(diffs, ParamDiff{
				KnobKey: k, Layer: LayerDaemon, TargetID: ptrString(in.ActiveModel.ModelID),
				BeforeValue: strconv.Itoa(in.ActiveModel.Concurrency),
				AfterValue:  strconv.Itoa(targetConc), Unit: ptrString("slots"),
			})
			steps = append(steps, MutationStep{
				KnobKey: k, Layer: LayerDaemon, TargetID: in.ActiveModel.ModelID,
				BeforeValue: strconv.Itoa(in.ActiveModel.Concurrency),
				AfterValue:  strconv.Itoa(targetConc), Unit: "slots",
				Payload: map[string]any{"model_id": in.ActiveModel.ModelID, "max_concurrency": targetConc},
			})
		}
		if in.Host.ForegroundQuietMs < 60000 {
			beforeQ := strconv.FormatUint(in.Host.ForegroundQuietMs, 10)
			diffs = append(diffs, ParamDiff{
				KnobKey: KnobForegroundQuietMs, Layer: LayerDaemon,
				BeforeValue: beforeQ, AfterValue: "60000", Unit: ptrString("ms"),
			})
			steps = append(steps, MutationStep{
				KnobKey: KnobForegroundQuietMs, Layer: LayerDaemon,
				BeforeValue: beforeQ, AfterValue: "60000", Unit: "ms",
				Payload: map[string]any{"foreground_quiet_ms": uint64(60000)},
			})
		}
	}
	if len(diffs) == 0 {
		return plannedFinding{}, false
	}

	thQueue := 3000.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR03QueueContention,
			Severity:          sev,
			Confidence:        conf,
			ImpactCategory:    ImpactLatency,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR03QueueContention},
			BottleneckCode:    "queue_contention",
			ActionKind:        actionKind,
			Writable:          writable,
			RiskLevel:         RiskLow,
			ApplyPolicy:       ApplyPolicyAutoEligible,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "queued_ms_p95", Value: round1(queuedP95), Unit: "ms", Threshold: &thQueue},
				{Key: "queue_yield_count", Value: float64(in.Window7d.QueueYieldCount), Unit: "count"},
			},
			SparklinePoints:    in.Window7d.HourlyQueueSeries,
			SparklineThreshold: &thQueue,
			ParamDiffs:         diffs,
			ManualCommands:     manuals,
			BenefitCode:        "local_health.benefit.reduce_foreground_queue_wait",
			BenefitParams:      map[string]any{"queued_ms_p95": round1(queuedP95)},
			CostCode:           "local_health.cost.background_staggered",
			CostParams:         map[string]any{"quiet_sec": 60},
		},
		steps:         steps,
		primaryMetric: max(queuedP95, float64(in.Window7d.QueueYieldCount)),
	}, true
}

func evalR04KVCacheThrash(in EvalInput) (plannedFinding, bool) {
	if in.Window7d.LongPromptTurns < 15 && !in.Force {
		return plannedFinding{}, false
	}
	if in.Window7d.LongPromptTurns == 0 {
		return plannedFinding{}, false
	}
	lowHit := in.Window7d.Metrics.CacheHitRatePct != nil && *in.Window7d.Metrics.CacheHitRatePct < 35.0
	degRatio := (float64(in.Window7d.KVDegradedCount) / float64(max(in.Window7d.LongPromptTurns, 1))) * 100.0
	highDeg := degRatio >= 30.0
	if !lowHit && !highDeg {
		return plannedFinding{}, false
	}

	var diffs []ParamDiff
	var steps []MutationStep
	var manuals []ManualCommand
	actionKind := ActionKindApplyTuning
	writable := true

	if isExternalReadOnlyEngine(in.EngineKind) {
		actionKind = ActionKindManualGuide
		writable = false
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobExternalOllamaKVCacheType, Layer: LayerExternal,
			BeforeValue: "f16", AfterValue: "q8_0",
		})
		manuals = []ManualCommand{{
			Engine:    in.EngineKind,
			LabelCode: "local_health.manual.enable_kv_quant",
			Command:   "export OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0",
			Kind:      ManualCommandKindShell,
		}}
	} else {
		reserve, keep := tightenedCompactionThresholds(in.ActiveModel.ContextTokens)
		beforeComp := formatCompactionValue(in.Host.PiCompactionReserve, in.Host.PiCompactionKeepRecent)
		afterComp := formatCompactionValue(reserve, keep)
		kComp := KnobPiCompactionPrefix + in.ActiveModel.ModelID
		diffs = append(diffs, ParamDiff{
			KnobKey: kComp, Layer: LayerDaemon, TargetID: ptrString(in.ActiveModel.ModelID),
			BeforeValue: beforeComp, AfterValue: afterComp,
		})
		steps = append(steps, MutationStep{
			KnobKey: kComp, Layer: LayerDaemon, TargetID: in.ActiveModel.ModelID,
			BeforeValue: beforeComp, AfterValue: afterComp,
			Payload: map[string]any{"model_id": in.ActiveModel.ModelID, "reserve_tokens": reserve, "keep_recent_tokens": keep},
		})
		if isManagedOMLX(in.EngineKind) && !in.Host.OMLXA8PrefillEnabled {
			kA8 := KnobOMLXA8PrefillPrefix + in.ActiveModel.ModelID
			diffs = append(diffs, ParamDiff{
				KnobKey: kA8, Layer: LayerDaemon, TargetID: ptrString(in.ActiveModel.ModelID),
				BeforeValue: "false", AfterValue: "true",
			})
			steps = append(steps, MutationStep{
				KnobKey: kA8, Layer: LayerDaemon, TargetID: in.ActiveModel.ModelID,
				BeforeValue: "false", AfterValue: "true",
				Payload: map[string]any{"model_id": in.ActiveModel.ModelID, "a8_prefill_enabled": true},
			})
		}
	}

	hitVal := 0.0
	if in.Window7d.Metrics.CacheHitRatePct != nil {
		hitVal = *in.Window7d.Metrics.CacheHitRatePct
	}
	thHit := 35.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR04KVCacheThrash,
			Severity:          FindingSeverityAdvisory,
			Confidence:        ConfidenceHigh,
			ImpactCategory:    ImpactLatency,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR04KVCacheThrash},
			BottleneckCode:    "kv_cache_thrash",
			ActionKind:        actionKind,
			Writable:          writable,
			RiskLevel:         RiskLow,
			ApplyPolicy:       ApplyPolicyAutoEligible,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "cache_hit_rate_pct", Value: round1(hitVal), Unit: "%", Threshold: &thHit},
				{Key: "kv_degraded_pct", Value: round1(degRatio), Unit: "%"},
			},
			SparklinePoints:    in.Window7d.HourlyCacheSeries,
			SparklineThreshold: &thHit,
			ParamDiffs:         diffs,
			ManualCommands:     manuals,
			BenefitCode:        "local_health.benefit.improve_kv_prefix_reuse",
			BenefitParams:      map[string]any{"cache_hit_pct": round1(hitVal)},
			CostCode:           "local_health.cost.earlier_soft_compaction",
			CostParams:         map[string]any{"model": in.ActiveModel.ModelID},
		},
		steps:         steps,
		primaryMetric: max(100.0-hitVal, degRatio),
	}, true
}

func evalR05DecodeTooSlow(in EvalInput, minTurns int) (plannedFinding, bool) {
	if !in.Force && in.Window7d.Metrics.ValidTurns < int64(minTurns) {
		return plannedFinding{}, false
	}
	if in.Window7d.Metrics.DecodeTokSP50 == nil {
		return plannedFinding{}, false
	}
	decodeP50 := *in.Window7d.Metrics.DecodeTokSP50
	ttftP95 := 0.0
	if in.Window7d.Metrics.TTFTMsP95 != nil {
		ttftP95 = *in.Window7d.Metrics.TTFTMsP95
	}
	cancelRate := in.Window7d.Metrics.UserCancelRatePct
	lighterDownloaded, lighterCatalog := findLighterModelCandidate(in.ActiveModel, in.CatalogModels)
	slowVsTier := lighterDownloaded != nil && lighterDownloaded.EstimatedTokS > 0 && decodeP50 < lighterDownloaded.EstimatedTokS*0.55
	if !slowVsTier && lighterCatalog != nil && lighterCatalog.EstimatedTokS > 0 && decodeP50 < lighterCatalog.EstimatedTokS*0.55 {
		slowVsTier = true
	}
	if decodeP50 >= 12.0 && !slowVsTier {
		return plannedFinding{}, false
	}
	if cancelRate < 15.0 && ttftP95 < 8000.0 {
		return plannedFinding{}, false
	}

	sev := FindingSeverityAdvisory
	if decodeP50 < 6.0 && cancelRate >= 30.0 {
		sev = FindingSeverityCritical
	}

	var diffs []ParamDiff
	var steps []MutationStep
	var manuals []ManualCommand
	actionKind := ActionKindApplyTuning
	writable := true
	requiresReload := true
	estReload := 15
	risk := RiskMedium

	switch {
	case lighterDownloaded != nil && !isExternalReadOnlyEngine(in.EngineKind):
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobLocalModelActive, Layer: LayerDaemon,
			BeforeValue: in.ActiveModel.ModelID, AfterValue: lighterDownloaded.ModelID,
		})
		steps = append(steps, MutationStep{
			KnobKey: KnobLocalModelActive, Layer: LayerDaemon, TargetID: lighterDownloaded.ModelID,
			BeforeValue: in.ActiveModel.ModelID, AfterValue: lighterDownloaded.ModelID,
			Payload: map[string]any{"model_id": lighterDownloaded.ModelID},
		})
	case lighterCatalog != nil:
		actionKind = ActionKindManualGuide
		writable = false
		risk = RiskHigh
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobExternalDownloadVariantPref + lighterCatalog.ModelID, Layer: LayerExternal,
			BeforeValue: in.ActiveModel.ModelID, AfterValue: lighterCatalog.ModelID,
		})
		manuals = []ManualCommand{{
			Engine:    in.EngineKind,
			LabelCode: "local_health.manual.download_lighter_variant",
			Command:   lighterCatalog.ModelID,
			Kind:      ManualCommandKindUIInstruction,
		}}
	default:
		actionKind = ActionKindManualGuide
		writable = false
		requiresReload = false
		estReload = 0
		risk = RiskHigh
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobExternalDownloadVariantPref + in.ActiveModel.ModelID, Layer: LayerExternal,
			BeforeValue: in.ActiveModel.ModelID, AfterValue: "lighter_quant",
		})
		manuals = []ManualCommand{{
			Engine:    in.EngineKind,
			LabelCode: "local_health.manual.choose_lighter_quant",
			Command:   "Q4_K_M",
			Kind:      ManualCommandKindUIInstruction,
		}}
	}

	thDecode := 12.0
	return plannedFinding{
		finding: Finding{
			RuleID:             RuleR05DecodeTooSlowForTier,
			Severity:           sev,
			Confidence:         ConfidenceHigh,
			ImpactCategory:     ImpactLatency,
			ModelID:            in.ActiveModel.ModelID,
			Engine:             in.EngineKind,
			EvidenceRuleIDs:    []string{RuleR05DecodeTooSlowForTier},
			BottleneckCode:     "decode_too_slow",
			ActionKind:         actionKind,
			Writable:           writable,
			RequiresReload:     requiresReload,
			EstimatedReloadSec: estReload,
			RiskLevel:          risk,
			ApplyPolicy:        ApplyPolicyConfirmRequired,
			AutoRollbackGuard:  defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "decode_tok_s_p50", Value: round1(decodeP50), Unit: "tok/s", Threshold: &thDecode},
				{Key: "user_cancel_rate_pct", Value: round1(cancelRate), Unit: "%"},
			},
			SparklinePoints:    in.Window7d.HourlyDecodeSeries,
			SparklineThreshold: &thDecode,
			ParamDiffs:         diffs,
			ManualCommands:     manuals,
			BenefitCode:        "local_health.benefit.faster_decode_speed",
			BenefitParams:      map[string]any{"decode_tok_s": round1(decodeP50)},
			CostCode:           "local_health.cost.lighter_model_precision",
			CostParams:         map[string]any{"model": in.ActiveModel.ModelID},
		},
		steps:         steps,
		primaryMetric: max(12.0-decodeP50, cancelRate),
	}, true
}

func evalR06ReasoningBloat(in EvalInput) (plannedFinding, bool) {
	if in.Window7d.ThinkingTurns < 15 && !in.Force {
		return plannedFinding{}, false
	}
	if in.Window7d.Metrics.ReasoningTokenRatioPct == nil || *in.Window7d.Metrics.ReasoningTokenRatioPct < 65.0 {
		return plannedFinding{}, false
	}
	ttftP50 := 0.0
	if in.Window7d.Metrics.TTFTMsP50 != nil {
		ttftP50 = *in.Window7d.Metrics.TTFTMsP50
	}
	if ttftP50 < 4000.0 && in.Window7d.Metrics.UserCancelRatePct < 10.0 {
		return plannedFinding{}, false
	}

	minEffort := lowestAllowedEffort(in.ActiveModel.SupportedEfforts)
	bgTarget := clampEffort("none", in.ActiveModel.SupportedEfforts)
	var diffs []ParamDiff
	var steps []MutationStep
	risk := RiskLow
	applyPolicy := ApplyPolicyAutoEligible

	if in.TeamHub != nil {
		for _, route := range in.TeamHub.SystemRoutes {
			if route.ComputerID != "" && route.ComputerID != in.ComputerID {
				continue
			}
			curEffort := normalizedEffort(route.RuntimeReasoningEffort)
			if curEffort == "" {
				curEffort = "medium"
			}
			if effortRank(curEffort) <= effortRank(bgTarget) {
				continue
			}
			k := KnobTeamHubSystemRoutePrefix + route.WorkloadKind
			beforeVal := formatRouteSummary(route)
			targetModel := nonEmpty(route.RuntimeModel, nonEmpty(in.ActiveModel.PiModel, in.ActiveModel.ModelID))
			afterRoute := route
			afterRoute.Mode = "custom"
			afterRoute.RuntimeModel = targetModel
			afterRoute.RuntimeReasoningEffort = bgTarget
			afterVal := formatRouteSummary(afterRoute)
			diffs = append(diffs, ParamDiff{
				KnobKey: k, Layer: LayerTeamHub, TargetID: ptrString(route.WorkloadKind),
				BeforeValue: beforeVal, AfterValue: afterVal,
			})
			stepPayload := map[string]any{
				"mode":                     "custom",
				"computer_id":              in.ComputerID,
				"local_runtime_type":       nonEmpty(route.LocalRuntimeType, "pi"),
				"runtime_model":            targetModel,
				"runtime_reasoning_effort": bgTarget,
			}
			if route.RuntimeTemperature != nil {
				stepPayload["runtime_temperature"] = *route.RuntimeTemperature
			}
			steps = append(steps, MutationStep{
				KnobKey: k, Layer: LayerTeamHub, TargetID: route.WorkloadKind,
				BeforeValue: beforeVal, AfterValue: afterVal,
				Payload: stepPayload,
			})
		}
		for _, ag := range in.TeamHub.Agents {
			curEffort := normalizedEffort(ag.RuntimeReasoningEffort)
			if curEffort == "" {
				curEffort = "high"
			}
			nextEffort := stepDownEffort(curEffort, in.ActiveModel.SupportedEfforts)
			if effortRank(nextEffort) >= effortRank(curEffort) {
				continue
			}
			risk = RiskMedium
			applyPolicy = ApplyPolicyConfirmRequired
			k := KnobTeamHubAgentEffortPrefix + ag.AgentID
			diffs = append(diffs, ParamDiff{
				KnobKey: k, Layer: LayerTeamHub, TargetID: ptrString(ag.AgentID),
				BeforeValue: curEffort, AfterValue: nextEffort,
			})
			steps = append(steps, MutationStep{
				KnobKey: k, Layer: LayerTeamHub, TargetID: ag.AgentID,
				BeforeValue: curEffort, AfterValue: nextEffort,
				Payload: map[string]any{
					"agent_id":                 ag.AgentID,
					"runtime_reasoning_effort": nextEffort,
					"configuration_revision":   ag.ConfigurationRevision,
				},
			})
		}
	}

	if len(diffs) == 0 {
		// If no explicit TeamHub agent/route rows were passed, still evaluate model effort headroom.
		if minEffort == "high" {
			return plannedFinding{}, false
		}
		k := KnobTeamHubSystemRoutePrefix + "memory"
		targetModel := nonEmpty(in.ActiveModel.PiModel, in.ActiveModel.ModelID)
		afterVal := formatRouteSummary(TeamHubSystemRoute{
			Mode:                   "custom",
			RuntimeModel:           targetModel,
			RuntimeReasoningEffort: bgTarget,
		})
		diffs = append(diffs, ParamDiff{
			KnobKey: k, Layer: LayerTeamHub, TargetID: ptrString("memory"),
			BeforeValue: "follow_another_me", AfterValue: afterVal,
		})
		steps = append(steps, MutationStep{
			KnobKey: k, Layer: LayerTeamHub, TargetID: "memory",
			BeforeValue: "follow_another_me", AfterValue: afterVal,
			Payload: map[string]any{
				"mode":                     "custom",
				"computer_id":              in.ComputerID,
				"local_runtime_type":       "pi",
				"runtime_model":            targetModel,
				"runtime_reasoning_effort": bgTarget,
			},
		})
	}

	ratio := *in.Window7d.Metrics.ReasoningTokenRatioPct
	thRatio := 65.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR06ReasoningBloat,
			Severity:          FindingSeverityAdvisory,
			Confidence:        ConfidenceHigh,
			ImpactCategory:    ImpactLatency,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR06ReasoningBloat},
			BottleneckCode:    "reasoning_bloat",
			ActionKind:        ActionKindApplyTuning,
			Writable:          true,
			RiskLevel:         risk,
			ApplyPolicy:       applyPolicy,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "reasoning_token_ratio_pct", Value: round1(ratio), Unit: "%", Threshold: &thRatio},
				{Key: "ttft_ms_p50", Value: round1(ttftP50), Unit: "ms"},
			},
			SparklinePoints: in.Window7d.HourlyTTFTSeries,
			ParamDiffs:      diffs,
			BenefitCode:     "local_health.benefit.reduce_reasoning_latency",
			BenefitParams:   map[string]any{"reasoning_pct": round1(ratio), "target_effort": bgTarget},
			CostCode:        "local_health.cost.shorter_chain_of_thought",
			CostParams:      map[string]any{"target_effort": bgTarget},
		},
		steps:         steps,
		primaryMetric: ratio,
	}, true
}

func buildPiCompactionChange(modelID, beforeComp, afterComp string, targetReserve, targetKeep int) (ParamDiff, MutationStep) {
	kComp := KnobPiCompactionPrefix + modelID
	diff := ParamDiff{
		KnobKey:     kComp,
		Layer:       LayerDaemon,
		TargetID:    ptrString(modelID),
		BeforeValue: beforeComp,
		AfterValue:  afterComp,
	}
	step := MutationStep{
		KnobKey:     kComp,
		Layer:       LayerDaemon,
		TargetID:    modelID,
		BeforeValue: beforeComp,
		AfterValue:  afterComp,
		Payload:     map[string]any{"model_id": modelID, "reserve_tokens": targetReserve, "keep_recent_tokens": targetKeep},
	}
	return diff, step
}
