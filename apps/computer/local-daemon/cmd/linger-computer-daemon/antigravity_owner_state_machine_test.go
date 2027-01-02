package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/plugins"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type slice2BDaemonHarness struct {
	root            string
	env             map[string]string
	agyBin          string
	agyCanonical    string
	computer        computerconfig.Config
	rejected        *provider.RejectedModels
	lkgCache        *provider.AntigravityLKGCache
	providerCatalog *lingercontext.ProviderCatalog
	controller      *controlController
	inventory       *runtimeInventory
	localDaemon     *daemon.Daemon
	stream          *mainTestStream
	cancelRun       context.CancelFunc
	closeRelease    func()
	runDone         chan error
}

func newSlice2BDaemonHarness(t *testing.T, initialDiag provider.RuntimeDiagnostic, initialPlugins *wire.PluginInventory) *slice2BDaemonHarness {
	t.Helper()
	root := t.TempDir()
	agyBin := filepath.Join(root, "agy")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\necho agy-v1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	agyCanonical, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}
	if initialDiag.ExecutablePath == "" {
		initialDiag.ExecutablePath = agyCanonical
	}
	if initialDiag.EntryPath == "" {
		initialDiag.EntryPath = agyBin
	}
	if initialDiag.CheckedAt.IsZero() {
		initialDiag.CheckedAt = time.Now().UTC()
	}

	env := map[string]string{"HOME": filepath.Join(root, "home"), "PATH": "/usr/bin"}
	initial := provider.DiscoveryResult{
		Diagnostics:     []provider.RuntimeDiagnostic{initialDiag},
		Installations:   provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{initialDiag}),
		PluginInventory: initialPlugins,
	}
	initialProviders, initialRuntimes := providerInstallations(initial, env, "")
	providerCatalog := lingercontext.NewProviderCatalog(initialProviders)
	computer := computerconfig.Config{
		ComputerID: "comp-slice2b",
		Owners:     []computerconfig.Owner{{TenantID: "tenant-2b", OwnerActorID: "owner-2b"}},
	}
	initialDiagJSON, err := provider.DiagnosticsJSON(provider.GatewayDiagnostics(initial.Diagnostics))
	if err != nil {
		t.Fatal(err)
	}

	identity, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	var closeOnce sync.Once
	closeRelease := func() { closeOnce.Do(func() { close(release) }) }
	stream := &mainTestStream{
		commands: []protocol.Command{
			{
				Type:            protocol.CommandRunnerWelcome,
				ConnectionEpoch: 1,
				ServiceFeatures: []string{"runtime_identity_diagnostics"},
			},
			{
				Type:            protocol.CommandRunnerReconciled,
				RunnerID:        computer.ComputerID,
				ConnectionEpoch: 1,
			},
		},
		wait: release,
	}

	localDaemon, err := daemon.New(daemon.Options{
		ComputerID:                computer.ComputerID,
		ControlPlane:              mainTestControlPlane{stream: stream},
		IdentityStore:             mainTestIdentityStore{value: identity},
		OperationResolver:         mainTestResolver{},
		Ledger:                    daemon.NewMemoryLedger(),
		Registrations:             registration.NewMemoryStore(),
		Assignments:               assignment.NewMemoryStore(),
		Runtimes:                  initialRuntimes,
		RuntimeDiagnostics:        initialDiagJSON,
		PluginInventory:           initialPlugins,
		AntigravityAccountKeyHash: antigravityAccountKeyHashFromDiagnostics(initial.Diagnostics),
		RuntimeObservations:       runtimeObservations(computer, provider.GatewayDiagnostics(initial.Diagnostics), 1),
	})
	if err != nil {
		t.Fatal(err)
	}

	runCtx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan error, 1)
	go func() { runDone <- localDaemon.Run(runCtx) }()
	if !waitForSlice2BCondition(5*time.Second, 10*time.Millisecond, func() bool {
		return localDaemon.GatewayState() == "connected"
	}) {
		cancelRun()
		closeRelease()
		t.Fatal("daemon did not reach connected state")
	}

	rejected := provider.NewRejectedModels(nil)
	lkgCache := provider.NewAntigravityLKGCache(filepath.Join(root, "runtime-catalog-lkg.json"))
	if initialDiag.Status == "ready" && initialDiag.AccountKeyHash != "" && len(initialDiag.Models) > 0 {
		lkgCache.SaveFromDiagnostic(initialDiag)
	}
	controller := &controlController{daemon: localDaemon, diagnostics: initial.Diagnostics}
	inventory, err := newRuntimeInventory(computer, rejected, initialRuntimes, initial, 1)
	if err != nil {
		cancelRun()
		closeRelease()
		t.Fatal(err)
	}
	inventory.attachLocalTargets(lkgCache, providerCatalog, controller, initialProviders)
	inventory.start(runCtx, localDaemon)

	h := &slice2BDaemonHarness{
		root:            root,
		env:             env,
		agyBin:          agyBin,
		agyCanonical:    agyCanonical,
		computer:        computer,
		rejected:        rejected,
		lkgCache:        lkgCache,
		providerCatalog: providerCatalog,
		controller:      controller,
		inventory:       inventory,
		localDaemon:     localDaemon,
		stream:          stream,
		cancelRun:       cancelRun,
		closeRelease:    closeRelease,
		runDone:         runDone,
	}
	t.Cleanup(func() {
		h.cancelRun()
		h.closeRelease()
		<-h.runDone
	})
	return h
}

