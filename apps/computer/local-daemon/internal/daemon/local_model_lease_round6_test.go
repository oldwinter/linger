package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type round6TwoModelBackend struct {
	mu      sync.Mutex
	loadedA bool
	loadedB bool
	loads   []string
	unloads []string
}

const (
	round6ModelAID   = "qwen3-model-a"
	round6ModelBID   = "qwen3-model-b"
	round6ModelAPiID = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
	round6ModelBPiID = "localmodels-lib-qwen3-model-b/Qwen3-Model-B"
)

func (b *round6TwoModelBackend) Name() string { return localmodels.EngineOMLX }
func (b *round6TwoModelBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []localmodels.DirectPiModelSpec, error) {
	b.mu.Lock()
	stateA := "idle"
	if b.loadedA {
		stateA = "loaded"
	}
	stateB := "idle"
	if b.loadedB {
		stateB = "loaded"
	}
	b.mu.Unlock()
	return wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:          round6ModelAID,
				Name:        "Qwen3 Model A",
				Engine:      localmodels.EngineOMLX,
				State:       stateA,
				PiModel:     round6ModelAPiID,
				MemoryBytes: 2 << 30,
			},
			{
				ID:          round6ModelBID,
				Name:        "Qwen3 Model B",
				Engine:      localmodels.EngineOMLX,
				State:       stateB,
				PiModel:     round6ModelBPiID,
				MemoryBytes: 2 << 30,
			},
		},
	}, nil, nil
}
func (b *round6TwoModelBackend) Healthy(context.Context) bool                  { return true }
func (b *round6TwoModelBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return false }
func (b *round6TwoModelBackend) Close(context.Context) error                   { return nil }
func (b *round6TwoModelBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == localmodels.EngineOMLX
}
func (b *round6TwoModelBackend) IsModelPinned(string) bool { return false }
func (b *round6TwoModelBackend) UnloadModel(_ context.Context, modelID string) error {
	b.mu.Lock()
	switch modelID {
	case round6ModelAID:
		b.loadedA = false
	case round6ModelBID:
		b.loadedB = false
	}
	b.unloads = append(b.unloads, modelID)
	b.mu.Unlock()
	return nil
}

type round6LoadableTwoModelBackend struct {
	*round6TwoModelBackend
}

func (b *round6LoadableTwoModelBackend) LoadModel(_ context.Context, modelID string) error {
	b.mu.Lock()
	switch modelID {
	case round6ModelAID:
		b.loadedA = true
	case round6ModelBID:
		b.loadedB = true
	}
	b.loads = append(b.loads, modelID)
	b.mu.Unlock()
	return nil
}

