package daemon

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

type migrationGateCaptureStream struct {
	events []protocol.Event
}

func (s *migrationGateCaptureStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, context.Canceled
}

func (s *migrationGateCaptureStream) Send(_ context.Context, event protocol.Event) error {
	s.events = append(s.events, event)
	return nil
}

func (s *migrationGateCaptureStream) Close() error { return nil }

func TestTryAcquireAgentMigrationLockCoordinatesWithActiveOpsAndAdmission(t *testing.T) {
	d := &Daemon{
		ledger:           NewMemoryLedger(),
		activeOperations: make(map[string]*activeOperation),
		locallyStopped:   make(map[string]bool),
	}

	// 1. Active operation for agent-a blocks migration lock for agent-a, but NOT agent-b.
	d.activeOperations["op-active-a"] = &activeOperation{
		identity: OperationIdentity{OperationID: "op-active-a", AgentID: "agent-a"},
	}
	if _, ok := d.TryAcquireAgentMigrationLock("agent-a"); ok {
		t.Fatal("expected migration lock rejected while agent-a has an active operation")
	}
	relB, okB := d.TryAcquireAgentMigrationLock("agent-b")
	if !okB {
		t.Fatal("expected migration lock acquired for idle agent-b while agent-a is active")
	}

	// 2. While agent-b holds migration lock, concurrent handleOperationStart for agent-b
	// must be rejected as admission-busy (preventing TOCTOU race into legacy dir).
	stream := &migrationGateCaptureStream{}
	cmd := protocol.Command{
		Type:                protocol.CommandOperationStart,
		CommandID:           "cmd-1",
		OperationID:         "op-b-1",
		RegistrationID:      "reg-b-1",
		AssignmentRevision:  1,
		TenantID:            "ten-1",
		RunnerID:            "run-1",
		AgentID:             "agent-b",
		RuntimeType:         "pi",
		OperationKind:       "run.start",
		ExecutionContextKey: "ctx-b",
		RuntimeInstanceID:   "inst-1",
		ContextViewRef:      json.RawMessage(`{"view_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`),
	}
	if err := d.handleOperationStart(context.Background(), stream, cmd); err != nil {
		t.Fatalf("handleOperationStart: %v", err)
	}
	if len(stream.events) == 0 || stream.events[0].Type != protocol.EventOperationFailed {
		t.Fatalf("expected admission-busy EventOperationFailed while migrating, got %+v", stream.events)
	}
	var payload map[string]any
	if err := json.Unmarshal(stream.events[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload["code"] != "OPERATION_CAPACITY_BUSY" {
		t.Fatalf("expected OPERATION_CAPACITY_BUSY, got %+v", payload)
	}

	// 3. Releasing migration lock allows re-acquisition cleanly.
	relB()
	relB2, okB2 := d.TryAcquireAgentMigrationLock("agent-b")
	if !okB2 {
		t.Fatal("expected migration lock re-acquired after release")
	}
	relB2()
}