func waitForSlice2BCondition(timeout, interval time.Duration, cond func() bool) bool {
	if cond() {
		return true
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-timer.C:
			return cond()
		case <-ticker.C:
			if cond() {
				return true
			}
		}
	}
}

func makeSlice2BReadyDiag(canonicalBin, entryBin, email, keyHash, modelID string) provider.RuntimeDiagnostic {
	return provider.RuntimeDiagnostic{
		Type:                   "antigravity",
		Status:                 "ready",
		Protocol:               "acp",
		Version:                "1.6.4",
		CheckedAt:              time.Now().UTC(),
		ExecutablePath:         canonicalBin,
		EntryPath:              entryBin,
		AccountEmail:           email,
		AccountKeyHash:         keyHash,
		AccountIdentityKnown:   true,
		AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
		Models:                 []provider.RuntimeModel{{ID: modelID, Label: modelID}},
	}
}

// TestSlice2BOwnerGenCASFencingAndDelayedWithdrawalNeverClobbersVerifiedB proves
// R14 F1-F3, F6, and F7: single publishMu -> inventory.mu -> lkgCache.mu lock
// order, monotonic ownerGen CAS fencing, delayed withdrawal paused mid-publish
// never clobbering verified successor B, stale A refresh rejection, concurrent
// -race stress, and refusal revision cutoff preserving B's newer refusal.
func TestSlice2BOwnerGenCASFencingAndDelayedWithdrawalNeverClobbersVerifiedB(t *testing.T) {
	hashA := "1111111111111111111111111111111111111111111111111111111111111111"
	hashB := "2222222222222222222222222222222222222222222222222222222222222222"

	t.Run("delayed_withdrawal_paused_before_publish_cannot_clobber_verified_B", func(t *testing.T) {
		h := newSlice2BDaemonHarness(t, makeSlice2BReadyDiag("", "", "a@example.com", hashA, "model-a"), nil)
		genA := h.inventory.CurrentAntigravityOwnerGen()

		withdrawEnteredHook := make(chan uint64, 1)
		releaseWithdraw := make(chan struct{})
		var pausedOnce atomic.Bool
		h.inventory.mu.Lock()
		h.inventory.testBeforePublishSend = func(ownerGen, _ uint64) {
			if pausedOnce.CompareAndSwap(false, true) {
				withdrawEnteredHook <- ownerGen
				<-releaseWithdraw
			}
		}
		h.inventory.mu.Unlock()

		// Goroutine 1: withdraw Account A from genA. It commits local withdrawal
		// under inventory.mu (advancing ownerGen to genWithdraw), releases
		// inventory.mu, acquires publishMu, and pauses inside testBeforePublishSend.
		withdrawDone := make(chan uint64, 1)
		go func() {
			withdrawDone <- h.inventory.WithdrawAntigravityForCredentialChange(genA, "fp-a", "fp-b", true)
		}()

		var withdrawnOwnerGen uint64
		select {
		case withdrawnOwnerGen = <-withdrawEnteredHook:
		case <-time.After(5 * time.Second):
			t.Fatal("delayed withdrawal did not reach testBeforePublishSend")
		}

		// Goroutine 2: while Goroutine 1 is paused before publishing withdrawal,
		// verified Account B commits under inventory.mu (which is NOT held across
		// testBeforePublishSend), advancing ownerGen and publishGen, then waits on publishMu.
		diagB := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "b@example.com", hashB, "model-b")
		resultB := provider.DiscoveryResult{
			Diagnostics:                  []provider.RuntimeDiagnostic{diagB},
			Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagB}),
			AntigravitySourceOwnerGen:    withdrawnOwnerGen,
			HasAntigravitySourceOwnerGen: true,
		}
		providersB, runtimesB := providerInstallations(resultB, h.env, "")
		commitBDone := make(chan error, 1)
		go func() {
			_, _, err := h.inventory.commitAndPublish(context.Background(), providersB, runtimesB, resultB, h.providerCatalog, h.controller, true)
			commitBDone <- err
		}()

		// Wait until Account B has committed under inventory.mu (ownerGen > withdrawnOwnerGen).
		if !waitForSlice2BCondition(5*time.Second, 5*time.Millisecond, func() bool {
			return h.inventory.CurrentAntigravityOwnerGen() > withdrawnOwnerGen
		}) {
			close(releaseWithdraw)
			t.Fatal("verified Account B did not commit under inventory.mu while withdrawal was paused")
		}

		// Unblock delayed withdrawal: its CAS check under inventory.mu sees stale
		// (ownerGen, publishGen) and must drop without clobbering verified Account B.
		close(releaseWithdraw)
		<-withdrawDone
		if err := <-commitBDone; err != nil {
			t.Fatalf("commitAndPublish(Account B) err = %v", err)
		}

		// Verify Account B survived intact across inventory, ProviderCatalog,
		// controller, LKG cache (memory + disk), and localDaemon.
		diags := h.inventory.diagnosticsSnapshot()
		if len(diags) != 1 || diags[0].Status != "ready" || diags[0].AccountKeyHash != hashB {
			t.Fatalf("inventory diagnostics = %+v, want verified Account B", diags)
		}
		inst, ok, err := h.providerCatalog.Lookup(context.Background(), "antigravity")
		if err != nil || !ok || inst.AccountKeyHash != hashB {
			t.Fatalf("ProviderCatalog antigravity = (%+v, ok=%v, err=%v), want hashB", inst, ok, err)
		}
		snap, ok := h.lkgCache.Snapshot("antigravity")
		if !ok || snap.Key.AccountKeyHash != hashB {
			t.Fatalf("LKG cache = (%+v, ok=%v), want hashB", snap, ok)
		}
		h.inventory.mu.Lock()
		publishedHash := h.inventory.publishedAntigravityKeyHash
		publishedDiags := h.inventory.publishedDiagnostics
		h.inventory.mu.Unlock()
		if publishedHash != hashB || len(publishedDiags) != 1 || publishedDiags[0].AccountKeyHash != hashB {
			t.Fatalf("published Antigravity state = (hash=%q, diags=%+v), want verified hashB", publishedHash, publishedDiags)
		}
		if h.localDaemon.HasPendingAntigravityCredentialNotification() {
			t.Fatal("delayed stale withdrawal unexpectedly notified localDaemon after verified Account B committed")
		}
	})

	t.Run("in_flight_stale_A_refresh_cannot_clobber_verified_B", func(t *testing.T) {
		h := newSlice2BDaemonHarness(t, makeSlice2BReadyDiag("", "", "a@example.com", hashA, "model-a"), nil)
		staleGenA := h.inventory.CurrentAntigravityOwnerGen()

		diagB := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "b@example.com", hashB, "model-b")
		resultB := provider.DiscoveryResult{
			Diagnostics:                  []provider.RuntimeDiagnostic{diagB},
			Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagB}),
			AntigravitySourceOwnerGen:    staleGenA,
			HasAntigravitySourceOwnerGen: true,
		}
		providersB, runtimesB := providerInstallations(resultB, h.env, "")
		if _, _, err := h.inventory.commitAndPublish(context.Background(), providersB, runtimesB, resultB, h.providerCatalog, h.controller, true); err != nil {
			t.Fatalf("commit Account B failed: %v", err)
		}

		// Late completion from Account A carrying staleGenA must preserve live B.
		diagA := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "a@example.com", hashA, "model-a")
		staleA := provider.DiscoveryResult{
			Diagnostics:                  []provider.RuntimeDiagnostic{diagA},
			Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagA}),
			AntigravitySourceOwnerGen:    staleGenA,
			HasAntigravitySourceOwnerGen: true,
		}
		providersA, runtimesA := providerInstallations(staleA, h.env, "")
		if _, _, err := h.inventory.commitAndPublish(context.Background(), providersA, runtimesA, staleA, h.providerCatalog, h.controller, true); err != nil {
			t.Fatalf("commit stale A failed: %v", err)
		}

		diags := h.inventory.diagnosticsSnapshot()
		if len(diags) != 1 || diags[0].AccountKeyHash != hashB || diags[0].Models[0].ID != "model-b" {
			t.Fatalf("stale A clobbered live B in inventory: %+v", diags)
		}
		inst, ok, err := h.providerCatalog.Lookup(context.Background(), "antigravity")
		if err != nil || !ok || inst.AccountKeyHash != hashB {
			t.Fatalf("stale A clobbered live B in ProviderCatalog: %+v (ok=%v, err=%v)", inst, ok, err)
		}
		snap, ok := h.lkgCache.Snapshot("antigravity")
		if !ok || snap.Key.AccountKeyHash != hashB {
			t.Fatalf("stale A clobbered live B in LKG: %+v (ok=%v)", snap, ok)
		}
	})

	t.Run("refusal_revision_cutoff_preserves_newer_B_refusal", func(t *testing.T) {
		rejected := provider.NewRejectedModels(nil)
		var fp atomic.Value
		fp.Store("fp-a")
		rejected.SetCheckedFingerprint("antigravity", func() (string, bool) {
			v, _ := fp.Load().(string)
			return v, false
		})
		rejected.Reject("antigravity", "model-a-refused")
		genBefore, revBefore := rejected.RevisionState("antigravity")

		// Successor Account B records a newer refusal at revBefore+1.
		fp.Store("fp-b")
		rejected.Reject("antigravity", "model-b-refused")

		// Stale A cleanup at (genBefore, revBefore) must remove only A's refusal
		// and preserve B's newer refusal.
		if !rejected.InvalidateRuntimeIfGenAndRev("antigravity", genBefore, revBefore) {
			t.Fatal("expected A's refusal at revBefore to be invalidated")
		}
		filtered := rejected.Filter([]provider.RuntimeDiagnostic{{
			Type:   "antigravity",
			Status: "ready",
			Models: []provider.RuntimeModel{{ID: "model-a-refused"}, {ID: "model-b-refused"}, {ID: "model-ok"}},
		}})
		gotIDs := make([]string, 0, len(filtered[0].Models))
		for _, m := range filtered[0].Models {
			gotIDs = append(gotIDs, m.ID)
		}
		if !reflect.DeepEqual(gotIDs, []string{"model-a-refused", "model-ok"}) {
			t.Fatalf("models after cutoff invalidation = %v, want [model-a-refused model-ok] (model-b-refused preserved)", gotIDs)
		}
	})

	t.Run("concurrent_owner_transitions_race_free", func(t *testing.T) {
		h := newSlice2BDaemonHarness(t, makeSlice2BReadyDiag("", "", "a@example.com", hashA, "model-a"), nil)
		diagA := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "a@example.com", hashA, "model-a")
		diagB := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "b@example.com", hashB, "model-b")

		var wg sync.WaitGroup
		for idx := range 6 {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				for step := range 5 {
					gen := h.inventory.CurrentAntigravityOwnerGen()
					switch (id + step) % 4 {
					case 0:
						d := diagB
						if step%2 == 0 {
							d = diagA
						}
						res := provider.DiscoveryResult{
							Diagnostics:                  []provider.RuntimeDiagnostic{d},
							Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{d}),
							AntigravitySourceOwnerGen:    gen,
							HasAntigravitySourceOwnerGen: true,
						}
						provs, rts := providerInstallations(res, h.env, "")
						_, _, _ = h.inventory.commitAndPublish(context.Background(), provs, rts, res, h.providerCatalog, h.controller, true)
					case 1:
						h.inventory.ReconcileAntigravityLKG(gen, diagA, true, diagB, h.env, false)
					case 2:
						h.inventory.ObserveAntigravityIdentityTransition(gen, diagB, true)
					case 3:
						h.inventory.WithdrawAntigravityForCredentialChange(gen, "fp-a", "fp-b", true)
					}
				}
			}(idx)
		}
		wg.Wait()
	})
}

