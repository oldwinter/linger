package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubLocalHealthRouteStore struct {
	mu     sync.Mutex
	routes map[string]localhealth.SystemRouteRecord
}

func (s *stubLocalHealthRouteStore) ListSystemRoutes(_ context.Context, _, _ string) ([]localhealth.SystemRouteRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]localhealth.SystemRouteRecord, 0, len(s.routes))
	for _, r := range s.routes {
		out = append(out, r)
	}
	return out, nil
}

func (s *stubLocalHealthRouteStore) UpdateSystemRoute(_ context.Context, _, _ string, route localhealth.SystemRouteRecord) (localhealth.SystemRouteRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.routes == nil {
		s.routes = map[string]localhealth.SystemRouteRecord{}
	}
	s.routes[route.WorkloadKind] = route
	return route, nil
}

type stubLocalHealthAgentStore struct {
	mu        sync.Mutex
	computers []localhealth.ComputerInfo
	agents    map[string]localhealth.ComputerAgentRecord
}

func (s *stubLocalHealthAgentStore) ListOwnedComputers(_ context.Context, _, _ string) ([]localhealth.ComputerInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]localhealth.ComputerInfo, len(s.computers))
	copy(out, s.computers)
	return out, nil
}

func (s *stubLocalHealthAgentStore) ListComputerAgents(_ context.Context, _, _, _ string) ([]localhealth.ComputerAgentRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]localhealth.ComputerAgentRecord, 0, len(s.agents))
	for _, a := range s.agents {
		out = append(out, a)
	}
	return out, nil
}

func (s *stubLocalHealthAgentStore) UpdateComputerAgentRuntime(
	_ context.Context,
	_, _, _ string,
	update localhealth.AgentRuntimeUpdate,
) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.agents[update.AgentID]
	if cur.Busy {
		cur.PendingRuntimeType = update.RuntimeType
		cur.PendingRuntimeModel = update.RuntimeModel
		cur.PendingReasoningEffort = update.RuntimeReasoningEffort
		s.agents[update.AgentID] = cur
		return true, nil
	}
	cur.RuntimeType = update.RuntimeType
	cur.RuntimeModel = update.RuntimeModel
	cur.RuntimeReasoningEffort = update.RuntimeReasoningEffort
	cur.ConfigurationRevision++
	s.agents[update.AgentID] = cur
	return false, nil
}

func newLocalHealthTestApp(
	nodeServicesURL string,
	routes localhealth.SystemRouteStore,
	agents localhealth.AgentRegistryStore,
) (*App, *realtime.Broker) {
	broker := realtime.NewBroker(16)
	a := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeServicesURL,
			NodeServicesInternalToken: "test-internal-token",
		},
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker: broker,
	}
	a.localHealthOrchestrator = localhealth.NewOrchestrator(
		a.localHealthDaemonClient(),
		routes,
		agents,
		appLocalHealthBroadcaster{app: a},
	)
	return a, broker
}

func assertBodyHasNoNullSlices(t *testing.T, body string) {
	t.Helper()
	for _, bad := range []string{
		`"computers":null`,
		`"recent_reports":null`,
		`"snapshots":null`,
		`"findings":null`,
		`"secondary_findings":null`,
		`"param_diffs":null`,
		`"pending_agent_switches":null`,
		`"restored_keys":null`,
		`"skipped_keys":null`,
		`"drifted_keys":null`,
	} {
		if strings.Contains(body, bad) {
			t.Fatalf("HTTP response contained nil slice %s: %s", bad, body)
		}
	}
}

