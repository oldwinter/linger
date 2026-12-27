package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	telemetrypkg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeTunableLibrary struct {
	mu          sync.Mutex
	snap        wire.LocalModelsSnapshot
	ttl         time.Duration
	maxConc     map[string]int
	quietMs     *uint64
	standby     string
	loaded      bool
	willLoad    bool
	loadDelay   time.Duration
	ensureCalls int
}

func (f *fakeTunableLibrary) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (f *fakeTunableLibrary) Refresh(context.Context) wire.LocalModelsSnapshot { return f.snap }
func (f *fakeTunableLibrary) EnsureLoaded(_ context.Context, _ string) error {
	f.mu.Lock()
	f.ensureCalls++
	d := f.loadDelay
	f.loaded = true
	f.willLoad = false
	f.mu.Unlock()
	if d > 0 {
		time.Sleep(d)
	}
	return nil
}
func (f *fakeTunableLibrary) WillLoad(string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.willLoad
}
func (f *fakeTunableLibrary) IsStandbyModel(string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return !f.loaded
}
func (f *fakeTunableLibrary) IsLoadedHealthy(context.Context, string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.loaded
}
func (f *fakeTunableLibrary) AcquireUse(string) func()                 { return func() {} }
func (f *fakeTunableLibrary) PiModelContextWindow(string) int          { return 32768 }
func (f *fakeTunableLibrary) PiModelEffectiveContextWindow(string) int { return 32768 }
func (f *fakeTunableLibrary) ResolvePiModel(string) localmodels.PiModelBinding {
	return localmodels.PiModelBinding{}
}

func (f *fakeTunableLibrary) Snapshot() *wire.LocalModelsSnapshot {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := f.snap
	cp.ForegroundQuietMs = f.quietMs
	cp.StandbyPolicy = f.standby
	return &cp
}
func (f *fakeTunableLibrary) IdleUnloadTTL() time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ttl
}
func (f *fakeTunableLibrary) SetIdleUnloadTTL(d time.Duration) {
	f.mu.Lock()
	f.ttl = d
	f.mu.Unlock()
}
func (f *fakeTunableLibrary) SetMaxConcurrencyOverride(modelID string, limit int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.maxConc == nil {
		f.maxConc = make(map[string]int)
	}
	if limit <= 0 {
		delete(f.maxConc, modelID)
	} else {
		f.maxConc[modelID] = limit
	}
}
func (f *fakeTunableLibrary) MaxConcurrencyOverride(modelID string) (int, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.maxConc[modelID]
	return v, ok
}
func (f *fakeTunableLibrary) SetForegroundQuietMs(ms *uint64) {
	f.mu.Lock()
	f.quietMs = ms
	f.mu.Unlock()
}
func (f *fakeTunableLibrary) ForegroundQuietMs() *uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.quietMs
}
func (f *fakeTunableLibrary) SetStandbyPolicy(policy string) error {
	f.mu.Lock()
	f.standby = policy
	f.mu.Unlock()
	return nil
}
func (f *fakeTunableLibrary) StandbyPolicy() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.standby
}
func (f *fakeTunableLibrary) OMLXBackend() *localmodels.OMLXBackend { return nil }

type captureStream struct {
	mu     sync.Mutex
	events []protocol.Event
}

func (s *captureStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, nil
}
func (s *captureStream) Send(_ context.Context, ev protocol.Event) error {
	s.mu.Lock()
	s.events = append(s.events, ev)
	s.mu.Unlock()
	return nil
}
func (s *captureStream) Close() error { return nil }
func (s *captureStream) lastEvent() (protocol.Event, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.events) == 0 {
		return protocol.Event{}, false
	}
	return s.events[len(s.events)-1], true
}

type stubInvoker struct {
	res provider.ModelInvokeResult
}

func (s stubInvoker) Invoke(context.Context, provider.ModelInvokeRequest) provider.ModelInvokeResult {
	return s.res
}
func (s stubInvoker) Close() {}

