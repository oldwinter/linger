package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestOpsCanvasInvalidationScopeStatusVsLayout(t *testing.T) {
	t.Parallel()

	a, broker, _ := newOpsCanvasTestApp(t, map[string]opscanvas.RawState{})
	sub := broker.Subscribe(realtime.TenantTopic("ten_1"))
	defer sub.Close()

	expectNextHintID := func(label, wantID string) {
		t.Helper()
		select {
		case ev := <-sub.Events():
			hint, ok := realtime.InvalidationFromEvent(ev)
			if !ok || hint.Resource != realtime.InvalidateOpsCanvas || hint.TenantID != "ten_1" || hint.ID != wantID {
				t.Fatalf("%s: got event=%+v (hint=%+v, ok=%t), want resource=%q tenant=%q id=%q",
					label, ev, hint, ok, realtime.InvalidateOpsCanvas, "ten_1", wantID)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s: timed out waiting for ops-canvas invalidation", label)
		}
	}

	ctx := context.Background()

	// 1. Non-archived work-item status transitions emit status-scoped hint ("ten_1:status").
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_1", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(status): %v", err)
	}
	expectNextHintID("work_item status", "ten_1:status")

	// 2. Task execution settlement emits status-scoped hint.
	if err := a.onOpsCanvasTaskSettled(ctx, "ten_1", "wi_1", "resolved", "accepted"); err != nil {
		t.Fatalf("onOpsCanvasTaskSettled: %v", err)
	}
	expectNextHintID("task settled", "ten_1:status")

	// 3. Agent work, routine run, and decision settlements emit status-scoped hints.
	if err := a.onOpsCanvasAgentWorkSettled(ctx, "ten_1", "agent_1"); err != nil {
		t.Fatalf("onOpsCanvasAgentWorkSettled: %v", err)
	}
	expectNextHintID("agent work settled", "ten_1:status")

	if err := a.onOpsCanvasRoutineRunSettled(ctx, "ten_1", "routine_1", "succeeded"); err != nil {
		t.Fatalf("onOpsCanvasRoutineRunSettled: %v", err)
	}
	expectNextHintID("routine run settled", "ten_1:status")

	if err := a.onOpsCanvasDecisionSettled(ctx, typedcard.DecisionSettledEvent{
		TenantID:           "ten_1",
		DecisionID:         "dec_1",
		RoomID:             "room_1",
		RequestedByActorID: "agent_1",
		Decision:           "approve",
		Status:             "resolved",
	}); err != nil {
		t.Fatalf("onOpsCanvasDecisionSettled: %v", err)
	}
	expectNextHintID("decision settled", "ten_1:status")

	// 4. Archived work-item settlement removes a node from topology -> stays layout-scoped ("ten_1").
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_1", "resolved", "accepted", true); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(archived): %v", err)
	}
	expectNextHintID("work_item archived", "ten_1")

	// 5. Direct layout save emits layout-scoped hint ("ten_1").
	scope := opscanvas.Scope{TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "human_1"}
	if _, err := a.opsCanvas.SaveLayout(ctx, scope, opscanvas.Layout{
		Version:  1,
		ViewMode: opscanvas.ViewModeTopology,
		Nodes: map[string]opscanvas.NodeGeometry{
			"room:room_1": {X: 120, Y: 140, Width: 300, Height: 144},
		},
	}); err != nil {
		t.Fatalf("SaveLayout: %v", err)
	}
	expectNextHintID("SaveLayout", "ten_1")

	// 6. Status and layout hints remain distinct across classifyHumanWakes & SSE framing
	// so a status hint in the same burst NEVER shadows a layout hint.
	burst := classifyHumanWakes([]realtime.Event{
		{
			Topic:      realtime.TenantTopic("ten_1"),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateOpsCanvas,
			ResourceID: "ten_1:status",
		},
		{
			Topic:      realtime.TenantTopic("ten_1"),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateOpsCanvas,
			ResourceID: "ten_1",
		},
		{
			Topic:      realtime.TenantTopic("ten_1"),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateOpsCanvas,
			ResourceID: "ten_1:status",
		},
	}, nil)
	if len(burst.hints) != 2 {
		t.Fatalf("classifyHumanWakes coalesced status and layout hints: got %+v", burst.hints)
	}

	writer := &recordingSSEWriter{}
	stream := &humanEventStream{tenantID: "ten_1", writer: writer}
	for _, hint := range burst.hints {
		if !stream.writeInvalidation(hint) {
			t.Fatalf("writeInvalidation closed stream for %+v", hint)
		}
	}
	frames := parseSSEFrames(writer.buf.String())
	if len(frames) != 2 {
		t.Fatalf("expected 2 SSE frames, got %d: %+v", len(frames), frames)
	}
	seenIDs := map[string]bool{}
	for _, f := range frames {
		if f.event != "resource.invalidated" {
			t.Fatalf("unexpected frame event %q", f.event)
		}
		var payload resourceInvalidatedEvent
		if err := json.Unmarshal([]byte(f.data), &payload); err != nil {
			t.Fatalf("unmarshal frame: %v", err)
		}
		if payload.TenantID != "ten_1" || payload.Resource != realtime.InvalidateOpsCanvas {
			t.Fatalf("unexpected payload %+v", payload)
		}
		seenIDs[payload.ID] = true
	}
	if !seenIDs["ten_1:status"] || !seenIDs["ten_1"] {
		t.Fatalf("missing expected scoped IDs in SSE frames: %+v", seenIDs)
	}

	// 7. Length guard falls back safely to tenantID when tenantID+suffix would exceed 512 bytes.
	longTenant := strings.Repeat("t", opsCanvasMaxNotificationFieldBytes-2)
	if got := opsCanvasInvalidationResourceID(longTenant, opsCanvasInvalidationScopeStatus); got != longTenant {
		t.Fatalf("expected fallback to longTenant when suffix exceeds limit, got len=%d", len(got))
	}
}
