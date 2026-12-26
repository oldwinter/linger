package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type opsCanvasHandlerTestReader struct {
	raw  map[string]opscanvas.RawState
	done map[string]bool
}

func (r *opsCanvasHandlerTestReader) LoadRawState(_ context.Context, scope opscanvas.Scope, _ time.Time) (opscanvas.RawState, error) {
	return r.raw[scope.TenantID], nil
}

func (r *opsCanvasHandlerTestReader) NodeSucceeded(_ context.Context, tenantID, nodeID string) (bool, error) {
	return r.done[tenantID+"\x00"+nodeID], nil
}

func newOpsCanvasTestApp(t *testing.T, raw map[string]opscanvas.RawState) (*App, *realtime.Broker, *atomic.Int32) {
	t.Helper()
	broker := realtime.NewBroker(16)
	now := time.Date(2026, 12, 26, 13, 0, 0, 0, time.UTC)
	var wakeCalls atomic.Int32
	a := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker: broker,
	}
	a.opsCanvas = opscanvas.New(opscanvas.Config{
		Reader:   &opsCanvasHandlerTestReader{raw: raw},
		DataRoot: t.TempDir(),
		WakeCallback: func(_ context.Context, _ opscanvas.WakeEvent) error {
			wakeCalls.Add(1)
			return nil
		},
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
		Now:            func() time.Time { return now },
	})
	return a, broker, &wakeCalls
}

func opsCanvasTestContext(
	method, targetURL string,
	body []byte,
	params gin.Params,
	session store.GetActiveSessionRow,
) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	var bodyReader io.Reader
	if body != nil {
		bodyReader = bytes.NewReader(body)
	}
	c.Request = httptest.NewRequest(method, targetURL, bodyReader)
	if body != nil {
		c.Request.Header.Set("Content-Type", "application/json")
	}
	c.Params = params
	c.Set("request_id", "req_ops_canvas_test")
	if session.AccountID != "" {
		c.Set(principalKey, principal{Session: session})
	}
	return c, rec
}