func TestMatrixC_All9LocalHealthControlActionsAndTwoPhaseSaga(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	conc := uint64(3)
	lib := &fakeTunableLibrary{
		ttl:    600 * time.Second,
		loaded: true,
		snap: wire.LocalModelsSnapshot{
			Available: true,
			Host:      &wire.LocalModelHost{Platform: "darwin", Arch: "arm64", RamTotalBytes: 24 << 30},
			Pools:     []wire.LocalModelPool{{ID: "unified", Kind: "unified", TotalBytes: 24 << 30, UsedBytes: 12 << 30}},
			Models: []wire.LocalModel{{
				ID: "qwen3-8b", PiModel: "localmodels-lib/qwen3-8b", Name: "Qwen3 8B",
				Engine: "llama.cpp", State: "loaded", ContextTokens: 32768, Concurrency: &conc,
			}},
		},
	}
	collector := telemetrypkg.NewCollector(telemetrypkg.Options{
		PerfRollupPath: filepath.Join(stateDir, "telemetry", "perf-rollup.sqlite"),
	})
	defer func() { _ = collector.Close() }()

	d := &Daemon{
		computerID:          "comp_ctrl_1",
		displayName:         "Studio Mac",
		stateDirectory:      stateDir,
		localModelsStateDir: filepath.Join(stateDir, "local-models"),
		localModels:         lib,
		systemTelemetry:     collector,
		telemetryTracker:    collector.Tracker(),
		localAiControl:      NewLocalAiController("comp_ctrl_1"),
		now:                 time.Now,
	}
	if err := d.InitLocalHealth(collector); err != nil {
		t.Fatalf("InitLocalHealth: %v", err)
	}
	defer d.CloseLocalHealth()

	// Seed 22 turns with high queue wait to trigger R03_QUEUE_CONTENTION.
	now := time.Now()
	q := uint64(4500)
	for i := 0; i < 22; i++ {
		d.LocalHealth().Recorder().RecordResponse(localhealth.ResponseSample{
			Timestamp: now.Add(-time.Duration(i+1) * time.Hour),
			ModelID:   "qwen3-8b", Engine: "llama.cpp", WorkloadGroup: localhealth.WorkloadInteractive,
			PromptTokens: 400, CompletionTokens: 120, QueueWaitMs: &q,
		})
	}
	d.LocalHealth().Recorder().Flush()

	ctrl := d.LocalAiControl()
	execAction := func(action string, payload any) (map[string]any, error) {
		raw, _ := json.Marshal(payload)
		return ctrl.ExecuteContext(context.Background(), action, raw)
	}

	// 1. local_health_summary
	sumData, err := execAction("local_health_summary", map[string]any{"computer_id": "comp_ctrl_1"})
	if err != nil || sumData["computer_id"] != "comp_ctrl_1" {
		t.Fatalf("summary failed: data=%v err=%v", sumData, err)
	}
	// 2. local_health_overview
	ovData, err := execAction("local_health_overview", map[string]any{"computer_id": "comp_ctrl_1", "viewer_is_owner": true})
	if err != nil || ovData["supported"] != true {
		t.Fatalf("overview failed: data=%v err=%v", ovData, err)
	}
	// 3. local_health_run_checkup
	runData, err := execAction("local_health_run_checkup", map[string]any{"computer_id": "comp_ctrl_1", "force": true})
	if err != nil {
		t.Fatalf("run_checkup failed: %v", err)
	}
	repMap := runData["report"].(map[string]any)
	reportID := repMap["report_id"].(string)
	findings := repMap["findings"].([]any)
	if len(findings) == 0 {
		t.Fatalf("expected R03 finding from run_checkup, got %+v", repMap)
	}
	findingID := findings[0].(map[string]any)["finding_id"].(string)

	// 4. local_health_prepare_apply
	prepData, err := execAction("local_health_prepare_apply", map[string]any{
		"computer_id":     "comp_ctrl_1",
		"report_id":       reportID,
		"finding_ids":     []string{findingID},
		"idempotency_key": "idem-ctrl-1",
	})
	if err != nil {
		t.Fatalf("prepare_apply failed: %v", err)
	}
	snapID := prepData["snapshot"].(map[string]any)["snapshot_id"].(string)

	// 5. local_health_apply_daemon
	applyData, err := execAction("local_health_apply_daemon", map[string]any{
		"computer_id": "comp_ctrl_1", "snapshot_id": snapID,
	})
	if err != nil || len(applyData["applied_daemon_keys"].([]any)) == 0 {
		t.Fatalf("apply_daemon failed: data=%v err=%v", applyData, err)
	}
	if qPtr := lib.ForegroundQuietMs(); qPtr == nil || *qPtr != 60000 {
		t.Fatalf("expected live Library foreground_quiet_ms=60000 after apply, got %v", qPtr)
	}

	// 6. local_health_finalize_snapshot
	finData, err := execAction("local_health_finalize_snapshot", map[string]any{
		"computer_id": "comp_ctrl_1", "snapshot_id": snapID, "outcome": "succeeded",
	})
	if err != nil || finData["verification"] == nil {
		t.Fatalf("finalize_snapshot failed: data=%v err=%v", finData, err)
	}

	// 7. local_health_rollback_daemon (prepare_and_apply_daemon + finalize)
	rb1, err := execAction("local_health_rollback_daemon", map[string]any{
		"computer_id": "comp_ctrl_1", "snapshot_id": snapID, "idempotency_key": "rb-ctrl-1",
		"phase": "prepare_and_apply_daemon",
	})
	if err != nil || len(rb1["restored_daemon_keys"].([]any)) == 0 {
		t.Fatalf("rollback prepare failed: data=%v err=%v", rb1, err)
	}
	rb2, err := execAction("local_health_rollback_daemon", map[string]any{
		"computer_id": "comp_ctrl_1", "snapshot_id": snapID, "idempotency_key": "rb-ctrl-1",
		"phase": "finalize", "reason": "user_manual",
	})
	if err != nil || rb2["snapshot"].(map[string]any)["status"] != "rolled_back" {
		t.Fatalf("rollback finalize failed: data=%v err=%v", rb2, err)
	}
	if lib.ForegroundQuietMs() != nil {
		t.Fatalf("expected foreground_quiet_ms restored to nil after rollback, got %v", *lib.ForegroundQuietMs())
	}

	// 8. local_health_dismiss
	disData, err := execAction("local_health_dismiss", map[string]any{
		"computer_id": "comp_ctrl_1", "report_id": reportID, "action": "snooze", "snooze_days": 7,
	})
	if err != nil || disData["ok"] != true || disData["report_status"] != "snoozed" {
		t.Fatalf("dismiss failed: data=%v err=%v", disData, err)
	}

	// 9. local_health_policy_update
	polData, err := execAction("local_health_policy_update", map[string]any{
		"computer_id": "comp_ctrl_1", "periodic_interval_hours": 72,
	})
	if err != nil || polData["policy"].(map[string]any)["periodic_interval_hours"] != float64(72) {
		t.Fatalf("policy_update failed: data=%v err=%v", polData, err)
	}

	// Verify classifyLocalAiControlError preserves structured conflict code & JSON message.
	cCode, cMsg, _ := classifyLocalAiControlError(&localhealth.ConflictError{
		ConflictCode: localhealth.ConflictManualDriftDetected,
		DriftedKeys:  []string{localhealth.KnobIdleUnloadTTLSec},
		Message:      "drifted",
	})
	if cCode != "MANUAL_DRIFT_DETECTED" {
		t.Fatalf("expected MANUAL_DRIFT_DETECTED, got %s", cCode)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(cMsg), &parsed); err != nil || parsed["conflict_code"] != "MANUAL_DRIFT_DETECTED" {
		t.Fatalf("expected conflict JSON in error message, got %q", cMsg)
	}
}

