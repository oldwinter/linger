package localhealth

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
)

func evalR07TTLTooShort(in EvalInput) (plannedFinding, bool) {
	if in.Window7d.ColdLoadCount < 10 {
		return plannedFinding{}, false
	}
	if in.Window7d.Metrics.ColdLoadRatePct < 35.0 {
		return plannedFinding{}, false
	}
	avgColdMs := float64(in.Window7d.ColdLoadMsSum) / float64(max(in.Window7d.ColdLoadCount, 1))
	if avgColdMs < 5000.0 {
		return plannedFinding{}, false
	}
	if in.Host.IdleUnloadTTLSec <= 0 || in.Host.IdleUnloadTTLSec >= 1800 {
		return plannedFinding{}, false
	}
	freePct := 0.0
	if in.Host.TotalMemoryGB > 0 {
		freePct = (in.Host.FreeMemoryGB / in.Host.TotalMemoryGB) * 100.0
	}
	if freePct < 25.0 {
		return plannedFinding{}, false
	}

	targetTTL := min(1800, max(1200, in.Host.IdleUnloadTTLSec*2))
	var diffs []ParamDiff
	var steps []MutationStep
	var manuals []ManualCommand
	actionKind := ActionKindApplyTuning
	writable := true

	if isExternalReadOnlyEngine(in.EngineKind) {
		actionKind = ActionKindManualGuide
		writable = false
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobExternalOllamaKeepAlive, Layer: LayerExternal,
			BeforeValue: fmt.Sprintf("%ds", in.Host.IdleUnloadTTLSec),
			AfterValue:  fmt.Sprintf("%dm", targetTTL/60),
		})
		manuals = []ManualCommand{{
			Engine:    in.EngineKind,
			LabelCode: "local_health.manual.extend_keep_alive",
			Command:   fmt.Sprintf("export OLLAMA_KEEP_ALIVE=%dm", targetTTL/60),
			Kind:      ManualCommandKindShell,
		}}
	} else {
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon,
			BeforeValue: strconv.Itoa(in.Host.IdleUnloadTTLSec),
			AfterValue:  strconv.Itoa(targetTTL), Unit: ptrString("s"),
		})
		steps = append(steps, MutationStep{
			KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon,
			BeforeValue: strconv.Itoa(in.Host.IdleUnloadTTLSec),
			AfterValue:  strconv.Itoa(targetTTL), Unit: "s",
			Payload: map[string]any{"idle_unload_ttl_sec": targetTTL},
		})
	}

	thRate := 35.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR07TTLTooShortColdChurn,
			Severity:          FindingSeverityAdvisory,
			Confidence:        ConfidenceHigh,
			ImpactCategory:    ImpactMemory,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR07TTLTooShortColdChurn},
			BottleneckCode:    "cold_load_churn",
			ActionKind:        actionKind,
			Writable:          writable,
			RiskLevel:         RiskLow,
			ApplyPolicy:       ApplyPolicyAutoEligible,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "cold_load_rate_pct", Value: round1(in.Window7d.Metrics.ColdLoadRatePct), Unit: "%", Threshold: &thRate},
				{Key: "avg_cold_load_ms", Value: round1(avgColdMs), Unit: "ms"},
			},
			ParamDiffs:     diffs,
			ManualCommands: manuals,
			BenefitCode:    "local_health.benefit.reduce_cold_reload_wait",
			BenefitParams:  map[string]any{"cold_loads": in.Window7d.ColdLoadCount, "ttl_min": targetTTL / 60},
			CostCode:       "local_health.cost.longer_idle_memory_hold",
			CostParams:     map[string]any{"ttl_min": targetTTL / 60},
		},
		steps:         steps,
		primaryMetric: in.Window7d.Metrics.ColdLoadRatePct,
	}, true
}

