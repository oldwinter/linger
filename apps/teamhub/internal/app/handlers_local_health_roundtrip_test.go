package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localhealth"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// TestLocalHealthFullCrossLayerWireCircuit exercises the complete TeamHub HTTP ->
// Orchestrator -> Node Services HTTP wire JSON -> Daemon payload circuit across
// overview -> run_checkup -> apply (Daemon + TeamHub) -> 48h verification regressed
// -> rollback (409 MANUAL_DRIFT_DETECTED -> skip_drifted_keys -> idempotent retry)
// -> partial TeamHub failure triggering Daemon failed_compensate.
func TestLocalHealthFullCrossLayerWireCircuit(t *testing.T) {
	var mu sync.Mutex
	var actions []string
	var rollbackCalls int
	var daemonConfigGen int64 = 1
	var snapStatus = "applied"
	var daemonDrifted = true
	var compensatedSnapshotID string

	// Simulate exact Node Services HTTP wire responses for Daemon local_health_* actions.
	nodeServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		mu.Lock()
		actions = append(actions, body.Action)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "local_health_overview":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"supported":         true,
					"computer_id":       "comp_1",
					"online":            true,
					"viewer_is_owner":   true,
					"writable":          true,
					"engine_kind":       "llamacpp",
					"status":            "regressed",
					"health_score":      58,
					"daemon_config_gen": daemonConfigGen,
					"sampling_progress": map[string]any{"valid_turns": 42, "min_sample_turns": 20, "active_hours": 36.0, "min_active_hours": 24.0, "ready": true, "window_days": 7},
					"current_metrics":   map[string]any{"valid_turns": 42, "error_rate_pct": 1.2, "user_cancel_rate_pct": 2.0, "cold_load_rate_pct": 5.0},
					"recent_reports":    []any{},
					"snapshots": []any{
						map[string]any{
							"snapshot_id":     "snap_e2e_1",
							"idempotency_key": "idem-e2e-1",
							"report_id":       "rep_e2e_1",
							"finding_ids":     []string{"f_r03", "f_r06"},
							"computer_id":     "comp_1",
							"execution_mode":  "user_confirmed",
							"status":          snapStatus,
							"can_rollback":    snapStatus == "applied",
							"created_at_ms":   int64(1797000000000),
							"param_diffs": []any{
								map[string]any{"knob_key": "daemon.foreground_quiet_ms", "layer": "daemon", "before_value": "0", "after_value": "60000", "unit": "ms"},
								map[string]any{"knob_key": "teamhub.system_route:memory", "layer": "teamhub", "target_id": "memory", "before_value": "follow_another_me", "after_value": "custom:localmodels-lib/qwen3-8b@none"},
								map[string]any{"knob_key": "teamhub.agent_reasoning_effort:ag_1", "layer": "teamhub", "target_id": "ag_1", "before_value": "high", "after_value": "medium"},
							},
						},
					},
					"active_verification": map[string]any{
						"verification_id":      "ver_e2e_1",
						"snapshot_id":          "snap_e2e_1",
						"report_id":            "rep_e2e_1",
						"computer_id":          "comp_1",
						"baseline_start_ms":    int64(1796800000000),
						"baseline_end_ms":      int64(1797000000000),
						"eval_start_ms":        int64(1797000300000),
						"eval_target_end_ms":   int64(1797172800000),
						"min_post_turns":       15,
						"post_valid_turns":     18,
						"baseline_metrics":     map[string]any{"valid_turns": 24, "decode_tok_s_p50": 35.0},
						"post_metrics":         map[string]any{"valid_turns": 18, "decode_tok_s_p50": 15.0},
						"deltas":               []any{map[string]any{"metric_key": "decode_tok_s_p50", "before_value": 35.0, "after_value": 15.0, "delta_pct": -57.1, "unit": "tok/s", "direction": "regressed"}},
						"verdict":              "regressed",
						"rollback_recommended": true,
						"updated_at_ms":        int64(1797173000000),
					},
					"policy": map[string]any{
						"mode": "recommend_only", "periodic_interval_hours": 168, "verification_hours": 48,
						"min_sample_turns": 20, "max_auto_risk_level": "low", "auto_rollback_enabled": false, "updated_at_ms": int64(1797000000000),
					},
				},
			})

		case "local_health_run_checkup":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"report": map[string]any{
						"report_id":               "rep_e2e_1",
						"computer_id":             "comp_1",
						"hardware_fingerprint":    "darwin-arm64-24",
						"trigger_mode":            "manual",
						"severity":                "advisory",
						"health_score":            74,
						"window_start_ms":         int64(1796400000000),
						"window_end_ms":           int64(1797000000000),
						"sample_turns":            42,
						"status":                  "ready",
						"primary_bottleneck_code": "queue_contention",
						"findings":                []any{},
						"secondary_findings":      []any{},
						"metrics":                 map[string]any{"valid_turns": 42},
						"created_at_ms":           int64(1797000000000),
					},
					"overview": map[string]any{
						"supported": true, "computer_id": "comp_1", "online": true, "viewer_is_owner": true, "writable": true,
						"engine_kind": "llamacpp", "status": "advisory", "health_score": 74, "daemon_config_gen": daemonConfigGen,
						"sampling_progress": map[string]any{"valid_turns": 42, "min_sample_turns": 20, "active_hours": 36.0, "min_active_hours": 24.0, "ready": true, "window_days": 7},
						"current_metrics":   map[string]any{"valid_turns": 42},
						"recent_reports":    []any{}, "snapshots": []any{},
						"policy": map[string]any{"mode": "recommend_only", "periodic_interval_hours": 168, "verification_hours": 48, "min_sample_turns": 20, "max_auto_risk_level": "low", "auto_rollback_enabled": false, "updated_at_ms": int64(1797000000000)},
					},
				},
			})

		case "local_health_prepare_apply":
			snapID := "snap_e2e_1"
			if body.Payload["idempotency_key"] == "idem-fail-comp" {
				snapID = "snap_e2e_fail"
			}
			teamhubSteps := []any{
				map[string]any{
					"step_index": 1, "knob_key": "teamhub.system_route:memory", "layer": "teamhub",
					"target_id": "memory", "before_value": "follow_another_me", "after_value": "custom:localmodels-lib/qwen3-8b@none",
					"payload": map[string]any{"mode": "custom", "computer_id": "comp_1", "local_runtime_type": "pi", "runtime_model": "localmodels-lib/qwen3-8b", "runtime_reasoning_effort": "none"},
				},
			}
			if snapID == "snap_e2e_fail" {
				teamhubSteps = append(teamhubSteps, map[string]any{
					"step_index": 2, "knob_key": "teamhub.agent_reasoning_effort:ag_missing", "layer": "teamhub",
					"target_id": "ag_missing", "before_value": "high", "after_value": "medium",
					"payload": map[string]any{"agent_id": "ag_missing", "runtime_reasoning_effort": "medium"},
				})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"already_applied": false,
					"snapshot": map[string]any{
						"snapshot_id": snapID, "idempotency_key": body.Payload["idempotency_key"],
						"report_id": "rep_e2e_1", "finding_ids": []string{"f_r03", "f_r06"},
						"computer_id": "comp_1", "execution_mode": "user_confirmed", "status": "pending_apply",
						"param_diffs": []any{}, "created_at_ms": int64(1797000000000),
					},
					"daemon_steps":         []any{map[string]any{"step_index": 0, "knob_key": "daemon.foreground_quiet_ms", "layer": "daemon", "before_value": "0", "after_value": "60000"}},
					"teamhub_steps":        teamhubSteps,
					"reload_required":      false,
					"estimated_reload_sec": 0,
				},
			})

		case "local_health_apply_daemon":
			daemonConfigGen++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"snapshot":             map[string]any{"snapshot_id": body.Payload["snapshot_id"], "computer_id": "comp_1", "status": "applying"},
					"daemon_config_gen":    daemonConfigGen,
					"applied_daemon_keys":  []string{"daemon.foreground_quiet_ms"},
					"reload_required":      false,
					"estimated_reload_sec": 0,
				},
			})

		case "local_health_finalize_snapshot":
			if body.Payload["outcome"] == "failed_compensate" {
				mu.Lock()
				compensatedSnapshotID, _ = body.Payload["snapshot_id"].(string)
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{
					"action": body.Action,
					"result": map[string]any{
						"snapshot":                map[string]any{"snapshot_id": body.Payload["snapshot_id"], "computer_id": "comp_1", "status": "rolled_back_on_error"},
						"compensated_daemon_keys": []string{"daemon.foreground_quiet_ms"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"snapshot": map[string]any{"snapshot_id": body.Payload["snapshot_id"], "computer_id": "comp_1", "status": "applied", "can_rollback": true},
					"verification": map[string]any{
						"verification_id": "ver_e2e_1", "snapshot_id": body.Payload["snapshot_id"], "report_id": "rep_e2e_1",
						"computer_id": "comp_1", "min_post_turns": 15, "verdict": "collecting", "deltas": []any{},
					},
					"compensated_daemon_keys": []string{},
				},
			})

		case "local_health_rollback_daemon":
			mu.Lock()
			rollbackCalls++
			phase, _ := body.Payload["phase"].(string)
			skipDrifted, _ := body.Payload["skip_drifted_keys"].(bool)
			force, _ := body.Payload["force"].(bool)
			mu.Unlock()

			if phase == "prepare_and_apply_daemon" && snapStatus == "rolled_back" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"action": body.Action,
					"result": map[string]any{
						"already_rolled_back":  true,
						"snapshot":             map[string]any{"snapshot_id": "snap_e2e_1", "computer_id": "comp_1", "status": "rolled_back", "can_rollback": false},
						"restored_daemon_keys": []string{}, "skipped_daemon_keys": []string{},
						"restored_keys": []string{}, "skipped_keys": []string{},
					},
				})
				return
			}
			if phase == "inspect" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"action": body.Action,
					"result": map[string]any{
						"already_rolled_back": snapStatus == "rolled_back",
						"snapshot": map[string]any{
							"snapshot_id": "snap_e2e_1", "computer_id": "comp_1", "status": snapStatus,
							"param_diffs": []any{
								map[string]any{"knob_key": "daemon.foreground_quiet_ms", "layer": "daemon", "before_value": "0", "after_value": "60000"},
								map[string]any{"knob_key": "teamhub.system_route:memory", "layer": "teamhub", "target_id": "memory", "before_value": "follow_another_me", "after_value": "custom:localmodels-lib/qwen3-8b@none"},
							},
						},
					},
				})
				return
			}
			if phase == "prepare_and_apply_daemon" && daemonDrifted && !skipDrifted && !force {
				// Exact Node Services HTTP 409 error envelope carrying Daemon ConflictError.Error() JSON inside error.message!
				embedded, _ := json.Marshal(map[string]any{
					"conflict_code": "MANUAL_DRIFT_DETECTED",
					"drifted_keys":  []string{"daemon.foreground_quiet_ms"},
					"message":       "manual configuration edits were detected after this tuning snapshot was applied",
				})
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "MANUAL_DRIFT_DETECTED",
						"message": string(embedded),
					},
				})
				return
			}
			if phase == "prepare_and_apply_daemon" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"action": body.Action,
					"result": map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_e2e_1", "computer_id": "comp_1", "status": "rolling_back",
							"param_diffs": []any{
								map[string]any{"knob_key": "daemon.foreground_quiet_ms", "layer": "daemon", "before_value": "0", "after_value": "60000"},
								map[string]any{"knob_key": "teamhub.system_route:memory", "layer": "teamhub", "target_id": "memory", "before_value": "follow_another_me", "after_value": "custom:localmodels-lib/qwen3-8b@none"},
							},
						},
						"teamhub_before_state": map[string]any{
							"system_routes": map[string]any{"memory": map[string]any{"workload_kind": "memory", "mode": "follow_another_me"}},
						},
						"restored_daemon_keys": []string{},
						"skipped_daemon_keys":  []string{"daemon.foreground_quiet_ms"},
						"restored_keys":        []string{},
						"skipped_keys":         []string{},
					},
				})
				return
			}
			snapStatus = "rolled_back"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"snapshot":             map[string]any{"snapshot_id": "snap_e2e_1", "computer_id": "comp_1", "status": "rolled_back", "can_rollback": false},
					"restored_daemon_keys": []string{},
					"skipped_daemon_keys":  []string{},
					"restored_keys":        []string{"teamhub.system_route:memory"},
					"skipped_keys":         []string{"daemon.foreground_quiet_ms"},
				},
			})
		}
	}))
	defer nodeServer.Close()

	routeStore := &stubLocalHealthRouteStore{
		routes: map[string]localhealth.SystemRouteRecord{
			"memory": {WorkloadKind: "memory", Mode: "follow_another_me"},
		},
	}
	agentStore := &stubLocalHealthAgentStore{
		computers: []localhealth.ComputerInfo{
			{ComputerID: "comp_1", DisplayName: "Mac Studio", TenantID: "tenant_space", OwnerActorID: "actor_alice", Online: true},
		},
		agents: map[string]localhealth.ComputerAgentRecord{
			"ag_1": {AgentID: "ag_1", RuntimeType: "pi", RuntimeModel: "localmodels-lib/qwen3-8b", RuntimeReasoningEffort: "high"},
		},
	}
	application, _ := newLocalHealthTestApp(nodeServer.URL, routeStore, agentStore)
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID:  "comp_1",
			DisplayName: "Mac Studio",
			Status:      "online",
			LastSeenAt:  &now,
			Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")
	compParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}

	// 1. Overview (shows 48h regressed verdict)
	c, rec := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_1/local-health", nil, compParams)
	application.getLocalHealthOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var ov httpapi.LocalHealthOverviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &ov); err != nil || ov.Status != httpapi.LocalHealthStatusRegressed {
		t.Fatalf("overview decode=%+v err=%v", ov, err)
	}

	// 2. Run checkup
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/run", map[string]any{"force": true}, compParams)
	application.runLocalHealthCheckup(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("run status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Apply (Daemon + TeamHub route succeeded)
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/apply", map[string]any{
		"report_id": "rep_e2e_1", "finding_ids": []string{"f_r03", "f_r06"}, "idempotency_key": "idem-e2e-1",
	}, compParams)
	application.applyLocalHealthTuning(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())

	// 4. Rollback hits 409 MANUAL_DRIFT_DETECTED parsed cleanly from Daemon JSON inside Node Services error.message!
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/rollback", map[string]any{
		"snapshot_id": "snap_e2e_1", "idempotency_key": "rb-e2e-1",
	}, compParams)
	application.rollbackLocalHealthTuning(c)
	if rec.Code != http.StatusConflict {
		t.Fatalf("rollback drift status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
	var rbConflict httpapi.LocalHealthRollbackConflictErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &rbConflict); err != nil {
		t.Fatalf("decode rollback conflict: %v", err)
	}
	if rbConflict.Error.Code != httpapi.LocalHealthRollbackConflictManualDriftDetected ||
		!slices.Contains(rbConflict.Error.DriftedKeys, "daemon.foreground_quiet_ms") {
		t.Fatalf("expected daemon.foreground_quiet_ms in drifted_keys, got %+v", rbConflict.Error)
	}

	// 5. Rollback with skip_drifted_keys=true succeeds with disjoint restored_keys vs skipped_keys.
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/rollback", map[string]any{
		"snapshot_id": "snap_e2e_1", "idempotency_key": "rb-e2e-2", "skip_drifted_keys": true,
	}, compParams)
	application.rollbackLocalHealthTuning(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("rollback skip_drifted status=%d body=%s", rec.Code, rec.Body.String())
	}
	var rbResp httpapi.RollbackLocalHealthTuningResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &rbResp); err != nil {
		t.Fatalf("decode rollback resp: %v", err)
	}
	if !reflect.DeepEqual(rbResp.SkippedKeys, []string{"daemon.foreground_quiet_ms"}) {
		t.Fatalf("unexpected skipped_keys: %v", rbResp.SkippedKeys)
	}
	if slices.Contains(rbResp.RestoredKeys, "daemon.foreground_quiet_ms") {
		t.Fatalf("drifted key leaked into restored_keys: %v", rbResp.RestoredKeys)
	}

	// 6. Idempotent retry of rollback returns 200 without re-running finalize!
	mu.Lock()
	callsBeforeRetry := rollbackCalls
	mu.Unlock()
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/rollback", map[string]any{
		"snapshot_id": "snap_e2e_1", "idempotency_key": "rb-e2e-2",
	}, compParams)
	application.rollbackLocalHealthTuning(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("idempotent rollback retry status=%d body=%s", rec.Code, rec.Body.String())
	}
	mu.Lock()
	callsAfterRetry := rollbackCalls
	mu.Unlock()
	if callsAfterRetry != callsBeforeRetry+1 {
		t.Fatalf("expected exactly 1 daemon call on already_rolled_back retry (no duplicate finalize), got delta %d", callsAfterRetry-callsBeforeRetry)
	}

	// 7. Partial TeamHub failure (missing agent) triggers Daemon failed_compensate!
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/apply", map[string]any{
		"report_id": "rep_e2e_1", "finding_ids": []string{"f_r03", "f_r06"}, "idempotency_key": "idem-fail-comp",
	}, compParams)
	application.applyLocalHealthTuning(c)
	if rec.Code < 400 {
		t.Fatalf("expected failure status on missing agent step, got %d body=%s", rec.Code, rec.Body.String())
	}
	mu.Lock()
	compID := compensatedSnapshotID
	mu.Unlock()
	if compID != "snap_e2e_fail" {
		t.Fatalf("expected Daemon failed_compensate for snap_e2e_fail, got %q", compID)
	}
}