func TestMatrixC_StandbyFailureCodeGatingTelemetryAndColdLoad(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	lib := &fakeTunableLibrary{
		loaded:   false, // standby!
		willLoad: true,
		snap: wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{{
				ID: "qwen3-8b", PiModel: "localmodels-lib/qwen3-8b", Name: "Qwen3 8B",
				Engine: "llama.cpp", State: "idle",
			}},
		},
	}
	collector := telemetrypkg.NewCollector(telemetrypkg.Options{
		PerfRollupPath: filepath.Join(stateDir, "telemetry", "perf-rollup.sqlite"),
	})
	defer func() { _ = collector.Close() }()

	stream := &captureStream{}
	d := &Daemon{
		computerID:        "comp_standby_1",
		stateDirectory:    stateDir,
		localModels:       lib,
		systemTelemetry:   collector,
		telemetryTracker:  collector.Tracker(),
		localAiControl:    NewLocalAiController("comp_standby_1"),
		modelInvoker:      stubInvoker{res: provider.ModelInvokeResult{Outcome: provider.ModelInvokeFailed, Reason: "boom"}},
		modelInvokes:      make(map[string]*modelInvoke),
		locallyStopped:    make(map[string]bool),
		activeOperations:  make(map[string]*activeOperation),
		now:               time.Now,
		localModelsStream: transport.Stream(stream),
	}
	if err := d.InitLocalHealth(collector); err != nil {
		t.Fatalf("InitLocalHealth: %v", err)
	}
	defer d.CloseLocalHealth()

	// 1. LocalModelsSnapshot feature gating for local_health_tuning.
	quiet := uint64(60000)
	snap := wire.LocalModelsSnapshot{Available: true, ForegroundQuietMs: &quiet, StandbyPolicy: "wake_on_demand"}
	d.localHealthTuning.Store(false)
	d.PublishLocalModels(snap)
	evNoFeat, ok := stream.lastEvent()
	if !ok {
		t.Fatal("expected published snapshot")
	}
	var frameNoFeat wire.RunnerLocalModels
	_ = json.Unmarshal(evNoFeat.Payload, &frameNoFeat)
	if frameNoFeat.LocalModels.ForegroundQuietMs != nil || frameNoFeat.LocalModels.StandbyPolicy != "" {
		t.Fatalf("expected foreground_quiet_ms and standby_policy stripped without local_health_tuning feature, got %+v", frameNoFeat.LocalModels)
	}

	d.localHealthTuning.Store(true)
	d.PublishLocalModels(snap)
	evWithFeat, _ := stream.lastEvent()
	var frameWithFeat wire.RunnerLocalModels
	_ = json.Unmarshal(evWithFeat.Payload, &frameWithFeat)
	if frameWithFeat.LocalModels.ForegroundQuietMs == nil || *frameWithFeat.LocalModels.ForegroundQuietMs != 60000 ||
		frameWithFeat.LocalModels.StandbyPolicy != "wake_on_demand" {
		t.Fatalf("expected foreground_quiet_ms & standby_policy preserved with local_health_tuning, got %+v", frameWithFeat.LocalModels)
	}

	// 2. Standby model_invoke with wake_local_model=false:
	//    - WITHOUT model_invoke_failure_code feature -> failure_code omitted.
	//    - WITH model_invoke_failure_code feature -> failure_code == "local_model_standby" (NOT computer_offline!).
	//    - Records standby_reject_count in local-health.sqlite!
	for idx, enableFeat := range []bool{false, true} {
		d.modelInvokeFailureCode.Store(enableFeat)
		wakeFalse := false
		cmdPayload, _ := json.Marshal(map[string]any{
			"invoke_id":        "inv-standby-" + string(rune('a'+idx)),
			"model":            "localmodels-lib/qwen3-8b",
			"mode":             "text",
			"reasoning_effort": "low",
			"input":            "summarize memory",
			"wake_local_model": wakeFalse,
		})
		cmd := protocol.Command{
			CommandID: "cmd-1", RunnerID: "comp_standby_1", RuntimeType: "pi", Payload: cmdPayload,
		}
		if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
			t.Fatalf("handleModelInvoke: %v", err)
		}
		d.preparationWG.Wait()
		ev, _ := stream.lastEvent()
		var body map[string]any
		_ = json.Unmarshal(ev.Payload, &body)
		if body["outcome"] != "unavailable" {
			t.Fatalf("expected unavailable outcome, got %v", body["outcome"])
		}
		if !enableFeat {
			if _, exists := body["failure_code"]; exists {
				t.Fatalf("failure_code leaked without model_invoke_failure_code feature: %v", body)
			}
		} else {
			if body["failure_code"] != "local_model_standby" {
				t.Fatalf("expected failure_code=local_model_standby, got %v", body["failure_code"])
			}
		}
	}

	// 3. Cold load duration recorded on ensureLocalModel when willLoad==true.
	lib.loadDelay = 5 * time.Millisecond
	if _, err := d.ensureLocalModel(context.Background(), "pi", "localmodels-lib/qwen3-8b"); err != nil {
		t.Fatalf("ensureLocalModel: %v", err)
	}

	// 4. Failed model_invoke wires Collector.RecordModelError (no longer dead code!) and localhealth error_count!
	d.modelInvokeFailureCode.Store(true)
	failPayload, _ := json.Marshal(map[string]any{
		"invoke_id": "inv-fail-1", "model": "localmodels-lib/qwen3-8b", "mode": "text",
		"reasoning_effort": "low", "input": "hello world",
	})
	_ = d.handleModelInvoke(context.Background(), stream, protocol.Command{
		CommandID: "cmd-fail", RunnerID: "comp_standby_1", RuntimeType: "pi", Payload: failPayload,
	})
	d.preparationWG.Wait()

	// 5. Terminal user cancel vs scheduler yield separation.
	d.recordHealthTerminal("localmodels-lib/qwen3-8b", "llama.cpp", localhealth.WorkloadInteractive, false, true, false)
	d.recordHealthTerminal("localmodels-lib/qwen3-8b", "llama.cpp", localhealth.WorkloadInteractive, false, false, true)
	d.LocalHealth().Recorder().Flush()

	agg, err := d.LocalHealth().Store().ComputeWindowAggregate(time.Now().Add(-time.Hour).UnixMilli(), time.Now().Add(time.Hour).UnixMilli(), "localmodels-lib/qwen3-8b")
	if err != nil {
		t.Fatalf("compute agg: %v", err)
	}
	if agg.Metrics.StandbyRejectCount != 2 {
		t.Fatalf("expected standby_reject_count=2, got %d", agg.Metrics.StandbyRejectCount)
	}
	if agg.ColdLoadCount != 1 {
		t.Fatalf("expected cold_load_count=1, got %d", agg.ColdLoadCount)
	}
	if agg.ErrorCount != 1 {
		t.Fatalf("expected error_count=1, got %d", agg.ErrorCount)
	}
	if agg.UserCancelCount != 1 {
		t.Fatalf("expected user_cancel_count=1 (excluding yield), got %d", agg.UserCancelCount)
	}

	rollup, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary: %v", err)
	}
	if len(rollup.Models) == 0 || rollup.Models[0].ErrorCount < 1 {
		t.Fatalf("expected Collector.RecordModelError persisted into perf-rollup.sqlite, got %+v", rollup.Models)
	}
	_ = errors.New("compile check")
}