func evalR08TTLTooLong(in EvalInput) (plannedFinding, bool) {
	if in.Host.IdleUnloadTTLSec > 0 && in.Host.IdleUnloadTTLSec <= 1800 {
		return plannedFinding{}, false
	}
	memStrained := in.Window7d.MemPressureHours >= 6 || in.Host.SwapMB > 4096 ||
		strings.EqualFold(in.Host.MemoryPressure, "warn") ||
		strings.EqualFold(in.Host.MemoryPressure, "warning") ||
		strings.EqualFold(in.Host.MemoryPressure, "critical")
	if !memStrained {
		return plannedFinding{}, false
	}
	if in.ActiveModel.AvgIdleResidentMinutes <= 45.0 && in.Window7d.MemPressureHours < 6 {
		return plannedFinding{}, false
	}

	targetTTL := 600
	if in.Host.TotalMemoryGB > 26 {
		targetTTL = 900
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
			KnobKey: KnobExternalOllamaKeepAlive, Layer: LayerExternal,
			BeforeValue: strconv.Itoa(in.Host.IdleUnloadTTLSec), AfterValue: fmt.Sprintf("%dm", targetTTL/60),
		})
		manuals = []ManualCommand{{
			Engine:    in.EngineKind,
			LabelCode: "local_health.manual.tighten_keep_alive",
			Command:   fmt.Sprintf("export OLLAMA_KEEP_ALIVE=%dm", targetTTL/60),
			Kind:      ManualCommandKindShell,
		}}
	} else {
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon,
			BeforeValue: strconv.Itoa(in.Host.IdleUnloadTTLSec),
			AfterValue:  strconv.Itoa(targetTTL), Unit: ptrString("s"),
		})
		steps = append(steps, MutationStep{
			KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon,
			BeforeValue: strconv.Itoa(in.Host.IdleUnloadTTLSec),
			AfterValue:  strconv.Itoa(targetTTL), Unit: "s",
			Payload: map[string]any{"idle_unload_ttl_sec": targetTTL},
		})
	}

	thHours := 6.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR08TTLTooLongMemPressure,
			Severity:          FindingSeverityAdvisory,
			Confidence:        ConfidenceMedium,
			ImpactCategory:    ImpactMemory,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR08TTLTooLongMemPressure},
			BottleneckCode:    "idle_memory_pressure",
			ActionKind:        actionKind,
			Writable:          writable,
			RiskLevel:         RiskLow,
			ApplyPolicy:       ApplyPolicyAutoEligible,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "mem_pressure_hours", Value: float64(in.Window7d.MemPressureHours), Unit: "h", Threshold: &thHours},
				{Key: "swap_mb", Value: round1(in.Host.SwapMB), Unit: "MB"},
			},
			ParamDiffs:     diffs,
			ManualCommands: manuals,
			BenefitCode:    "local_health.benefit.release_idle_memory",
			BenefitParams:  map[string]any{"ttl_min": targetTTL / 60},
			CostCode:       "local_health.cost.occasional_cold_reload",
			CostParams:     map[string]any{"ttl_min": targetTTL / 60},
		},
		steps:         steps,
		primaryMetric: max(float64(in.Window7d.MemPressureHours), in.Host.SwapMB/1024.0),
	}, true
}