func TestLocalHealthHandlersEndToEndAndSSE(t *testing.T) {
	now := time.Now().UTC()
	var seenActions []string
	var mu sync.Mutex

	mockNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer test-internal-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		mu.Lock()
		seenActions = append(seenActions, req.Action)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch req.Action {
		case "local_health_summary":
			if strings.Contains(r.URL.Path, "comp_legacy") {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "LOCAL_AI_CONTROL_UNSUPPORTED",
						"message": "upgrade daemon to >= 0.83.0",
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"computer_id":              "comp_1",
					"computer_name":            "Mac Studio",
					"online":                   true,
					"supported":                true,
					"viewer_is_owner":          true,
					"writable":                 true,
					"engine_kind":              "omlx",
					"status":                   "advisory",
					"health_score":             76,
					"sample_turns":             40,
					"min_sample_turns":         20,
					"actionable_finding_count": 1,
					"updated_at_ms":            now.UnixMilli(),
				},
			})
		case "local_health_overview":
			if strings.Contains(r.URL.Path, "comp_legacy") {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "LOCAL_AI_CONTROL_UNSUPPORTED", "message": "upgrade required"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"supported":       true,
					"computer_id":     "comp_1",
					"online":          true,
					"viewer_is_owner": true,
					"writable":        true,
					"engine_kind":     "omlx",
					"status":          "advisory",
					"health_score":    76,
					"snapshots": []map[string]any{
						{
							"snapshot_id": "snap_1",
							"computer_id": "comp_1",
							"status":      "applied",
							"param_diffs": []map[string]any{
								{
									"layer":        "teamhub",
									"knob_key":     "teamhub.system_route:memory",
									"target_id":    "memory",
									"before_value": "follow_another_me",
									"after_value":  "custom:qwen3-8b@low",
								},
							},
						},
					},
				},
			})
		case "local_health_run_checkup":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"report":   map[string]any{"report_id": "rep_new", "computer_id": "comp_1", "status": "ready"},
					"overview": map[string]any{"supported": true, "computer_id": "comp_1", "status": "advisory"},
				},
			})
		case "local_health_prepare_apply":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"already_applied": false,
					"snapshot":        map[string]any{"snapshot_id": "snap_1", "computer_id": "comp_1", "status": "applying"},
					"teamhub_steps": []map[string]any{
						{
							"step_index": 0,
							"knob_key":   "teamhub.system_route:memory",
							"target_id":  "memory",
							"payload": map[string]any{
								"mode":                     "custom",
								"computer_id":              "comp_1",
								"local_runtime_type":       "pi",
								"runtime_model":            "qwen3-8b",
								"runtime_reasoning_effort": "low",
							},
						},
						{
							"step_index":  1,
							"knob_key":    "teamhub.agent_reasoning_effort:agent_busy",
							"target_id":   "agent_busy",
							"after_value": "low",
						},
					},
				},
			})
		case "local_health_apply_daemon":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{"daemon_config_gen": 2},
			})
		case "local_health_finalize_snapshot":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"snapshot":     map[string]any{"snapshot_id": "snap_1", "computer_id": "comp_1", "status": "applied"},
					"verification": map[string]any{"verification_id": "ver_1", "snapshot_id": "snap_1", "verdict": "collecting"},
				},
			})
		case "local_health_rollback_daemon":
			if req.Payload["phase"] == "inspect" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"action": req.Action,
					"result": map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_1",
							"computer_id": "comp_1",
							"status":      "applied",
							"param_diffs": []map[string]any{
								{
									"layer":        "teamhub",
									"knob_key":     "teamhub.system_route:memory",
									"target_id":    "memory",
									"before_value": "follow_another_me",
									"after_value":  "custom:qwen3-8b@low",
								},
							},
						},
					},
				})
				return
			}
			if req.Payload["phase"] == "prepare_and_apply_daemon" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"action": req.Action,
					"result": map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_1",
							"computer_id": "comp_1",
							"param_diffs": []map[string]any{
								{
									"layer":        "teamhub",
									"knob_key":     "teamhub.system_route:memory",
									"target_id":    "memory",
									"before_value": "follow_another_me",
									"after_value":  "custom:qwen3-8b@low",
								},
							},
						},
						"teamhub_before_state": map[string]any{
							"system_routes": map[string]any{
								"memory": map[string]any{"workload_kind": "memory", "mode": "follow_another_me"},
							},
						},
						"restored_daemon_keys": []string{},
						"skipped_daemon_keys":  []string{},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"snapshot":      map[string]any{"snapshot_id": "snap_1", "computer_id": "comp_1", "status": "rolled_back"},
					"restored_keys": []string{},
					"skipped_keys":  []string{},
				},
			})
		case "local_health_dismiss":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{"report_status": "dismissed"},
			})
		case "local_health_policy_update":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"policy": map[string]any{
						"mode":                    "recommend_only",
						"periodic_interval_hours": 168,
						"verification_hours":      48,
						"min_sample_turns":        20,
						"max_auto_risk_level":     "low",
						"auto_rollback_enabled":   false,
						"updated_at_ms":           now.UnixMilli(),
					},
				},
			})
		default:
			http.Error(w, "unknown action", http.StatusBadRequest)
		}
	}))
	defer mockNodeServices.Close()

	routeStore := &stubLocalHealthRouteStore{
		routes: map[string]localhealth.SystemRouteRecord{
			"memory": {WorkloadKind: "memory", Mode: "follow_another_me"},
		},
	}
	agentStore := &stubLocalHealthAgentStore{
		computers: []localhealth.ComputerInfo{
			{ComputerID: "comp_1", DisplayName: "Mac Studio", TenantID: "tenant_space", OwnerActorID: "actor_alice", Online: true},
			{ComputerID: "comp_legacy", DisplayName: "Old Mac", TenantID: "tenant_space", OwnerActorID: "actor_alice", Online: true},
		},
		agents: map[string]localhealth.ComputerAgentRecord{
			"agent_busy": {AgentID: "agent_busy", RuntimeType: "pi", RuntimeModel: "qwen3-32b", RuntimeReasoningEffort: "high", Busy: true},
		},
	}

	application, broker := newLocalHealthTestApp(mockNodeServices.URL, routeStore, agentStore)
	sub := broker.Subscribe(realtime.TenantTopic("tenant_space"))
	defer sub.Close()

	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID:  "comp_1",
			DisplayName: "Mac Studio",
			Status:      "online",
			LastSeenAt:  &now,
			Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_legacy": {
			ComputerID:  "comp_legacy",
			DisplayName: "Old Mac",
			Status:      "online",
			LastSeenAt:  &now,
			Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	// 1. GET tenant summary (comp_1 healthy + comp_legacy gracefully degraded to supported:false)
	c, rec := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-health/summary", nil, gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
	})
	application.getTenantLocalHealthSummary(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("summary status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var sumResp httpapi.TenantLocalHealthSummaryResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &sumResp); err != nil {
		t.Fatalf("decode summary: %v", err)
	}
	if sumResp.ActionableCount != 1 || len(sumResp.Computers) != 2 || sumResp.Computers[1].Supported {
		t.Fatalf("unexpected summary: %+v", sumResp)
	}

	// 2. GET overview for legacy daemon -> 200 supported:false
	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_legacy/local-health", nil, gin.Params{
		{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_legacy"},
	})
	application.getLocalHealthOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("legacy overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var legacyOv httpapi.LocalHealthOverviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &legacyOv); err != nil {
		t.Fatalf("decode legacy overview: %v", err)
	}
	if legacyOv.Supported {
		t.Fatalf("expected legacy overview supported=false")
	}

	// 3. POST run checkup with empty body (optional body per OpenAPI)
	compParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/run", nil, compParams)
	application.runLocalHealthCheckup(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("run status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())

	// 4. POST apply tuning (with busy agent deferral)
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/apply", map[string]any{
		"report_id":       "rep_new",
		"finding_ids":     []string{"f_1"},
		"idempotency_key": "idem-http-1",
	}, compParams)
	application.applyLocalHealthTuning(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var applyResp httpapi.ApplyLocalHealthTuningResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &applyResp); err != nil {
		t.Fatalf("decode apply: %v", err)
	}
	if !reflect.DeepEqual(applyResp.PendingAgentSwitches, []string{"agent_busy"}) {
		t.Fatalf("pending_agent_switches = %v", applyResp.PendingAgentSwitches)
	}

	// 5. POST rollback tuning
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/rollback", map[string]any{
		"snapshot_id":     "snap_1",
		"idempotency_key": "rb-http-1",
	}, compParams)
	application.rollbackLocalHealthTuning(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("rollback status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var rbResp httpapi.RollbackLocalHealthTuningResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &rbResp); err != nil {
		t.Fatalf("decode rollback: %v", err)
	}
	if !reflect.DeepEqual(rbResp.RestoredKeys, []string{"teamhub.system_route:memory"}) {
		t.Fatalf("restored_keys = %v", rbResp.RestoredKeys)
	}

	// 6. POST dismiss
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/dismiss", map[string]any{
		"report_id": "rep_new",
		"action":    "dismiss",
	}, compParams)
	application.dismissLocalHealthFinding(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("dismiss status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 7. PATCH policy
	c, rec = localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/policy", map[string]any{
		"mode":                    "recommend_only",
		"periodic_interval_hours": 168,
	}, compParams)
	application.updateLocalHealthPolicy(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("policy status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Verify SSE invalidation event was emitted for local-models.
	select {
	case ev := <-sub.Events():
		if ev.Kind != realtime.InvalidationKindPrefix+realtime.InvalidateLocalModels || ev.ResourceID != "comp_1" {
			t.Fatalf("unexpected SSE event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("expected invalidate.local-models SSE event")
	}
}

func TestLocalHealthHandlersAuthorizationConflictsAndOffline(t *testing.T) {
	now := time.Now().UTC()
	mockNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Action {
		case "local_health_overview":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"supported":       true,
					"computer_id":     "comp_1",
					"online":          true,
					"viewer_is_owner": true,
					"writable":        true,
					"engine_kind":     "omlx",
					"status":          "advisory",
					"health_score":    70,
					"latest_report":   map[string]any{"report_id": "rep_secret"},
				},
			})
		case "local_health_prepare_apply":
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "CONFIG_DRIFTED",
					"message": `{"conflict_code":"CONFIG_DRIFTED","drifted_keys":["daemon.idle_unload_ttl_sec"],"message":"stale config generation"}`,
				},
			})
		case "local_health_rollback_daemon":
			if req.Payload["phase"] == "inspect" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"action": req.Action,
					"result": map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_1",
							"computer_id": "comp_1",
							"status":      "applied",
							"param_diffs": []map[string]any{
								{
									"layer":        "daemon",
									"knob_key":     "daemon.omlx.max_context_tokens",
									"before_value": "32768",
									"after_value":  "16384",
								},
							},
						},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": req.Action,
				"result": map[string]any{
					"ok":            false,
					"conflict_code": "MANUAL_DRIFT_DETECTED",
					"drifted_keys":  []string{"daemon.omlx.max_context_tokens"},
					"message":       "manual edits detected on daemon",
				},
			})
		}
	}))
	defer mockNodeServices.Close()

	application, _ := newLocalHealthTestApp(mockNodeServices.URL, &stubLocalHealthRouteStore{}, &stubLocalHealthAgentStore{})
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID:  "comp_1",
			DisplayName: "Alice Mac",
			Status:      "online",
			LastSeenAt:  &now,
			Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID:  "comp_offline",
			DisplayName: "Offline Mac",
			Status:      "offline",
			Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	nonOwnerSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	compParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}

	// Non-owner GET overview succeeds read-only with redacted details.
	c, rec := localAiTestContextWithSession(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_1/local-health", nil, compParams, nonOwnerSession)
	application.getLocalHealthOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("non-owner overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var guestOv httpapi.LocalHealthOverviewResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &guestOv)
	if guestOv.ViewerIsOwner || guestOv.Writable || guestOv.LatestReport != nil {
		t.Fatalf("non-owner overview must be redacted: %+v", guestOv)
	}

	// Non-owner MUST receive 403 FORBIDDEN on all 5 write endpoints.
	writeCalls := []struct {
		name    string
		method  string
		path    string
		body    any
		handler func(*gin.Context)
	}{
		{"run", http.MethodPost, "/run", map[string]any{"force": true}, application.runLocalHealthCheckup},
		{"apply", http.MethodPost, "/apply", map[string]any{"report_id": "r", "finding_ids": []string{"f"}, "idempotency_key": "k"}, application.applyLocalHealthTuning},
		{"rollback", http.MethodPost, "/rollback", map[string]any{"snapshot_id": "s", "idempotency_key": "k"}, application.rollbackLocalHealthTuning},
		{"dismiss", http.MethodPost, "/dismiss", map[string]any{"report_id": "r", "action": "dismiss"}, application.dismissLocalHealthFinding},
		{"policy", http.MethodPatch, "/policy", map[string]any{"mode": "recommend_only"}, application.updateLocalHealthPolicy},
	}
	for _, tc := range writeCalls {
		c, rec = localAiTestContextWithSession(tc.method, "/v0/tenants/tenant_space/local-computers/comp_1/local-health"+tc.path, tc.body, compParams, nonOwnerSession)
		tc.handler(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("non-owner %s returned status=%d want 403 body=%s", tc.name, rec.Code, rec.Body.String())
		}
	}

	// Owner Apply conflict -> HTTP 409 LocalHealthApplyConflictErrorResponse.
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/apply", map[string]any{
		"report_id": "rep_1", "finding_ids": []string{"f_1"}, "idempotency_key": "idem-c",
	}, compParams)
	application.applyLocalHealthTuning(c)
	if rec.Code != http.StatusConflict {
		t.Fatalf("apply conflict status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var applyConflict httpapi.LocalHealthApplyConflictErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &applyConflict); err != nil {
		t.Fatalf("decode apply conflict: %v", err)
	}
	if applyConflict.Error.Code != httpapi.LocalHealthApplyConflictConfigDrifted ||
		applyConflict.Error.DriftedKeys == nil ||
		!reflect.DeepEqual(*applyConflict.Error.DriftedKeys, []string{"daemon.idle_unload_ttl_sec"}) {
		t.Fatalf("unexpected apply conflict response: %+v", applyConflict)
	}

	// Owner Rollback conflict -> HTTP 409 LocalHealthRollbackConflictErrorResponse.
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/local-health/rollback", map[string]any{
		"snapshot_id": "snap_1", "idempotency_key": "rb-c",
	}, compParams)
	application.rollbackLocalHealthTuning(c)
	if rec.Code != http.StatusConflict {
		t.Fatalf("rollback conflict status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())
	var rbConflict httpapi.LocalHealthRollbackConflictErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &rbConflict); err != nil {
		t.Fatalf("decode rollback conflict: %v", err)
	}
	if rbConflict.Error.Code != httpapi.LocalHealthRollbackConflictManualDriftDetected ||
		!reflect.DeepEqual(rbConflict.Error.DriftedKeys, []string{"daemon.omlx.max_context_tokens"}) {
		t.Fatalf("unexpected rollback conflict response: %+v", rbConflict)
	}

	// Offline computer -> 200 on overview, 503 on write.
	offParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}
	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_offline/local-health", nil, offParams)
	application.getLocalHealthOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("offline overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	assertBodyHasNoNullSlices(t, rec.Body.String())

	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_offline/local-health/run", nil, offParams)
	application.runLocalHealthCheckup(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("offline run status=%d want 503 body=%s", rec.Code, rec.Body.String())
	}
}