func TestCrossLayerRoundtrip_DaemonHealthSagaVerificationDriftSkipAndCompensate(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	baseNow := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	curNow := baseNow
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curNow
	}
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		curNow = curNow.Add(d)
		clockMu.Unlock()
	}

	conc := uint64(3)
	lib := &fakeTunableLibrary{
		ttl:    600 * time.Second,
		loaded: true,
		snap: wire.LocalModelsSnapshot{
			Available: true,
			Host:      &wire.LocalModelHost{Platform: "darwin", Arch: "arm64", RamTotalBytes: 24 << 30},
			Pools:     []wire.LocalModelPool{{ID: "unified", Kind: "unified", TotalBytes: 24 << 30, UsedBytes: 12 << 30}},
			Models: []wire.LocalModel{{
				ID: "qwen3-8b", PiModel: "localmodels-lib/qwen3-8b", Name: "Qwen3 8B",
				Engine: "llama.cpp", State: "loaded", ContextTokens: 32768, Concurrency: &conc,
			}},
		},
	}
	collector := telemetrypkg.NewCollector(telemetrypkg.Options{
		PerfRollupPath: filepath.Join(stateDir, "telemetry", "perf-rollup.sqlite"),
	})
	defer func() { _ = collector.Close() }()

	d := &Daemon{
		computerID:          "comp_xround_1",
		displayName:         "Studio Mac",
		stateDirectory:      stateDir,
		localModelsStateDir: filepath.Join(stateDir, "local-models"),
		localModels:         lib,
		systemTelemetry:     collector,
		telemetryTracker:    collector.Tracker(),
		localAiControl:      NewLocalAiController("comp_xround_1"),
		now:                 nowFn,
	}
	if err := d.InitLocalHealth(collector); err != nil {
		t.Fatalf("InitLocalHealth: %v", err)
	}
	defer d.CloseLocalHealth()

	// Seed 24 baseline turns with both high queue wait (R03) and high reasoning bloat (R06).
	qWait := uint64(4500)
	baseTTFT := 5000.0
	baseDecode := 35.0
	for i := 0; i < 24; i++ {
		d.LocalHealth().Recorder().RecordResponse(localhealth.ResponseSample{
			Timestamp:        baseNow.Add(-time.Duration(i+1) * time.Hour),
			ModelID:          "qwen3-8b",
			Engine:           "llama.cpp",
			WorkloadGroup:    localhealth.WorkloadInteractive,
			PromptTokens:     500,
			CompletionTokens: 150,
			ReasoningTokens:  500, // 500/(500+150) = 76.9% reasoning ratio -> R06
			TTFTMs:           &baseTTFT,
			DecodeTokS:       &baseDecode,
			QueueWaitMs:      &qWait,
		})
	}
	d.LocalHealth().Recorder().Flush()

	ctrl := d.LocalAiControl()
	execAction := func(action string, payload any) (map[string]any, error) {
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal %s: %v", action, err)
		}
		return ctrl.ExecuteContext(context.Background(), action, raw)
	}

	teamhubCtx := map[string]any{
		"system_routes": []map[string]any{
			{
				"workload_kind":            "memory",
				"mode":                     "follow_another_me",
				"computer_id":              "comp_xround_1",
				"local_runtime_type":       "pi",
				"runtime_model":            "",
				"runtime_reasoning_effort": "high",
			},
		},
		"agents": []map[string]any{
			{
				"agent_id":                 "ag_1",
				"name":                     "Another Me",
				"runtime_type":             "pi",
				"runtime_model":            "localmodels-lib/qwen3-8b",
				"runtime_reasoning_effort": "high",
				"configuration_revision":   3,
				"busy":                     false,
			},
		},
		"fallback_cloud_route": map[string]any{"available": false},
	}

	// 1. Run checkup -> expect both R03 (daemon) and R06 (teamhub) findings.
	runData, err := execAction("local_health_run_checkup", map[string]any{
		"computer_id":     "comp_xround_1",
		"force":           true,
		"teamhub_context": teamhubCtx,
	})
	if err != nil {
		t.Fatalf("run_checkup: %v", err)
	}
	repMap := runData["report"].(map[string]any)
	reportID := repMap["report_id"].(string)
	var r03ID, r06ID string
	for _, rawFinding := range repMap["findings"].([]any) {
		f := rawFinding.(map[string]any)
		switch f["rule_id"].(string) {
		case localhealth.RuleR03QueueContention:
			r03ID = f["finding_id"].(string)
		case localhealth.RuleR06ReasoningBloat:
			r06ID = f["finding_id"].(string)
			// Verify R06 route ParamDiff AfterValue matches TeamHub formatSystemRouteSummary!
			for _, rawDiff := range f["param_diffs"].([]any) {
				diff := rawDiff.(map[string]any)
				if diff["knob_key"] == "teamhub.system_route:memory" &&
					diff["after_value"] != "custom:localmodels-lib/qwen3-8b@none" {
					t.Fatalf("R06 route after_value drift risk: got %v", diff["after_value"])
				}
			}
		}
	}
	if r03ID == "" || r06ID == "" {
		t.Fatalf("expected both R03 and R06 findings, got r03=%q r06=%q", r03ID, r06ID)
	}

	// 2. Prepare apply for both R03 + R06 -> check Daemon + TeamHub steps alignment.
	prepData, err := execAction("local_health_prepare_apply", map[string]any{
		"computer_id":     "comp_xround_1",
		"report_id":       reportID,
		"finding_ids":     []string{r03ID, r06ID},
		"idempotency_key": "idem-xround-1",
		"teamhub_before_state": map[string]any{
			"system_routes": map[string]any{"memory": map[string]any{"workload_kind": "memory", "mode": "follow_another_me"}},
			"agents":        map[string]any{"ag_1": map[string]any{"agent_id": "ag_1", "runtime_type": "pi", "runtime_model": "localmodels-lib/qwen3-8b", "runtime_reasoning_effort": "high"}},
		},
	})
	if err != nil {
		t.Fatalf("prepare_apply: %v", err)
	}
	snapID := prepData["snapshot"].(map[string]any)["snapshot_id"].(string)
	teamhubSteps := prepData["teamhub_steps"].([]any)
	foundAgentEffortPayload := false
	for _, rawStep := range teamhubSteps {
		st := rawStep.(map[string]any)
		if st["knob_key"] == "teamhub.agent_reasoning_effort:ag_1" {
			payload := st["payload"].(map[string]any)
			if payload["runtime_reasoning_effort"] != "medium" {
				t.Fatalf("expected payload.runtime_reasoning_effort=medium, got %+v", payload)
			}
			foundAgentEffortPayload = true
		}
	}
	if !foundAgentEffortPayload {
		t.Fatalf("expected teamhub.agent_reasoning_effort:ag_1 step, got %+v", teamhubSteps)
	}

	// 3. Apply daemon + finalize succeeded.
	if _, err := execAction("local_health_apply_daemon", map[string]any{
		"computer_id": "comp_xround_1", "snapshot_id": snapID,
	}); err != nil {
		t.Fatalf("apply_daemon: %v", err)
	}
	finData, err := execAction("local_health_finalize_snapshot", map[string]any{
		"computer_id": "comp_xround_1",
		"snapshot_id": snapID,
		"outcome":     "succeeded",
		"teamhub_after_state": map[string]any{
			"system_routes": map[string]any{"memory": map[string]any{"workload_kind": "memory", "mode": "custom", "runtime_model": "localmodels-lib/qwen3-8b", "runtime_reasoning_effort": "none"}},
		},
	})
	if err != nil || finData["verification"] == nil {
		t.Fatalf("finalize_snapshot: data=%v err=%v", finData, err)
	}
	// Reflect the applied TeamHub state in subsequent overview polls so P2-7 drift detection
	// accurately sees no external manual config edit during the 48h verification window.
	teamhubCtx["system_routes"] = []map[string]any{
		{"workload_kind": "memory", "mode": "custom", "runtime_model": "localmodels-lib/qwen3-8b", "runtime_reasoning_effort": "none"},
	}
	teamhubCtx["agents"] = []map[string]any{
		{
			"agent_id":                 "ag_1",
			"name":                     "Local Worker",
			"runtime_type":             "pi",
			"runtime_model":            "localmodels-lib/qwen3-8b",
			"runtime_reasoning_effort": "medium",
		},
	}

	// 4. Advance clock past 48h and record severe regression turns -> overview settles regressed.
	advanceClock(1 * time.Hour)
	postTTFT := 9500.0
	postDecode := 15.0 // >50% drop from 35 tok/s!
	for i := 0; i < 16; i++ {
		d.LocalHealth().Recorder().RecordResponse(localhealth.ResponseSample{
			Timestamp:        nowFn().Add(time.Duration(i) * time.Minute),
			ModelID:          "qwen3-8b",
			Engine:           "llama.cpp",
			WorkloadGroup:    localhealth.WorkloadInteractive,
			PromptTokens:     500,
			CompletionTokens: 200,
			TTFTMs:           &postTTFT,
			DecodeTokS:       &postDecode,
		})
	}
	d.LocalHealth().Recorder().Flush()
	advanceClock(48 * time.Hour)

	ovAfter, err := execAction("local_health_overview", map[string]any{
		"computer_id": "comp_xround_1", "viewer_is_owner": true, "teamhub_context": teamhubCtx,
	})
	if err != nil {
		t.Fatalf("overview after 48h: %v", err)
	}
	if ovAfter["status"] != localhealth.StatusRegressed {
		t.Fatalf("expected status=regressed after 48h degradation, got %v", ovAfter["status"])
	}

	// 5. Simulate manual user edit on daemon.foreground_quiet_ms -> rollback without force hits MANUAL_DRIFT_DETECTED.
	manualQuiet := uint64(15000)
	lib.SetForegroundQuietMs(&manualQuiet)
	_, err = execAction("local_health_rollback_daemon", map[string]any{
		"computer_id": "comp_xround_1", "snapshot_id": snapID, "idempotency_key": "rb-x-1",
		"phase": "prepare_and_apply_daemon",
	})
	if err == nil {
		t.Fatal("expected MANUAL_DRIFT_DETECTED conflict error on manual edit")
	}
	errCode, errMsg, _ := classifyLocalAiControlError(err)
	if errCode != localhealth.ConflictManualDriftDetected {
		t.Fatalf("expected MANUAL_DRIFT_DETECTED, got %s (%s)", errCode, errMsg)
	}
	var conflictJSON map[string]any
	if uErr := json.Unmarshal([]byte(errMsg), &conflictJSON); uErr != nil {
		t.Fatalf("expected JSON conflict payload, got %q: %v", errMsg, uErr)
	}

	// 6. Rollback with skip_drifted_keys=true -> daemon.foreground_quiet_ms MUST stay in skipped_keys ONLY (disjoint!).
	rbPrep, err := execAction("local_health_rollback_daemon", map[string]any{
		"computer_id": "comp_xround_1", "snapshot_id": snapID, "idempotency_key": "rb-x-2",
		"phase": "prepare_and_apply_daemon", "skip_drifted_keys": true,
	})
	if err != nil {
		t.Fatalf("rollback skip_drifted_keys prepare: %v", err)
	}
	rbFin, err := execAction("local_health_rollback_daemon", map[string]any{
		"computer_id": "comp_xround_1", "snapshot_id": snapID, "idempotency_key": "rb-x-2",
		"phase": "finalize", "skip_drifted_keys": true, "reason": "user_manual",
	})
	if err != nil {
		t.Fatalf("rollback skip_drifted_keys finalize: %v", err)
	}
	if len(rbPrep["skipped_daemon_keys"].([]any)) != 1 || rbPrep["skipped_daemon_keys"].([]any)[0] != localhealth.KnobForegroundQuietMs {
		t.Fatalf("expected foreground_quiet_ms skipped in prepare, got %v", rbPrep["skipped_daemon_keys"])
	}
	for _, k := range rbFin["restored_keys"].([]any) {
		if k == localhealth.KnobForegroundQuietMs {
			t.Fatalf("skipped drifted daemon key leaked into finalize restored_keys: %v", rbFin["restored_keys"])
		}
	}
	foundSkippedInFin := false
	for _, k := range rbFin["skipped_keys"].([]any) {
		if k == localhealth.KnobForegroundQuietMs {
			foundSkippedInFin = true
		}
	}
	if !foundSkippedInFin {
		t.Fatalf("expected foreground_quiet_ms in finalize skipped_keys, got %v", rbFin["skipped_keys"])
	}

	// 7. Idempotent retry of rollback returns already_rolled_back=true.
	rbRetry, err := execAction("local_health_rollback_daemon", map[string]any{
		"computer_id": "comp_xround_1", "snapshot_id": snapID, "idempotency_key": "rb-x-2",
		"phase": "prepare_and_apply_daemon",
	})
	if err != nil || rbRetry["already_rolled_back"] != true {
		t.Fatalf("expected already_rolled_back=true on retry, got data=%v err=%v", rbRetry, err)
	}

	// 8. Partial-failure compensation: prepare -> apply_daemon -> finalize(failed_compensate) restores Daemon knobs!
	lib.SetForegroundQuietMs(nil)
	run2, err := execAction("local_health_run_checkup", map[string]any{
		"computer_id": "comp_xround_1", "force": true, "teamhub_context": teamhubCtx,
	})
	if err != nil {
		t.Fatalf("second run_checkup: %v", err)
	}
	rep2 := run2["report"].(map[string]any)
	rep2Findings := rep2["findings"].([]any)
	if len(rep2Findings) == 0 {
		t.Fatalf("expected finding on second forced run, got %+v", rep2)
	}
	prep2, err := execAction("local_health_prepare_apply", map[string]any{
		"computer_id":     "comp_xround_1",
		"report_id":       rep2["report_id"].(string),
		"finding_ids":     []string{rep2Findings[0].(map[string]any)["finding_id"].(string)},
		"idempotency_key": "idem-xround-comp",
	})
	if err != nil {
		t.Fatalf("prepare_apply 2: %v", err)
	}
	snap2ID := prep2["snapshot"].(map[string]any)["snapshot_id"].(string)
	if _, err := execAction("local_health_apply_daemon", map[string]any{
		"computer_id": "comp_xround_1", "snapshot_id": snap2ID,
	}); err != nil {
		t.Fatalf("apply_daemon 2: %v", err)
	}
	compRes, err := execAction("local_health_finalize_snapshot", map[string]any{
		"computer_id":  "comp_xround_1",
		"snapshot_id":  snap2ID,
		"outcome":      "failed_compensate",
		"error_detail": "simulated teamhub route failure",
	})
	if err != nil || compRes["snapshot"].(map[string]any)["status"] != localhealth.SnapshotStatusRolledBackOnError {
		t.Fatalf("failed_compensate failed: data=%v err=%v", compRes, err)
	}
	if lib.ForegroundQuietMs() != nil {
		t.Fatalf("expected foreground_quiet_ms compensated back to nil, got %v", *lib.ForegroundQuietMs())
	}
}