func evalR09StandbyStarvation(in EvalInput) (plannedFinding, bool) {
	rej6h := in.Window6h.Metrics.StandbyRejectCount
	req6h := max(in.Window6h.RequestCount, rej6h)
	rate6h := 0.0
	if req6h > 0 {
		rate6h = (float64(rej6h) / float64(req6h)) * 100.0
	}
	rej7d := in.Window7d.Metrics.StandbyRejectCount
	crit6h := rej6h >= 5 && rate6h >= 60.0
	if !crit6h && rej7d < 5 {
		return plannedFinding{}, false
	}

	sev := FindingSeverityAdvisory
	if crit6h {
		sev = FindingSeverityCritical
	}

	var diffs []ParamDiff
	var steps []MutationStep
	curPolicy := nonEmpty(in.Host.StandbyPolicy, StandbyPolicySkipWhenStandby)

	hasFallbackRoute := in.TeamHub != nil && in.TeamHub.FallbackCloudRoute != nil && in.TeamHub.FallbackCloudRoute.Available
	if hasFallbackRoute && len(in.TeamHub.SystemRoutes) > 0 {
		fb := in.TeamHub.FallbackCloudRoute
		for _, route := range in.TeamHub.SystemRoutes {
			if !isBackgroundWorkload(route.WorkloadKind) {
				continue
			}
			k := KnobTeamHubSystemRoutePrefix + route.WorkloadKind
			beforeVal := formatRouteSummary(route)
			afterVal := fmt.Sprintf("custom:%s@low", nonEmpty(fb.RuntimeModel, fb.RuntimeType))
			diffs = append(diffs, ParamDiff{
				KnobKey: k, Layer: LayerTeamHub, TargetID: ptrString(route.WorkloadKind),
				BeforeValue: beforeVal, AfterValue: afterVal,
			})
			steps = append(steps, MutationStep{
				KnobKey: k, Layer: LayerTeamHub, TargetID: route.WorkloadKind,
				BeforeValue: beforeVal, AfterValue: afterVal,
				Payload: map[string]any{
					"mode":                     "custom",
					"computer_id":              "",
					"local_runtime_type":       fb.RuntimeType,
					"runtime_model":            fb.RuntimeModel,
					"runtime_reasoning_effort": "low",
				},
			})
		}
		if curPolicy != StandbyPolicyFallbackRoute {
			diffs = append(diffs, ParamDiff{
				KnobKey: KnobStandbyPolicy, Layer: LayerDaemon,
				BeforeValue: curPolicy, AfterValue: StandbyPolicyFallbackRoute,
			})
			steps = append(steps, MutationStep{
				KnobKey: KnobStandbyPolicy, Layer: LayerDaemon,
				BeforeValue: curPolicy, AfterValue: StandbyPolicyFallbackRoute,
				Payload: map[string]any{"standby_policy": StandbyPolicyFallbackRoute},
			})
		}
	} else {
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobStandbyPolicy, Layer: LayerDaemon,
			BeforeValue: curPolicy, AfterValue: StandbyPolicyWakeOnDemand,
		})
		steps = append(steps, MutationStep{
			KnobKey: KnobStandbyPolicy, Layer: LayerDaemon,
			BeforeValue: curPolicy, AfterValue: StandbyPolicyWakeOnDemand,
			Payload: map[string]any{"standby_policy": StandbyPolicyWakeOnDemand},
		})
	}

	thRej := 5.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR09StandbyBgStarvation,
			Severity:          sev,
			Confidence:        ConfidenceHigh,
			ImpactCategory:    ImpactReliability,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR09StandbyBgStarvation},
			BottleneckCode:    "standby_starvation",
			ActionKind:        ActionKindApplyTuning,
			Writable:          true,
			RiskLevel:         RiskMedium,
			ApplyPolicy:       ApplyPolicyConfirmRequired,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 10),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "standby_reject_count_7d", Value: float64(rej7d), Unit: "count", Threshold: &thRej},
				{Key: "standby_reject_rate_6h_pct", Value: round1(rate6h), Unit: "%"},
			},
			ParamDiffs:    diffs,
			BenefitCode:   "local_health.benefit.restore_background_tasks",
			BenefitParams: map[string]any{"rejected_count": max(rej6h, rej7d)},
			CostCode:      "local_health.cost.wake_or_reroute_background",
			CostParams:    map[string]any{"standby_policy": curPolicy},
		},
		steps:         steps,
		primaryMetric: float64(max(rej6h, rej7d)),
	}, true
}

