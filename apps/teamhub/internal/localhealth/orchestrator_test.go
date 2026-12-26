package localhealth

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type dispatchedCall struct {
	ComputerID string
	Action     string
	Payload    map[string]any
}

type fakeDaemonClient struct {
	mu      sync.Mutex
	calls   []dispatchedCall
	handler func(ctx context.Context, computer ComputerInfo, action string, payload map[string]any) (map[string]any, error)
}

func (f *fakeDaemonClient) Dispatch(
	ctx context.Context,
	computer ComputerInfo,
	action string,
	payload map[string]any,
) (map[string]any, error) {
	f.mu.Lock()
	f.calls = append(f.calls, dispatchedCall{
		ComputerID: computer.ComputerID,
		Action:     action,
		Payload:    payload,
	})
	h := f.handler
	f.mu.Unlock()
	if h == nil {
		return map[string]any{}, nil
	}
	return h(ctx, computer, action, payload)
}

func (f *fakeDaemonClient) recordedCalls() []dispatchedCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]dispatchedCall, len(f.calls))
	copy(out, f.calls)
	return out
}

type fakeRouteStore struct {
	mu        sync.Mutex
	routes    map[string]SystemRouteRecord
	updates   []SystemRouteRecord
	failKinds map[string]error
	opLog     *[]string
}

func (s *fakeRouteStore) ListSystemRoutes(_ context.Context, _, _ string) ([]SystemRouteRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]SystemRouteRecord, 0, len(s.routes))
	for _, r := range s.routes {
		out = append(out, r)
	}
	return out, nil
}

func (s *fakeRouteStore) UpdateSystemRoute(_ context.Context, _, _ string, route SystemRouteRecord) (SystemRouteRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.opLog != nil {
		*s.opLog = append(*s.opLog, "route:"+route.WorkloadKind+"="+route.Mode+":"+route.RuntimeModel)
	}
	if err := s.failKinds[route.WorkloadKind]; err != nil {
		return SystemRouteRecord{}, err
	}
	if s.routes == nil {
		s.routes = map[string]SystemRouteRecord{}
	}
	s.routes[route.WorkloadKind] = route
	s.updates = append(s.updates, route)
	return route, nil
}

type fakeAgentStore struct {
	mu         sync.Mutex
	computers  []ComputerInfo
	agents     map[string]ComputerAgentRecord
	updates    []AgentRuntimeUpdate
	failAgents map[string]error
	opLog      *[]string
}

func (s *fakeAgentStore) ListOwnedComputers(_ context.Context, _, _ string) ([]ComputerInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]ComputerInfo, len(s.computers))
	copy(out, s.computers)
	return out, nil
}

func (s *fakeAgentStore) ListComputerAgents(_ context.Context, _, _, _ string) ([]ComputerAgentRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]ComputerAgentRecord, 0, len(s.agents))
	for _, a := range s.agents {
		out = append(out, a)
	}
	return out, nil
}

func (s *fakeAgentStore) UpdateComputerAgentRuntime(
	_ context.Context,
	_, _, _ string,
	update AgentRuntimeUpdate,
) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.opLog != nil {
		*s.opLog = append(*s.opLog, "agent:"+update.AgentID+"="+update.RuntimeModel+"@"+update.RuntimeReasoningEffort)
	}
	if err := s.failAgents[update.AgentID]; err != nil {
		return false, err
	}
	s.updates = append(s.updates, update)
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

type fakeBroadcaster struct {
	mu     sync.Mutex
	events []string
}

func (b *fakeBroadcaster) BroadcastLocalModelsRefresh(_ context.Context, tenantID, computerID string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.events = append(b.events, tenantID+":"+computerID)
}

func (b *fakeBroadcaster) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.events)
}

func assertNoNullJSONArrays(t *testing.T, v any) {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal JSON: %v", err)
	}
	text := string(raw)
	for _, field := range []string{
		`"computers":null`,
		`"recent_reports":null`,
		`"snapshots":null`,
		`"findings":null`,
		`"secondary_findings":null`,
		`"evidence_rule_ids":null`,
		`"evidence_metrics":null`,
		`"sparkline_points":null`,
		`"external_holders":null`,
		`"param_diffs":null`,
		`"manual_commands":null`,
		`"finding_ids":null`,
		`"deltas":null`,
		`"pending_agent_switches":null`,
		`"restored_keys":null`,
		`"skipped_keys":null`,
		`"drifted_keys":null`,
	} {
		if strings.Contains(text, field) {
			t.Fatalf("serialized JSON contains nil slice %s in %s", field, text)
		}
	}
}

func TestGetTenantSummaryConcurrencyOfflineUnsupportedAndNonOwnerRedaction(t *testing.T) {
	fixedNow := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	viewer := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}

	agentStore := &fakeAgentStore{
		computers: []ComputerInfo{
			{ComputerID: "comp_adv", DisplayName: "Mac Studio", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true},
			{ComputerID: "comp_off", DisplayName: "MacBook Offline", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: false},
			{ComputerID: "comp_old", DisplayName: "Legacy Box", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true},
			{ComputerID: "comp_reg", DisplayName: "Regressed Rig", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true},
			{ComputerID: "comp_other", DisplayName: "Teammate Mac", TenantID: "tenant_1", OwnerActorID: "actor_other", Online: true},
		},
	}
	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, comp ComputerInfo, action string, _ map[string]any) (map[string]any, error) {
			if action != "local_health_summary" {
				t.Fatalf("unexpected action %s", action)
			}
			switch comp.ComputerID {
			case "comp_adv":
				return map[string]any{
					"computer_id":              "comp_adv",
					"computer_name":            "Mac Studio",
					"online":                   true,
					"supported":                true,
					"viewer_is_owner":          true,
					"writable":                 true,
					"engine_kind":              "omlx",
					"status":                   "advisory",
					"health_score":             74,
					"sample_turns":             42,
					"min_sample_turns":         20,
					"active_report_id":         "rep_1",
					"top_rule_id":              "R05_BACKGROUND_STANDBY_DROP",
					"actionable_finding_count": 2,
					"updated_at_ms":            fixedNow.UnixMilli(),
				}, nil
			case "comp_old":
				return nil, &DaemonControlError{
					Status:      409,
					Code:        "LOCAL_AI_CONTROL_UNSUPPORTED",
					Message:     "upgrade required",
					Unsupported: true,
				}
			case "comp_reg":
				return map[string]any{
					"computer_id":              "comp_reg",
					"computer_name":            "Regressed Rig",
					"online":                   true,
					"supported":                true,
					"viewer_is_owner":          true,
					"writable":                 true,
					"engine_kind":              "omlx",
					"status":                   "regressed",
					"health_score":             48,
					"sample_turns":             30,
					"min_sample_turns":         20,
					"actionable_finding_count": 1,
					"verification_verdict":     "regressed",
					"rollback_recommended":     true,
					"updated_at_ms":            fixedNow.UnixMilli(),
				}, nil
			case "comp_other":
				return map[string]any{
					"computer_id":              "comp_other",
					"computer_name":            "Teammate Mac",
					"online":                   true,
					"supported":                true,
					"viewer_is_owner":          true,
					"writable":                 true,
					"engine_kind":              "ollama",
					"status":                   "critical",
					"health_score":             30,
					"sample_turns":             50,
					"min_sample_turns":         20,
					"active_report_id":         "rep_secret",
					"top_rule_id":              "R01_KV_CACHE_OOM_PRESSURE",
					"actionable_finding_count": 4,
					"rollback_recommended":     true,
					"updated_at_ms":            fixedNow.UnixMilli(),
				}, nil
			default:
				return nil, errors.New("unexpected computer")
			}
		},
	}

	orch := NewOrchestrator(daemon, nil, agentStore, nil).WithClock(func() time.Time { return fixedNow })
	summary, err := orch.GetTenantSummary(context.Background(), viewer)
	if err != nil {
		t.Fatalf("GetTenantSummary returned error: %v", err)
	}
	assertNoNullJSONArrays(t, summary)

	if summary.HighestSeverity != httpapi.LocalHealthSummarySeverityRegressed {
		t.Fatalf("highest_severity = %s, want regressed", summary.HighestSeverity)
	}
	if summary.ActionableCount != 3 {
		t.Fatalf("actionable_count = %d, want 3 (owned computers only)", summary.ActionableCount)
	}
	if summary.RegressedCount != 1 {
		t.Fatalf("regressed_count = %d, want 1", summary.RegressedCount)
	}
	if len(summary.Computers) != 5 {
		t.Fatalf("computers len = %d, want 5", len(summary.Computers))
	}
	// Offline computer placeholder
	if summary.Computers[1].Online || !summary.Computers[1].Supported {
		t.Fatalf("offline computer = %+v", summary.Computers[1])
	}
	// Legacy daemon degraded cleanly
	if !summary.Computers[2].Online || summary.Computers[2].Supported {
		t.Fatalf("legacy computer = %+v, want online=true supported=false", summary.Computers[2])
	}
	// Non-owner computer redacted
	other := summary.Computers[4]
	if other.ViewerIsOwner || other.Writable || other.ActionableFindingCount != 0 ||
		other.ActiveReportId != nil || other.TopRuleId != nil || other.RollbackRecommended {
		t.Fatalf("non-owner computer was not redacted: %+v", other)
	}
}

