package localhealth

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

type fakeClock struct {
	cur time.Time
}

func newFakeClock(t time.Time) *fakeClock { return &fakeClock{cur: t} }
func (c *fakeClock) Now() time.Time       { return c.cur }
func (c *fakeClock) Advance(d time.Duration) {
	c.cur = c.cur.Add(d)
}

func f64(v float64) *float64 { return &v }

func baseEvalInput(now time.Time) EvalInput {
	return EvalInput{
		ComputerID:          "comp_test_1",
		HardwareFingerprint: "darwin-arm64-24",
		Now:                 now,
		TriggerMode:         TriggerPeriodic,
		Policy:              defaultPolicy(now.UnixMilli()),
		EngineKind:          EngineKindOMLXManaged,
		ActiveModel: ModelContext{
			ModelID:          "qwen3-8b-q4",
			PiModel:          "localmodels-omlx-qwen3-8b-q4/qwen3-8b-q4",
			Name:             "Qwen3 8B Q4",
			GroupID:          "qwen3-8b",
			Engine:           "omlx",
			State:            "loaded",
			Quant:            "Q4_K_M",
			BitsPerWeight:    4.0,
			QualityScore:     78,
			EstimatedTokS:    40,
			ContextTokens:    32768,
			Concurrency:      3,
			SupportedEfforts: []string{"none", "low", "medium", "high"},
		},
		Host: HostContext{
			TotalMemoryGB:         24,
			FreeMemoryGB:          10,
			IdleUnloadTTLSec:      600,
			ForegroundQuietMs:     20000,
			StandbyPolicy:         StandbyPolicySkipWhenStandby,
			OMLXMaxContextTokens:  32768,
			OMLXMaxConcurrentReqs: 3,
			OMLXMemoryGuardGB:     15,
		},
		Window7d: WindowAggregate{
			Metrics: WindowMetrics{
				ValidTurns:      25,
				DecodeTokSP50:   f64(32.0),
				DecodeTokSP95:   f64(36.0),
				TTFTMsP50:       f64(800),
				TTFTMsP95:       f64(1500),
				CacheHitRatePct: f64(70.0),
			},
			RequestCount: 25,
			ActiveHours:  30,
		},
	}
}

