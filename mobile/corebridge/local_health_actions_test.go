package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func startLocalHealthMockHostRuntime(t *testing.T, handler http.Handler) *Runtime {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/v0/auth/login", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: "sess_lh_1", Path: "/"})
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("/v0/me", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"account":{"id":"acc_1","email":"alex@linger.dev","display_name":"Alex"},"tenants":[{"id":"ten_1","name":"Team","slug":"team"}]}`))
	})
	mux.HandleFunc("/v0/tenants", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Team","slug":"team"}]}`))
	})
	mux.HandleFunc("/v0/tenants/ten_1/local-computers", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"computer_id":"comp_1","display_name":"Mac Studio","status":"online"}]}`))
	})
	mux.HandleFunc("/v0/tenants/ten_1/local-computers/comp_1/local-models", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"computer":{"computer_id":"comp_1","display_name":"Mac Studio","online":true},"pools":[],"models":[]}`))
	})
	mux.HandleFunc("/v0/tenants/ten_1/local-computers/comp_1/model-source", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"computer_id":"comp_1","status":{"mode":"local","runtime":"pi"}}`))
	})
	mux.HandleFunc("/v0/tenants/ten_1/rooms", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[]}`))
	})
	mux.HandleFunc("/", handler.ServeHTTP)

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt
}