func evalR10OMLXStallOrErrorSpike(in EvalInput) (plannedFinding, bool) {
	stalls24 := in.Window24h.Metrics.OMLXStallCount
	errSpike := in.Window24h.Metrics.ValidTurns >= 10 && in.Window24h.Metrics.ErrorRatePct >= 15.0
	if stalls24 < 2 && !errSpike {
		return plannedFinding{}, false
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
			KnobKey: KnobExternalOllamaNumParallel, Layer: LayerExternal,
			BeforeValue: strconv.Itoa(max(in.ActiveModel.Concurrency, 2)), AfterValue: "1",
		})
		manuals = buildExternalOOMCommands(in.EngineKind)
	} else {
		if in.ActiveModel.Concurrency > 1 {
			k := KnobMaxConcurrencyPrefix + in.ActiveModel.ModelID
			beforeC := strconv.Itoa(in.ActiveModel.Concurrency)
			diffs = append(diffs, ParamDiff{
				KnobKey: k, Layer: LayerDaemon, TargetID: ptrString(in.ActiveModel.ModelID),
				BeforeValue: beforeC, AfterValue: "1", Unit: ptrString("slots"),
			})
			steps = append(steps, MutationStep{
				KnobKey: k, Layer: LayerDaemon, TargetID: in.ActiveModel.ModelID,
				BeforeValue: beforeC, AfterValue: "1", Unit: "slots",
				Payload: map[string]any{"model_id": in.ActiveModel.ModelID, "max_concurrency": 1},
			})
		}
		if isManagedOMLX(in.EngineKind) && in.Host.OMLXMaxConcurrentReqs > 1 {
			beforeReq := strconv.Itoa(in.Host.OMLXMaxConcurrentReqs)
			diffs = append(diffs, ParamDiff{
				KnobKey: KnobOMLXMaxConcurrentReqs, Layer: LayerDaemon,
				BeforeValue: beforeReq, AfterValue: "1", Unit: ptrString("reqs"),
			})
			steps = append(steps, MutationStep{
				KnobKey: KnobOMLXMaxConcurrentReqs, Layer: LayerDaemon,
				BeforeValue: beforeReq, AfterValue: "1", Unit: "reqs",
				Payload: map[string]any{"max_concurrent_requests": 1},
			})
			requiresReload = true
			estReload = 12
			risk = RiskMedium
			applyPolicy = ApplyPolicyConfirmRequired
		}
		if len(diffs) == 0 {
			if alt, _ := findLighterModelCandidate(in.ActiveModel, in.CatalogModels); alt != nil {
				diffs = append(diffs, ParamDiff{
					KnobKey: KnobLocalModelActive, Layer: LayerDaemon,
					BeforeValue: in.ActiveModel.ModelID, AfterValue: alt.ModelID,
				})
				steps = append(steps, MutationStep{
					KnobKey: KnobLocalModelActive, Layer: LayerDaemon, TargetID: alt.ModelID,
					BeforeValue: in.ActiveModel.ModelID, AfterValue: alt.ModelID,
					Payload: map[string]any{"model_id": alt.ModelID},
				})
				requiresReload = true
				estReload = 15
				risk = RiskHigh
				applyPolicy = ApplyPolicyConfirmRequired
			} else if isManagedOMLX(in.EngineKind) && in.Host.OMLXMaxContextTokens > 16384 {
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
			} else {
				targetReserve, targetKeep := tightenedCompactionThresholds(in.ActiveModel.ContextTokens)
				curComp := formatCompactionValue(in.Host.PiCompactionReserve, in.Host.PiCompactionKeepRecent)
				nextComp := formatCompactionValue(targetReserve, targetKeep)
				if in.ActiveModel.ModelID != "" && !equivalentKnobValue(curComp, nextComp) {
					compDiff, compStep := buildPiCompactionChange(in.ActiveModel.ModelID, curComp, nextComp, targetReserve, targetKeep)
					diffs = append(diffs, compDiff)
					steps = append(steps, compStep)
				} else {
					actionKind = ActionKindManualGuide
					writable = false
					risk = RiskMedium
					applyPolicy = ApplyPolicyConfirmRequired
					manuals = []ManualCommand{{
						Engine:    in.EngineKind,
						LabelCode: "local_health.manual.choose_lighter_quant",
						Command:   nonEmpty(in.ActiveModel.ModelID, "Q4_K_M"),
						Kind:      ManualCommandKindUIInstruction,
					}}
				}
			}
		}
	}

	thErr := 15.0
	return plannedFinding{
		finding: Finding{
			RuleID:             RuleR10OMLXStallOrErrorSpike,
			Severity:           FindingSeverityCritical,
			Confidence:         ConfidenceHigh,
			ImpactCategory:     ImpactStability,
			ModelID:            in.ActiveModel.ModelID,
			Engine:             in.EngineKind,
			EvidenceRuleIDs:    []string{RuleR10OMLXStallOrErrorSpike},
			BottleneckCode:     "engine_stall_or_errors",
			ActionKind:         actionKind,
			Writable:           writable,
			RequiresReload:     requiresReload,
			EstimatedReloadSec: estReload,
			RiskLevel:          risk,
			ApplyPolicy:        applyPolicy,
			AutoRollbackGuard:  defaultAutoRollbackGuard(3600, 5),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "omlx_stall_24h", Value: float64(stalls24), Unit: "count"},
				{Key: "error_rate_24h_pct", Value: round1(in.Window24h.Metrics.ErrorRatePct), Unit: "%", Threshold: &thErr},
			},
			ParamDiffs:     diffs,
			ManualCommands: manuals,
			BenefitCode:    "local_health.benefit.stabilize_inference_engine",
			BenefitParams:  map[string]any{"error_rate_pct": round1(in.Window24h.Metrics.ErrorRatePct), "stalls": stalls24},
			CostCode:       "local_health.cost.single_slot_or_restart",
			CostParams:     map[string]any{"model": in.ActiveModel.ModelID},
		},
		steps:         steps,
		primaryMetric: max(float64(stalls24)*10.0, in.Window24h.Metrics.ErrorRatePct),
	}, true
}