// TestSlice2BSingleSnapshotFilteringMidPublishExecSwapAndPluginInventory proves
// R14 F4 and F5: single-snapshot fingerprint observation (zero triple-read race),
// mid-publish executable replacement quarantine + LKG purge + recheck trigger,
// PluginInventory preservation across all daemon paths, and identical-Gateway-JSON
// account switches keeping publishedDiagnostics synchronized.
func TestSlice2BSingleSnapshotFilteringMidPublishExecSwapAndPluginInventory(t *testing.T) {
	hashA := "3333333333333333333333333333333333333333333333333333333333333333"
	hashB := "4444444444444444444444444444444444444444444444444444444444444444"
	samplePlugins := &wire.PluginInventory{
		AllowUnverified: true,
		Plugins:         []wire.PluginDiagnostic{{ID: "dsh", SignIn: "signed_in"}},
	}

	t.Run("single_snapshot_reads_fingerprint_once_per_commit", func(t *testing.T) {
		h := newSlice2BDaemonHarness(t, makeSlice2BReadyDiag("", "", "a@example.com", hashA, "model-a"), samplePlugins)
		var reads atomic.Int32
		h.rejected.SetCheckedFingerprint("antigravity", func() (string, bool) {
			reads.Add(1)
			return "fp-single", false
		})
		h.rejected.Reject("antigravity", "model-refused")
		reads.Store(0)

		diag := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "a@example.com", hashA, "model-a")
		diag.Models = []provider.RuntimeModel{{ID: "model-a"}, {ID: "model-refused"}}
		diag.AntigravityObservedFingerprint = "fp-single"
		res := provider.DiscoveryResult{
			Diagnostics:                  []provider.RuntimeDiagnostic{diag},
			Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diag}),
			PluginInventory:              samplePlugins,
			AntigravitySourceOwnerGen:    h.inventory.CurrentAntigravityOwnerGen(),
			HasAntigravitySourceOwnerGen: true,
		}
		provs, rts := providerInstallations(res, h.env, "")
		if _, _, err := h.inventory.commitAndPublish(context.Background(), provs, rts, res, h.providerCatalog, h.controller, true); err != nil {
			t.Fatalf("commitAndPublish err = %v", err)
		}
		if got := reads.Load(); got != 1 {
			t.Fatalf("fingerprint reader called %d times during single commitAndPublish, want 1", got)
		}
	})

	t.Run("mid_publish_executable_replacement_quarantines_and_triggers_recheck", func(t *testing.T) {
		h := newSlice2BDaemonHarness(t, makeSlice2BReadyDiag("", "", "a@example.com", hashA, "model-a"), samplePlugins)
		recheckCh := make(chan string, 4)
		h.inventory.onRejected = func(rt string) {
			recheckCh <- rt
		}

		// Replace the Antigravity binary on disk mid-publish right before Gateway send.
		var swappedOnce atomic.Bool
		h.inventory.mu.Lock()
		h.inventory.testBeforePublishSend = func(_, _ uint64) {
			if swappedOnce.CompareAndSwap(false, true) {
				_ = os.WriteFile(h.agyBin, []byte("#!/bin/sh\necho replaced-binary-with-different-size-and-digest\n"), 0o700)
			}
		}
		h.inventory.mu.Unlock()

		diagB := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "b@example.com", hashB, "model-b")
		resB := provider.DiscoveryResult{
			Diagnostics:                  []provider.RuntimeDiagnostic{diagB},
			Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagB}),
			PluginInventory:              samplePlugins,
			AntigravitySourceOwnerGen:    h.inventory.CurrentAntigravityOwnerGen(),
			HasAntigravitySourceOwnerGen: true,
		}
		provsB, rtsB := providerInstallations(resB, h.env, "")
		if _, _, err := h.inventory.commitAndPublish(context.Background(), provsB, rtsB, resB, h.providerCatalog, h.controller, true); err != nil {
			t.Fatalf("commitAndPublish err = %v", err)
		}

		diags := h.inventory.diagnosticsSnapshot()
		if len(diags) != 1 || diags[0].Status != "error" || !diags[0].AntigravityExecutableWithdrawn || len(diags[0].Models) != 0 {
			t.Fatalf("mid-publish replaced executable was not quarantined: %+v", diags)
		}
		if _, ok := h.lkgCache.Snapshot("antigravity"); ok {
			t.Fatal("expected LKG cache to be purged on mid-publish executable replacement")
		}
		if _, ok, _ := h.providerCatalog.Lookup(context.Background(), "antigravity"); ok {
			t.Fatal("expected antigravity to be removed from ProviderCatalog on mid-publish executable replacement")
		}
		select {
		case rt := <-recheckCh:
			if rt != "antigravity" {
				t.Fatalf("recheck runtime = %q, want antigravity", rt)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("mid-publish executable replacement did not trigger urgent antigravity recheck")
		}
	})

	t.Run("plugin_inventory_preserved_across_all_daemon_paths", func(t *testing.T) {
		h := newSlice2BDaemonHarness(t, makeSlice2BReadyDiag("", "", "a@example.com", hashA, "model-a"), samplePlugins)
		diagA := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "a@example.com", hashA, "model-a")
		raw := provider.DiscoveryResult{
			Diagnostics:                  []provider.RuntimeDiagnostic{diagA},
			Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagA}),
			PluginInventory:              samplePlugins,
			AntigravitySourceOwnerGen:    4,
			HasAntigravitySourceOwnerGen: true,
		}
		shaped := shapeDiscoveredResultWithEnv(raw, "", h.env, h.env, nil, nil)
		if !reflect.DeepEqual(shaped.PluginInventory, samplePlugins) || shaped.AntigravitySourceOwnerGen != 4 {
			t.Fatalf("shapeDiscoveredResultWithEnv dropped PluginInventory/ownerGen: %+v", shaped)
		}
		withPlg := withPluginInventory(raw, plugins.Snapshot{PluginInventory: samplePlugins}, false)
		if !reflect.DeepEqual(withPlg.PluginInventory, samplePlugins) || withPlg.AntigravitySourceOwnerGen != 4 {
			t.Fatalf("withPluginInventory dropped metadata: %+v", withPlg)
		}
		preserved := h.inventory.preserveInconclusiveIdentities(raw)
		if !reflect.DeepEqual(preserved.PluginInventory, samplePlugins) || preserved.AntigravitySourceOwnerGen != 4 {
			t.Fatalf("preserveInconclusiveIdentities dropped metadata: %+v", preserved)
		}

		// Publish health update and confirm plugins stay attached.
		diagWithHealth := diagA
		diagWithHealth.Health = &provider.RuntimeHealth{Overall: "ready", Trigger: provider.HealthTriggerStartup}
		if _, published, err := h.inventory.publishHealth(context.Background(), []provider.RuntimeDiagnostic{diagWithHealth}); err != nil || !published {
			t.Fatalf("publishHealth = (published=%v, err=%v), want true/nil", published, err)
		}
		h.inventory.mu.Lock()
		gotPlugins := h.inventory.publishedPlugins
		h.inventory.mu.Unlock()
		if !reflect.DeepEqual(gotPlugins, samplePlugins) {
			t.Fatalf("publishHealth dropped PluginInventory: %+v", gotPlugins)
		}
	})

	t.Run("identical_gateway_payload_account_switch_updates_published_diagnostics", func(t *testing.T) {
		// Both A and B have no public email and identical models -> identical Gateway JSON.
		diagA := makeSlice2BReadyDiag("", "", "", hashA, "shared-model")
		h := newSlice2BDaemonHarness(t, diagA, samplePlugins)
		genA := h.inventory.CurrentAntigravityOwnerGen()

		diagB := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "", hashB, "shared-model")
		resB := provider.DiscoveryResult{
			Diagnostics:                  []provider.RuntimeDiagnostic{diagB},
			Installations:                provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagB}),
			PluginInventory:              samplePlugins,
			AntigravitySourceOwnerGen:    genA,
			HasAntigravitySourceOwnerGen: true,
		}
		provsB, rtsB := providerInstallations(resB, h.env, "")
		if _, _, err := h.inventory.commitAndPublish(context.Background(), provsB, rtsB, resB, h.providerCatalog, h.controller, true); err != nil {
			t.Fatalf("commitAndPublish(B identical gateway) err = %v", err)
		}
		h.inventory.mu.Lock()
		gotHash := h.inventory.publishedAntigravityKeyHash
		gotPubDiags := h.inventory.publishedDiagnostics
		h.inventory.mu.Unlock()
		if gotHash != hashB || len(gotPubDiags) != 1 || gotPubDiags[0].AccountKeyHash != hashB {
			t.Fatalf("identical-payload switch did not update published Antigravity state: hash=%q diags=%+v", gotHash, gotPubDiags)
		}
		// Subsequent ObserveAntigravityIdentityTransition for B must see B as already
		// current in both i.diagnostics and i.publishedDiagnostics (no spurious withdrawal).
		genB := h.inventory.CurrentAntigravityOwnerGen()
		outcome := h.inventory.ObserveAntigravityIdentityTransition(genB, diagB, true)
		if outcome.Stale || outcome.NextOwnerGen != genB {
			t.Fatalf("ObserveAntigravityIdentityTransition(B after identical-payload switch) = %+v, want unchanged gen %d", outcome, genB)
		}
	})
}