func TestLocalHealthMobileGatewayAllowlist(t *testing.T) {
	allowlisted := map[string]bool{}
	for _, r := range mobilegateway.Routes() {
		allowlisted[r.Method+" "+r.Pattern] = true
	}
	want := []string{
		"GET /v0/tenants/:/local-health/summary",
		"GET /v0/tenants/:/local-computers/:/local-health",
		"POST /v0/tenants/:/local-computers/:/local-health/run",
		"POST /v0/tenants/:/local-computers/:/local-health/apply",
		"POST /v0/tenants/:/local-computers/:/local-health/rollback",
		"POST /v0/tenants/:/local-computers/:/local-health/dismiss",
		"PATCH /v0/tenants/:/local-computers/:/local-health/policy",
	}
	for _, route := range want {
		if !allowlisted[route] {
			t.Errorf("mobilegateway allowlist missing local-health route %s", route)
		}
	}
}

func TestAppLocalHealthReusesOrchestratorAcrossConcurrentCalls(t *testing.T) {
	t.Parallel()

	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	const callers = 16
	results := make([]*localhealth.Orchestrator, callers)
	var wg sync.WaitGroup
	for i := range callers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx] = a.localHealth()
		}(i)
	}
	wg.Wait()
	if results[0] == nil {
		t.Fatal("expected non-nil local health orchestrator")
	}
	for i := 1; i < callers; i++ {
		if results[i] != results[0] {
			t.Fatalf("caller %d got distinct orchestrator instance %p != %p", i, results[i], results[0])
		}
	}
}