func evalR11ThermalThrottle(in EvalInput) (plannedFinding, bool) {
	throttles7d := in.Window7d.Metrics.ThermalThrottleCount
	throttles2h := in.Window2h.Metrics.ThermalThrottleCount
	decayPct := computeThermalDecayPct(in.Window7d.Metrics, in.ActiveModel.EstimatedTokS)
	triggered := (throttles7d >= 3 && decayPct >= 30.0) || in.Host.BenchmarkEnduranceThrottled
	if !triggered {
		return plannedFinding{}, false
	}

	sev := FindingSeverityAdvisory
	if throttles2h >= 3 && decayPct >= 50.0 {
		sev = FindingSeverityCritical
	}

	var diffs []ParamDiff
	var steps []MutationStep
	if !isExternalReadOnlyEngine(in.EngineKind) && in.ActiveModel.Concurrency > 1 {
		k := KnobMaxConcurrencyPrefix + in.ActiveModel.ModelID
		beforeC := strconv.Itoa(in.ActiveModel.Concurrency)
		diffs = append(diffs, ParamDiff{
			KnobKey: k, Layer: LayerDaemon, TargetID: ptrString(in.ActiveModel.ModelID),
			BeforeValue: beforeC, AfterValue: "1", Unit: ptrString("slots"),
		})
		steps = append(steps, MutationStep{
			KnobKey: k, Layer: LayerDaemon, TargetID: in.ActiveModel.ModelID,
			BeforeValue: beforeC, AfterValue: "1", Unit: "slots",
			Payload: map[string]any{"model_id": in.ActiveModel.ModelID, "max_concurrency": 1},
		})
	}
	if in.Host.ForegroundQuietMs < 120000 {
		beforeQ := strconv.FormatUint(in.Host.ForegroundQuietMs, 10)
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobForegroundQuietMs, Layer: LayerDaemon,
			BeforeValue: beforeQ, AfterValue: "120000", Unit: ptrString("ms"),
		})
		steps = append(steps, MutationStep{
			KnobKey: KnobForegroundQuietMs, Layer: LayerDaemon,
			BeforeValue: beforeQ, AfterValue: "120000", Unit: "ms",
			Payload: map[string]any{"foreground_quiet_ms": uint64(120000)},
		})
	}

	thThrot := 3.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleR11ThermalThrottleSustained,
			Severity:          sev,
			Confidence:        ConfidenceHigh,
			ImpactCategory:    ImpactStability,
			ModelID:           in.ActiveModel.ModelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleR11ThermalThrottleSustained},
			BottleneckCode:    "thermal_throttling",
			ActionKind:        ActionKindApplyTuning,
			Writable:          len(steps) > 0,
			RiskLevel:         RiskLow,
			ApplyPolicy:       ApplyPolicyAutoEligible,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "thermal_throttle_7d", Value: float64(throttles7d), Unit: "count", Threshold: &thThrot},
				{Key: "decode_decay_pct", Value: round1(decayPct), Unit: "%"},
			},
			SparklinePoints: in.Window7d.HourlyDecodeSeries,
			ParamDiffs:      diffs,
			BenefitCode:     "local_health.benefit.prevent_thermal_throttling",
			BenefitParams:   map[string]any{"throttle_count": throttles7d, "decay_pct": round1(decayPct)},
			CostCode:        "local_health.cost.longer_cooldown_between_jobs",
			CostParams:      map[string]any{"quiet_sec": 120},
		},
		steps:         steps,
		primaryMetric: max(float64(throttles7d), decayPct),
	}, true
}