func TestGetOverviewAndRunCheckupContextAndDegradation(t *testing.T) {
	fixedNow := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	nonOwner := ViewerContext{AccountID: "acct_2", ActorID: "actor_guest", TenantID: "tenant_1"}
	comp := ComputerInfo{
		ComputerID:   "comp_1",
		DisplayName:  "Mac Studio",
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		Online:       true,
		FallbackCloud: &FallbackCloudRoute{
			Available:    true,
			RuntimeType:  "claude",
			RuntimeModel: "claude-sonnet-4-5",
		},
	}

	routeStore := &fakeRouteStore{
		routes: map[string]SystemRouteRecord{
			"memory": {
				WorkloadKind:           "memory",
				Mode:                   "follow_another_me",
				ComputerID:             "comp_1",
				LocalRuntimeType:       "pi",
				RuntimeModel:           "qwen3-32b",
				RuntimeReasoningEffort: "high",
			},
		},
	}
	agentStore := &fakeAgentStore{
		agents: map[string]ComputerAgentRecord{
			"agent_1": {
				AgentID:                "agent_1",
				Name:                   "Coder",
				RuntimeType:            "pi",
				RuntimeModel:           "qwen3-32b",
				RuntimeReasoningEffort: "high",
				ConfigurationRevision:  7,
				Busy:                   true,
			},
		},
	}
	broadcaster := &fakeBroadcaster{}

	var lastPayload map[string]any
	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
			lastPayload = payload
			switch action {
			case "local_health_overview":
				return map[string]any{
					"supported":       true,
					"computer_id":     "comp_1",
					"online":          true,
					"viewer_is_owner": true,
					"writable":        true,
					"engine_kind":     "omlx",
					"status":          "advisory",
					"health_score":    78,
					"latest_report": map[string]any{
						"report_id":   "rep_1",
						"computer_id": "comp_1",
						"findings": []map[string]any{
							{"finding_id": "f_1", "rule_id": "R05_BACKGROUND_STANDBY_DROP"},
						},
					},
				}, nil
			case "local_health_run_checkup":
				return map[string]any{
					"report": map[string]any{
						"report_id":   "rep_2",
						"computer_id": "comp_1",
					},
					"overview": map[string]any{
						"supported":   true,
						"computer_id": "comp_1",
						"status":      "healthy",
					},
				}, nil
			default:
				return map[string]any{}, nil
			}
		},
	}

	orch := NewOrchestrator(daemon, routeStore, agentStore, broadcaster).WithClock(func() time.Time { return fixedNow })

	// Owner overview passes teamhub_context and normalizes nil slices.
	ov, err := orch.GetOverview(context.Background(), owner, comp)
	if err != nil {
		t.Fatalf("GetOverview owner: %v", err)
	}
	assertNoNullJSONArrays(t, ov)
	if !ov.Supported || !ov.ViewerIsOwner || ov.LatestReport == nil {
		t.Fatalf("unexpected owner overview: %+v", ov)
	}
	thCtx, _ := lastPayload["teamhub_context"].(map[string]any)
	if thCtx == nil {
		t.Fatalf("missing teamhub_context in overview payload")
	}
	if rawRoutes, _ := thCtx["system_routes"].([]SystemRouteRecord); len(rawRoutes) != 1 {
		t.Fatalf("expected 1 system_route in teamhub_context, got %#v", thCtx["system_routes"])
	}
	if rawAgents, _ := thCtx["agents"].([]ComputerAgentRecord); len(rawAgents) != 1 || rawAgents[0].ConfigurationRevision != 7 || !rawAgents[0].Busy {
		t.Fatalf("unexpected agents in teamhub_context: %#v", thCtx["agents"])
	}

	// Non-owner overview redacts sensitive details and omits owner routes/agents.
	guestOv, err := orch.GetOverview(context.Background(), nonOwner, comp)
	if err != nil {
		t.Fatalf("GetOverview non-owner: %v", err)
	}
	assertNoNullJSONArrays(t, guestOv)
	if guestOv.ViewerIsOwner || guestOv.Writable || guestOv.LatestReport != nil || len(guestOv.Snapshots) != 0 {
		t.Fatalf("non-owner overview leaked details: %+v", guestOv)
	}
	guestCtx, _ := lastPayload["teamhub_context"].(map[string]any)
	if rawRoutes, _ := guestCtx["system_routes"].([]SystemRouteRecord); len(rawRoutes) != 0 {
		t.Fatalf("non-owner teamhub_context must not include owner routes: %#v", rawRoutes)
	}

	// Non-owner cannot run checkup.
	if _, err := orch.RunCheckup(context.Background(), nonOwner, comp, httpapi.RunLocalHealthCheckupRequest{}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-owner RunCheckup err = %v, want ErrForbidden", err)
	}

	// Owner checkup succeeds and emits SSE refresh.
	force := true
	runResp, err := orch.RunCheckup(context.Background(), owner, comp, httpapi.RunLocalHealthCheckupRequest{Force: &force})
	if err != nil {
		t.Fatalf("RunCheckup owner: %v", err)
	}
	assertNoNullJSONArrays(t, runResp)
	if runResp.Report.ReportId != "rep_2" {
		t.Fatalf("report_id = %s, want rep_2", runResp.Report.ReportId)
	}
	if broadcaster.count() != 1 {
		t.Fatalf("expected 1 SSE broadcast, got %d", broadcaster.count())
	}

	// Legacy Daemon degrades cleanly on GetOverview.
	daemon.handler = func(_ context.Context, _ ComputerInfo, _ string, _ map[string]any) (map[string]any, error) {
		return nil, &DaemonControlError{Status: 409, Code: "LOCAL_HEALTH_UNSUPPORTED", Unsupported: true}
	}
	legacyOv, err := orch.GetOverview(context.Background(), owner, comp)
	if err != nil {
		t.Fatalf("legacy GetOverview should not fail: %v", err)
	}
	assertNoNullJSONArrays(t, legacyOv)
	if legacyOv.Supported || !legacyOv.Online || legacyOv.Writable {
		t.Fatalf("legacy overview = %+v, want supported=false online=true writable=false", legacyOv)
	}
}

