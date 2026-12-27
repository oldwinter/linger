package app

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const phase3HandlerTestYAML = `schema_version: "1"
id: team-digest
name: Team Digest Flow
description: Draft and review the team digest.
steps:
  - id: draft_digest
    name: Draft Digest
    agent_role: writer
    assignee_hint: agent:act_1
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Draft the daily team digest note.
    tools:
      - read_notes
    permissions:
      - read_room
  - id: share_digest
    name: Share Digest
    agent_role: coordinator
    assignee_hint: room:room_1
    hand_in: document
    you_review: false
    send_back_limit: 2
    prompt: Post the approved team digest.
    tools:
      - send_message
    permissions:
      - post_room_message
handoffs:
  - from: draft_digest
    to: share_digest
    trigger: on_complete
    you_review: true
    send_back_limit: 2
    max_hops: 5
`

func newOpsCanvasPhase3HandlerTestApp(t *testing.T) (*App, store.GetActiveSessionRow, store.GetActiveSessionRow) {
	t.Helper()
	now := time.Date(2026, 12, 26, 15, 0, 0, 0, time.UTC)
	raw := map[string]opscanvas.RawState{
		"ten_p3_http": {
			Rooms: []opscanvas.RoomRecord{
				{ID: "room_1", Name: "Digest Room", UpdatedAt: now},
			},
			Agents: []opscanvas.AgentRecord{
				{ActorID: "act_1", DisplayName: "Digest Writer", UpdatedAt: now},
			},
		},
	}
	a, _, _ := newOpsCanvasTestApp(t, raw)
	a.opsCanvas = opscanvas.New(opscanvas.Config{
		Reader:   &opsCanvasHandlerTestReader{raw: raw},
		DataRoot: t.TempDir(),
		HandoffDispatchCallback: func(_ context.Context, _ opscanvas.HandoffDispatchEvent) (opscanvas.HandoffDispatchReceipt, error) {
			return opscanvas.HandoffDispatchReceipt{MessageID: "msg_test_1"}, nil
		},
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
		Now:            func() time.Time { return now },
	})
	owner := localAiTestSessionFor("acc_owner_1", "hum_owner_1", "ten_p3_http")
	intruder := localAiTestSessionFor("acc_intruder_2", "hum_intruder_2", "ten_p3_http")
	return a, owner, intruder
}