func evalR12HeadroomUpgrade(in EvalInput) (plannedFinding, bool) {
	if in.Window14d.Metrics.ValidTurns < 40 {
		return plannedFinding{}, false
	}
	if in.Window14d.Metrics.OOMStepdownCount != 0 || in.Window14d.Metrics.ErrorRatePct >= 2.0 {
		return plannedFinding{}, false
	}
	if in.Window14d.Metrics.DecodeTokSP50 == nil || *in.Window14d.Metrics.DecodeTokSP50 < 45.0 {
		return plannedFinding{}, false
	}
	if in.ActiveModel.BitsPerWeight <= 0 || in.ActiveModel.BitsPerWeight > 4.0 {
		return plannedFinding{}, false
	}
	upgrade := findUpgradeVariantCandidate(in.ActiveModel, in.CatalogModels)
	if upgrade == nil {
		return plannedFinding{}, false
	}

	var diffs []ParamDiff
	var steps []MutationStep
	var manuals []ManualCommand
	actionKind := ActionKindManualGuide
	writable := false
	requiresReload := false
	estReload := 0

	if (upgrade.State == "idle" || upgrade.State == "loaded") && !isExternalReadOnlyEngine(in.EngineKind) {
		actionKind = ActionKindApplyTuning
		writable = true
		requiresReload = true
		estReload = 20
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobLocalModelActive, Layer: LayerDaemon,
			BeforeValue: in.ActiveModel.ModelID, AfterValue: upgrade.ModelID,
		})
		steps = append(steps, MutationStep{
			KnobKey: KnobLocalModelActive, Layer: LayerDaemon, TargetID: upgrade.ModelID,
			BeforeValue: in.ActiveModel.ModelID, AfterValue: upgrade.ModelID,
			Payload: map[string]any{"model_id": upgrade.ModelID},
		})
	} else {
		diffs = append(diffs, ParamDiff{
			KnobKey: KnobExternalDownloadVariantPref + upgrade.ModelID, Layer: LayerExternal,
			BeforeValue: in.ActiveModel.ModelID, AfterValue: upgrade.ModelID,
		})
		manuals = []ManualCommand{{
			Engine:    in.EngineKind,
			LabelCode: "local_health.manual.upgrade_higher_quality_variant",
			Command:   upgrade.ModelID,
			Kind:      ManualCommandKindUIInstruction,
		}}
	}

	thDecode := 45.0
	qualGain := round1(upgrade.QualityScore - in.ActiveModel.QualityScore)
	return plannedFinding{
		finding: Finding{
			RuleID:             RuleR12HeadroomUpgradeOpportunity,
			Severity:           FindingSeverityAdvisory,
			Confidence:         ConfidenceMedium,
			ImpactCategory:     ImpactQualityUpgrade,
			ModelID:            in.ActiveModel.ModelID,
			Engine:             in.EngineKind,
			EvidenceRuleIDs:    []string{RuleR12HeadroomUpgradeOpportunity},
			BottleneckCode:     "headroom_upgrade",
			ActionKind:         actionKind,
			Writable:           writable,
			RequiresReload:     requiresReload,
			EstimatedReloadSec: estReload,
			RiskLevel:          RiskHigh,
			ApplyPolicy:        ApplyPolicyConfirmRequired,
			AutoRollbackGuard:  defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "decode_tok_s_p50_14d", Value: round1(*in.Window14d.Metrics.DecodeTokSP50), Unit: "tok/s", Threshold: &thDecode},
				{Key: "quality_gain", Value: qualGain, Unit: "pts"},
			},
			ParamDiffs:     diffs,
			ManualCommands: manuals,
			BenefitCode:    "local_health.benefit.higher_model_quality",
			BenefitParams:  map[string]any{"target_model": upgrade.ModelID, "quality_gain": qualGain},
			CostCode:       "local_health.cost.larger_model_footprint",
			CostParams:     map[string]any{"target_model": upgrade.ModelID},
		},
		steps:         steps,
		primaryMetric: qualGain,
	}, true
}

