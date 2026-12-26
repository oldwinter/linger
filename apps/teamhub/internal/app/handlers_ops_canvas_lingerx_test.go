package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type opsCanvasHandlerTestReader struct {
	raw map[string]opscanvas.RawState
}

func (r *opsCanvasHandlerTestReader) LoadRawState(_ context.Context, scope opscanvas.Scope, _ time.Time) (opscanvas.RawState, error) {
	return r.raw[scope.TenantID], nil
}

func (r *opsCanvasHandlerTestReader) NodeSucceeded(_ context.Context, _, _ string) (bool, error) {
	return false, nil
}

func newOpsCanvasTestApp(t *testing.T, raw map[string]opscanvas.RawState) (*App, *realtime.Broker) {
	t.Helper()
	broker := realtime.NewBroker(16)
	now := time.Date(2026, 12, 26, 13, 0, 0, 0, time.UTC)
	a := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker: broker,
	}
	a.opsCanvas = opscanvas.New(opscanvas.Config{
		Reader:         &opsCanvasHandlerTestReader{raw: raw},
		DataRoot:       t.TempDir(),
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
		Now:            func() time.Time { return now },
	})
	return a, broker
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

func TestOpsCanvasHandlersAuthAndTenantIsolation(t *testing.T) {
	a, _ := newOpsCanvasTestApp(t, map[string]opscanvas.RawState{})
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
}

func TestOpsCanvasHandlersSnapshotQueueLayoutExportAndRealtime(t *testing.T) {
	now := time.Date(2026, 12, 26, 13, 0, 0, 0, time.UTC)
	syntheticSecret := "sk-" + "proj-SecretToken1234567890abcdef"
	a, broker := newOpsCanvasTestApp(t, map[string]opscanvas.RawState{
		"ten_1": {
			Rooms: []opscanvas.RoomRecord{
				{ID: "room_1", Name: "Ops HQ", ActiveRunCount: 1, UpdatedAt: now},
			},
			Tasks: []opscanvas.TaskRecord{
				{ID: "t1", Title: "Deploy " + syntheticSecret, State: "in_progress", OriginRoomID: "room_1", BranchRef: "release/1", UpdatedAt: now},
				{ID: "t2", Title: "Smoke check", State: "in_progress", OriginRoomID: "room_1", BranchRef: "release/1", UpdatedAt: now},
				{ID: "t3", Title: "Announce", State: "waiting", OriginRoomID: "room_1", UpdatedAt: now},
			},
		},
	})
	session := localAiTestSessionFor("acc_1", "human_1", "ten_1")
	sub := broker.Subscribe(realtime.HumanEventsTenantTopic("ten_1"))
	defer sub.Close()

	// 1. Snapshot returns 200 with real branch conflict and redacted title.
	cSnap, recSnap := opsCanvasTestContext(http.MethodGet, "/v0/tenants/ten_1/ops-canvas/snapshot", nil, gin.Params{{Key: "tenantId", Value: "ten_1"}}, session)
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
	if len(snap.Conflicts) != 1 || snap.Conflicts[0].ReasonKind != httpapi.OpsCanvasConflictReasonBranchOverlap {
		t.Fatalf("expected 1 branch_overlap conflict, got %+v", snap.Conflicts)
	}

	// 2. Queue-after create (201) -> replay (200) -> self-dependency (400) -> cycle (409) -> cancel (200).
	cQ1, recQ1 := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_1","waitForNodeId":"task:t1","queuedNodeId":"task:t2","note":"Wait for t1"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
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

	// Idempotent replay returns 200 with same ruleId.
	cQ1Replay, recQ1Replay := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_1","waitForNodeId":"task:t1","queuedNodeId":"task:t2"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.createOpsCanvasQueueAfter(cQ1Replay)
	if recQ1Replay.Code != http.StatusOK {
		t.Fatalf("queue-after replay status = %d, want 200", recQ1Replay.Code)
	}

	// Self-dependency returns 400 OPS_CANVAS_SELF_DEPENDENCY.
	cSelf, recSelf := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_self","waitForNodeId":"task:t1","queuedNodeId":"task:t1"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.createOpsCanvasQueueAfter(cSelf)
	if recSelf.Code != http.StatusBadRequest || !strings.Contains(recSelf.Body.String(), "OPS_CANVAS_SELF_DEPENDENCY") {
		t.Fatalf("self-dependency status=%d body=%s", recSelf.Code, recSelf.Body.String())
	}

	// Add t2 -> t3, then try t3 -> t1 => 409 OPS_CANVAS_DEPENDENCY_CYCLE with cycle path detail.
	cQ2, recQ2 := opsCanvasTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/ops-canvas/queue-after",
		[]byte(`{"operationId":"op_2","waitForNodeId":"task:t2","queuedNodeId":"task:t3"}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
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
		session,
	)
	a.createOpsCanvasQueueAfter(cCycle)
	if recCycle.Code != http.StatusConflict || !strings.Contains(recCycle.Body.String(), "OPS_CANVAS_DEPENDENCY_CYCLE") {
		t.Fatalf("cycle status=%d body=%s", recCycle.Code, recCycle.Body.String())
	}

	// Cancel t1 -> t2 returns 200 cancelled.
	cCancel, recCancel := opsCanvasTestContext(
		http.MethodDelete,
		"/v0/tenants/ten_1/ops-canvas/queue-after/"+qResp.Rule.RuleId,
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}, {Key: "ruleId", Value: qResp.Rule.RuleId}},
		session,
	)
	a.cancelOpsCanvasQueueAfter(cCancel)
	if recCancel.Code != http.StatusOK || !strings.Contains(recCancel.Body.String(), `"status":"cancelled"`) {
		t.Fatalf("cancel status=%d body=%s", recCancel.Code, recCancel.Body.String())
	}

	// 3. Layout save (200) and oversized payload rejection (413).
	cLayout, recLayout := opsCanvasTestContext(
		http.MethodPut,
		"/v0/tenants/ten_1/ops-canvas/layout",
		[]byte(`{"viewMode":"focus","nodes":{"task:t1":{"x":100,"y":200,"width":320,"height":160}},"groups":[]}`),
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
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
		session,
	)
	a.putOpsCanvasLayout(cTooBig)
	if recTooBig.Code != http.StatusRequestEntityTooLarge || !strings.Contains(recTooBig.Body.String(), "OPS_CANVAS_PAYLOAD_TOO_LARGE") {
		t.Fatalf("oversized layout status=%d want 413 body=%s", recTooBig.Code, recTooBig.Body.String())
	}

	// 4. .canvas export headers, structure, and redaction.
	cExport, recExport := opsCanvasTestContext(
		http.MethodGet,
		"/v0/tenants/ten_1/ops-canvas/export.canvas",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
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