func TestApplySagaFullLifecycleAndBusyAgentDeferral(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", DisplayName: "Mac Studio", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	routeStore := &fakeRouteStore{
		routes: map[string]SystemRouteRecord{
			"memory": {WorkloadKind: "memory", Mode: "follow_another_me"},
		},
	}
	agentStore := &fakeAgentStore{
		agents: map[string]ComputerAgentRecord{
			"agent_busy": {
				AgentID:                "agent_busy",
				Name:                   "Busy Agent",
				RuntimeType:            "pi",
				RuntimeModel:           "qwen3-32b",
				RuntimeReasoningEffort: "high",
				ConfigurationRevision:  4,
				Busy:                   true,
			},
			"agent_idle": {
				AgentID:                "agent_idle",
				Name:                   "Idle Agent",
				RuntimeType:            "pi",
				RuntimeModel:           "qwen3-32b",
				RuntimeReasoningEffort: "medium",
				ConfigurationRevision:  2,
				Busy:                   false,
			},
		},
	}
	broadcaster := &fakeBroadcaster{}

	var finalizePayload map[string]any
	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
			switch action {
			case "local_health_prepare_apply":
				return map[string]any{
					"already_applied": false,
					"snapshot": map[string]any{
						"snapshot_id": "snap_1",
						"computer_id": "comp_1",
						"report_id":   "rep_1",
						"status":      "applying",
						"finding_ids": []string{"f_1", "f_2"},
					},
					"daemon_steps": []map[string]any{
						{"step_index": 0, "knob_key": "daemon.standby_policy", "after_value": "wake_on_demand"},
					},
					"teamhub_steps": []map[string]any{
						{
							"step_index":  1,
							"knob_key":    "teamhub.system_route:memory",
							"target_id":   "memory",
							"after_value": "custom:qwen3-8b@low",
							"payload": map[string]any{
								"mode":                     "custom",
								"computer_id":              "comp_1",
								"local_runtime_type":       "pi",
								"runtime_model":            "qwen3-8b",
								"runtime_reasoning_effort": "low",
							},
						},
						{
							"step_index":  2,
							"knob_key":    "teamhub.agent_reasoning_effort:agent_busy",
							"target_id":   "agent_busy",
							"after_value": "low",
							"payload":     map[string]any{"runtime_reasoning_effort": "low"},
						},
						{
							"step_index":  3,
							"knob_key":    "teamhub.agent_model:agent_idle",
							"target_id":   "agent_idle",
							"after_value": "qwen3-14b",
							"payload":     map[string]any{"runtime_model": "qwen3-14b"},
						},
					},
					"reload_required":      true,
					"estimated_reload_sec": 6,
				}, nil
			case "local_health_apply_daemon":
				return map[string]any{
					"daemon_config_gen":    5,
					"applied_daemon_keys":  []string{"daemon.standby_policy"},
					"reload_required":      true,
					"estimated_reload_sec": 8,
				}, nil
			case "local_health_finalize_snapshot":
				finalizePayload = payload
				return map[string]any{
					"snapshot": map[string]any{
						"snapshot_id": "snap_1",
						"computer_id": "comp_1",
						"status":      "applied",
					},
					"verification": map[string]any{
						"verification_id": "ver_1",
						"snapshot_id":     "snap_1",
						"computer_id":     "comp_1",
						"verdict":         "collecting",
					},
				}, nil
			default:
				return nil, errors.New("unexpected action: " + action)
			}
		},
	}

	orch := NewOrchestrator(daemon, routeStore, agentStore, broadcaster)
	gen := int64(4)
	resp, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
		ReportId:                "rep_1",
		FindingIds:              []string{"f_1", "f_2"},
		IdempotencyKey:          "idem-1",
		ExpectedDaemonConfigGen: &gen,
	})
	if err != nil {
		t.Fatalf("Apply failed: %v", err)
	}
	assertNoNullJSONArrays(t, resp)

	if resp.Snapshot.SnapshotId != "snap_1" || resp.Snapshot.Status != httpapi.LocalHealthSnapshotStatusApplied {
		t.Fatalf("unexpected snapshot: %+v", resp.Snapshot)
	}
	if resp.Verification == nil || resp.Verification.VerificationId != "ver_1" {
		t.Fatalf("expected verification ver_1, got %+v", resp.Verification)
	}
	if !reflect.DeepEqual(resp.PendingAgentSwitches, []string{"agent_busy"}) {
		t.Fatalf("pending_agent_switches = %v, want [agent_busy]", resp.PendingAgentSwitches)
	}
	if !resp.ReloadRequired || resp.EstimatedReloadSec != 8 {
		t.Fatalf("reload = (%v, %d), want (true, 8)", resp.ReloadRequired, resp.EstimatedReloadSec)
	}
	if finalizePayload["outcome"] != "succeeded" {
		t.Fatalf("finalize outcome = %v, want succeeded", finalizePayload["outcome"])
	}
	if routeStore.routes["memory"].Mode != "custom" || routeStore.routes["memory"].RuntimeModel != "qwen3-8b" {
		t.Fatalf("memory route not updated: %+v", routeStore.routes["memory"])
	}
	if agentStore.agents["agent_busy"].PendingReasoningEffort != "low" {
		t.Fatalf("busy agent should have pending switch, got %+v", agentStore.agents["agent_busy"])
	}
	if agentStore.agents["agent_idle"].RuntimeModel != "qwen3-14b" {
		t.Fatalf("idle agent model not updated: %+v", agentStore.agents["agent_idle"])
	}
	if broadcaster.count() != 1 {
		t.Fatalf("expected 1 SSE broadcast, got %d", broadcaster.count())
	}
}