func computeThermalDecayPct(m WindowMetrics, estTokS float64) float64 {
	if m.DecodeTokSP50 != nil && *m.DecodeTokSP50 > 0 {
		if estTokS > 0 && *m.DecodeTokSP50 < estTokS {
			return ((estTokS - *m.DecodeTokSP50) / estTokS) * 100.0
		}
		if m.DecodeTokSP95 != nil && *m.DecodeTokSP95 > *m.DecodeTokSP50 {
			return ((*m.DecodeTokSP95 - *m.DecodeTokSP50) / *m.DecodeTokSP95) * 100.0
		}
	}
	return 0
}

func findLighterModelCandidate(active ModelContext, catalog []ModelContext) (downloaded *ModelContext, undownloaded *ModelContext) {
	for i := range catalog {
		c := &catalog[i]
		if c.ModelID == "" || c.ModelID == active.ModelID {
			continue
		}
		if active.GroupID != "" && c.GroupID != "" && c.GroupID != active.GroupID {
			continue
		}
		faster := (active.EstimatedTokS > 0 && c.EstimatedTokS > active.EstimatedTokS*1.2) ||
			(active.BitsPerWeight > 0 && c.BitsPerWeight > 0 && c.BitsPerWeight < active.BitsPerWeight)
		if !faster {
			continue
		}
		if c.State == "idle" || c.State == "loaded" {
			if downloaded == nil || c.EstimatedTokS > downloaded.EstimatedTokS {
				downloaded = c
			}
		} else if c.FitsNow && c.BestForHost {
			if undownloaded == nil || c.EstimatedTokS > undownloaded.EstimatedTokS {
				undownloaded = c
			}
		}
	}
	return downloaded, undownloaded
}

func findUpgradeVariantCandidate(active ModelContext, catalog []ModelContext) *ModelContext {
	var best *ModelContext
	for i := range catalog {
		c := &catalog[i]
		if c.ModelID == "" || c.ModelID == active.ModelID {
			continue
		}
		if active.GroupID != "" && c.GroupID != "" && c.GroupID != active.GroupID {
			continue
		}
		if !c.FitsNow || !c.BestForHost {
			continue
		}
		if c.QualityScore < active.QualityScore+10.0 {
			continue
		}
		if best == nil || c.QualityScore > best.QualityScore {
			best = c
		}
	}
	return best
}

func buildExternalOOMCommands(engineKind string) []ManualCommand {
	if engineKind == EngineKindLMStudio {
		return []ManualCommand{{
			Engine:    engineKind,
			LabelCode: "local_health.manual.lmstudio_reduce_context",
			Command:   "context_length=16384, concurrent_predictions=1",
			Kind:      ManualCommandKindUIInstruction,
		}}
	}
	return []ManualCommand{{
		Engine:    engineKind,
		LabelCode: "local_health.manual.ollama_reduce_parallel_and_ctx",
		Command:   "export OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_KV_CACHE_TYPE=q8_0",
		Kind:      ManualCommandKindShell,
	}}
}

func tightenedCompactionThresholds(ctxTokens uint64) (reserve, keepRecent int) {
	ctx := int(ctxTokens)
	if ctx <= 0 {
		ctx = 32768
	}
	reserve = clampInt(int(math.Round(float64(ctx)*0.30)), 4096, 24000)
	keepRecent = clampInt(int(math.Round(float64(ctx)*0.15)), 2048, 12000)
	return reserve, keepRecent
}

