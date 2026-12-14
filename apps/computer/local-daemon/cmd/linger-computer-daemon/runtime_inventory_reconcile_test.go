package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestRuntimeInventoryReconcilesAntigravityOnFreshProbeWithoutStaleBroadcastLeak(t *testing.T) {
	var logBuf syncLogBuffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	identity, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	var closeReleaseOnce sync.Once
	closeRelease := func() { closeReleaseOnce.Do(func() { close(release) }) }
	defer closeRelease()
	stream := &mainTestStream{
		commands: []protocol.Command{{Type: "runner.welcome", ConnectionEpoch: 1}},
		wait:     release,
	}

	agyBin := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	agyCanonical, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}

	fullModels := []provider.RuntimeModel{
		{ID: "gemini-4-neon", Label: "Gemini 4 Neon", AllowedReasoningEffort: []string{"high"}, Link: "subscription", IsDefault: true},
		{ID: "gemini-4-carbon", Label: "Gemini 4 Carbon", AllowedReasoningEffort: []string{"high"}, Link: "subscription"},
	}
	initialResult := provider.DiscoveryResult{
		Diagnostics: []provider.RuntimeDiagnostic{{
			Type:           "antigravity",
			Status:         "ready",
			Protocol:       "acp",
			CheckedAt:      time.Now().UTC(),
			Version:        "1.5.30",
			Models:         fullModels,
			ExecutablePath: agyCanonical,
			EntryPath:      agyBin,
			ExecutionPath:  "/usr/bin",
		}},
	}
	initialResult.Installations = provider.InstallationsFromDiagnostics(initialResult.Diagnostics)

	env := map[string]string{"HOME": t.TempDir(), "PATH": "/usr/bin"}
	initialProviders, initialRuntimes := providerInstallations(initialResult, env, "")
	providerCatalog := lingercontext.NewProviderCatalog(initialProviders)
	computer := computerconfig.Config{
		ComputerID: "comp-1",
		Owners:     []computerconfig.Owner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	rejected := provider.NewRejectedModels(nil)
	initialDiagnosticsJSON, err := provider.DiagnosticsJSON(provider.GatewayDiagnostics(initialResult.Diagnostics))
	if err != nil {
		t.Fatal(err)
	}
	localDaemon, err := daemon.New(daemon.Options{
		ComputerID:          computer.ComputerID,
		ControlPlane:        mainTestControlPlane{stream: stream},
		IdentityStore:       mainTestIdentityStore{value: identity},
		OperationResolver:   mainTestResolver{},
		Ledger:              daemon.NewMemoryLedger(),
		Registrations:       registration.NewMemoryStore(),
		Assignments:         assignment.NewMemoryStore(),
		Runtimes:            initialRuntimes,
		RuntimeDiagnostics:  initialDiagnosticsJSON,
		RuntimeObservations: runtimeObservations(computer, provider.GatewayDiagnostics(initialResult.Diagnostics), 10),
	})
	if err != nil {
		t.Fatal(err)
	}

	runCtx, cancelRun := context.WithCancel(t.Context())
	defer cancelRun()
	runDone := make(chan error, 1)
	go func() { runDone <- localDaemon.Run(runCtx) }()
	deadline := time.Now().Add(5 * time.Second)
	for localDaemon.GatewayState() != "connected" {
		if time.Now().After(deadline) {
			t.Fatal("daemon did not reach connected state")
		}
		time.Sleep(10 * time.Millisecond)
	}

	controller := &controlController{daemon: localDaemon, diagnostics: initialResult.Diagnostics}
	inventory, err := newRuntimeInventory(computer, rejected, initialRuntimes, initialResult.Diagnostics, 10)
	if err != nil {
		t.Fatal(err)
	}
	refreshRuntime := make(chan string, 4)
	inventory.onRejected = func(runtimeType string) {
		select {
		case refreshRuntime <- runtimeType:
		default:
		}
	}
	inventory.start(runCtx, localDaemon)

	beforeReject := time.Now()
	time.Sleep(2 * time.Millisecond)
	inventory.reject("antigravity", "gemini-4-neon")

	// Wait for reject's async republish to hide gemini-4-neon.
	deadline = time.Now().Add(5 * time.Second)
	for stream.eventCount(protocol.EventRuntimeDiagnostics) < 1 {
		if time.Now().After(deadline) {
			t.Fatal("reject did not publish filtered diagnostics")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Verify reject invalidated the monitor throttle via onRejected.
	select {
	case rt := <-refreshRuntime:
		if rt != "antigravity" {
			t.Fatalf("onRejected sent %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("reject did not signal refreshRuntime for cached antigravity model")
	}

	// Re-broadcasting cached diagnostics via visibleDiagnosticsLocked must NEVER un-reject.
	inventory.mu.Lock()
	visibleAfterReject := inventory.visibleDiagnosticsLocked(inventory.diagnostics)
	inventory.mu.Unlock()
	if len(visibleAfterReject) != 1 || len(visibleAfterReject[0].Models) != 1 || visibleAfterReject[0].Models[0].ID != "gemini-4-carbon" {
		t.Fatalf("visibleDiagnosticsLocked after reject = %+v, want only gemini-4-carbon", visibleAfterReject)
	}

	// A stale observation started before rejection must NOT un-reject.
	if inventory.reconcileOffered("antigravity", beforeReject, fullModels) {
		t.Fatal("stale observation before rejection unexpectedly cleared gemini-4-neon")
	}
	// Non-antigravity runtimes (such as codex) must NOT auto-clear refusals via catalog reconciliation.
	rejected.Reject("codex", "gpt-pro-only")
	if inventory.reconcileOffered("codex", time.Now().Add(time.Second), []provider.RuntimeModel{{ID: "gpt-pro-only"}}) {
		t.Fatal("codex refusal was unexpectedly cleared by catalog reconciliation")
	}

	// A fresh MonitorRuntimeDiagnostics probe started after rejection heals gemini-4-neon
	// and publishes the restored 2-model catalog even though the unshaped catalog matches Initial.
	monitorCtx, cancelMonitor := context.WithTimeout(runCtx, 5*time.Second)
	defer cancelMonitor()
	time.Sleep(2 * time.Millisecond)
	refreshRuntime <- "antigravity"
	monitorErr := provider.MonitorRuntimeDiagnostics(monitorCtx, provider.RuntimeMonitorOptions{
		Initial:               initialResult,
		Discovery:             provider.DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env},
		RefreshInterval:       time.Hour,
		FullRefreshEveryTicks: 1,
		ReadyRefreshInterval:  time.Hour,
		RefreshRuntime:        refreshRuntime,
		Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
			return initialResult, nil
		},
		OnCatalogObserved: inventory.reconcileOffered,
		OnChanged: func(next provider.DiscoveryResult) error {
			err := applyRuntimeDiscovery(monitorCtx, next, env, "", providerCatalog, controller, inventory)
			if err == nil {
				cancelMonitor()
			}
			return err
		},
	})
	if !errors.Is(monitorErr, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics err = %v, want context.Canceled", monitorErr)
	}
	if stream.eventCount(protocol.EventRuntimeDiagnostics) < 2 {
		t.Fatalf("expected restored diagnostics publish, got %d events", stream.eventCount(protocol.EventRuntimeDiagnostics))
	}
	inventory.mu.Lock()
	visibleAfterHeal := inventory.visibleDiagnosticsLocked(inventory.diagnostics)
	inventory.mu.Unlock()
	if len(visibleAfterHeal) != 1 || len(visibleAfterHeal[0].Models) != 2 {
		t.Fatalf("visibleDiagnosticsLocked after fresh probe = %+v, want 2 restored models", visibleAfterHeal)
	}
	if !strings.Contains(logBuf.String(), "runner.runtime_model.reconciled") {
		t.Fatalf("expected runner.runtime_model.reconciled log, got:\n%s", logBuf.String())
	}

	cancelRun()
	closeRelease()
	<-runDone
}