func TestRegisterOpsCanvasWiresProductionWakeCallbackAndRetryableFailure(t *testing.T) {
	broker := realtime.NewBroker(16)
	a := &App{
		cfg:            config.Config{ArtifactStorageRoot: filepath.Join(t.TempDir(), "artifacts")},
		logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker:         broker,
		workItems:      workitem.New(nil),
		taskExecutions: taskexecution.New(nil),
		reminders:      reminder.New(nil),
	}

	// Production composition root wiring MUST install a real non-nil WakeCallback.
	a.registerOpsCanvas()
	if a.opsCanvas == nil {
		t.Fatal("registerOpsCanvas did not initialize a.opsCanvas")
	}
	if !a.opsCanvas.HasWakeCallback() {
		t.Fatal("registerOpsCanvas MUST inject a production WakeCallback")
	}

	// Verify production wiring with real WakeDispatcher:
	// 1) When downstream delivery fails (pool == nil), upstream settlement leaves
	//    the rule in `ready` (NEVER permanently swallowing it as `dispatched`!)
	//    and broadcasts realtime invalidation.
	// 2) Once the downstream wake target succeeds, settlement transitions the
	//    rule `ready -> dispatched` and triggers the downstream wake callback ONCE.
	now := time.Date(2026, 12, 26, 13, 30, 0, 0, time.UTC)
	reader := &opsCanvasHandlerTestReader{
		raw: map[string]opscanvas.RawState{
			"ten_wire": {
				Tasks: []opscanvas.TaskRecord{
					{ID: "t_up", Title: "Upstream", State: "in_progress", ActiveRunStatus: "running", UpdatedAt: now},
					{ID: "t_down", Title: "Downstream", State: "waiting", UpdatedAt: now},
				},
				Automations: []opscanvas.AutomationRecord{
					{ID: "rtn_down", Name: "Downstream Routine", RoomID: "r1", Enabled: true, UpdatedAt: now},
				},
			},
		},
		done: map[string]bool{},
	}

	var downstreamInvoked atomic.Int32
	var lastRoutineID atomic.Value
	dispatcher := opscanvas.NewWakeDispatcher(opscanvas.WakeDispatcherConfig{
		Pool: a.pool, // nil simulates unavailable DB for task wake
		RoutineRunner: func(_ context.Context, _, _, _, routineID, _ string, _ []byte) error {
			downstreamInvoked.Add(1)
			lastRoutineID.Store(routineID)
			return nil
		},
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
	})
	svc := opscanvas.New(opscanvas.Config{
		Reader:         reader,
		DataRoot:       filepath.Join(filepath.Dir(a.cfg.ArtifactStorageRoot), "ops-canvas"),
		WakeCallback:   dispatcher.Dispatch,
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
		Now:            func() time.Time { return now },
	})
	a.opsCanvas = svc

	scope := opscanvas.Scope{AccountID: "acc_1", TenantID: "ten_wire", HumanActorID: "human_1"}
	ctx := context.Background()

	// Rule 1: t_up -> t_down (will fail wake because a.pool == nil -> must stay ready).
	resTask, err := a.opsCanvas.CreateQueueAfter(ctx, scope, opscanvas.CreateQueueAfterInput{
		OperationID:   "op-wire-task",
		WaitForNodeID: "task:t_up",
		QueuedNodeID:  "task:t_down",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter task: %v", err)
	}
	// Rule 2: t_up -> automation:rtn_down (will succeed via RoutineRunner -> dispatched).
	resAuto, err := a.opsCanvas.CreateQueueAfter(ctx, scope, opscanvas.CreateQueueAfterInput{
		OperationID:   "op-wire-auto",
		WaitForNodeID: "task:t_up",
		QueuedNodeID:  "automation:rtn_down",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter automation: %v", err)
	}

	sub := broker.Subscribe(realtime.HumanEventsTenantTopic("ten_wire"))
	defer sub.Close()

	// Simulate upstream task resolution via the production hook entry point.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_wire", "t_up", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled: %v", err)
	}

	if downstreamInvoked.Load() != 1 || lastRoutineID.Load() != "rtn_down" {
		t.Fatalf("expected production wake dispatcher to invoke rtn_down once, got calls=%d id=%v", downstreamInvoked.Load(), lastRoutineID.Load())
	}

	snap, err := a.opsCanvas.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	byRuleID := make(map[string]opscanvas.QueueRule, len(snap.QueueRules))
	for _, r := range snap.QueueRules {
		byRuleID[r.RuleID] = r
	}
	if byRuleID[resTask.Rule.RuleID].Status != opscanvas.QueueRuleStatusReady {
		t.Fatalf("failed task wake rule status = %q, want ready (not permanently dispatched)", byRuleID[resTask.Rule.RuleID].Status)
	}
	if byRuleID[resAuto.Rule.RuleID].Status != opscanvas.QueueRuleStatusDispatched {
		t.Fatalf("succeeded automation wake rule status = %q, want dispatched", byRuleID[resAuto.Rule.RuleID].Status)
	}

	select {
	case ev := <-sub.Events():
		hint, ok := realtime.InvalidationFromEvent(ev)
		if !ok || hint.Resource != realtime.InvalidateOpsCanvas {
			t.Fatalf("unexpected realtime event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for ops-canvas invalidation after wake dispatch")
	}
}

func TestOpsCanvasHandlersAuthTenantIsolationAndUnavailable(t *testing.T) {
	a, _, _ := newOpsCanvasTestApp(t, map[string]opscanvas.RawState{})
	session := localAiTestSessionFor("acc_1", "human_1", "ten_1")

	type endpoint struct {
		name   string
		method string
		path   string
		body   []byte
		params gin.Params
		call   func(*gin.Context)
	}
	endpoints := []endpoint{
		{
			name: "snapshot", method: http.MethodGet, path: "/v0/tenants/ten_other/ops-canvas/snapshot",
			params: gin.Params{{Key: "tenantId", Value: "ten_other"}}, call: a.getOpsCanvasSnapshot,
		},
		{
			name: "queue-after", method: http.MethodPost, path: "/v0/tenants/ten_other/ops-canvas/queue-after",
			body:   []byte(`{"operationId":"op1","waitForNodeId":"task:a","queuedNodeId":"task:b"}`),
			params: gin.Params{{Key: "tenantId", Value: "ten_other"}}, call: a.createOpsCanvasQueueAfter,
		},
		{
			name: "cancel-queue-after", method: http.MethodDelete, path: "/v0/tenants/ten_other/ops-canvas/queue-after/qrule_1",
			params: gin.Params{{Key: "tenantId", Value: "ten_other"}, {Key: "ruleId", Value: "qrule_1"}}, call: a.cancelOpsCanvasQueueAfter,
		},
		{
			name: "layout", method: http.MethodPut, path: "/v0/tenants/ten_other/ops-canvas/layout",
			body:   []byte(`{"nodes":{}}`),
			params: gin.Params{{Key: "tenantId", Value: "ten_other"}}, call: a.putOpsCanvasLayout,
		},
		{
			name: "export", method: http.MethodGet, path: "/v0/tenants/ten_other/ops-canvas/export.canvas",
			params: gin.Params{{Key: "tenantId", Value: "ten_other"}}, call: a.exportOpsCanvasDocument,
		},
	}

	for _, ep := range endpoints {
		t.Run(ep.name+"_unauthenticated", func(t *testing.T) {
			c, rec := opsCanvasTestContext(ep.method, ep.path, ep.body, ep.params, store.GetActiveSessionRow{})
			ep.call(c)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("%s unauth status = %d, want 401 (body=%s)", ep.name, rec.Code, rec.Body.String())
			}
		})
		t.Run(ep.name+"_cross_tenant", func(t *testing.T) {
			c, rec := opsCanvasTestContext(ep.method, ep.path, ep.body, ep.params, session)
			ep.call(c)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("%s cross-tenant status = %d, want 404 (body=%s)", ep.name, rec.Code, rec.Body.String())
			}
		})
	}

	// P3-5: 503 OPS_CANVAS_UNAVAILABLE when service is nil.
	unavail := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	c503, rec503 := opsCanvasTestContext(http.MethodGet, "/v0/tenants/ten_1/ops-canvas/snapshot", nil, gin.Params{{Key: "tenantId", Value: "ten_1"}}, session)
	unavail.getOpsCanvasSnapshot(c503)
	if rec503.Code != http.StatusServiceUnavailable || !strings.Contains(rec503.Body.String(), "OPS_CANVAS_UNAVAILABLE") {
		t.Fatalf("unavailable status=%d body=%s, want 503 OPS_CANVAS_UNAVAILABLE", rec503.Code, rec503.Body.String())
	}
}