func formatCompactionValue(reserve, keep int) string {
	if reserve <= 0 || keep <= 0 {
		return "default"
	}
	return fmt.Sprintf("reserve=%d,keep=%d", reserve, keep)
}

func normalizedEffort(e string) string {
	switch strings.ToLower(strings.TrimSpace(e)) {
	case "off", "none":
		return "none"
	case "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	default:
		return ""
	}
}

func effortRank(e string) int {
	switch normalizedEffort(e) {
	case "none":
		return 0
	case "low":
		return 1
	case "medium":
		return 2
	case "high":
		return 3
	default:
		return 2
	}
}

func lowestAllowedEffort(supported []string) string {
	if len(supported) == 0 {
		return "none"
	}
	best := "high"
	for _, s := range supported {
		n := normalizedEffort(s)
		if n != "" && effortRank(n) < effortRank(best) {
			best = n
		}
	}
	return best
}

func clampEffort(desired string, supported []string) string {
	if len(supported) == 0 {
		return normalizedEffort(desired)
	}
	normDesired := normalizedEffort(desired)
	for _, s := range supported {
		if normalizedEffort(s) == normDesired {
			return normDesired
		}
	}
	return lowestAllowedEffort(supported)
}

func stepDownEffort(current string, supported []string) string {
	switch normalizedEffort(current) {
	case "high":
		return clampEffort("medium", supported)
	case "medium":
		return clampEffort("low", supported)
	case "low":
		return clampEffort("none", supported)
	default:
		return clampEffort("none", supported)
	}
}

func isBackgroundWorkload(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "memory", "agent_memory", "triage", "wiki", "wiki_lint", "profile_insight", "routine_default":
		return true
	default:
		return false
	}
}

func formatRouteSummary(r TeamHubSystemRoute) string {
	if r.Mode == "follow_another_me" || r.RuntimeModel == "" {
		return "follow_another_me"
	}
	eff := nonEmpty(r.RuntimeReasoningEffort, "medium")
	base := fmt.Sprintf("custom:%s@%s", r.RuntimeModel, eff)
	if r.RuntimeTemperature != nil && !math.IsNaN(*r.RuntimeTemperature) && !math.IsInf(*r.RuntimeTemperature, 0) {
		rounded := math.Round(*r.RuntimeTemperature*100) / 100
		return fmt.Sprintf("%s|temp=%g", base, rounded)
	}
	return base
}

func nonEmpty(v, fallback string) string {
	if strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return fallback
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func deterministicReportID(computerID string, tsMs int64, trigger string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%d|%s", computerID, tsMs, trigger)))
	return "chk_" + hex.EncodeToString(sum[:10])
}

func computeHealthScore(top, secondary []Finding, m WindowMetrics) int {
	score := 100
	for _, f := range append(append([]Finding(nil), top...), secondary...) {
		if f.RuleID == RuleR12HeadroomUpgradeOpportunity {
			continue
		}
		if f.Severity == FindingSeverityCritical {
			score -= 25
		} else {
			score -= 10
		}
	}
	if m.ErrorRatePct >= 10 {
		score -= 10
	}
	return clampInt(score, 0, 100)
}

func rulePriorityRank(ruleID string) int {
	order := []string{
		RuleOMLXSecurityVersion,
		RuleR01OOMStepdown,
		RuleR10OMLXStallOrErrorSpike,
		RuleR09StandbyBgStarvation,
		RuleR02ExternalVRAMContention,
		RuleR03QueueContention,
		RuleR11ThermalThrottleSustained,
		RuleR04KVCacheThrash,
		RuleOMLXRecommendKVAffine8,
		RuleR05DecodeTooSlowForTier,
		RuleOMLXMissingNativeKernels,
		RuleR06ReasoningBloat,
		RuleR08TTLTooLongMemPressure,
		RuleR07TTLTooShortColdChurn,
		RuleR12HeadroomUpgradeOpportunity,
	}
	if idx := slices.Index(order, ruleID); idx >= 0 {
		return idx
	}
	return len(order)
}