func TestOpsLocalHealthLifecycleAndConflictsRealHost(t *testing.T) {
	t.Parallel()
	var (
		mu              sync.Mutex
		applyConflict   bool
		rollbackDrifted bool
	)
	decodeAvg := 41.2
	ttftP50 := 510.0

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		wantApplyConflict := applyConflict
		wantRollbackDrifted := rollbackDrifted
		mu.Unlock()

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health":
			_ = json.NewEncoder(w).Encode(api.LocalHealthOverviewResponse{
				Supported:       true,
				ComputerID:      "comp_1",
				Online:          true,
				ViewerIsOwner:   true,
				Writable:        true,
				EngineKind:      api.LocalHealthEngineOmlxManaged,
				Status:          api.LocalHealthStatusAdvisory,
				HealthScore:     79,
				DaemonConfigGen: 4,
				SamplingProgress: api.LocalHealthSamplingProgress{
					ValidTurns: 36, MinSampleTurns: 20, ActiveHours: 72, MinActiveHours: 24, Ready: true, WindowDays: 7,
				},
				CurrentMetrics: api.LocalHealthWindowMetrics{DecodeTokSAvg: &decodeAvg, TtftMsP50: &ttftP50, ValidTurns: 36},
				LatestReport: &api.LocalHealthReport{
					ReportID: "rep_1", ComputerID: "comp_1", TriggerMode: "periodic", Severity: "advisory",
					HealthScore: 79, SampleTurns: 36, Status: "ready", PrimaryBottleneckCode: "kv_cache_bound",
					Findings: []api.LocalHealthFinding{{
						FindingID: "find_1", RuleID: api.LocalHealthRuleR04KvCacheThrash, Severity: "advisory",
						Confidence: "high", ImpactCategory: "memory", ModelID: "qwen3-14b", Engine: "omlx_managed",
						BottleneckCode: "kv_cache_bound", ActionKind: "apply_tuning", Writable: true,
						RequiresReload: true, EstimatedReloadSec: 6, RiskLevel: "low", ApplyPolicy: "auto_eligible",
						BenefitCode: "free_unified_memory", CostCode: "minor_long_ctx_precision",
					}},
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/run":
			_ = json.NewEncoder(w).Encode(api.RunLocalHealthCheckupResponse{
				Report: api.LocalHealthReport{
					ReportID: "rep_run_1", ComputerID: "comp_1", TriggerMode: "manual", Severity: "healthy", HealthScore: 95, Status: "ready",
				},
				Overview: api.LocalHealthOverviewResponse{
					Supported: true, ComputerID: "comp_1", Online: true, Status: api.LocalHealthStatusHealthy, HealthScore: 95,
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/apply":
			if wantApplyConflict {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":         api.LocalHealthConflictConfigDrifted,
						"message":      "daemon config changed",
						"request_id":   "req_drift",
						"drifted_keys": []string{"kv_cache_quant"},
						"retryable":    false,
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(api.ApplyLocalHealthTuningResponse{
				Snapshot: api.LocalHealthTuningSnapshot{
					SnapshotID: "snap_1", ReportID: "rep_1", ComputerID: "comp_1", Status: "applied", CanRollback: true,
				},
				ReloadRequired:     true,
				EstimatedReloadSec: 6,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/rollback":
			if wantRollbackDrifted {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":         api.LocalHealthConflictManualDriftDetected,
						"message":      "manual edits detected",
						"request_id":   "req_manual_drift",
						"drifted_keys": []string{"kv_cache_quant", "n_parallel"},
						"retryable":    false,
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(api.RollbackLocalHealthTuningResponse{
				Snapshot:     api.LocalHealthTuningSnapshot{SnapshotID: "snap_1", Status: "rolled_back", CanRollback: false},
				RestoredKeys: []string{"kv_cache_quant"},
				SkippedKeys:  []string{},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/local-computers/comp_1/local-health/dismiss":
			_ = json.NewEncoder(w).Encode(api.DismissLocalHealthFindingResponse{
				OK:           true,
				ReportStatus: "snoozed",
			})

		default:
			http.NotFound(w, r)
		}
	})

	rt := startLocalHealthMockHostRuntime(t, handler)

	// 1. ops.compute.refresh includes local_health alongside local_models and model_source.
	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.compute.refresh", map[string]any{"computer_id": "comp_1"})
	if err != nil || !resp.OK {
		t.Fatalf("ops.compute.refresh: err=%v resp=%+v", err, resp)
	}
	var computeSnap OpsComputeSnapshotDTO
	if err := json.Unmarshal(rawData, &computeSnap); err != nil {
		t.Fatalf("decode compute snapshot: %v", err)
	}
	if computeSnap.LocalHealth == nil || !computeSnap.LocalHealth.Supported || computeSnap.LocalHealth.Status != api.LocalHealthStatusAdvisory {
		t.Fatalf("expected supported local_health in compute snapshot, got %+v", computeSnap.LocalHealth)
	}

	// 2. ops.localHealth.overview returns non-null arrays in JSON.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.overview", map[string]any{"computer_id": "comp_1"})
	if err != nil || !resp.OK {
		t.Fatalf("ops.localHealth.overview: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(string(rawData), `"snapshots":null`) || strings.Contains(string(rawData), `"recent_reports":null`) || strings.Contains(string(rawData), `"param_diffs":null`) {
		t.Fatalf("overview JSON must not serialize null arrays: %s", string(rawData))
	}

	// 3. ops.localHealth.run succeeds.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.run", map[string]any{"computer_id": "comp_1", "force": true})
	if err != nil || !resp.OK {
		t.Fatalf("ops.localHealth.run: err=%v resp=%+v", err, resp)
	}
	var runDTO OpsLocalHealthRunDTO
	if err := json.Unmarshal(rawData, &runDTO); err != nil || runDTO.Report == nil || runDTO.Report.ReportID != "rep_run_1" {
		t.Fatalf("unexpected run dto: %+v err=%v", runDTO, err)
	}

	// 4. ops.localHealth.apply returns structured conflict on 409 CONFIG_DRIFTED.
	mu.Lock()
	applyConflict = true
	mu.Unlock()
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.apply", map[string]any{
		"computer_id": "comp_1", "report_id": "rep_1", "finding_ids": []string{"find_1"}, "idempotency_key": "idem_1",
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.localHealth.apply conflict dispatch failed: err=%v resp=%+v", err, resp)
	}
	var applyDTO OpsLocalHealthApplyDTO
	if err := json.Unmarshal(rawData, &applyDTO); err != nil {
		t.Fatalf("decode apply conflict: %v", err)
	}
	if applyDTO.Accepted || applyDTO.Conflict == nil || applyDTO.Conflict.Code != api.LocalHealthConflictConfigDrifted || len(applyDTO.Conflict.DriftedKeys) != 1 {
		t.Fatalf("unexpected apply conflict dto: %+v", applyDTO)
	}

	// 5. ops.localHealth.apply succeeds once conflict clears.
	mu.Lock()
	applyConflict = false
	mu.Unlock()
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.apply", map[string]any{
		"computer_id": "comp_1", "report_id": "rep_1", "finding_ids": []string{"find_1"}, "idempotency_key": "idem_2",
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.localHealth.apply: err=%v resp=%+v", err, resp)
	}
	applyDTO = OpsLocalHealthApplyDTO{}
	if err := json.Unmarshal(rawData, &applyDTO); err != nil || !applyDTO.Accepted || applyDTO.Result == nil || applyDTO.Result.Snapshot.SnapshotID != "snap_1" {
		t.Fatalf("unexpected apply success dto: %+v err=%v", applyDTO, err)
	}

	// 6. ops.localHealth.rollback returns structured conflict on 409 MANUAL_DRIFT_DETECTED.
	mu.Lock()
	rollbackDrifted = true
	mu.Unlock()
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.rollback", map[string]any{
		"computer_id": "comp_1", "snapshot_id": "snap_1", "idempotency_key": "idem_rb_1",
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.localHealth.rollback drift dispatch failed: err=%v resp=%+v", err, resp)
	}
	var rbDTO OpsLocalHealthRollbackDTO
	if err := json.Unmarshal(rawData, &rbDTO); err != nil {
		t.Fatalf("decode rollback drift: %v", err)
	}
	if rbDTO.Accepted || rbDTO.Conflict == nil || rbDTO.Conflict.Code != api.LocalHealthConflictManualDriftDetected || len(rbDTO.Conflict.DriftedKeys) != 2 {
		t.Fatalf("unexpected rollback drift dto: %+v", rbDTO)
	}

	// 7. ops.localHealth.rollback succeeds with force/skip_drifted_keys.
	mu.Lock()
	rollbackDrifted = false
	mu.Unlock()
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.rollback", map[string]any{
		"computer_id": "comp_1", "snapshot_id": "snap_1", "idempotency_key": "idem_rb_2", "skip_drifted_keys": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.localHealth.rollback success failed: err=%v resp=%+v", err, resp)
	}
	rbDTO = OpsLocalHealthRollbackDTO{}
	if err := json.Unmarshal(rawData, &rbDTO); err != nil || !rbDTO.Accepted || rbDTO.Result == nil || len(rbDTO.Result.RestoredKeys) != 1 {
		t.Fatalf("unexpected rollback success dto: %+v err=%v", rbDTO, err)
	}

	// 8. ops.localHealth.dismiss succeeds.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.dismiss", map[string]any{
		"computer_id": "comp_1", "report_id": "rep_1", "action": "snooze", "snooze_days": 7,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.localHealth.dismiss failed: err=%v resp=%+v", err, resp)
	}
	var dismissDTO OpsLocalHealthDismissDTO
	if err := json.Unmarshal(rawData, &dismissDTO); err != nil || !dismissDTO.OK || dismissDTO.Result == nil || dismissDTO.Result.ReportStatus != "snoozed" {
		t.Fatalf("unexpected dismiss dto: %+v err=%v", dismissDTO, err)
	}
}

func TestOpsLocalHealthLegacyServer404DegradesSilently(t *testing.T) {
	t.Parallel()
	rt := startLocalHealthMockHostRuntime(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))

	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.localHealth.overview", map[string]any{"computer_id": "comp_1"})
	if err != nil || !resp.OK {
		t.Fatalf("expected ok degraded response on 404, got err=%v resp=%+v", err, resp)
	}
	var ov OpsLocalHealthOverviewDTO
	if err := json.Unmarshal(rawData, &ov); err != nil {
		t.Fatalf("decode degraded overview: %v", err)
	}
	if ov.Supported || ov.Overview == nil || ov.Overview.Supported {
		t.Fatalf("expected supported=false on 404, got %+v", ov)
	}
	if strings.Contains(string(rawData), `"snapshots":null`) || strings.Contains(string(rawData), `"recent_reports":null`) {
		t.Fatalf("degraded overview serialized null arrays: %s", string(rawData))
	}
}

func TestOpsLocalHealthDemoModeLifecycle(t *testing.T) {
	t.Parallel()
	rt := startDemoOpsRuntime(t)

	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.localHealth.overview", map[string]any{"computer_id": "comp_demo_1"})
	if err != nil || !resp.OK {
		t.Fatalf("demo overview: err=%v resp=%+v", err, resp)
	}
	var ov OpsLocalHealthOverviewDTO
	if err := json.Unmarshal(rawData, &ov); err != nil || !ov.Supported || !ov.Demo || ov.Overview == nil || ov.Overview.LatestReport == nil {
		t.Fatalf("unexpected demo overview: %+v err=%v", ov, err)
	}

	reportID := ov.Overview.LatestReport.ReportID
	findingID := ov.Overview.LatestReport.Findings[0].FindingID

	// Config drift detection in demo mode when expected_daemon_config_gen mismatches.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.apply", map[string]any{
		"computer_id":                "comp_demo_1",
		"report_id":                  reportID,
		"finding_ids":                []string{findingID},
		"idempotency_key":            "demo_idem_drift",
		"expected_daemon_config_gen": 999,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo apply drift: err=%v resp=%+v", err, resp)
	}
	var applyDTO OpsLocalHealthApplyDTO
	if err := json.Unmarshal(rawData, &applyDTO); err != nil || applyDTO.Accepted || applyDTO.Conflict == nil || applyDTO.Conflict.Code != api.LocalHealthConflictConfigDrifted {
		t.Fatalf("expected demo CONFIG_DRIFTED conflict, got %+v err=%v", applyDTO, err)
	}

	// Valid apply -> creates rollbackable snapshot.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.apply", map[string]any{
		"computer_id":                "comp_demo_1",
		"report_id":                  reportID,
		"finding_ids":                []string{findingID},
		"idempotency_key":            "demo_idem_ok",
		"expected_daemon_config_gen": ov.Overview.DaemonConfigGen,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo apply ok: err=%v resp=%+v", err, resp)
	}
	applyDTO = OpsLocalHealthApplyDTO{}
	if err := json.Unmarshal(rawData, &applyDTO); err != nil || !applyDTO.Accepted || applyDTO.Result == nil {
		t.Fatalf("unexpected demo apply ok: %+v err=%v", applyDTO, err)
	}

	// Rollback created snapshot.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.localHealth.rollback", map[string]any{
		"computer_id":     "comp_demo_1",
		"snapshot_id":     applyDTO.Result.Snapshot.SnapshotID,
		"idempotency_key": "demo_rb_1",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo rollback: err=%v resp=%+v", err, resp)
	}
	var rbDTO OpsLocalHealthRollbackDTO
	if err := json.Unmarshal(rawData, &rbDTO); err != nil || !rbDTO.Accepted || rbDTO.Result == nil || rbDTO.Result.Snapshot.Status != "rolled_back" {
		t.Fatalf("unexpected demo rollback: %+v err=%v", rbDTO, err)
	}
}

func TestWave3C_CorebridgeBusiness404DoesNotDowngradeSupported(t *testing.T) {
	t.Parallel()
	rt := startLocalHealthMockHostRuntime(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/local-health/apply"):
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_HEALTH_NOT_FOUND","message":"report not found"}}`))
		case strings.HasSuffix(r.URL.Path, "/local-health/rollback"):
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_HEALTH_UNSUPPORTED","message":"daemon too old"}}`))
		default:
			http.NotFound(w, r)
		}
	}))

	// Business 404 LOCAL_HEALTH_NOT_FOUND on apply must return an error, NOT Supported:false.
	resp, _, err := dispatchOpsJSON(t, rt, "ops.localHealth.apply", map[string]any{
		"computer_id":     "comp_1",
		"report_id":       "rep_gone",
		"finding_ids":     []string{"f1"},
		"idempotency_key": "idem_gone",
	})
	if err == nil || resp.OK {
		t.Fatalf("expected apply to fail on business 404 LOCAL_HEALTH_NOT_FOUND, got err=%v resp=%+v", err, resp)
	}
	if !strings.Contains(err.Error(), "LOCAL_HEALTH_NOT_FOUND") {
		t.Fatalf("expected LOCAL_HEALTH_NOT_FOUND error propagated, got %v", err)
	}

	// 409 LOCAL_HEALTH_UNSUPPORTED on rollback degrades cleanly to Supported:false.
	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.localHealth.rollback", map[string]any{
		"computer_id":     "comp_1",
		"snapshot_id":     "snap_1",
		"idempotency_key": "idem_old",
	})
	if err != nil || !resp.OK {
		t.Fatalf("expected rollback on 409 LOCAL_HEALTH_UNSUPPORTED to degrade gracefully, err=%v resp=%+v", err, resp)
	}
	var rbDTO OpsLocalHealthRollbackDTO
	if err := json.Unmarshal(rawData, &rbDTO); err != nil || rbDTO.Supported {
		t.Fatalf("expected supported=false on 409 LOCAL_HEALTH_UNSUPPORTED, got %+v err=%v", rbDTO, err)
	}
}