// TestSlice2BStartupFinalizedSnapshotAndColdAPIKeyEmptyCatalog proves R14 F8 and
// cold-startup R2 P1 #2: finalizeStartupDiscovery produces one coherent finalized
// post-enrichment snapshot, quarantines startup executable withdrawal or host shift
// coherently while requesting recheck, and fails closed on cold-startup API-key
// empty catalog while purging persisted A.
func TestSlice2BStartupFinalizedSnapshotAndColdAPIKeyEmptyCatalog(t *testing.T) {
	hashA := "5555555555555555555555555555555555555555555555555555555555555555"
	samplePlugins := &wire.PluginInventory{
		Plugins: []wire.PluginDiagnostic{{ID: "notes", SignIn: "signed_in"}},
	}
	shapePassthrough := func(res provider.DiscoveryResult, snap plugins.Snapshot) provider.DiscoveryResult {
		res.PluginInventory = snap.PluginInventory
		return res
	}

	t.Run("startup_executable_withdrawal_quarantines_and_requests_recheck", func(t *testing.T) {
		root := t.TempDir()
		agyBin := filepath.Join(root, "agy")
		if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		canonicalBin, err := filepath.EvalSymlinks(agyBin)
		if err != nil {
			t.Fatal(err)
		}
		cache := provider.NewAntigravityLKGCache(filepath.Join(root, "lkg.json"))
		diagA := makeSlice2BReadyDiag(canonicalBin, agyBin, "a@example.com", hashA, "model-a")
		if !cache.SaveFromDiagnostic(diagA) {
			t.Fatal("SaveFromDiagnostic(A) failed")
		}
		// Delete executable before finalizeStartupDiscovery runs.
		if err := os.Remove(agyBin); err != nil {
			t.Fatal(err)
		}

		raw := provider.DiscoveryResult{
			Diagnostics:   []provider.RuntimeDiagnostic{diagA},
			Installations: provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagA}),
		}
		snap, err := finalizeStartupDiscovery(
			context.Background(),
			raw,
			shapePassthrough,
			plugins.Snapshot{PluginInventory: samplePlugins},
			map[string]string{"HOME": root},
			"",
			nil,
			cache,
			false,
			func(map[string]string) (string, bool) { return "fp-a", false },
		)
		if err != nil {
			t.Fatal(err)
		}
		if !snap.needsAntigravityRecheck || !snap.antigravityWithdrawn {
			t.Fatalf("expected needsAntigravityRecheck=true and antigravityWithdrawn=true, got %+v", snap)
		}
		if snap.discovered.Diagnostics[0].Status != "error" || !snap.discovered.Diagnostics[0].AntigravityExecutableWithdrawn {
			t.Fatalf("discovered not quarantined: %+v", snap.discovered.Diagnostics)
		}
		if snap.rawDiscovered.Diagnostics[0].Status != "error" || !snap.rawDiscovered.Diagnostics[0].AntigravityExecutableWithdrawn {
			t.Fatalf("rawDiscovered not coherently quarantined: %+v", snap.rawDiscovered.Diagnostics)
		}
		if !reflect.DeepEqual(snap.discovered.PluginInventory, samplePlugins) {
			t.Fatalf("startup quarantine dropped PluginInventory: %+v", snap.discovered.PluginInventory)
		}
		if _, ok := snap.providers["antigravity"]; ok {
			t.Fatal("expected quarantined antigravity omitted from startup providers")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("expected startup executable withdrawal to purge LKG cache")
		}
	})

	t.Run("startup_host_identity_shift_quarantines_and_requests_recheck", func(t *testing.T) {
		root := t.TempDir()
		agyBin := filepath.Join(root, "agy")
		if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		canonicalBin, err := filepath.EvalSymlinks(agyBin)
		if err != nil {
			t.Fatal(err)
		}
		cache := provider.NewAntigravityLKGCache(filepath.Join(root, "lkg.json"))
		diagA := makeSlice2BReadyDiag(canonicalBin, agyBin, "a@example.com", hashA, "model-a")
		diagA.AntigravityObservedFingerprint = "fp-before"
		if !cache.SaveFromDiagnostic(diagA) {
			t.Fatal("SaveFromDiagnostic(A) failed")
		}

		raw := provider.DiscoveryResult{
			Diagnostics:   []provider.RuntimeDiagnostic{diagA},
			Installations: provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diagA}),
		}
		snap, err := finalizeStartupDiscovery(
			context.Background(),
			raw,
			shapePassthrough,
			plugins.Snapshot{PluginInventory: samplePlugins},
			map[string]string{"HOME": root},
			"",
			nil,
			cache,
			false,
			func(map[string]string) (string, bool) { return "fp-after", false },
		)
		if err != nil {
			t.Fatal(err)
		}
		if !snap.needsAntigravityRecheck || !snap.antigravityWithdrawn {
			t.Fatalf("host shift did not quarantine startup snapshot: %+v", snap)
		}
		if snap.discovered.Diagnostics[0].Status != "error" || snap.rawDiscovered.Diagnostics[0].Status != "error" {
			t.Fatalf("host shift left ready antigravity: disc=%+v raw=%+v", snap.discovered.Diagnostics, snap.rawDiscovered.Diagnostics)
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("host shift during startup did not purge LKG cache")
		}
	})

	t.Run("cold_startup_rejected_oauth_to_apikey_empty_catalog_fails_closed", func(t *testing.T) {
		root := t.TempDir()
		agyBin := filepath.Join(root, "agy")
		if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		canonicalBin, err := filepath.EvalSymlinks(agyBin)
		if err != nil {
			t.Fatal(err)
		}
		cachePath := filepath.Join(root, "lkg.json")
		seedCache := provider.NewAntigravityLKGCache(cachePath)
		if !seedCache.SaveFromDiagnostic(makeSlice2BReadyDiag(canonicalBin, agyBin, "a@example.com", hashA, "persisted-a")) {
			t.Fatal("seed SaveFromDiagnostic failed")
		}

		coldCache := provider.NewAntigravityLKGCache(cachePath)
		apiKeyEmpty := provider.RuntimeDiagnostic{
			Type:                   "antigravity",
			Status:                 "error",
			Protocol:               "acp",
			Version:                "1.6.4",
			ExecutablePath:         canonicalBin,
			EntryPath:              agyBin,
			AccountIdentityKnown:   true,
			AntigravityLoginSource: localworkspace.AntigravityStorageAPIKey,
			Error:                  &provider.DiagnosticError{Code: provider.RuntimeErrorCodeCatalogEmpty, Message: "empty catalog"},
		}
		raw := provider.DiscoveryResult{
			Diagnostics:   []provider.RuntimeDiagnostic{apiKeyEmpty},
			Installations: map[string]provider.RuntimeDiagnostic{},
		}
		snap, err := finalizeStartupDiscovery(
			context.Background(),
			raw,
			shapePassthrough,
			plugins.Snapshot{PluginInventory: samplePlugins},
			map[string]string{"HOME": root},
			"",
			nil,
			coldCache,
			false,
			func(map[string]string) (string, bool) { return "fp-a", false },
		)
		if err != nil {
			t.Fatal(err)
		}
		if len(snap.discovered.Diagnostics) != 1 || snap.discovered.Diagnostics[0].Status != "error" || len(snap.discovered.Diagnostics[0].Models) != 0 {
			t.Fatalf("cold startup API-key empty catalog leaked A models: %+v", snap.discovered.Diagnostics)
		}
		if _, ok := coldCache.Snapshot("antigravity"); ok {
			t.Fatal("expected cold startup API-key empty catalog to purge persisted Account A in memory")
		}
		reloaded := provider.NewAntigravityLKGCache(cachePath)
		if _, ok := reloaded.Snapshot("antigravity"); ok {
			t.Fatal("expected cold startup API-key empty catalog to purge persisted Account A on disk")
		}
		if strings.Contains(string(snap.diagnosticsJSON), "persisted-a") {
			t.Fatalf("startup diagnosticsJSON leaked persisted Account A model: %s", string(snap.diagnosticsJSON))
		}
	})
}

