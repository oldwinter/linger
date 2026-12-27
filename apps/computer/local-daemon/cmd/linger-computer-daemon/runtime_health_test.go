package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/gitgateway"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestLocalSandboxPassportTracksHostPolicyAndShutdown(t *testing.T) {
	d, err := daemon.New(daemon.Options{
		ComputerID: "computer-1", ControlPlane: mainTestControlPlane{}, IdentityStore: mainTestIdentityStore{},
		InitialMode: daemon.DaemonModeGatewayOnly, OperationResolver: mainTestResolver{},
		Ledger: daemon.NewMemoryLedger(), Registrations: registration.NewMemoryStore(), Assignments: assignment.NewMemoryStore(),
		GitGateway: daemon.GitGatewayServiceOptions{Policy: gitgateway.Policy{
			Enabled: true, AllowedRepos: []string{"Fixture/Project"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	c := &controlController{daemon: d}
	h := provider.RuntimeHealth{SandboxPassport: &sandbox.Passport{Backend: "seatbelt", Enforced: true}}
	c.UpdateDiagnostics([]provider.RuntimeDiagnostic{{Type: "codex", Status: "ready", Health: &h}})
	check := func(repos ...string) {
		t.Helper()
		runtimes, err := c.Runtimes(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range []*sandbox.Passport{
			c.healthSnapshot()["codex"].SandboxPassport,
			runtimes.([]provider.RuntimeDiagnostic)[0].Health.SandboxPassport,
		} {
			if p == nil || p.Enforced || !slices.Equal(p.GitGatewayRepos, repos) {
				t.Fatalf("unexpected local runtime passport: %+v", p)
			}
		}
	}
	check("fixture/project")
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := d.Run(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("shutdown: %v", err)
	}
	check()
	if !h.SandboxPassport.Enforced || len(h.SandboxPassport.GitGatewayRepos) != 0 {
		t.Fatal("local projection mutated stored diagnostics")
	}
}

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

func TestRuntimeInventoryPublishHealthMergesOnlyMatchingHealth(t *testing.T) {
	current := provider.RuntimeDiagnostic{Type: "codex", Status: "ready", Version: "1"}
	inventory := &runtimeInventory{
		runtimes:             []string{"codex"},
		diagnostics:          []provider.RuntimeDiagnostic{current},
		publishedDiagnostics: []provider.RuntimeDiagnostic{current},
		hasPublished:         true,
	}
	health := provider.RuntimeHealth{Overall: provider.HealthStateHealthy, Trigger: provider.HealthTriggerManual}
	incoming := current
	incoming.Health = &health
	previous, published, err := inventory.publishHealth(context.Background(), []provider.RuntimeDiagnostic{incoming})
	if err != nil || !published || previous == nil {
		t.Fatalf("publishHealth result previous=%+v published=%v err=%v", previous, published, err)
	}
	if len(inventory.diagnostics) != 1 || inventory.diagnostics[0].Status != current.Status || inventory.diagnostics[0].Version != current.Version {
		t.Fatalf("publishHealth replaced non-health fields: %+v", inventory.diagnostics)
	}
	if inventory.diagnostics[0].Health == nil || inventory.diagnostics[0].Health.Trigger != provider.HealthTriggerManual {
		t.Fatalf("publishHealth did not merge matching health: %+v", inventory.diagnostics)
	}
}