func writeRound6LocalOverlay(t *testing.T, stateDir, runtimeModel string) {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"schema":        "localmodels.model-source/v1",
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": runtimeModel,
		"environment":   map[string]string{},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "model-source.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestDefaultSelectorLeasePinsConcreteModelAgainstConcurrentDefaultSwitch(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name     string
		selector string
		wake     bool
	}{
		{name: "empty_wake_true", selector: "", wake: true},
		{name: "pi_default_wake_true", selector: "pi-default", wake: true},
		{name: "empty_wake_false", selector: "", wake: false},
		{name: "pi_default_wake_false", selector: "pi-default", wake: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			writeRound6LocalOverlay(t, stateDir, round6ModelAPiID)

			backend := &round6TwoModelBackend{loadedA: true, loadedB: true}
			lib := localmodels.New(localmodels.Options{
				StateDirectory: stateDir,
				ActionTimeout:  2 * time.Second,
				Backends:       []localmodels.LocalModelBackend{backend},
			})
			defer lib.Close()
			_ = lib.Refresh(context.Background())

			// Switch the default overlay to Model B as soon as Invoke starts,
			// proving the lease already pinned Model A and passed --model <A>
			// downstream rather than forwarding "" or "pi-default".
			invoker := newFakeModelInvoker()
			d, stream := modelInvokeFixture(t, invoker)
			d.localModelsStateDir = stateDir
			d.localModels = lib

			// Also verify direct lease API returns pinned Model A even if default
			// switches immediately after lease acquisition before Pi spawns.
			var pinned string
			var rel func()
			if tc.wake {
				var err error
				pinned, rel, _, err = d.ensureAndAcquireLocalModelUse(context.Background(), "pi", tc.selector)
				if err != nil {
					t.Fatalf("ensureAndAcquireLocalModelUse(%q) err = %v", tc.selector, err)
				}
			} else {
				var ok bool
				pinned, rel, ok = d.acquireLocalModelUseForHealthyCheck(context.Background(), "pi", tc.selector)
				if !ok {
					t.Fatalf("acquireLocalModelUseForHealthyCheck(%q) ok = false", tc.selector)
				}
			}
			// Switch default from Model A to Model B before invocation runs!
			writeRound6LocalOverlay(t, stateDir, round6ModelBPiID)
			if pinned != round6ModelAPiID {
				rel()
				t.Fatalf("leased pinned model = %q, want %q (must never drift to %q or stay %q)", pinned, round6ModelAPiID, round6ModelBPiID, tc.selector)
			}
			rel()

			// Now verify full handleModelInvoke -> ModelInvoker.Invoke receives
			// the concrete pinned Model A ID (not "" or "pi-default").
			writeRound6LocalOverlay(t, stateDir, round6ModelAPiID)
			cmd := modelInvokeCommand("invoke-pin-"+tc.name, map[string]any{
				"model":            tc.selector,
				"wake_local_model": tc.wake,
			})
			cmd.RuntimeType = "pi"
			if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
				t.Fatal(err)
			}
			var gotReq provider.ModelInvokeRequest
			select {
			case gotReq = <-invoker.started:
			case <-time.After(2 * time.Second):
				t.Fatal("model_invoke did not reach invoker")
			}
			// Switch default to Model B while invoke is in flight.
			writeRound6LocalOverlay(t, stateDir, round6ModelBPiID)
			if gotReq.Model != round6ModelAPiID {
				t.Fatalf("downstream ModelInvokeRequest.Model = %q, want pinned %q", gotReq.Model, round6ModelAPiID)
			}
			if leases := lib.ActiveUseLeaseCount(); leases != 1 {
				t.Fatalf("ActiveUseLeaseCount during invoke = %d, want 1", leases)
			}

			close(invoker.release)
			payload := waitForModelInvoked(t, stream, "invoke-pin-"+tc.name)
			if payload["outcome"] != "completed" {
				t.Fatalf("payload = %v, want completed", payload)
			}
			d.WaitForOperations()
			if leases := lib.ActiveUseLeaseCount(); leases != 0 {
				t.Fatalf("ActiveUseLeaseCount after invoke = %d, want 0", leases)
			}
		})
	}
}

