package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestHealthMonitorRefreshesInstallUpgradeAndSelection(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	changed := make(chan struct{}, 1)
	c := &controlController{healthRefresh: make(chan struct{}, 1)}
	go c.monitorHealth(ctx, changed)
	d := provider.RuntimeDiagnostic{Type: "pi", Status: "not_installed"}
	update := func() provider.RuntimeHealth {
		c.UpdateDiagnostics([]provider.RuntimeDiagnostic{d})
		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			if got, ok := c.healthSnapshot()[d.Type]; ok && got.Model.Evidence != "" {
				return got
			}
			time.Sleep(time.Millisecond)
		}
		return c.healthSnapshot()[d.Type]
	}
	if got := update(); got.Model.Evidence != "not_installed" || got.Files.State != provider.HealthStateHealthy {
		t.Fatal("missing runtime was not diagnosed")
	}
	d.Version, d.Status, d.Models = "1.0", "ready", []provider.RuntimeModel{{}}
	if got := update(); got.Files.Evidence != "scratch_round_trip" || got.Model.State != provider.HealthStateHealthy || got.Communication.State != "unknown" {
		t.Fatal("installation did not schedule a bounded offline check")
	}
	d.Version, d.Status = "2.0", "auth_required"
	if got := update(); got.Model.Evidence != "authentication_required" || got.Files.Evidence != "scratch_round_trip" {
		t.Fatal("upgrade retained stale installation results")
	}

	// The selection notification must invalidate cached evidence even
	// when the runtime binary and discovery snapshot have not changed.
	c.diagnosticsMu.Lock()
	c.health[diagnosticIdentity(d)] = provider.RuntimeHealth{}
	c.diagnosticsMu.Unlock()
	store := &healthAssignments{Store: assignment.NewMemoryStore(), changed: changed}
	_, err := store.Apply(ctx, assignment.Command{
		Type: "agent_runner.ensure", CommandID: "select", RunnerID: "test-runner",
		TenantID: "tenant", AgentID: "agent", RegistrationID: "registration", WorkspaceGrantID: "grant",
		AssignmentRevision: 1, RunnerRevision: 1, Runtime: json.RawMessage(`{"type":"pi"}`),
	}, 0)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if got, ok := c.healthSnapshot()[d.Type]; ok && got.Model.Evidence == "authentication_required" && got.Communication.State == provider.HealthStateUnknown {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("accepted runtime selection did not refresh the offline evidence")
}
