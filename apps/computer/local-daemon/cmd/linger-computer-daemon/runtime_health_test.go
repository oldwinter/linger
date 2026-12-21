package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestRuntimeHealthInvalidatesStaleEvidence(t *testing.T) {
	d := provider.RuntimeDiagnostic{Type: "codex", Status: "ready", Version: "v1", ExecutionPath: "private-binary", AccountKeyHash: "private-account"}
	c := &controlController{healthRefresh: make(chan struct{}, 1)}
	c.health = map[healthIdentity]provider.RuntimeHealth{diagnosticIdentity(d): {Communication: provider.HealthObservation{State: provider.HealthStateUnknown}}}
	c.UpdateDiagnostics([]provider.RuntimeDiagnostic{d})
	snapshot := c.healthSnapshot()
	raw, err := json.Marshal(snapshot)
	if err != nil || len(snapshot) != 1 || strings.Contains(string(raw), "private-") {
		t.Fatalf("unexpected local diagnostic projection")
	}
	for _, mutate := range []func(*provider.RuntimeDiagnostic){
		func(d *provider.RuntimeDiagnostic) { d.Version = "v2" },
		func(d *provider.RuntimeDiagnostic) { d.ExecutionPath = "different" },
		func(d *provider.RuntimeDiagnostic) { d.AccountKeyHash = "different" },
		func(d *provider.RuntimeDiagnostic) { d.Preferred = true },
		func(d *provider.RuntimeDiagnostic) { d.Status = "error" },
	} {
		c.health = map[healthIdentity]provider.RuntimeHealth{diagnosticIdentity(d): {}}
		next := d
		mutate(&next)
		c.UpdateDiagnostics([]provider.RuntimeDiagnostic{next})
		if len(c.healthSnapshot()) != 0 || len(c.healthRefresh) != 1 {
			t.Fatal("stale health reused or refresh lost")
		}
		<-c.healthRefresh
	}
}

func TestOnlyAcceptedSelectionsScheduleOfflineHealth(t *testing.T) {
	changed := make(chan struct{}, 1)
	store := &healthAssignments{Store: assignment.NewMemoryStore(), changed: changed}
	command := assignment.Command{
		Type: "agent_runner.ensure", CommandID: "first", RunnerID: "test-runner",
		TenantID: "tenant", AgentID: "agent", RegistrationID: "registration", WorkspaceGrantID: "grant", AssignmentRevision: 1, RunnerRevision: 1,
		Runtime: json.RawMessage(`{"type":"pi"}`),
	}
	if _, err := store.Apply(t.Context(), command, 0); err != nil || len(changed) != 1 {
		t.Fatalf("first selection: %v", err)
	}
	<-changed
	command.Runtime = json.RawMessage(`{"type":"codex"}`)
	if _, err := store.Apply(t.Context(), command, 0); err == nil || len(changed) != 0 {
		t.Fatal("conflicting update scheduled a refresh")
	}
	command.RunnerRevision++
	command.AssignmentRevision++
	command.CommandID = "switch"
	if _, err := store.Apply(t.Context(), command, 0); err != nil || len(changed) != 1 {
		t.Fatalf("switch: %v", err)
	}
	if _, err := store.Apply(t.Context(), command, 0); err != nil || len(changed) != 1 {
		t.Fatal("overlapping refreshes were not coalesced")
	}
	<-changed
	command.Type = "agent_runner.remove"
	command.RunnerRevision++
	command.CommandID = "remove"
	if _, err := store.Apply(t.Context(), command, 0); err != nil || len(changed) != 0 {
		t.Fatalf("removal: %v", err)
	}
}

func TestRuntimeHealthTriggerFollowsInstallAndUpgrade(t *testing.T) {
	previous := []provider.RuntimeDiagnostic{{Type: "codex", Status: "not_installed", Version: ""}}
	installed := []provider.RuntimeDiagnostic{{Type: "codex", Status: "ready", Version: "1"}}
	if got := runtimeHealthTrigger(previous, installed); got != provider.HealthTriggerInstall {
		t.Fatalf("install trigger=%q", got)
	}
	previous = installed
	upgraded := []provider.RuntimeDiagnostic{{Type: "codex", Status: "ready", Version: "2"}}
	if got := runtimeHealthTrigger(previous, upgraded); got != provider.HealthTriggerUpgrade {
		t.Fatalf("upgrade trigger=%q", got)
	}
}
