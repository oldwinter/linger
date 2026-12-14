package daemon

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestHandleOperationAckConflictDoesNotKillConnection(t *testing.T) {
	ledger := NewMemoryLedger()
	id := ledgerIdentity("op-ack-resilience")
	if _, err := ledger.Begin(t.Context(), id); err != nil {
		t.Fatal(err)
	}
	if _, err := ledger.Append(t.Context(), id, protocol.Event{Type: protocol.EventOperationEvent}); err != nil {
		t.Fatal(err)
	}

	d := &Daemon{ledger: ledger}

	// Future sequence ACK triggers ErrLedgerIdentityConflict internally,
	// but handleConnectionCommand must log a warning and keep the connection alive.
	cmd := protocol.Command{
		Type:               protocol.CommandOperationAck,
		ProtocolVersion:    id.ProtocolVersion,
		TenantID:           id.TenantID,
		RunnerID:           id.RunnerID,
		RegistrationID:     id.RegistrationID,
		AssignmentRevision: id.AssignmentRevision,
		AgentID:            id.AgentID,
		OperationID:        id.OperationID,
		ConnectionEpoch:    id.ConnectionEpoch,
		RunnerRevision:     id.RunnerRevision,
		Generation:         id.Generation,
		ExecutionLeaseID:   id.ExecutionLeaseID,
		WorkspaceGrantID:   id.WorkspaceGrantID,
		RuntimeType:        id.RuntimeType,
		ThroughSequence:    99,
	}
	if err := d.handleConnectionCommand(t.Context(), t.Context(), nil, nil, cmd, 0); err != nil {
		t.Fatalf("expected non-fatal handling of conflicting ACK, got error: %v", err)
	}

	// Late ACK for a retired/unknown operation must also succeed silently.
	cmd.OperationID = "op-already-retired"
	cmd.ThroughSequence = 1
	if err := d.handleConnectionCommand(t.Context(), t.Context(), nil, nil, cmd, 0); err != nil {
		t.Fatalf("expected non-fatal handling of retired operation ACK, got error: %v", err)
	}
}