func TestUnrefreshedUnloadableBackendIdleModelFailsClosedWithoutLease(t *testing.T) {
	t.Parallel()
	// Exact Codex R6 P1-4 reproduction:
	// - unload-only backend (not LoadableBackend) with loaded=false (state="idle")
	// - local overlay points to that model
	// - NO prior lib.Refresh()
	// - invoke with model="pi-default", wake_local_model=true
	// Must fail closed with 0 invoker calls and ActiveUseLeaseCount == 0.
	stateDir := t.TempDir()
	const piModel = "localmodels-lib-qwen3-pi-default/Qwen3-Pi-Default"
	writeRound6LocalOverlay(t, stateDir, piModel)

	backend := &piDefaultStubBackend{loaded: false}
	lib := localmodels.New(localmodels.Options{
		StateDirectory: stateDir,
		ActionTimeout:  2 * time.Second,
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	// Deliberately DO NOT call lib.Refresh before handleModelInvoke.

	invoker := newFakeModelInvoker()
	close(invoker.release)
	d, stream := modelInvokeFixture(t, invoker)
	d.localModelsStateDir = stateDir
	d.localModels = lib

	cmd := modelInvokeCommand("invoke-unrefreshed-idle", map[string]any{
		"model":            "pi-default",
		"wake_local_model": true,
	})
	cmd.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	payload := waitForModelInvoked(t, stream, "invoke-unrefreshed-idle")
	if payload["outcome"] == "completed" {
		t.Fatalf("expected fail-closed failure when Ensure leaves model idle, got %v", payload)
	}
	if invoker.calls() != 0 {
		t.Fatalf("invoker calls = %d, want 0 (must never invoke unloaded idle model)", invoker.calls())
	}
	if leases := lib.ActiveUseLeaseCount(); leases != 0 {
		t.Fatalf("ActiveUseLeaseCount = %d, want 0 (idle row must never hold a lease)", leases)
	}
}

func TestNonForceActionUnloadRefusedWhilePiDefaultLeaseActive(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	writeRound6LocalOverlay(t, stateDir, round6ModelAPiID)

	backend := &round6TwoModelBackend{loadedA: true, loadedB: false}
	lib := localmodels.New(localmodels.Options{
		StateDirectory: stateDir,
		ActionTimeout:  2 * time.Second,
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	_ = lib.Refresh(context.Background())

	invoker := newFakeModelInvoker()
	d, stream := modelInvokeFixture(t, invoker)
	d.localModelsStateDir = stateDir
	d.localModels = lib
	d.localModelsEngineUpgrade.Store(true)

	cmd := modelInvokeCommand("invoke-pi-default-unload-guard", map[string]any{
		"model":            "pi-default",
		"wake_local_model": true,
	})
	cmd.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
		t.Fatal(err)
	}

	select {
	case <-invoker.started:
	case <-time.After(2 * time.Second):
		t.Fatal("pi-default model_invoke did not start")
	}

	// Non-force ActionUnload via Library.Act MUST be refused with MODEL_BUSY.
	refusal, answered := lib.Act(context.Background(), localmodels.Action{
		Name:  localmodels.ActionUnload,
		Model: round6ModelAID,
	}, time.Now().Add(2*time.Second))
	if !answered || refusal == nil || refusal.Code != localmodels.CodeModelBusy {
		t.Fatalf("non-force ActionUnload while pi-default leased = (%+v, %v), want CodeModelBusy", refusal, answered)
	}
	backend.mu.Lock()
	unloadsDuringLease := len(backend.unloads)
	loadedDuringLease := backend.loadedA
	backend.mu.Unlock()
	if unloadsDuringLease != 0 || !loadedDuringLease {
		t.Fatalf("model was unloaded while leased: unloads=%d loaded=%v", unloadsDuringLease, loadedDuringLease)
	}

	// Non-force ActionUnload via wire command path MUST also emit refused(MODEL_BUSY).
	wireStream := &browserEventStream{}
	d.owners = []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}}
	d.connectionMu.Lock()
	d.localModelsStream = wireStream
	d.connectionMu.Unlock()
	unloadPayload, _ := json.Marshal(map[string]any{
		"type":             "execute",
		"kind":             "local_models",
		"protocol_version": "2",
		"command_id":       "cmd-unload-busy",
		"runner_id":        d.computerID,
		"tenant_id":        "tenant-1",
		"owner_actor_id":   "actor-1",
		"connection_epoch": 1,
		"expires_at":       time.Now().Add(5 * time.Second).UTC().Format(time.RFC3339),
		"action":           localmodels.ActionUnload,
		"model_id":         round6ModelAID,
	})
	if err := d.handleLocalModelsCommand(context.Background(), wireStream, protocol.Command{
		Type:            protocol.CommandCapabilityLocalModels,
		ProtocolVersion: "2",
		CommandID:       "cmd-unload-busy",
		RunnerID:        d.computerID,
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 1,
		Payload:         unloadPayload,
	}); err != nil {
		t.Fatalf("handleLocalModelsCommand: %v", err)
	}
	var foundRefusal bool
	for _, ev := range wireStream.events {
		if ev.Type == protocol.EventCapabilityLocalModelsRefused && ev.CommandID == "cmd-unload-busy" {
			var frame map[string]any
			if err := json.Unmarshal(ev.Payload, &frame); err == nil {
				if ref, _ := frame["refusal"].(map[string]any); ref["code"] == localmodels.CodeModelBusy {
					foundRefusal = true
				}
			}
		}
	}
	if !foundRefusal {
		t.Fatalf("expected wire EventCapabilityLocalModelsRefused(MODEL_BUSY), sent=%+v", wireStream.events)
	}

	// Release the lease and finish model_invoke.
	close(invoker.release)
	payload := waitForModelInvoked(t, stream, "invoke-pi-default-unload-guard")
	if payload["outcome"] != "completed" {
		t.Fatalf("payload = %v, want completed", payload)
	}
	d.WaitForOperations()

	// Once leases drop to 0, non-force ActionUnload succeeds normally.
	refusalAfter, answeredAfter := lib.Act(context.Background(), localmodels.Action{
		Name:  localmodels.ActionUnload,
		Model: round6ModelAID,
	}, time.Now().Add(2*time.Second))
	if !answeredAfter || refusalAfter != nil {
		t.Fatalf("non-force ActionUnload after lease release = (%+v, %v), want (nil, true)", refusalAfter, answeredAfter)
	}
	backend.mu.Lock()
	unloadsAfter := len(backend.unloads)
	loadedAfter := backend.loadedA
	backend.mu.Unlock()
	if unloadsAfter != 1 || loadedAfter {
		t.Fatalf("expected model unloaded after lease release, unloads=%d loaded=%v", unloadsAfter, loadedAfter)
	}
}

func TestLibraryOnlyWakeTrueEmptySelectorWakesAndPinsDefaultLocalModel(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	writeRound6LocalOverlay(t, stateDir, round6ModelAPiID)

	base := &round6TwoModelBackend{loadedA: false, loadedB: false}
	backend := &round6LoadableTwoModelBackend{round6TwoModelBackend: base}
	lib := localmodels.New(localmodels.Options{
		StateDirectory: stateDir,
		ActionTimeout:  2 * time.Second,
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	_ = lib.Refresh(context.Background())

	// Simulate real main.go wiring where piCatalog.LibraryOnly() is true after
	// the last local model was unloaded (only downloaded standby models remain).
	invoker := newFakeModelInvoker()
	d, stream := modelInvokeFixture(t, invoker)
	d.localModelsStateDir = stateDir
	d.localModels = lib
	d.modelInvokeUnready = func(runtimeType string) bool {
		return runtimeType == "pi"
	}

	// 1. wake_local_model=false with empty selector still returns standby immediately.
	standbyCmd := modelInvokeCommand("invoke-library-only-standby", map[string]any{
		"model":            "",
		"wake_local_model": false,
	})
	standbyCmd.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, standbyCmd); err != nil {
		t.Fatal(err)
	}
	standbyPayload := waitForModelInvoked(t, stream, "invoke-library-only-standby")
	if standbyPayload["outcome"] != "unavailable" || standbyPayload["reason"] != "Local model is on standby" {
		t.Fatalf("standby payload = %v, want local_model_standby", standbyPayload)
	}

	// 2. wake_local_model=true with empty selector MUST NOT be rejected early on
	// LibraryOnly=true: it must wake Model A, hold a lease, and pin Model A!
	wakeCmd := modelInvokeCommand("invoke-library-only-wake", map[string]any{
		"model":            "",
		"wake_local_model": true,
	})
	wakeCmd.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, wakeCmd); err != nil {
		t.Fatal(err)
	}
	var gotReq provider.ModelInvokeRequest
	select {
	case gotReq = <-invoker.started:
	case <-time.After(2 * time.Second):
		t.Fatal("empty selector wake=true under LibraryOnly=true did not wake default local model")
	}
	if gotReq.Model != round6ModelAPiID {
		t.Fatalf("downstream ModelInvokeRequest.Model = %q, want pinned %q", gotReq.Model, round6ModelAPiID)
	}
	if leases := lib.ActiveUseLeaseCount(); leases != 1 {
		t.Fatalf("ActiveUseLeaseCount during woken invoke = %d, want 1", leases)
	}
	base.mu.Lock()
	loads := append([]string(nil), base.loads...)
	base.mu.Unlock()
	if len(loads) != 1 || loads[0] != round6ModelAID {
		t.Fatalf("LoadModel calls = %v, want [%s]", loads, round6ModelAID)
	}

	close(invoker.release)
	wakePayload := waitForModelInvoked(t, stream, "invoke-library-only-wake")
	if wakePayload["outcome"] != "completed" {
		t.Fatalf("wake payload = %v, want completed", wakePayload)
	}
	d.WaitForOperations()
	if leases := lib.ActiveUseLeaseCount(); leases != 0 {
		t.Fatalf("ActiveUseLeaseCount after woken invoke = %d, want 0", leases)
	}
}