func TestWave3C_DaemonCloudIsolationKnobReadsAndQuietClamp(t *testing.T) {
	t.Parallel()
	t.Run("P1-6 cloud and BYOK samples rejected, pure cloud computer stays hidden_cloud_only", func(t *testing.T) {
		stateDir := t.TempDir()
		d := &Daemon{
			computerID:     "comp_cloud_only",
			displayName:    "Cloud Box",
			stateDirectory: stateDir,
			localAiControl: NewLocalAiController("comp_cloud_only"),
			now:            time.Now,
		}
		if err := d.InitLocalHealth(nil); err != nil {
			t.Fatalf("InitLocalHealth: %v", err)
		}
		defer d.CloseLocalHealth()

		// Cloud CLI and BYOK traffic MUST be ignored by local-health.sqlite!
		d.recordHealthResponse(daemonHealthResponseSample{
			ModelID: "claude-sonnet-4", Engine: "", PromptTokens: 400, CompletionTokens: 120,
		})
		d.recordHealthResponse(daemonHealthResponseSample{
			ModelID: "claude-sonnet-4", Engine: "claude", PromptTokens: 400, CompletionTokens: 120,
		})
		d.recordHealthResponse(daemonHealthResponseSample{
			ModelID: "localmodels-byok/openai/gpt-4o", Engine: "omlx", PromptTokens: 400, CompletionTokens: 120,
		})
		d.recordHealthTerminal("codex-mini", "codex", healthWorkloadInteractive, true, false, false)
		d.LocalHealth().Recorder().Flush()

		ov, err := d.LocalHealth().Overview(context.Background(), "comp_cloud_only", true, nil)
		if err != nil {
			t.Fatalf("Overview: %v", err)
		}
		if ov.Status != localhealth.StatusHiddenCloudOnly {
			t.Fatalf("expected pure cloud computer to stay hidden_cloud_only, got %s", ov.Status)
		}
		if ov.CurrentMetrics.ValidTurns != 0 {
			t.Fatalf("expected 0 valid turns from cloud/BYOK traffic, got %d", ov.CurrentMetrics.ValidTurns)
		}
	})

	t.Run("P1-10 ReadKnob local_model.active, SnapshotContext telemetry, and P2-5 foreground_quiet_ms clamp", func(t *testing.T) {
		stateDir := t.TempDir()
		lib := &fakeTunableLibrary{
			ttl: 3600 * time.Second,
			snap: wire.LocalModelsSnapshot{
				Available: true,
				Host:      &wire.LocalModelHost{Platform: "darwin", Arch: "arm64", RamTotalBytes: 24 << 30},
				Models: []wire.LocalModel{
					{
						ID:           "qwen3-14b-q4",
						PiModel:      "localmodels-lib/qwen3-14b-q4",
						Engine:       "llama.cpp",
						State:        "loaded",
						Capabilities: []string{"reasoning", "tools"},
						MemoryPressureWarning: &wire.LocalModelPressureWarning{
							Level: "soft",
						},
					},
				},
			},
		}
		d := &Daemon{
			computerID:     "comp_knobs",
			displayName:    "Local Box",
			stateDirectory: stateDir,
			localModels:    lib,
			localAiControl: NewLocalAiController("comp_knobs"),
			now:            time.Now,
		}
		adapter := &daemonHealthAdapter{daemon: d}

		// P1-10: ReadKnob reads live daemon.local_model.active.
		activeModel, ok := adapter.ReadKnob(localhealth.KnobLocalModelActive)
		if !ok || activeModel != "qwen3-14b-q4" {
			t.Fatalf("expected ReadKnob(daemon.local_model.active) = qwen3-14b-q4, got (%q, %v)", activeModel, ok)
		}

		// P1-10: SnapshotContext fills SupportedEfforts, MemoryPressure, and AvgIdleResidentMinutes.
		rt := adapter.SnapshotContext()
		if len(rt.ActiveModel.SupportedEfforts) == 0 {
			t.Fatalf("expected SupportedEfforts populated for reasoning model")
		}
		if rt.ActiveModel.AvgIdleResidentMinutes < 59.9 {
			t.Fatalf("expected AvgIdleResidentMinutes=60, got %v", rt.ActiveModel.AvgIdleResidentMinutes)
		}
		if rt.Host.MemoryPressure != "warning" {
			t.Fatalf("expected MemoryPressure=warning from pressure warning, got %q", rt.Host.MemoryPressure)
		}

		// P2-5: foreground_quiet_ms > 600_000 is clamped to 600_000.
		if err := adapter.ApplyKnob(context.Background(), localhealth.MutationStep{
			KnobKey:    localhealth.KnobForegroundQuietMs,
			AfterValue: "9999999999",
		}); err != nil {
			t.Fatalf("ApplyKnob foreground_quiet_ms: %v", err)
		}
		if lib.ForegroundQuietMs() == nil || *lib.ForegroundQuietMs() != 600_000 {
			t.Fatalf("expected foreground_quiet_ms clamped to 600000, got %v", lib.ForegroundQuietMs())
		}
	})
}