func TestApplyIdempotentReplay(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}
	routeStore := &fakeRouteStore{}
	agentStore := &fakeAgentStore{}
	broadcaster := &fakeBroadcaster{}

	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, _ map[string]any) (map[string]any, error) {
			if action != "local_health_prepare_apply" {
				t.Fatalf("idempotent replay must not call %s", action)
			}
			return map[string]any{
				"already_applied": true,
				"snapshot": map[string]any{
					"snapshot_id": "snap_existing",
					"computer_id": "comp_1",
					"status":      "applied",
				},
				"pending_agent_switches": []string{"agent_busy"},
				"reload_required":        false,
			}, nil
		},
	}

	orch := NewOrchestrator(daemon, routeStore, agentStore, broadcaster)
	resp, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
		ReportId:       "rep_1",
		FindingIds:     []string{"f_1"},
		IdempotencyKey: "idem-replay",
	})
	if err != nil {
		t.Fatalf("idempotent Apply failed: %v", err)
	}
	assertNoNullJSONArrays(t, resp)
	if resp.Snapshot.SnapshotId != "snap_existing" {
		t.Fatalf("snapshot_id = %s, want snap_existing", resp.Snapshot.SnapshotId)
	}
	if !reflect.DeepEqual(resp.PendingAgentSwitches, []string{"agent_busy"}) {
		t.Fatalf("pending_agent_switches = %v", resp.PendingAgentSwitches)
	}
	if len(daemon.recordedCalls()) != 1 {
		t.Fatalf("expected 1 daemon call, got %d", len(daemon.recordedCalls()))
	}
	if len(routeStore.updates) != 0 || len(agentStore.updates) != 0 {
		t.Fatalf("idempotent replay mutated TeamHub stores")
	}
}

func TestApplyOptimisticLockConflicts(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	t.Run("CONFIG_DRIFTED from error envelope", func(t *testing.T) {
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, _ string, _ map[string]any) (map[string]any, error) {
				return nil, &DaemonControlError{
					Status:  409,
					Code:    "CONFIG_DRIFTED",
					Message: `{"conflict_code":"CONFIG_DRIFTED","drifted_keys":["daemon.idle_unload_ttl_sec"],"message":"config gen mismatch"}`,
				}
			},
		}
		orch := NewOrchestrator(daemon, &fakeRouteStore{}, &fakeAgentStore{}, nil)
		_, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
			ReportId: "rep_1", FindingIds: []string{"f_1"}, IdempotencyKey: "idem-1",
		})
		var conflict *ApplyConflictError
		if !errors.As(err, &conflict) {
			t.Fatalf("expected ApplyConflictError, got %v", err)
		}
		if conflict.Code != httpapi.LocalHealthApplyConflictConfigDrifted || conflict.Retryable {
			t.Fatalf("unexpected conflict: %+v", conflict)
		}
		if !reflect.DeepEqual(conflict.DriftedKeys, []string{"daemon.idle_unload_ttl_sec"}) {
			t.Fatalf("drifted_keys = %v", conflict.DriftedKeys)
		}
	})

	t.Run("APPLY_IN_PROGRESS from ok:false payload", func(t *testing.T) {
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, _ string, _ map[string]any) (map[string]any, error) {
				return map[string]any{
					"ok":            false,
					"conflict_code": "APPLY_IN_PROGRESS",
					"drifted_keys":  []string{},
					"message":       "another apply holds the lock",
				}, nil
			},
		}
		orch := NewOrchestrator(daemon, &fakeRouteStore{}, &fakeAgentStore{}, nil)
		_, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
			ReportId: "rep_1", FindingIds: []string{"f_1"}, IdempotencyKey: "idem-2",
		})
		var conflict *ApplyConflictError
		if !errors.As(err, &conflict) {
			t.Fatalf("expected ApplyConflictError, got %v", err)
		}
		if conflict.Code != httpapi.LocalHealthApplyConflictApplyInProgress || !conflict.Retryable {
			t.Fatalf("unexpected conflict: %+v", conflict)
		}
	})
}

func TestApplyCompensationOnTeamHubStepFailure(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	var opLog []string
	routeStore := &fakeRouteStore{
		routes: map[string]SystemRouteRecord{
			"memory": {WorkloadKind: "memory", Mode: "follow_another_me"},
		},
		opLog: &opLog,
	}
	agentStore := &fakeAgentStore{
		agents: map[string]ComputerAgentRecord{
			"agent_1": {AgentID: "agent_1", RuntimeType: "pi", RuntimeModel: "qwen3-32b", RuntimeReasoningEffort: "high"},
			"agent_2": {AgentID: "agent_2", RuntimeType: "pi", RuntimeModel: "qwen3-32b", RuntimeReasoningEffort: "high"},
		},
		failAgents: map[string]error{"agent_2": errors.New("db write error")},
		opLog:      &opLog,
	}
	broadcaster := &fakeBroadcaster{}

	var compensatedPayload map[string]any
	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
			switch action {
			case "local_health_prepare_apply":
				return map[string]any{
					"already_applied": false,
					"snapshot":        map[string]any{"snapshot_id": "snap_comp", "computer_id": "comp_1"},
					"teamhub_steps": []map[string]any{
						{
							"step_index": 0,
							"knob_key":   "teamhub.system_route:memory",
							"target_id":  "memory",
							"payload": map[string]any{
								"mode":               "custom",
								"computer_id":        "comp_1",
								"local_runtime_type": "pi",
								"runtime_model":      "qwen3-8b",
							},
						},
						{
							"step_index":  1,
							"knob_key":    "teamhub.agent_reasoning_effort:agent_1",
							"target_id":   "agent_1",
							"after_value": "low",
						},
						{
							"step_index":  2,
							"knob_key":    "teamhub.agent_model:agent_2",
							"target_id":   "agent_2",
							"after_value": "qwen3-14b",
						},
					},
				}, nil
			case "local_health_apply_daemon":
				return map[string]any{"daemon_config_gen": 9}, nil
			case "local_health_finalize_snapshot":
				compensatedPayload = payload
				return map[string]any{
					"snapshot":                map[string]any{"snapshot_id": "snap_comp", "status": "rolled_back_on_error"},
					"compensated_daemon_keys": []string{"daemon.idle_unload_ttl_sec"},
				}, nil
			default:
				return nil, errors.New("unexpected action")
			}
		},
	}

	orch := NewOrchestrator(daemon, routeStore, agentStore, broadcaster)
	_, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
		ReportId: "rep_1", FindingIds: []string{"f_1"}, IdempotencyKey: "idem-comp",
	})
	if err == nil {
		t.Fatalf("expected error on failing teamhub step")
	}
	// Verify exact execution order: apply route, apply agent_1, fail agent_2, reverse-compensate agent_1, reverse-compensate route.
	wantLog := []string{
		"route:memory=custom:qwen3-8b",
		"agent:agent_1=qwen3-32b@low",
		"agent:agent_2=qwen3-14b@high",
		"agent:agent_1=qwen3-32b@high",
		"route:memory=follow_another_me:",
	}
	if !reflect.DeepEqual(opLog, wantLog) {
		t.Fatalf("compensation op order = %v, want %v", opLog, wantLog)
	}
	if compensatedPayload == nil || compensatedPayload["outcome"] != "failed_compensate" {
		t.Fatalf("expected failed_compensate finalize call, got %#v", compensatedPayload)
	}
	if routeStore.routes["memory"].Mode != "follow_another_me" {
		t.Fatalf("memory route not restored: %+v", routeStore.routes["memory"])
	}
	if agentStore.agents["agent_1"].RuntimeReasoningEffort != "high" {
		t.Fatalf("agent_1 effort not restored: %+v", agentStore.agents["agent_1"])
	}
}

