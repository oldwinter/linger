package daemon

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalAiControlCommandActions(t *testing.T) {
	t.Parallel()
	d := &Daemon{
		computerID:     "comp-1",
		owners:         []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		localAiControl: NewLocalAiController("comp-1"),
	}
	d.localAiControl.Vault().GetOrCreatePlaceholder("sess-1", privacy.CategoryEmail, "alice@example.com")

	stream := &telemetryTestStream{}
	sendCmd := func(action string, payload any) protocol.Event {
		t.Helper()
		var rawPayload json.RawMessage
		if payload != nil {
			b, err := json.Marshal(payload)
			if err != nil {
				t.Fatalf("marshal payload: %v", err)
			}
			rawPayload = b
		}
		frame := wire.CapabilityLocalAiControl{
			ProtocolVersion: wire.ProtocolVersion,
			CommandID:       "cmd-" + action,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "actor-1",
			ConnectionEpoch: 7,
			ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalAiControl,
			Action:          action,
			Payload:         rawPayload,
		}
		encoded, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal frame: %v", err)
		}
		before := len(stream.events)
		if err := d.handleLocalAiControlCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityLocalAiControl,
			ProtocolVersion: wire.ProtocolVersion,
			CommandID:       frame.CommandID,
			RunnerID:        "comp-1",
			ConnectionEpoch: 7,
			Payload:         encoded,
		}); err != nil {
			t.Fatalf("handleLocalAiControlCommand(%s): %v", action, err)
		}
		if len(stream.events) != before+1 {
			t.Fatalf("expected 1 event for %s, got %d", action, len(stream.events)-before)
		}
		return stream.events[len(stream.events)-1]
	}

	evMesh := sendCmd("mesh_status", nil)
	if evMesh.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("mesh_status failed: %s", evMesh.Type)
	}

	evGame := sendCmd("set_game_mode", map[string]any{"enabled": false})
	if evGame.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("set_game_mode failed: %s", evGame.Type)
	}

	evPolicy := sendCmd("update_policy", map[string]any{"mode": "strict"})
	if evPolicy.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("update_policy failed: %s", evPolicy.Type)
	}

	evPurge := sendCmd("purge_vault", map[string]any{"session_id": "sess-1"})
	if evPurge.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("purge_vault failed: %s", evPurge.Type)
	}
	if d.localAiControl.Vault().HasSession("sess-1") {
		t.Fatalf("expected volatile session vault sess-1 to be purged")
	}
}