// TestSlice2BMultiTickDaemonWrapperAndAPIKeyEmptyCatalogEvictsResidentsAndModels
// verifies end-to-end across MonitorRuntimeDiagnostics + runtimeInventory +
// ProviderCatalog + AntigravityLKGCache + live Daemon that multi-tick switches
// from Account A ready to conflicting wrapper B or API-key B empty-catalog
// errors never carry or advertise Account A models, purge Account A LKG, remove
// Antigravity from ProviderCatalog, and notify localDaemon to evict Account A
// residents.
func TestSlice2BMultiTickDaemonWrapperAndAPIKeyEmptyCatalogEvictsResidentsAndModels(t *testing.T) {
	hashA := "6666666666666666666666666666666666666666666666666666666666666666"
	hashB := "7777777777777777777777777777777777777777777777777777777777777777"

	lastPublishedDiagJSON := func(stream *mainTestStream) string {
		stream.mu.Lock()
		defer stream.mu.Unlock()
		for i := len(stream.events) - 1; i >= 0; i-- {
			if stream.events[i].Type == protocol.EventRuntimeDiagnostics {
				return string(stream.events[i].Payload)
			}
		}
		return ""
	}

	cases := []struct {
		name      string
		makeNextB func(canonicalBin, entryBin string) provider.RuntimeDiagnostic
	}{
		{
			name: "multi_tick_wrapper_A_to_conflicting_wrapper_B_empty_catalog",
			makeNextB: func(canonicalBin, entryBin string) provider.RuntimeDiagnostic {
				return provider.RuntimeDiagnostic{
					Type:                   "antigravity",
					Status:                 "error",
					Protocol:               "acp",
					Version:                "1.6.4",
					CheckedAt:              time.Now().UTC(),
					ExecutablePath:         canonicalBin,
					EntryPath:              entryBin,
					ExecutableOverride:     entryBin,
					AccountKeyHash:         hashB,
					AccountIdentityKnown:   true,
					AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
					Error:                  &provider.DiagnosticError{Code: provider.RuntimeErrorCodeCatalogEmpty, Message: "empty catalog"},
				}
			},
		},
		{
			name: "multi_tick_oauth_A_to_apikey_B_empty_catalog",
			makeNextB: func(canonicalBin, entryBin string) provider.RuntimeDiagnostic {
				return provider.RuntimeDiagnostic{
					Type:                   "antigravity",
					Status:                 "error",
					Protocol:               "acp",
					Version:                "1.6.4",
					CheckedAt:              time.Now().UTC(),
					ExecutablePath:         canonicalBin,
					EntryPath:              entryBin,
					AccountIdentityKnown:   true,
					AntigravityLoginSource: localworkspace.AntigravityStorageAPIKey,
					Error:                  &provider.DiagnosticError{Code: provider.RuntimeErrorCodeCatalogEmpty, Message: "empty catalog"},
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			initDiag := makeSlice2BReadyDiag("", "", "a@example.com", hashA, "account-a-secret-model")
			initDiag.AvailableCommands = []provider.RuntimeCommand{{Name: "acct-a-only"}}
			h := newSlice2BDaemonHarness(t, initDiag, nil)

			readyA := makeSlice2BReadyDiag(h.agyCanonical, h.agyBin, "a@example.com", hashA, "account-a-secret-model")
			readyA.AvailableCommands = []provider.RuntimeCommand{{Name: "acct-a-only"}}
			initial := provider.DiscoveryResult{
				Diagnostics:   []provider.RuntimeDiagnostic{readyA},
				Installations: provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{readyA}),
			}
			nextB := tc.makeNextB(h.agyCanonical, h.agyBin)

			var tickNum atomic.Int32
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			monErr := provider.MonitorRuntimeDiagnostics(ctx, provider.RuntimeMonitorOptions{
				Initial:               initial,
				Discovery:             provider.DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: h.env},
				RefreshInterval:       10 * time.Millisecond,
				FullRefreshEveryTicks: 1,
				ReadyRefreshInterval:  0,
				CatalogLKGCache:       h.lkgCache,
				AntigravityOwner:      h.inventory,
				Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
					switch tickNum.Add(1) {
					case 1:
						return initial, nil
					default:
						return provider.DiscoveryResult{Diagnostics: []provider.RuntimeDiagnostic{nextB}}, nil
					}
				},
				OnChanged: func(next provider.DiscoveryResult) error {
					if err := applyRuntimeDiscovery(ctx, next, h.env, "", h.providerCatalog, h.controller, h.inventory); err != nil {
						return err
					}
					if tickNum.Load() >= 2 {
						cancel()
					}
					return nil
				},
			})
			if monErr != nil && !errors.Is(monErr, context.Canceled) {
				t.Fatalf("MonitorRuntimeDiagnostics err = %v", monErr)
			}

			diags := h.inventory.diagnosticsSnapshot()
			if len(diags) != 1 || diags[0].Status != "error" || len(diags[0].Models) != 0 || len(diags[0].AvailableCommands) != 0 {
				t.Fatalf("inventory retained Account A models/commands after %s: %+v", tc.name, diags)
			}
			if _, ok := h.lkgCache.Snapshot("antigravity"); ok {
				t.Fatalf("LKG cache not purged in memory after %s", tc.name)
			}
			if _, ok := provider.NewAntigravityLKGCache(h.lkgCache.Path()).Snapshot("antigravity"); ok {
				t.Fatalf("LKG cache not purged on disk after %s", tc.name)
			}
			if _, ok, _ := h.providerCatalog.Lookup(context.Background(), "antigravity"); ok {
				t.Fatalf("ProviderCatalog still exposes antigravity after %s", tc.name)
			}
			if payload := lastPublishedDiagJSON(h.stream); strings.Contains(payload, "account-a-secret-model") {
				t.Fatalf("Gateway diagnostics payload advertised Account A model after %s: %s", tc.name, payload)
			}
			if !h.localDaemon.HasPendingAntigravityCredentialNotification() {
				t.Fatalf("localDaemon was not notified to evict Account A residents after %s", tc.name)
			}
		})
	}
}
