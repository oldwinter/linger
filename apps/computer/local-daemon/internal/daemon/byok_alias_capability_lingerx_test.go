package daemon

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestByokDisplayNamePostWelcomeCapabilityNegotiation(t *testing.T) {
	diag := json.RawMessage(`[{"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-12-22T00:00:00Z","models":[]}]`)

	t.Run("welcome with byok_display_name publishes capability post-welcome without mutating runner.hello", func(t *testing.T) {
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		stream := &fakeStream{
			commands: []protocol.Command{
				{
					Type:            protocol.CommandRunnerWelcome,
					ConnectionEpoch: 1,
					ServiceFeatures: []string{serviceFeatureByokDisplayName},
				},
				{
					Type:            protocol.CommandRunnerReconciled,
					RunnerID:        "computer-1",
					ConnectionEpoch: 1,
				},
			},
			wait: release,
		}
		cp := &recordingControlPlane{stream: stream}
		d, err := newTestDaemon(t, Options{
			ComputerID:         "computer-1",
			OperationResolver:  fakeOperationResolver{},
			ControlPlane:       cp,
			IdentityStore:      fakeStore{value: device},
			Runtimes:           []string{"pi"},
			RuntimeDiagnostics: diag,
		})
		if err != nil {
			t.Fatal(err)
		}
		d.daemonID = device.DaemonID

		done := make(chan error, 1)
		go func() { done <- d.runConnection(context.Background(), device) }()

		waitForReconciled(t, d)
		waitForEvents(t, stream, 2)

		if len(cp.hellos) != 1 {
			t.Fatalf("hello count = %d, want 1", len(cp.hellos))
		}
		for _, capName := range cp.hellos[0].Capabilities {
			if capName == serviceFeatureByokDisplayName {
				t.Fatalf("runner.hello.capabilities leaked %s", serviceFeatureByokDisplayName)
			}
		}

		stream.mu.Lock()
		events := append([]protocol.Event(nil), stream.events...)
		stream.mu.Unlock()
		foundCap := false
		for _, ev := range events {
			if ev.Type == protocol.EventRuntimeDiagnostics && ev.ByokDisplayName != nil && *ev.ByokDisplayName {
				foundCap = true
			}
		}
		if !foundCap {
			t.Fatalf("expected post-welcome runtime_diagnostics with byok_display_name=true, got events: %+v", events)
		}

		close(release)
		<-done
		if d.ByokDisplayNameReport() != nil {
			t.Fatal("byokDisplayName feature flag was not cleared after disconnect")
		}
	})

	t.Run("welcome without byok_display_name omits capability for legacy Agent Service", func(t *testing.T) {
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		stream := &fakeStream{
			commands: []protocol.Command{
				{
					Type:            protocol.CommandRunnerWelcome,
					ConnectionEpoch: 1,
					ServiceFeatures: []string{serviceFeatureLocalModels},
				},
				{
					Type:            protocol.CommandRunnerReconciled,
					RunnerID:        "computer-1",
					ConnectionEpoch: 1,
				},
			},
			wait: release,
		}
		cp := &recordingControlPlane{stream: stream}
		d, err := newTestDaemon(t, Options{
			ComputerID:         "computer-1",
			OperationResolver:  fakeOperationResolver{},
			ControlPlane:       cp,
			IdentityStore:      fakeStore{value: device},
			Runtimes:           []string{"pi"},
			RuntimeDiagnostics: diag,
		})
		if err != nil {
			t.Fatal(err)
		}
		d.daemonID = device.DaemonID

		done := make(chan error, 1)
		go func() { done <- d.runConnection(context.Background(), device) }()

		waitForReconciled(t, d)
		if d.ByokDisplayNameReport() != nil {
			t.Fatal("legacy Agent Service unexpectedly enabled byokDisplayName")
		}

		close(release)
		<-done
		stream.mu.Lock()
		defer stream.mu.Unlock()
		for _, ev := range stream.events {
			if ev.ByokDisplayName != nil {
				t.Fatalf("legacy Agent Service unexpectedly received byok_display_name on %+v", ev)
			}
		}
	})
}