func TestMatrixA_SampleGatingAndNoiseFiltering(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	dbPath := filepath.Join(t.TempDir(), "local-health.sqlite")
	store, err := OpenStore(dbPath, clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	rec := NewRecorder(store, clock.Now, nil)
	defer rec.Close()

	// 50 smoke probes (<32 prompt && <16 completion) + 20 scheduler yields MUST NOT count as valid turns.
	for i := 0; i < 50; i++ {
		rec.RecordResponse(ResponseSample{
			Timestamp: clock.Now(), ModelID: "m1", Engine: "omlx",
			PromptTokens: 16, CompletionTokens: 8, DecodeTokS: f64(5),
		})
	}
	for i := 0; i < 20; i++ {
		rec.RecordResponse(ResponseSample{
			Timestamp: clock.Now(), ModelID: "m1", Engine: "omlx",
			PromptTokens: 500, CompletionTokens: 120, YieldRequested: true,
		})
	}
	// 19 real valid turns spread across 25 hours -> still below 20 gate!
	for i := 0; i < 19; i++ {
		ts := clock.Now().Add(-time.Duration(i+1) * time.Hour)
		q := uint64(4500)
		rec.RecordResponse(ResponseSample{
			Timestamp: ts, ModelID: "m1", Engine: "omlx",
			PromptTokens: 500, CompletionTokens: 120, DecodeTokS: f64(30), QueueWaitMs: &q,
		})
	}
	rec.Flush()

	agg19, err := store.ComputeWindowAggregate(clock.Now().Add(-7*24*time.Hour).UnixMilli(), clock.Now().Add(time.Hour).UnixMilli(), "m1")
	if err != nil {
		t.Fatalf("compute agg: %v", err)
	}
	if agg19.Metrics.ValidTurns != 19 {
		t.Fatalf("expected exactly 19 valid turns (excluding 50 smoke + 20 yields), got %d", agg19.Metrics.ValidTurns)
	}

	in := baseEvalInput(clock.Now())
	in.ActiveModel.ModelID = "m1"
	in.Window7d = agg19
	in.Window7d.ActiveHours = 25
	in.Window7d.QueueYieldCount = 8

	// 19 valid turns: advisory R03 MUST stay silent.
	res19 := EvaluateCheckup(in)
	if len(res19.Report.Findings) != 0 {
		t.Fatalf("expected 0 findings at 19 valid turns, got %d (%+v)", len(res19.Report.Findings), res19.Report.Findings)
	}
	if res19.SamplingProgress.Ready {
		t.Fatal("expected sampling progress ready=false at 19 turns")
	}

	// Force=true manual checkup runs with low_sample_warning=true.
	inForce := in
	inForce.Force = true
	resForce := EvaluateCheckup(inForce)
	if !resForce.Report.LowSampleWarning || len(resForce.Report.Findings) == 0 {
		t.Fatalf("expected force checkup finding with low_sample_warning=true, got warn=%v findings=%d",
			resForce.Report.LowSampleWarning, len(resForce.Report.Findings))
	}

	// Add 1 more valid turn (20 total) -> R03 triggers!
	q := uint64(4500)
	rec.RecordResponse(ResponseSample{
		Timestamp: clock.Now().Add(-30 * time.Minute), ModelID: "m1", Engine: "omlx",
		PromptTokens: 500, CompletionTokens: 120, DecodeTokS: f64(30), QueueWaitMs: &q,
	})
	rec.Flush()
	agg20, _ := store.ComputeWindowAggregate(clock.Now().Add(-7*24*time.Hour).UnixMilli(), clock.Now().Add(time.Hour).UnixMilli(), "m1")
	in.Window7d = agg20
	in.Window7d.ActiveHours = 25
	in.Window7d.QueueYieldCount = 8
	res20 := EvaluateCheckup(in)
	if len(res20.Report.Findings) == 0 || res20.Report.Findings[0].RuleID != RuleR03QueueContention {
		t.Fatalf("expected R03 at 20 valid turns, got %+v", res20.Report.Findings)
	}

	// Active 48h verification window suppresses advisory R03, but allows critical R01 through!
	inVerify := in
	inVerify.ActiveVerificationCollecting = true
	resVerifyAdv := EvaluateCheckup(inVerify)
	if len(resVerifyAdv.Report.Findings) != 0 {
		t.Fatalf("expected advisory suppressed during active verification, got %+v", resVerifyAdv.Report.Findings)
	}
	inVerify.Window24h.Metrics.OOMStepdownCount = 2
	resVerifyCrit := EvaluateCheckup(inVerify)
	if len(resVerifyCrit.Report.Findings) != 1 || resVerifyCrit.Report.Findings[0].RuleID != RuleR01OOMStepdown {
		t.Fatalf("expected critical R01 to penetrate verification window, got %+v", resVerifyCrit.Report.Findings)
	}
}

func TestMatrixA_All12RulesBoundaryTable(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	tests := []struct {
		name     string
		ruleID   string
		below    func(*EvalInput)
		atThresh func(*EvalInput)
		above    func(*EvalInput)
	}{
		{
			name:   "R01_OOM_STEPDOWN",
			ruleID: RuleR01OOMStepdown,
			below:  func(in *EvalInput) { in.Window24h.Metrics.OOMStepdownCount = 1 },
			atThresh: func(in *EvalInput) {
				in.Window24h.Metrics.OOMStepdownCount = 2
			},
			above: func(in *EvalInput) {
				in.Window24h.Metrics.OOMStepdownCount = 4
			},
		},
		{
			name:   "R02_EXTERNAL_VRAM_CONTENTION",
			ruleID: RuleR02ExternalVRAMContention,
			below: func(in *EvalInput) {
				in.Host.ExternalHolders = []ExternalHolder{{Name: "Chrome", MemoryGB: 4.5}} // 18.75% < 20%
				in.Window24h.Metrics.OOMStepdownCount = 1
			},
			atThresh: func(in *EvalInput) {
				in.Host.ExternalHolders = []ExternalHolder{{Name: "Chrome", MemoryGB: 4.8}} // 20.0%
				in.Window24h.Metrics.OOMStepdownCount = 1
			},
			above: func(in *EvalInput) {
				in.Host.ExternalHolders = []ExternalHolder{{Name: "Xcode", MemoryGB: 7.5}}
				in.Window7d.Metrics.DecodeTokSP50 = f64(20) // 50% of 40 est
			},
		},
		{
			name:   "R03_QUEUE_CONTENTION",
			ruleID: RuleR03QueueContention,
			below: func(in *EvalInput) {
				in.Window7d.Metrics.QueuedMsP95 = f64(2999)
				in.Window7d.QueueYieldCount = 6
			},
			atThresh: func(in *EvalInput) {
				in.Window7d.Metrics.QueuedMsP95 = f64(3000)
				in.Window7d.QueueYieldCount = 5
			},
			above: func(in *EvalInput) {
				in.Window7d.Metrics.QueuedMsP95 = f64(9000)
				in.Window7d.QueueYieldCount = 12
			},
		},
		{
			name:   "R04_KV_CACHE_THRASH",
			ruleID: RuleR04KVCacheThrash,
			below: func(in *EvalInput) {
				in.Window7d.LongPromptTurns = 14
				in.Window7d.Metrics.CacheHitRatePct = f64(20)
			},
			atThresh: func(in *EvalInput) {
				in.Window7d.LongPromptTurns = 15
				in.Window7d.Metrics.CacheHitRatePct = f64(34.9)
			},
			above: func(in *EvalInput) {
				in.Window7d.LongPromptTurns = 20
				in.Window7d.Metrics.CacheHitRatePct = f64(12)
				in.Window7d.KVDegradedCount = 10
			},
		},
		{
			name:   "R05_DECODE_TOO_SLOW_FOR_TIER",
			ruleID: RuleR05DecodeTooSlowForTier,
			below: func(in *EvalInput) {
				in.Window7d.Metrics.DecodeTokSP50 = f64(12.1)
				in.Window7d.Metrics.UserCancelRatePct = 20
			},
			atThresh: func(in *EvalInput) {
				in.Window7d.Metrics.DecodeTokSP50 = f64(11.9)
				in.Window7d.Metrics.UserCancelRatePct = 15
			},
			above: func(in *EvalInput) {
				in.Window7d.Metrics.DecodeTokSP50 = f64(5.0)
				in.Window7d.Metrics.UserCancelRatePct = 35
			},
		},
		{
			name:   "R06_REASONING_BLOAT",
			ruleID: RuleR06ReasoningBloat,
			below: func(in *EvalInput) {
				in.Window7d.ThinkingTurns = 15
				in.Window7d.Metrics.ReasoningTokenRatioPct = f64(64.9)
				in.Window7d.Metrics.TTFTMsP50 = f64(5000)
			},
			atThresh: func(in *EvalInput) {
				in.Window7d.ThinkingTurns = 15
				in.Window7d.Metrics.ReasoningTokenRatioPct = f64(65.0)
				in.Window7d.Metrics.TTFTMsP50 = f64(4000)
			},
			above: func(in *EvalInput) {
				in.Window7d.ThinkingTurns = 25
				in.Window7d.Metrics.ReasoningTokenRatioPct = f64(82.0)
				in.Window7d.Metrics.UserCancelRatePct = 15
			},
		},
		{
			name:   "R07_TTL_TOO_SHORT_COLD_CHURN",
			ruleID: RuleR07TTLTooShortColdChurn,
			below: func(in *EvalInput) {
				in.Window7d.ColdLoadCount = 9
				in.Window7d.Metrics.ColdLoadRatePct = 40
				in.Window7d.ColdLoadMsSum = 9 * 6000
			},
			atThresh: func(in *EvalInput) {
				in.Window7d.ColdLoadCount = 10
				in.Window7d.Metrics.ColdLoadRatePct = 35
				in.Window7d.ColdLoadMsSum = 10 * 5000
			},
			above: func(in *EvalInput) {
				in.Window7d.ColdLoadCount = 18
				in.Window7d.Metrics.ColdLoadRatePct = 60
				in.Window7d.ColdLoadMsSum = 18 * 8000
			},
		},
		{
			name:   "R08_TTL_TOO_LONG_MEM_PRESSURE",
			ruleID: RuleR08TTLTooLongMemPressure,
			below: func(in *EvalInput) {
				in.Host.IdleUnloadTTLSec = 0
				in.Window7d.MemPressureHours = 5
				in.ActiveModel.AvgIdleResidentMinutes = 60
			},
			atThresh: func(in *EvalInput) {
				in.Host.IdleUnloadTTLSec = 0
				in.Window7d.MemPressureHours = 6
				in.ActiveModel.AvgIdleResidentMinutes = 60
			},
			above: func(in *EvalInput) {
				in.Host.IdleUnloadTTLSec = 3600
				in.Host.SwapMB = 6144
				in.ActiveModel.AvgIdleResidentMinutes = 90
			},
		},
		{
			name:   "R09_STANDBY_BG_STARVATION",
			ruleID: RuleR09StandbyBgStarvation,
			below: func(in *EvalInput) {
				in.Window7d.Metrics.StandbyRejectCount = 4
			},
			atThresh: func(in *EvalInput) {
				in.Window7d.Metrics.StandbyRejectCount = 5
			},
			above: func(in *EvalInput) {
				in.Window6h.Metrics.StandbyRejectCount = 6
				in.Window6h.RequestCount = 8
				in.Window7d.Metrics.StandbyRejectCount = 12
			},
		},
		{
			name:   "R10_OMLX_STALL_OR_ERROR_SPIKE",
			ruleID: RuleR10OMLXStallOrErrorSpike,
			below: func(in *EvalInput) {
				in.Window24h.Metrics.OMLXStallCount = 1
				in.Window24h.Metrics.ValidTurns = 10
				in.Window24h.Metrics.ErrorRatePct = 14.9
			},
			atThresh: func(in *EvalInput) {
				in.Window24h.Metrics.OMLXStallCount = 2
			},
			above: func(in *EvalInput) {
				in.Window24h.Metrics.ValidTurns = 20
				in.Window24h.Metrics.ErrorRatePct = 25.0
			},
		},
		{
			name:   "R11_THERMAL_THROTTLE_SUSTAINED",
			ruleID: RuleR11ThermalThrottleSustained,
			below: func(in *EvalInput) {
				in.Window7d.Metrics.ThermalThrottleCount = 2
				in.Window7d.Metrics.DecodeTokSP50 = f64(25)
			},
			atThresh: func(in *EvalInput) {
				in.Window7d.Metrics.ThermalThrottleCount = 3
				in.Window7d.Metrics.DecodeTokSP50 = f64(28) // 30% below 40 est
			},
			above: func(in *EvalInput) {
				in.Host.BenchmarkEnduranceThrottled = true
			},
		},
		{
			name:   "R12_HEADROOM_UPGRADE_OPPORTUNITY",
			ruleID: RuleR12HeadroomUpgradeOpportunity,
			below: func(in *EvalInput) {
				in.Window14d.Metrics.ValidTurns = 39
				in.Window14d.Metrics.DecodeTokSP50 = f64(55)
				in.CatalogModels = []ModelContext{{
					ModelID: "qwen3-8b-q8", GroupID: "qwen3-8b", State: "idle",
					FitsNow: true, BestForHost: true, QualityScore: 92, BitsPerWeight: 8.0,
				}}
			},
			atThresh: func(in *EvalInput) {
				in.Window14d.Metrics.ValidTurns = 40
				in.Window14d.Metrics.DecodeTokSP50 = f64(45)
				in.CatalogModels = []ModelContext{{
					ModelID: "qwen3-8b-q8", GroupID: "qwen3-8b", State: "idle",
					FitsNow: true, BestForHost: true, QualityScore: 88, BitsPerWeight: 8.0,
				}}
			},
			above: func(in *EvalInput) {
				in.Window14d.Metrics.ValidTurns = 80
				in.Window14d.Metrics.DecodeTokSP50 = f64(68)
				in.CatalogModels = []ModelContext{{
					ModelID: "qwen3-8b-q8", GroupID: "qwen3-8b", State: "absent",
					FitsNow: true, BestForHost: true, QualityScore: 94, BitsPerWeight: 8.0,
				}}
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			inBelow := baseEvalInput(now)
			tc.below(&inBelow)
			if hasFindingRule(EvaluateCheckup(inBelow).Report, tc.ruleID) {
				t.Fatalf("%s triggered below threshold", tc.ruleID)
			}
			inAt := baseEvalInput(now)
			tc.atThresh(&inAt)
			if !hasFindingRule(EvaluateCheckup(inAt).Report, tc.ruleID) {
				t.Fatalf("%s did not trigger at threshold", tc.ruleID)
			}
			inAbove := baseEvalInput(now)
			tc.above(&inAbove)
			if !hasFindingRule(EvaluateCheckup(inAbove).Report, tc.ruleID) {
				t.Fatalf("%s did not trigger above threshold", tc.ruleID)
			}
		})
	}
}

func TestMatrixA_R06ForcedThinkingClampAndBYOKManualGuideAndDeterminism(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	// Forced-thinking model (supports only low/medium/high, NOT none): must clamp to "low".
	in := baseEvalInput(now)
	in.ActiveModel.SupportedEfforts = []string{"low", "medium", "high"}
	in.Window7d.ThinkingTurns = 20
	in.Window7d.Metrics.ReasoningTokenRatioPct = f64(75)
	in.Window7d.Metrics.TTFTMsP50 = f64(5000)
	in.TeamHub = &TeamHubContext{
		SystemRoutes: []TeamHubSystemRoute{{
			WorkloadKind: "memory", Mode: "custom", ComputerID: "comp_test_1",
			RuntimeModel: in.ActiveModel.PiModel, RuntimeReasoningEffort: "high",
		}},
	}
	res := EvaluateCheckup(in)
	if len(res.Report.Findings) != 1 || res.Report.Findings[0].RuleID != RuleR06ReasoningBloat {
		t.Fatalf("expected R06 finding, got %+v", res.Report.Findings)
	}
	if res.Report.Findings[0].BenefitParams["target_effort"] != "low" {
		t.Fatalf("expected forced-thinking effort clamped to low, got %v", res.Report.Findings[0].BenefitParams["target_effort"])
	}

	// BYOK Ollama read-only engine knob auto-degrades to manual_guide with exact command.
	inBYOK := baseEvalInput(now)
	inBYOK.EngineKind = EngineKindOllama
	inBYOK.Window7d.Metrics.QueuedMsP95 = f64(4500)
	inBYOK.Window7d.QueueYieldCount = 8
	resBYOK := EvaluateCheckup(inBYOK)
	if len(resBYOK.Report.Findings) != 1 || resBYOK.Report.Findings[0].ActionKind != ActionKindManualGuide || resBYOK.Report.Findings[0].Writable {
		t.Fatalf("expected BYOK R03 degraded to manual_guide, got %+v", resBYOK.Report.Findings)
	}
	if len(resBYOK.Report.Findings[0].ManualCommands) == 0 {
		t.Fatal("expected exact manual_commands for BYOK manual_guide")
	}

	// 100x byte-for-byte determinism check + non-null JSON slice verification.
	firstBytes, err := json.Marshal(res.Report)
	if err != nil {
		t.Fatalf("marshal report: %v", err)
	}
	if bytes.Contains(firstBytes, []byte(`"findings":null`)) || bytes.Contains(firstBytes, []byte(`"secondary_findings":null`)) ||
		bytes.Contains(firstBytes, []byte(`"param_diffs":null`)) || bytes.Contains(firstBytes, []byte(`"manual_commands":null`)) {
		t.Fatalf("found null array in marshaled report JSON: %s", string(firstBytes))
	}
	for i := 0; i < 100; i++ {
		nextBytes, _ := json.Marshal(EvaluateCheckup(in).Report)
		if !bytes.Equal(firstBytes, nextBytes) {
			t.Fatalf("non-deterministic output on iteration %d", i)
		}
	}
}

func TestMatrixA_ConflictResolutionAndTop3Ranking(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	// 1) R01_OOM + R07_TTL_TOO_SHORT -> R07 suppressed.
	// 2) R01 (conc=1) + R03 (conc=2 from conc=3) -> converged to conc=1 with evidence_rule_ids=[R01, R03].
	// 3) Any pathology suppresses R12.
	in := baseEvalInput(now)
	in.ActiveModel.Concurrency = 3
	in.Window24h.Metrics.OOMStepdownCount = 3
	in.Window7d.Metrics.QueuedMsP95 = f64(4500)
	in.Window7d.QueueYieldCount = 8
	in.Window7d.ColdLoadCount = 15
	in.Window7d.Metrics.ColdLoadRatePct = 50
	in.Window7d.ColdLoadMsSum = 15 * 6000
	in.Window14d.Metrics.ValidTurns = 60
	in.Window14d.Metrics.DecodeTokSP50 = f64(60)
	in.CatalogModels = []ModelContext{{
		ModelID: "qwen3-8b-q8", GroupID: "qwen3-8b", State: "idle",
		FitsNow: true, BestForHost: true, QualityScore: 95, BitsPerWeight: 8.0,
	}}
	res := EvaluateCheckup(in)
	if hasFindingRule(res.Report, RuleR07TTLTooShortColdChurn) {
		t.Fatal("R07 must be suppressed when R01 OOM is active")
	}
	if hasFindingRule(res.Report, RuleR12HeadroomUpgradeOpportunity) {
		t.Fatal("R12 must be suppressed when any pathology R01..R11 is active")
	}
	var r01 *Finding
	for i := range res.Report.Findings {
		if res.Report.Findings[i].RuleID == RuleR01OOMStepdown {
			r01 = &res.Report.Findings[i]
			break
		}
	}
	if r01 == nil {
		t.Fatal("expected R01 in top findings")
	}
	if !slices.Contains(r01.EvidenceRuleIDs, RuleR03QueueContention) {
		t.Fatalf("expected R01 evidence_rule_ids to include merged R03, got %v", r01.EvidenceRuleIDs)
	}
	for _, d := range r01.ParamDiffs {
		if d.KnobKey == KnobMaxConcurrencyPrefix+in.ActiveModel.ModelID && d.AfterValue != "1" {
			t.Fatalf("expected conservative convergence max_concurrency=1, got %s", d.AfterValue)
		}
	}

	// 4) R05 + R06 at high decode speed (>= 20 tok/s) -> only R06 emitted.
	inFast := baseEvalInput(now)
	inFast.Window7d.Metrics.DecodeTokSP50 = f64(22) // >= 20 tok/s, < 55% of 60 est lighter
	inFast.Window7d.Metrics.UserCancelRatePct = 20
	inFast.Window7d.ThinkingTurns = 20
	inFast.Window7d.Metrics.ReasoningTokenRatioPct = f64(75)
	inFast.Window7d.Metrics.TTFTMsP50 = f64(5000)
	inFast.CatalogModels = []ModelContext{{
		ModelID: "qwen3-4b-q4", GroupID: "qwen3-8b", State: "idle", EstimatedTokS: 60, BitsPerWeight: 3.0,
	}}
	resFast := EvaluateCheckup(inFast)
	if hasFindingRule(resFast.Report, RuleR05DecodeTooSlowForTier) {
		t.Fatal("R05 must be suppressed when decode_tok_s >= 20 and R06 reasoning bloat is present")
	}
	if !hasFindingRule(resFast.Report, RuleR06ReasoningBloat) {
		t.Fatal("expected R06 to remain active")
	}

	// 5) 6+ rules hit simultaneously -> Top 3 in findings, rest in secondary_findings.
	inSix := baseEvalInput(now)
	inSix.Window24h.Metrics.OOMStepdownCount = 3
	inSix.Window24h.Metrics.OMLXStallCount = 3
	inSix.Window6h.Metrics.StandbyRejectCount = 6
	inSix.Window6h.RequestCount = 7
	inSix.Window7d.Metrics.StandbyRejectCount = 10
	inSix.Window7d.Metrics.QueuedMsP95 = f64(5000)
	inSix.Window7d.QueueYieldCount = 8
	inSix.Window7d.LongPromptTurns = 20
	inSix.Window7d.Metrics.CacheHitRatePct = f64(15)
	inSix.Window7d.ThinkingTurns = 20
	inSix.Window7d.Metrics.ReasoningTokenRatioPct = f64(80)
	inSix.Window7d.Metrics.TTFTMsP50 = f64(5000)
	inSix.Window7d.Metrics.ThermalThrottleCount = 5
	inSix.Host.BenchmarkEnduranceThrottled = true
	inSix.Host.ExternalHolders = []ExternalHolder{{Name: "Game", MemoryGB: 8}}
	resSix := EvaluateCheckup(inSix)
	if len(resSix.Report.Findings) != 3 {
		t.Fatalf("expected exactly 3 top findings, got %d", len(resSix.Report.Findings))
	}
	if len(resSix.Report.SecondaryFindings) < 2 {
		t.Fatalf("expected remaining findings folded into secondary_findings, got %d", len(resSix.Report.SecondaryFindings))
	}
}

type blockingTransport struct {
	calls atomic.Int64
}

func (b *blockingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	b.calls.Add(1)
	return nil, errors.New("outbound HTTP forbidden during local health checkup")
}

func TestMatrixA_ZeroOutboundNetworkProof(t *testing.T) {
	blocker := &blockingTransport{}
	orig := http.DefaultTransport
	http.DefaultTransport = blocker
	t.Cleanup(func() { http.DefaultTransport = orig })

	clock := newFakeClock(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	svc, err := NewService(ServiceOptions{
		DBPath:        filepath.Join(t.TempDir(), "local-health.sqlite"),
		ComputerID:    "comp_airgap",
		ComputerName:  "Airgap Mac",
		Now:           clock.Now,
		DisableTicker: true,
	})
	if err != nil {
		t.Fatalf("new service: %v", err)
	}
	defer func() { _ = svc.Close() }()

	for i := 0; i < 22; i++ {
		q := uint64(4500)
		svc.Recorder().RecordResponse(ResponseSample{
			Timestamp: clock.Now().Add(-time.Duration(i+1) * time.Hour),
			ModelID:   "m1", Engine: "omlx", PromptTokens: 500, CompletionTokens: 120,
			DecodeTokS: f64(18), QueueWaitMs: &q,
		})
	}
	svc.Recorder().Flush()
	svc.EvaluateBackgroundTick(t.Context(), TriggerPeriodic)
	if _, err := svc.RunCheckup(t.Context(), "comp_airgap", true, nil); err != nil {
		t.Fatalf("run checkup: %v", err)
	}
	if _, err := svc.Overview(t.Context(), "comp_airgap", true, nil); err != nil {
		t.Fatalf("overview: %v", err)
	}
	if _, err := svc.Summary(t.Context(), "comp_airgap"); err != nil {
		t.Fatalf("summary: %v", err)
	}
	if blocker.calls.Load() != 0 {
		t.Fatalf("expected 0 outbound HTTP calls (0 B), got %d", blocker.calls.Load())
	}
}

func TestR06EffortTuningPreservesCustomTemperatureAndFormatsDriftSummary(t *testing.T) {
	now := time.Date(2026, 12, 22, 6, 0, 0, 0, time.UTC)
	in := baseEvalInput(now)
	in.ActiveModel.SupportedEfforts = []string{"none", "low", "medium", "high"}
	in.Window7d.ThinkingTurns = 20
	in.Window7d.Metrics.ReasoningTokenRatioPct = f64(75)
	in.Window7d.Metrics.TTFTMsP50 = f64(5000)
	in.TeamHub = &TeamHubContext{
		SystemRoutes: []TeamHubSystemRoute{{
			WorkloadKind:           "memory",
			Mode:                   "custom",
			ComputerID:             "comp_test_1",
			LocalRuntimeType:       "pi",
			RuntimeModel:           in.ActiveModel.PiModel,
			RuntimeReasoningEffort: "high",
			RuntimeTemperature:     f64(0.42),
		}},
	}
	res := EvaluateCheckup(in)
	if len(res.Report.Findings) != 1 || res.Report.Findings[0].RuleID != RuleR06ReasoningBloat {
		t.Fatalf("expected R06 finding, got %+v", res.Report.Findings)
	}
	steps := res.FindingPlans[res.Report.Findings[0].FindingID]
	if len(steps) != 1 {
		t.Fatalf("expected 1 mutation step, got %d", len(steps))
	}
	step := steps[0]
	if step.Payload["runtime_temperature"] != 0.42 {
		t.Fatalf("step.Payload[runtime_temperature] = %v, want 0.42", step.Payload["runtime_temperature"])
	}
	if step.BeforeValue != "custom:"+in.ActiveModel.PiModel+"@high|temp=0.42" {
		t.Fatalf("step.BeforeValue = %q, want temp=0.42 suffix", step.BeforeValue)
	}
	if step.AfterValue != "custom:"+in.ActiveModel.PiModel+"@none|temp=0.42" {
		t.Fatalf("step.AfterValue = %q, want temp=0.42 suffix", step.AfterValue)
	}
}

func hasFindingRule(r Report, ruleID string) bool {
	for _, f := range append(append([]Finding(nil), r.Findings...), r.SecondaryFindings...) {
		if f.RuleID == ruleID {
			return true
		}
	}
	return false
}