func TestOpsCanvasHandlersSnapshotQueueLayoutExportAndRealtime(t *testing.T) {
	now := time.Date(2026, 12, 26, 13, 0, 0, 0, time.UTC)
	syntheticSecret := "sk-" + "proj-SecretToken1234567890abcdef"
	a, broker, _ := newOpsCanvasTestApp(t, map[string]opscanvas.RawState{
		"ten_1": {
			Rooms: []opscanvas.RoomRecord{
				{ID: "room_1", Name: "Ops HQ", ActiveRunCount: 1, UpdatedAt: now},
			},
			Agents: []opscanvas.AgentRecord{
				{ActorID: "ag_1", DisplayName: "Agent 1", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_1", ActiveRunTaskID: "t1", ActiveRunStatus: "running", UpdatedAt: now},
				{ActorID: "ag_2", DisplayName: "Agent 2", ComputerID: "comp_1", WorkspaceGrantID: "wg_2", ActiveRunID: "run_2", ActiveRunTaskID: "t2", ActiveRunStatus: "running", UpdatedAt: now},
			},
			Tasks: []opscanvas.TaskRecord{
				{ID: "t1", Title: "Deploy " + syntheticSecret, State: "in_progress", ActiveRunID: "run_1", ActiveRunAgentID: "ag_1", ActiveRunStatus: "running", OriginRoomID: "room_1", BranchRef: "release/1", UpdatedAt: now},
				{ID: "t2", Title: "Smoke check", State: "in_progress", ActiveRunID: "run_2", ActiveRunAgentID: "ag_2", ActiveRunStatus: "running", OriginRoomID: "room_1", BranchRef: "release/1", UpdatedAt: now},
				{ID: "t3", Title: "Announce", State: "waiting", OriginRoomID: "room_1", UpdatedAt: now},
			},
		},
	})
	sessionA := localAiTestSessionFor("acc_1", "human_1", "ten_1")
	sessionB := localAiTestSessionFor("acc_2", "human_2", "ten_1")
	sub := broker.Subscribe(realtime.HumanEventsTenantTopic("ten_1"))
	defer sub.Close()

	// 1. Snapshot returns 200 with real active branch conflict and redacted title.
	cSnap, recSnap := opsCanvasTestContext(http.MethodGet, "/v0/tenants/ten_1/ops-canvas/snapshot", nil, gin.Params{{Key: "tenantId", Value: "ten_1"}}, sessionA)
	a.getOpsCanvasSnapshot(cSnap)
	if recSnap.Code != http.StatusOK {
		t.Fatalf("snapshot status = %d, want 200 (body=%s)", recSnap.Code, recSnap.Body.String())
	}
	if strings.Contains(recSnap.Body.String(), syntheticSecret) {
		t.Fatalf("snapshot leaked API key: %s", recSnap.Body.String())
	}
	var snap httpapi.OpsCanvasSnapshotResponse
	if err := json.Unmarshal(recSnap.Body.Bytes(), &snap); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	hasTaskBranchConflict := false
	for _, cfl := range snap.Conflicts {
		if cfl.ReasonKind != httpapi.OpsCanvasConflictReasonBranchOverlap {
			t.Fatalf("unexpected conflict reason: %+v", cfl)
		}
		if cfl.NodeA == "task:t1" && cfl.NodeB == "task:t2" && cfl.ResourceKey == "branch:comp_1/release/1" {
			hasTaskBranchConflict = true
		}
	}
	if !hasTaskBranchConflict {
		t.Fatalf("expected task:t1 <-> task:t2 branch_overlap conflict, got %+v", snap.Conflicts)
	}

	// 2. Non-completable waitForNodeId (room:room_1) returns 400 INVALID_REQUEST.
	cBadKind, recBadKind := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_bad_kind","waitForNodeId":"room:room_1","queuedNodeId":"task:t2"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.createOpsCanvasQueueAfter(cBadKind)
	if recBadKind.Code != http.StatusBadRequest {
		t.Fatalf("non-completable room wait status = %d, want 400 (body=%s)", recBadKind.Code, recBadKind.Body.String())
	}

	// 3. Queue-after create (201) -> replay (200) -> self-dependency (400) -> cycle (409) -> cross-account cancel (404) -> owner cancel (200).
	cQ1, recQ1 := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_1","waitForNodeId":"task:t1","queuedNodeId":"task:t2","note":"Wait for t1"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.createOpsCanvasQueueAfter(cQ1)
	if recQ1.Code != http.StatusCreated {
		t.Fatalf("queue-after create status = %d, want 201 (body=%s)", recQ1.Code, recQ1.Body.String())
	}
	var qResp httpapi.OpsCanvasQueueAfterMutationResponse
	if err := json.Unmarshal(recQ1.Body.Bytes(), &qResp); err != nil {
		t.Fatalf("unmarshal queue-after response: %v", err)
	}
	if qResp.IdempotentReplay || qResp.Rule.RuleId == "" {
		t.Fatalf("unexpected create response: %+v", qResp)
	}

	// Verify realtime invalidation arrived on tenant SSE topic.
	select {
	case ev := <-sub.Events():
		hint, ok := realtime.InvalidationFromEvent(ev)
		if !ok || hint.Resource != realtime.InvalidateOpsCanvas || hint.TenantID != "ten_1" || hint.ID != "ten_1" {
			t.Fatalf("unexpected realtime event: %+v (hint=%+v, ok=%t)", ev, hint, ok)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for ops-canvas realtime invalidation event")
	}

	// Idempotent replay by owner returns 200 with same ruleId.
	cQ1Replay, recQ1Replay := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_1","waitForNodeId":"task:t1","queuedNodeId":"task:t2"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.createOpsCanvasQueueAfter(cQ1Replay)
	if recQ1Replay.Code != http.StatusOK {
		t.Fatalf("queue-after replay status = %d, want 200", recQ1Replay.Code)
	}

	// Cross-account cancel in same tenant returns 404 OPS_CANVAS_RULE_NOT_FOUND.
	cCrossCancel, recCrossCancel := opsCanvasTestContext(
		http.MethodDelete,
		"/v0/tenants/ten_1/ops-canvas/queue-after/"+qResp.Rule.RuleId,
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}, {Key: "ruleId", Value: qResp.Rule.RuleId}},
		sessionB,
	)
	a.cancelOpsCanvasQueueAfter(cCrossCancel)
	if recCrossCancel.Code != http.StatusNotFound || !strings.Contains(recCrossCancel.Body.String(), "OPS_CANVAS_RULE_NOT_FOUND") {
		t.Fatalf("cross-account cancel status=%d body=%s, want 404", recCrossCancel.Code, recCrossCancel.Body.String())
	}

	// Invalid ruleId on DELETE returns 400 INVALID_REQUEST.
	cBadRuleID, recBadRuleID := opsCanvasTestContext(
		http.MethodDelete,
		"/v0/tenants/ten_1/ops-canvas/queue-after/",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}, {Key: "ruleId", Value: ""}},
		sessionA,
	)
	a.cancelOpsCanvasQueueAfter(cBadRuleID)
	if recBadRuleID.Code != http.StatusBadRequest {
		t.Fatalf("empty ruleId cancel status=%d, want 400", recBadRuleID.Code)
	}

	// Self-dependency returns 400 OPS_CANVAS_SELF_DEPENDENCY.
	cSelf, recSelf := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_self","waitForNodeId":"task:t1","queuedNodeId":"task:t1"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.createOpsCanvasQueueAfter(cSelf)
	if recSelf.Code != http.StatusBadRequest || !strings.Contains(recSelf.Body.String(), "OPS_CANVAS_SELF_DEPENDENCY") {
		t.Fatalf("self-dependency status=%d body=%s", recSelf.Code, recSelf.Body.String())
	}

	// Add t2 -> t3, then try t3 -> t1 => 409 OPS_CANVAS_DEPENDENCY_CYCLE.
	cQ2, recQ2 := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_2","waitForNodeId":"task:t2","queuedNodeId":"task:t3"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.createOpsCanvasQueueAfter(cQ2)
	if recQ2.Code != http.StatusCreated {
		t.Fatalf("queue-after t2->t3 status = %d, want 201", recQ2.Code)
	}

	cCycle, recCycle := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_cycle","waitForNodeId":"task:t3","queuedNodeId":"task:t1"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.createOpsCanvasQueueAfter(cCycle)
	if recCycle.Code != http.StatusConflict || !strings.Contains(recCycle.Body.String(), "OPS_CANVAS_DEPENDENCY_CYCLE") {
		t.Fatalf("cycle status=%d body=%s", recCycle.Code, recCycle.Body.String())
	}

	// Cancel t1 -> t2 by owner returns 200 cancelled.
	cCancel, recCancel := opsCanvasTestContext(
		http.MethodDelete,
		"/v0/tenants/ten_1/ops-canvas/queue-after/"+qResp.Rule.RuleId,
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}, {Key: "ruleId", Value: qResp.Rule.RuleId}},
		sessionA,
	)
	a.cancelOpsCanvasQueueAfter(cCancel)
	if recCancel.Code != http.StatusOK || !strings.Contains(recCancel.Body.String(), `"status":"cancelled"`) {
		t.Fatalf("cancel status=%d body=%s", recCancel.Code, recCancel.Body.String())
	}

	// 4. Layout validation: missing required `nodes` (P3-5) and duplicate trimmed IDs (P3-4) -> 400.
	cMissingNodes, recMissingNodes := opsCanvasTestContext(
		http.MethodPut,
		"/v0/tenants/ten_1/ops-canvas/layout",
		[]byte(`{"viewMode":"focus"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.putOpsCanvasLayout(cMissingNodes)
	if recMissingNodes.Code != http.StatusBadRequest {
		t.Fatalf("missing layout nodes status=%d, want 400 (body=%s)", recMissingNodes.Code, recMissingNodes.Body.String())
	}

	cDupNodes, recDupNodes := opsCanvasTestContext(
		http.MethodPut,
		"/v0/tenants/ten_1/ops-canvas/layout",
		[]byte(`{"nodes":{"task:t1":{"x":0,"y":0,"width":100,"height":100}," task:t1 ":{"x":10,"y":10,"width":100,"height":100}}}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.putOpsCanvasLayout(cDupNodes)
	if recDupNodes.Code != http.StatusBadRequest {
		t.Fatalf("duplicate trimmed layout node status=%d, want 400 (body=%s)", recDupNodes.Code, recDupNodes.Body.String())
	}

	// Valid layout save (200) and oversized payload rejection (413).
	cLayout, recLayout := opsCanvasTestContext(
		http.MethodPut,
		"/v0/tenants/ten_1/ops-canvas/layout",
		[]byte(`{"viewMode":"focus","nodes":{"task:t1":{"x":100,"y":200,"width":320,"height":160}},"groups":[]}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.putOpsCanvasLayout(cLayout)
	if recLayout.Code != http.StatusOK || !strings.Contains(recLayout.Body.String(), `"viewMode":"focus"`) {
		t.Fatalf("layout save status=%d body=%s", recLayout.Code, recLayout.Body.String())
	}

	oversized := append([]byte(`{"nodes":{"task:t1":{"x":0,"y":0,"width":100,"height":100}},"pad":"`), bytes.Repeat([]byte("a"), opscanvas.MaxLayoutBodyBytes+1024)...)
	oversized = append(oversized, []byte(`"}`)...)
	cTooBig, recTooBig := opsCanvasTestContext(
		http.MethodPut,
		"/v0/tenants/ten_1/ops-canvas/layout",
		oversized,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.putOpsCanvasLayout(cTooBig)
	if recTooBig.Code != http.StatusRequestEntityTooLarge || !strings.Contains(recTooBig.Body.String(), "OPS_CANVAS_PAYLOAD_TOO_LARGE") {
		t.Fatalf("oversized layout status=%d want 413 body=%s", recTooBig.Code, recTooBig.Body.String())
	}

	// 5. .canvas export headers, structure, and redaction.
	cExport, recExport := opsCanvasTestContext(
		http.MethodGet,
		"/v0/tenants/ten_1/ops-canvas/export.canvas",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		sessionA,
	)
	a.exportOpsCanvasDocument(cExport)
	if recExport.Code != http.StatusOK {
		t.Fatalf("export status=%d want 200 body=%s", recExport.Code, recExport.Body.String())
	}
	if ct := recExport.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	if cd := recExport.Header().Get("Content-Disposition"); cd != `attachment; filename="lingerx-ops-canvas.canvas"` {
		t.Fatalf("Content-Disposition = %q", cd)
	}
	if strings.Contains(recExport.Body.String(), syntheticSecret) {
		t.Fatalf("export leaked secret: %s", recExport.Body.String())
	}
	var exported httpapi.ObsidianJsonCanvasDocument
	if err := json.Unmarshal(recExport.Body.Bytes(), &exported); err != nil {
		t.Fatalf("unmarshal exported .canvas: %v", err)
	}
	if len(exported.Nodes) < 4 || len(exported.Edges) == 0 {
		t.Fatalf("unexpected exported .canvas counts: nodes=%d edges=%d", len(exported.Nodes), len(exported.Edges))
	}
}
