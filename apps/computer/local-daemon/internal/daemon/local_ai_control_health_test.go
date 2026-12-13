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