func TestRollbackDriftProtectionSelectiveAndForce(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	snapshotDiffs := []map[string]any{
		{
			"layer":        "daemon",
			"knob_key":     "daemon.idle_unload_ttl_sec",
			"before_value": "300",
			"after_value":  "1200",
		},
		{
			"layer":        "teamhub",
			"knob_key":     "teamhub.system_route:memory",
			"target_id":    "memory",
			"before_value": "follow_another_me",
			"after_value":  "custom:qwen3-8b@low",
		},
		{
			"layer":        "teamhub",
			"knob_key":     "teamhub.agent_reasoning_effort:agent_1",
			"target_id":    "agent_1",
			"before_value": "high",
			"after_value":  "low",
		},
	}

	makeOverview := func() map[string]any {
		return map[string]any{
			"supported":   true,
			"computer_id": "comp_1",
			"snapshots": []map[string]any{
				{
					"snapshot_id": "snap_1",
					"computer_id": "comp_1",
					"status":      "applied",
					"param_diffs": snapshotDiffs,
				},
			},
		}
	}

	t.Run("manual drift returns 409 with merged daemon and teamhub keys", func(t *testing.T) {
		routeStore := &fakeRouteStore{
			routes: map[string]SystemRouteRecord{
				// User manually switched memory route to another model -> drifted!
				"memory": {WorkloadKind: "memory", Mode: "custom", RuntimeModel: "manual-model", RuntimeReasoningEffort: "medium"},
			},
		}
		agentStore := &fakeAgentStore{
			agents: map[string]ComputerAgentRecord{
				"agent_1": {AgentID: "agent_1", RuntimeType: "pi", RuntimeModel: "qwen3-32b", RuntimeReasoningEffort: "low"},
			},
		}
		var seenDrifted []string
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
				if action == "local_health_overview" {
					return makeOverview(), nil
				}
				if action == "local_health_rollback_daemon" {
					if payload["phase"] == "inspect" {
						return map[string]any{
							"snapshot": map[string]any{
								"snapshot_id": "snap_1",
								"computer_id": "comp_1",
								"status":      "applied",
								"param_diffs": snapshotDiffs,
							},
						}, nil
					}
					seenDrifted, _ = payload["teamhub_drifted_keys"].([]string)
					return map[string]any{
						"ok":            false,
						"conflict_code": "MANUAL_DRIFT_DETECTED",
						"drifted_keys":  []string{"daemon.idle_unload_ttl_sec"},
						"message":       "manual edits detected",
					}, nil
				}
				return nil, errors.New("unexpected action")
			},
		}

		orch := NewOrchestrator(daemon, routeStore, agentStore, nil)
		_, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
			SnapshotId:     "snap_1",
			IdempotencyKey: "rb-1",
		})
		var conflict *RollbackConflictError
		if !errors.As(err, &conflict) {
			t.Fatalf("expected RollbackConflictError, got %v", err)
		}
		if conflict.Code != httpapi.LocalHealthRollbackConflictManualDriftDetected {
			t.Fatalf("code = %s", conflict.Code)
		}
		if !reflect.DeepEqual(seenDrifted, []string{"teamhub.system_route:memory"}) {
			t.Fatalf("teamhub_drifted_keys sent to daemon = %v", seenDrifted)
		}
		if !reflect.DeepEqual(conflict.DriftedKeys, []string{"daemon.idle_unload_ttl_sec", "teamhub.system_route:memory"}) {
			t.Fatalf("merged drifted_keys = %v", conflict.DriftedKeys)
		}
		if len(routeStore.updates) != 0 || len(agentStore.updates) != 0 {
			t.Fatalf("must not mutate TeamHub on drift conflict")
		}
	})

	t.Run("selective rollback skips drifted keys and restores clean keys", func(t *testing.T) {
		routeStore := &fakeRouteStore{
			routes: map[string]SystemRouteRecord{
				"memory": {WorkloadKind: "memory", Mode: "custom", RuntimeModel: "manual-model"},
			},
		}
		agentStore := &fakeAgentStore{
			agents: map[string]ComputerAgentRecord{
				"agent_1": {AgentID: "agent_1", RuntimeType: "pi", RuntimeModel: "qwen3-32b", RuntimeReasoningEffort: "low"},
			},
		}
		broadcaster := &fakeBroadcaster{}
		var sawFinalize bool
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
				if action == "local_health_overview" {
					return makeOverview(), nil
				}
				if action == "local_health_rollback_daemon" {
					if payload["phase"] == "inspect" {
						return map[string]any{
							"snapshot": map[string]any{
								"snapshot_id": "snap_1",
								"computer_id": "comp_1",
								"status":      "applied",
								"param_diffs": snapshotDiffs,
							},
						}, nil
					}
					if payload["phase"] == "prepare_and_apply_daemon" {
						return map[string]any{
							"snapshot": map[string]any{
								"snapshot_id": "snap_1",
								"computer_id": "comp_1",
								"param_diffs": snapshotDiffs,
							},
							"teamhub_before_state": map[string]any{
								"system_routes": map[string]any{
									"memory": map[string]any{"workload_kind": "memory", "mode": "follow_another_me"},
								},
								"agents": map[string]any{
									"agent_1": map[string]any{"agent_id": "agent_1", "runtime_type": "pi", "runtime_model": "qwen3-32b", "runtime_reasoning_effort": "high"},
								},
							},
							"restored_daemon_keys": []string{},
							"skipped_daemon_keys":  []string{"daemon.idle_unload_ttl_sec"},
						}, nil
					}
					if payload["phase"] == "finalize" {
						sawFinalize = true
						return map[string]any{
							"snapshot":      map[string]any{"snapshot_id": "snap_1", "computer_id": "comp_1", "status": "rolled_back"},
							"restored_keys": []string{},
							"skipped_keys":  []string{"daemon.idle_unload_ttl_sec"},
						}, nil
					}
				}
				return nil, errors.New("unexpected action")
			},
		}

		orch := NewOrchestrator(daemon, routeStore, agentStore, broadcaster)
		skip := true
		resp, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
			SnapshotId:      "snap_1",
			IdempotencyKey:  "rb-skip",
			SkipDriftedKeys: &skip,
		})
		if err != nil {
			t.Fatalf("selective rollback failed: %v", err)
		}
		assertNoNullJSONArrays(t, resp)
		if !sawFinalize {
			t.Fatalf("expected finalize phase to run")
		}
		if !reflect.DeepEqual(resp.RestoredKeys, []string{"teamhub.agent_reasoning_effort:agent_1"}) {
			t.Fatalf("restored_keys = %v", resp.RestoredKeys)
		}
		if !reflect.DeepEqual(resp.SkippedKeys, []string{"daemon.idle_unload_ttl_sec", "teamhub.system_route:memory"}) {
			t.Fatalf("skipped_keys = %v", resp.SkippedKeys)
		}
		// Manual edit on memory route preserved!
		if routeStore.routes["memory"].RuntimeModel != "manual-model" {
			t.Fatalf("drifted memory route should have been skipped: %+v", routeStore.routes["memory"])
		}
		// Clean agent restored!
		if agentStore.agents["agent_1"].RuntimeReasoningEffort != "high" {
			t.Fatalf("clean agent_1 not restored: %+v", agentStore.agents["agent_1"])
		}
		if broadcaster.count() != 1 {
			t.Fatalf("expected 1 SSE broadcast, got %d", broadcaster.count())
		}
	})

	t.Run("force rollback overwrites drifted keys in reverse order and defers busy agent", func(t *testing.T) {
		var opLog []string
		routeStore := &fakeRouteStore{
			routes: map[string]SystemRouteRecord{
				"memory": {WorkloadKind: "memory", Mode: "custom", RuntimeModel: "manual-model"},
			},
			opLog: &opLog,
		}
		agentStore := &fakeAgentStore{
			agents: map[string]ComputerAgentRecord{
				"agent_1": {AgentID: "agent_1", RuntimeType: "pi", RuntimeModel: "qwen3-32b", RuntimeReasoningEffort: "low", Busy: true},
			},
			opLog: &opLog,
		}
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
				if action == "local_health_overview" {
					return makeOverview(), nil
				}
				if action == "local_health_rollback_daemon" && payload["phase"] == "inspect" {
					return map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_1",
							"computer_id": "comp_1",
							"status":      "applied",
							"param_diffs": snapshotDiffs,
						},
					}, nil
				}
				if action == "local_health_rollback_daemon" && payload["phase"] == "prepare_and_apply_daemon" {
					return map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_1",
							"computer_id": "comp_1",
							"param_diffs": snapshotDiffs,
						},
						"teamhub_before_state": map[string]any{
							"system_routes": map[string]any{
								"memory": map[string]any{"workload_kind": "memory", "mode": "follow_another_me"},
							},
							"agents": map[string]any{
								"agent_1": map[string]any{"agent_id": "agent_1", "runtime_type": "pi", "runtime_model": "qwen3-32b", "runtime_reasoning_effort": "high"},
							},
						},
						"restored_daemon_keys": []string{"daemon.idle_unload_ttl_sec"},
						"skipped_daemon_keys":  []string{},
					}, nil
				}
				return map[string]any{
					"snapshot":      map[string]any{"snapshot_id": "snap_1", "computer_id": "comp_1", "status": "rolled_back"},
					"restored_keys": []string{"daemon.idle_unload_ttl_sec"},
					"skipped_keys":  []string{},
				}, nil
			},
		}

		orch := NewOrchestrator(daemon, routeStore, agentStore, nil)
		force := true
		resp, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
			SnapshotId:     "snap_1",
			IdempotencyKey: "rb-force",
			Force:          &force,
		})
		if err != nil {
			t.Fatalf("force rollback failed: %v", err)
		}
		assertNoNullJSONArrays(t, resp)
		wantOrder := []string{
			"agent:agent_1=qwen3-32b@high",
			"route:memory=follow_another_me:",
		}
		if !reflect.DeepEqual(opLog, wantOrder) {
			t.Fatalf("reverse restore order = %v, want %v", opLog, wantOrder)
		}
		if agentStore.agents["agent_1"].PendingReasoningEffort != "high" {
			t.Fatalf("busy agent reverse restore should defer via pending switch: %+v", agentStore.agents["agent_1"])
		}
		if routeStore.routes["memory"].Mode != "follow_another_me" {
			t.Fatalf("memory route not force-restored: %+v", routeStore.routes["memory"])
		}
		if len(resp.SkippedKeys) != 0 {
			t.Fatalf("expected 0 skipped keys on force rollback, got %v", resp.SkippedKeys)
		}
	})

	t.Run("rollback restores custom runtime_temperature from before-state snapshot", func(t *testing.T) {
		origTemp := 0.45
		routeStore := &fakeRouteStore{
			routes: map[string]SystemRouteRecord{
				"memory": {
					WorkloadKind:       "memory",
					Mode:               "custom",
					ComputerID:         "comp_1",
					LocalRuntimeType:   "pi",
					RuntimeModel:       "qwen3-8b",
					RuntimeTemperature: nil,
				},
			},
		}
		agentStore := &fakeAgentStore{
			agents: map[string]ComputerAgentRecord{
				"agent_1": {AgentID: "agent_1", RuntimeType: "pi", RuntimeModel: "qwen3-32b", RuntimeReasoningEffort: "low"},
			},
		}
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
				if action == "local_health_overview" {
					return makeOverview(), nil
				}
				if action == "local_health_rollback_daemon" && payload["phase"] == "inspect" {
					return map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_temp",
							"computer_id": "comp_1",
							"status":      "applied",
							"param_diffs": snapshotDiffs,
						},
					}, nil
				}
				if action == "local_health_rollback_daemon" && payload["phase"] == "prepare_and_apply_daemon" {
					return map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_temp",
							"computer_id": "comp_1",
							"status":      "applied",
							"param_diffs": snapshotDiffs,
						},
						"teamhub_before_state": map[string]any{
							"system_routes": map[string]any{
								"memory": map[string]any{
									"workload_kind":       "memory",
									"mode":                "custom",
									"computer_id":         "comp_1",
									"local_runtime_type":  "pi",
									"runtime_model":       "qwen3-8b",
									"runtime_temperature": origTemp,
								},
							},
							"agents": map[string]any{
								"agent_1": map[string]any{"agent_id": "agent_1", "runtime_type": "pi", "runtime_model": "qwen3-32b", "runtime_reasoning_effort": "high"},
							},
						},
						"restored_daemon_keys": []string{"daemon.idle_unload_ttl_sec"},
						"skipped_daemon_keys":  []string{},
					}, nil
				}
				return map[string]any{
					"snapshot":      map[string]any{"snapshot_id": "snap_temp", "computer_id": "comp_1", "status": "rolled_back"},
					"restored_keys": []string{"daemon.idle_unload_ttl_sec"},
					"skipped_keys":  []string{},
				}, nil
			},
		}

		orch := NewOrchestrator(daemon, routeStore, agentStore, nil)
		force := true
		if _, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
			SnapshotId:     "snap_temp",
			IdempotencyKey: "rb-temp",
			Force:          &force,
		}); err != nil {
			t.Fatalf("rollback failed: %v", err)
		}
		restored := routeStore.routes["memory"]
		if restored.RuntimeTemperature == nil || *restored.RuntimeTemperature != origTemp {
			t.Fatalf("restored memory route temperature = %v, want %v", restored.RuntimeTemperature, origTemp)
		}
	})

	t.Run("effort-only apply preserves custom runtime_temperature and rollback detects manual temperature drift", func(t *testing.T) {
		origTemp := 0.42
		routeStore := &fakeRouteStore{
			routes: map[string]SystemRouteRecord{
				"memory": {
					WorkloadKind:           "memory",
					Mode:                   "custom",
					ComputerID:             "comp_1",
					LocalRuntimeType:       "pi",
					RuntimeModel:           "qwen3-8b",
					RuntimeReasoningEffort: "high",
					RuntimeTemperature:     &origTemp,
				},
			},
		}
		agentStore := &fakeAgentStore{}
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
				switch action {
				case "local_health_prepare_apply":
					return map[string]any{
						"already_applied": false,
						"snapshot":        map[string]any{"snapshot_id": "snap_eff", "computer_id": "comp_1", "status": "applying"},
						"teamhub_steps": []map[string]any{
							{
								"step_index":   0,
								"knob_key":     "teamhub.system_route:memory",
								"target_id":    "memory",
								"before_value": "custom:qwen3-8b@high|temp=0.42",
								"after_value":  "custom:qwen3-8b@low|temp=0.42",
								"payload": map[string]any{
									"mode":                     "custom",
									"computer_id":              "comp_1",
									"local_runtime_type":       "pi",
									"runtime_model":            "qwen3-8b",
									"runtime_reasoning_effort": "low",
									// runtime_temperature intentionally omitted by effort-only step
								},
							},
						},
					}, nil
				case "local_health_apply_daemon":
					return map[string]any{"daemon_config_gen": 2}, nil
				case "local_health_finalize_snapshot":
					return map[string]any{
						"snapshot": map[string]any{"snapshot_id": "snap_eff", "computer_id": "comp_1", "status": "applied"},
					}, nil
				case "local_health_overview":
					return map[string]any{
						"supported":   true,
						"computer_id": "comp_1",
						"snapshots": []map[string]any{
							{
								"snapshot_id": "snap_eff",
								"computer_id": "comp_1",
								"status":      "applied",
								"param_diffs": []map[string]any{
									{
										"layer":        "teamhub",
										"knob_key":     "teamhub.system_route:memory",
										"target_id":    "memory",
										"before_value": "custom:qwen3-8b@high|temp=0.42",
										"after_value":  "custom:qwen3-8b@low|temp=0.42",
									},
								},
							},
						},
					}, nil
				case "local_health_rollback_daemon":
					if payload["phase"] == "inspect" {
						return map[string]any{
							"snapshot": map[string]any{
								"snapshot_id": "snap_eff",
								"computer_id": "comp_1",
								"status":      "applied",
								"param_diffs": []map[string]any{
									{
										"layer":        "teamhub",
										"knob_key":     "teamhub.system_route:memory",
										"target_id":    "memory",
										"before_value": "custom:qwen3-8b@high|temp=0.42",
										"after_value":  "custom:qwen3-8b@low|temp=0.42",
									},
								},
							},
						}, nil
					}
					drifted, _ := payload["teamhub_drifted_keys"].([]string)
					return map[string]any{
						"ok":            false,
						"conflict_code": "MANUAL_DRIFT_DETECTED",
						"drifted_keys":  drifted,
						"message":       "manual temperature drift detected",
					}, nil
				default:
					return nil, errors.New("unexpected action: " + action)
				}
			},
		}

		orch := NewOrchestrator(daemon, routeStore, agentStore, nil)
		if _, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
			ReportId: "rep_eff", FindingIds: []string{"f_eff"}, IdempotencyKey: "idem-eff",
		}); err != nil {
			t.Fatalf("Apply effort-only tuning failed: %v", err)
		}
		gotAfterApply := routeStore.routes["memory"]
		if gotAfterApply.RuntimeReasoningEffort != "low" {
			t.Fatalf("effort after apply = %q, want low", gotAfterApply.RuntimeReasoningEffort)
		}
		if gotAfterApply.RuntimeTemperature == nil || *gotAfterApply.RuntimeTemperature != origTemp {
			t.Fatalf("effort-only tuning overwrote custom temperature: got %v, want %v", gotAfterApply.RuntimeTemperature, origTemp)
		}

		// User manually edits temperature after tuning; non-forced rollback must flag drift and NOT overwrite.
		manualTemp := 0.75
		gotAfterApply.RuntimeTemperature = &manualTemp
		routeStore.routes["memory"] = gotAfterApply

		_, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
			SnapshotId:     "snap_eff",
			IdempotencyKey: "rb-temp-drift",
		})
		var conflict *RollbackConflictError
		if !errors.As(err, &conflict) {
			t.Fatalf("expected RollbackConflictError on manual temperature drift, got %v", err)
		}
		if !reflect.DeepEqual(conflict.DriftedKeys, []string{"teamhub.system_route:memory"}) {
			t.Fatalf("drifted_keys = %v, want [teamhub.system_route:memory]", conflict.DriftedKeys)
		}
		if routeStore.routes["memory"].RuntimeTemperature == nil || *routeStore.routes["memory"].RuntimeTemperature != manualTemp {
			t.Fatalf("non-forced rollback mutated manually edited temperature: %+v", routeStore.routes["memory"])
		}
	})
}