func TestOpsCanvasPhase3HandlersWorkflowAndSendBack(t *testing.T) {
	a, owner, intruder := newOpsCanvasPhase3HandlerTestApp(t)
	tenantParams := gin.Params{{Key: "tenantId", Value: "ten_p3_http"}}

	// 1. Validate valid YAML -> 200 OK, valid: true.
	valBody, _ := json.Marshal(map[string]any{"yaml": phase3HandlerTestYAML})
	c, rec := opsCanvasTestContext(http.MethodPost, "/v0/tenants/ten_p3_http/ops-canvas/workflow/validate", valBody, tenantParams, owner)
	a.validateOpsCanvasWorkflow(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("validate expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var valResp httpapi.OpsCanvasWorkflowValidateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &valResp); err != nil || !valResp.Valid {
		t.Fatalf("validate response unexpected: err=%v body=%s", err, rec.Body.String())
	}

	// 2. Oversized > 256 KiB YAML -> 413 OPS_CANVAS_PAYLOAD_TOO_LARGE.
	bigBody, _ := json.Marshal(map[string]any{"yaml": phase3HandlerTestYAML + "\n# " + strings.Repeat("x", opscanvas.MaxWorkflowYAMLBytes)})
	c, rec = opsCanvasTestContext(http.MethodPost, "/v0/tenants/ten_p3_http/ops-canvas/workflow/validate", bigBody, tenantParams, owner)
	a.validateOpsCanvasWorkflow(c)
	if rec.Code != http.StatusRequestEntityTooLarge || !strings.Contains(rec.Body.String(), "OPS_CANVAS_PAYLOAD_TOO_LARGE") {
		t.Fatalf("oversized validate expected 413 OPS_CANVAS_PAYLOAD_TOO_LARGE, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Import workflow -> 201 Created with instantiated you_review wire.
	impBody, _ := json.Marshal(map[string]any{
		"operationId": "op-http-import-1",
		"yaml":        phase3HandlerTestYAML,
	})
	c, rec = opsCanvasTestContext(http.MethodPost, "/v0/tenants/ten_p3_http/ops-canvas/workflow/import", impBody, tenantParams, owner)
	a.importOpsCanvasWorkflow(c)
	if rec.Code != http.StatusCreated {
		t.Fatalf("import expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var impResp httpapi.OpsCanvasWorkflowImportResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &impResp); err != nil || len(impResp.Wires) != 1 {
		t.Fatalf("import response unexpected: err=%v body=%s", err, rec.Body.String())
	}
	wireID := impResp.Wires[0].WireId

	// 4. Export workflow -> 200 OK with deterministic YAML and Cache-Control: no-store.
	c, rec = opsCanvasTestContext(http.MethodGet, "/v0/tenants/ten_p3_http/ops-canvas/workflow/export", nil, tenantParams, owner)
	a.exportOpsCanvasWorkflow(c)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("export unexpected: code=%d headers=%v body=%s", rec.Code, rec.Header(), rec.Body.String())
	}
	var expResp httpapi.OpsCanvasWorkflowExportResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &expResp); err != nil || expResp.Filename != ".linger-workflow.yaml" {
		t.Fatalf("export response unexpected: err=%v body=%s", err, rec.Body.String())
	}

	// 5. Diff against current exported canvas (omitting previousYaml): removing you_review forces elevated!
	removedReview := strings.ReplaceAll(phase3HandlerTestYAML, "you_review: true", "you_review: false")
	diffBody, _ := json.Marshal(map[string]any{"nextYaml": removedReview})
	c, rec = opsCanvasTestContext(http.MethodPost, "/v0/tenants/ten_p3_http/ops-canvas/workflow/diff", diffBody, tenantParams, owner)
	a.diffOpsCanvasWorkflow(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("diff expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var diffResp httpapi.OpsCanvasWorkflowDiffResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &diffResp); err != nil || diffResp.RiskLevel != httpapi.OpsCanvasWorkflowDiffRiskLevelElevated {
		t.Fatalf("expected elevated risk diff, got err=%v resp=%+v", err, diffResp)
	}

	// 6. Trigger you_review wire -> send-back 1, 2 succeed -> send-back 3 returns 409 OPS_CANVAS_SEND_BACK_LIMIT_REACHED!
	svc := a.opsCanvas.(*opscanvas.Service)
	receipts, err := svc.TriggerHandoff(context.Background(), opscanvas.HandoffTriggerEvent{
		TenantID:      "ten_p3_http",
		Source:        opscanvas.HandoffEndpoint{Kind: opscanvas.HandoffEndpointKindAgent, ID: "act_1"},
		Trigger:       opscanvas.HandoffTriggerOnComplete,
		SourceEventID: "ev-http-sb-1",
	})
	if err != nil || len(receipts) != 1 || receipts[0].Status != opscanvas.HandoffRunStatusAwaitingReview {
		t.Fatalf("trigger failed: err=%v receipts=%+v", err, receipts)
	}
	opID := receipts[0].OperationID
	wireParams := gin.Params{{Key: "tenantId", Value: "ten_p3_http"}, {Key: "wireId", Value: wireID}}

	// Cross-owner intruder gets 404 OPS_CANVAS_WIRE_NOT_FOUND.
	sbIntruder, _ := json.Marshal(map[string]any{"operationId": opID, "feedback": "Unauthorized"})
	c, rec = opsCanvasTestContext(http.MethodPost, "/v0/tenants/ten_p3_http/ops-canvas/handoff-wires/"+wireID+"/send-back", sbIntruder, wireParams, intruder)
	a.sendBackOpsCanvasHandoffWire(c)
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "OPS_CANVAS_WIRE_NOT_FOUND") {
		t.Fatalf("expected 404 OPS_CANVAS_WIRE_NOT_FOUND for intruder, got %d: %s", rec.Code, rec.Body.String())
	}

	// Owner send-backs #1 and #2 succeed (limit=2).
	for i := 1; i <= 2; i++ {
		sbBody, _ := json.Marshal(map[string]any{
			"operationId": opID,
			"feedback":    "Refine paragraph " + string(rune('0'+i)),
		})
		c, rec = opsCanvasTestContext(http.MethodPost, "/v0/tenants/ten_p3_http/ops-canvas/handoff-wires/"+wireID+"/send-back", sbBody, wireParams, owner)
		a.sendBackOpsCanvasHandoffWire(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("send-back #%d expected 200, got %d: %s", i, rec.Code, rec.Body.String())
		}
	}

	// Owner send-back #3 trips circuit breaker -> 409 OPS_CANVAS_SEND_BACK_LIMIT_REACHED.
	sbTrip, _ := json.Marshal(map[string]any{"operationId": opID, "feedback": "Third send-back trips breaker"})
	c, rec = opsCanvasTestContext(http.MethodPost, "/v0/tenants/ten_p3_http/ops-canvas/handoff-wires/"+wireID+"/send-back", sbTrip, wireParams, owner)
	a.sendBackOpsCanvasHandoffWire(c)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "OPS_CANVAS_SEND_BACK_LIMIT_REACHED") {
		t.Fatalf("expected 409 OPS_CANVAS_SEND_BACK_LIMIT_REACHED, got %d: %s", rec.Code, rec.Body.String())
	}
}