func TestDismissAndUpdatePolicyValidationAndOwnership(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	nonOwner := ViewerContext{AccountID: "acct_2", ActorID: "actor_guest", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}
	broadcaster := &fakeBroadcaster{}

	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, _ map[string]any) (map[string]any, error) {
			switch action {
			case "local_health_dismiss":
				return map[string]any{"report_status": "snoozed", "muted_until_ms": int64(1797200000000)}, nil
			case "local_health_policy_update":
				return map[string]any{
					"policy": map[string]any{
						"mode":                    "recommend_only",
						"periodic_interval_hours": 72,
						"verification_hours":      48,
						"min_sample_turns":        25,
						"max_auto_risk_level":     "low",
						"auto_rollback_enabled":   false,
						"updated_at_ms":           int64(1797100000000),
					},
				}, nil
			default:
				return map[string]any{}, nil
			}
		},
	}
	orch := NewOrchestrator(daemon, nil, nil, broadcaster)

	// Non-owner forbidden across all write paths.
	if _, err := orch.Apply(context.Background(), nonOwner, comp, httpapi.ApplyLocalHealthTuningRequest{ReportId: "r", FindingIds: []string{"f"}, IdempotencyKey: "k"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-owner Apply err = %v", err)
	}
	if _, err := orch.Rollback(context.Background(), nonOwner, comp, httpapi.RollbackLocalHealthTuningRequest{SnapshotId: "s", IdempotencyKey: "k"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-owner Rollback err = %v", err)
	}
	if _, err := orch.Dismiss(context.Background(), nonOwner, comp, httpapi.DismissLocalHealthFindingRequest{ReportId: "r", Action: httpapi.LocalHealthDismissActionDismiss}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-owner Dismiss err = %v", err)
	}
	if _, err := orch.UpdatePolicy(context.Background(), nonOwner, comp, httpapi.LocalHealthPolicyPatch{}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-owner UpdatePolicy err = %v", err)
	}

	// Range validation on Dismiss and UpdatePolicy.
	badDays := 120
	if _, err := orch.Dismiss(context.Background(), owner, comp, httpapi.DismissLocalHealthFindingRequest{
		ReportId: "rep_1", Action: httpapi.LocalHealthDismissActionSnooze, SnoozeDays: &badDays,
	}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("expected ErrInvalidRequest for snooze_days=120, got %v", err)
	}
	badHours := 12
	if _, err := orch.UpdatePolicy(context.Background(), owner, comp, httpapi.LocalHealthPolicyPatch{
		PeriodicIntervalHours: &badHours,
	}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("expected ErrInvalidRequest for periodic_interval_hours=12, got %v", err)
	}

	// Valid Dismiss and UpdatePolicy succeed and broadcast SSE refreshes.
	goodDays := 7
	dismissResp, err := orch.Dismiss(context.Background(), owner, comp, httpapi.DismissLocalHealthFindingRequest{
		ReportId: "rep_1", Action: httpapi.LocalHealthDismissActionSnooze, SnoozeDays: &goodDays,
	})
	if err != nil || dismissResp.ReportStatus != httpapi.LocalHealthReportStatusSnoozed {
		t.Fatalf("Dismiss resp=%+v err=%v", dismissResp, err)
	}
	goodHours := 72
	policyResp, err := orch.UpdatePolicy(context.Background(), owner, comp, httpapi.LocalHealthPolicyPatch{
		PeriodicIntervalHours: &goodHours,
	})
	if err != nil || policyResp.Policy.PeriodicIntervalHours != 72 {
		t.Fatalf("UpdatePolicy resp=%+v err=%v", policyResp, err)
	}
	if broadcaster.count() != 2 {
		t.Fatalf("expected 2 SSE broadcasts, got %d", broadcaster.count())
	}
}

func TestGetTenantSummarySingleflightCoalescesIsolatesAndDetachesCancel(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	release := make(chan struct{})
	var enteredOnce sync.Once
	var mu sync.Mutex
	dispatchByComputer := map[string]int{}

	agents := &viewerScopedAgentStore{
		byActor: map[string][]ComputerInfo{
			"actor_alice": {{
				ComputerID: "comp_alice", DisplayName: "Alice Mac", TenantID: "tenant_1", OwnerActorID: "actor_alice", Online: true,
			}},
			"actor_bob": {{
				ComputerID: "comp_bob", DisplayName: "Bob Mac", TenantID: "tenant_1", OwnerActorID: "actor_bob", Online: true,
			}},
		},
	}
	daemon := &fakeDaemonClient{
		handler: func(ctx context.Context, computer ComputerInfo, action string, _ map[string]any) (map[string]any, error) {
			mu.Lock()
			dispatchByComputer[computer.ComputerID]++
			mu.Unlock()
			if computer.ComputerID == "comp_alice" {
				enteredOnce.Do(func() { close(entered) })
				<-release
				if ctx.Err() != nil {
					t.Errorf("detached singleflight context canceled: %v", ctx.Err())
				}
			}
			return map[string]any{
				"computer_id":              computer.ComputerID,
				"computer_name":            computer.DisplayName,
				"online":                   true,
				"supported":                true,
				"viewer_is_owner":          true,
				"writable":                 true,
				"engine_kind":              "omlx",
				"status":                   "advisory",
				"health_score":             82,
				"sample_turns":             30,
				"min_sample_turns":         20,
				"actionable_finding_count": 1,
				"active_report_id":         "rep_" + computer.ComputerID,
				"updated_at_ms":            time.Now().UnixMilli(),
			}, nil
		},
	}
	orch := NewOrchestrator(daemon, nil, agents, nil)

	alice := ViewerContext{AccountID: "acct_alice", ActorID: "actor_alice", TenantID: "tenant_1"}
	bob := ViewerContext{AccountID: "acct_bob", ActorID: "actor_bob", TenantID: "tenant_1"}

	firstCtx, cancelFirst := context.WithCancel(t.Context())
	defer cancelFirst()

	firstErr := make(chan error, 1)
	go func() {
		_, err := orch.GetTenantSummary(firstCtx, alice)
		firstErr <- err
	}()
	<-entered

	const peers = 6
	var wg sync.WaitGroup
	peerErrs := make(chan error, peers)
	for range peers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := orch.GetTenantSummary(t.Context(), alice)
			if err != nil {
				peerErrs <- err
				return
			}
			if len(got.Computers) != 1 || got.Computers[0].ComputerId != "comp_alice" {
				peerErrs <- errors.New("unexpected alice computers")
				return
			}
			// Mutate returned slice and pointer to verify defensive copy isolation under -race.
			got.Computers[0].ComputerName = "mutated"
			if got.Computers[0].ActiveReportId != nil {
				*got.Computers[0].ActiveReportId = "mutated"
			}
		}()
	}

	// Different viewer must execute independently without blocking or leaking.
	bobResp, err := orch.GetTenantSummary(t.Context(), bob)
	if err != nil {
		t.Fatalf("bob GetTenantSummary failed: %v", err)
	}
	if len(bobResp.Computers) != 1 || bobResp.Computers[0].ComputerId != "comp_bob" {
		t.Fatalf("bob computers = %+v, want comp_bob", bobResp.Computers)
	}

	cancelFirst()
	if err := <-firstErr; !errors.Is(err, context.Canceled) {
		t.Fatalf("first caller err = %v, want context.Canceled", err)
	}

	close(release)
	wg.Wait()
	close(peerErrs)
	for err := range peerErrs {
		t.Fatal(err)
	}

	mu.Lock()
	aliceDispatches := dispatchByComputer["comp_alice"]
	bobDispatches := dispatchByComputer["comp_bob"]
	mu.Unlock()
	if aliceDispatches != 1 {
		t.Fatalf("expected alice concurrent burst to coalesce into 1 dispatch, got %d", aliceDispatches)
	}
	if bobDispatches != 1 {
		t.Fatalf("expected bob isolated dispatch count = 1, got %d", bobDispatches)
	}
}

type viewerScopedAgentStore struct {
	byActor map[string][]ComputerInfo
}

func (s *viewerScopedAgentStore) ListOwnedComputers(_ context.Context, _, ownerActorID string) ([]ComputerInfo, error) {
	items := s.byActor[ownerActorID]
	out := make([]ComputerInfo, len(items))
	copy(out, items)
	return out, nil
}

func (s *viewerScopedAgentStore) ListComputerAgents(_ context.Context, _, _, _ string) ([]ComputerAgentRecord, error) {
	return nil, nil
}

func (s *viewerScopedAgentStore) UpdateComputerAgentRuntime(_ context.Context, _, _, _ string, _ AgentRuntimeUpdate) (bool, error) {
	return false, nil
}
