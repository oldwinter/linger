package daemon

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type round5UnloadableLocalModels struct {
	mu                sync.Mutex
	defaultModel      string
	loaded            map[string]bool
	catalog           map[string]bool
	pendingTransition bool
	waitCh            chan struct{}
	ensured           []string
	activeLeases      map[string]int
	leaseReleases     int
	ensureErr         error
}

func newRound5UnloadableLocalModels(defaultModel string) *round5UnloadableLocalModels {
	loaded := map[string]bool{}
	catalog := map[string]bool{}
	if defaultModel != "" {
		loaded[defaultModel] = true
		catalog[defaultModel] = true
	}
	return &round5UnloadableLocalModels{
		defaultModel: defaultModel,
		loaded:       loaded,
		catalog:      catalog,
		activeLeases: make(map[string]int),
	}
}

func (m *round5UnloadableLocalModels) setPending(pending bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pendingTransition = pending
	if !pending && m.waitCh != nil {
		close(m.waitCh)
		m.waitCh = nil
	}
}

func (m *round5UnloadableLocalModels) unloadAll() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for k := range m.loaded {
		m.loaded[k] = false
	}
}

func (m *round5UnloadableLocalModels) ResolvePiModel(string) localmodels.PiModelBinding {
	return localmodels.PiModelBinding{}
}

func (m *round5UnloadableLocalModels) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}

func (m *round5UnloadableLocalModels) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{Available: true}
}

func (m *round5UnloadableLocalModels) EnsureLoaded(ctx context.Context, piModel string) error {
	if piModel == "" {
		return m.WaitPendingUnloads(ctx)
	}
	m.mu.Lock()
	m.ensured = append(m.ensured, piModel)
	err := m.ensureErr
	if err == nil && m.catalog[piModel] {
		m.loaded[piModel] = true
	}
	m.mu.Unlock()
	return err
}

func (m *round5UnloadableLocalModels) IsStandbyModel(piModel string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.catalog[piModel] && (!m.loaded[piModel] || m.pendingTransition)
}

func (m *round5UnloadableLocalModels) WillLoad(string) bool { return false }

func (m *round5UnloadableLocalModels) IsLoadedHealthy(_ context.Context, piModel string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pendingTransition {
		return false
	}
	if piModel == "" {
		for _, ok := range m.loaded {
			if ok {
				return true
			}
		}
		return false
	}
	return m.loaded[piModel]
}

func (m *round5UnloadableLocalModels) AcquireUse(piModel string) func() {
	_, rel, _ := m.AcquireUseChecked(piModel)
	return rel
}

func (m *round5UnloadableLocalModels) HasPendingUnload() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.pendingTransition
}

func (m *round5UnloadableLocalModels) WaitPendingUnloads(ctx context.Context) error {
	for {
		m.mu.Lock()
		if !m.pendingTransition {
			m.mu.Unlock()
			return nil
		}
		if m.waitCh == nil {
			m.waitCh = make(chan struct{})
		}
		ch := m.waitCh
		m.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (m *round5UnloadableLocalModels) ResolveDefaultLocalPiModel() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.defaultModel
}

func (m *round5UnloadableLocalModels) RequiresUseLease(piModel string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if isDefaultPiModelSelector(piModel) {
		return m.pendingTransition || m.defaultModel != "" || len(m.catalog) > 0
	}
	return m.catalog[piModel]
}

func (m *round5UnloadableLocalModels) IsModelLoadedReady(piModel string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pendingTransition || piModel == "" {
		return false
	}
	return m.loaded[piModel]
}

func (m *round5UnloadableLocalModels) AcquireUseChecked(piModel string) (string, func(), bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pendingTransition {
		return "", func() {}, false
	}
	target := piModel
	if isDefaultPiModelSelector(target) {
		for id, ok := range m.loaded {
			if ok {
				target = id
				break
			}
		}
	}
	if target == "" || !m.loaded[target] {
		return "", func() {}, false
	}
	m.activeLeases[target]++
	var once sync.Once
	return target, func() {
		once.Do(func() {
			m.mu.Lock()
			if m.activeLeases[target] > 0 {
				m.activeLeases[target]--
			}
			m.leaseReleases++
			m.mu.Unlock()
		})
	}, true
}

func (m *round5UnloadableLocalModels) PiModelContextWindow(string) int          { return 0 }
func (m *round5UnloadableLocalModels) PiModelEffectiveContextWindow(string) int { return 0 }

func TestEmptySelectorAfterLastModelUnloadEnsuresAndHoldsLeaseOrFailsClosed(t *testing.T) {
	t.Parallel()
	t.Run("empty selector after last model unloaded waits, ensures default local model, and holds active lease", func(t *testing.T) {
		invoker := newFakeModelInvoker()
		d, stream := modelInvokeFixture(t, invoker)
		lib := newRound5UnloadableLocalModels(localRunModel)
		// Last local model is currently unloading and transitions to unloaded (idle).
		lib.setPending(true)
		d.localModels = lib

		cmd := modelInvokeCommand("invoke-empty-after-last-unload", map[string]any{
			"model":            "",
			"wake_local_model": true,
		})
		cmd.RuntimeType = "pi"
		if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
			t.Fatal(err)
		}

		select {
		case <-invoker.started:
			t.Fatal("model_invoke must wait while last model is unloading")
		case <-time.After(25 * time.Millisecond):
		}

		// Finish unloading the last model so 0 models are loaded when WaitPendingUnloads unblocks.
		lib.unloadAll()
		lib.setPending(false)

		select {
		case <-invoker.started:
		case <-time.After(2 * time.Second):
			t.Fatal("model_invoke did not wake default local model after unload finished")
		}

		lib.mu.Lock()
		active := lib.activeLeases[localRunModel]
		ensured := append([]string(nil), lib.ensured...)
		lib.mu.Unlock()
		if active != 1 {
			t.Fatalf("activeLeases[%q] during invoke = %d, want 1 (must never invoke unleased)", localRunModel, active)
		}
		if len(ensured) == 0 || ensured[0] != localRunModel {
			t.Fatalf("EnsureLoaded calls = %v, want [%s]", ensured, localRunModel)
		}

		close(invoker.release)
		payload := waitForModelInvoked(t, stream, "invoke-empty-after-last-unload")
		if payload["outcome"] != "completed" {
			t.Fatalf("payload = %v, want completed", payload)
		}
		d.WaitForOperations()

		lib.mu.Lock()
		activeAfter := lib.activeLeases[localRunModel]
		releases := lib.leaseReleases
		lib.mu.Unlock()
		if activeAfter != 0 || releases != 1 {
			t.Fatalf("after invoke: activeLeases=%d releases=%d, want 0 and 1", activeAfter, releases)
		}
	})

	t.Run("empty selector in local mode with no resolvable default model fails closed without invoking", func(t *testing.T) {
		invoker := newFakeModelInvoker()
		close(invoker.release)
		d, stream := modelInvokeFixture(t, invoker)
		stateDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stateDir, "model-source.json"), []byte(`{"schema":"localmodels.model-source/v1","mode":"local","runtime":"pi","runtime_model":"","environment":{}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		d.localModelsStateDir = stateDir
		d.localModels = newRound5UnloadableLocalModels("")

		cmd := modelInvokeCommand("invoke-empty-no-default", map[string]any{
			"model":            "",
			"wake_local_model": true,
		})
		cmd.RuntimeType = "pi"
		if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
			t.Fatal(err)
		}
		payload := waitForModelInvoked(t, stream, "invoke-empty-no-default")
		if payload["outcome"] == "completed" {
			t.Fatalf("expected fail-closed failure when no default local model can be leased, got %v", payload)
		}
		if invoker.calls() != 0 {
			t.Fatalf("invoker calls = %d, want 0 (must never invoke unleased)", invoker.calls())
		}
	})

	t.Run("pi-default in explicit BYOK mode does not falsely fail when local library has no loaded model", func(t *testing.T) {
		invoker := newFakeModelInvoker()
		close(invoker.release)
		d, stream := modelInvokeFixture(t, invoker)
		stateDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stateDir, "model-source.json"), []byte(`{"schema":"localmodels.model-source/v1","mode":"byok","runtime":"pi","runtime_model":"localmodels-byok/vendor/model","environment":{}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		d.localModelsStateDir = stateDir
		d.localModels = newRound5UnloadableLocalModels("")

		cmd := modelInvokeCommand("invoke-pi-default-byok", map[string]any{
			"model":            "pi-default",
			"wake_local_model": true,
		})
		cmd.RuntimeType = "pi"
		if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
			t.Fatal(err)
		}
		payload := waitForModelInvoked(t, stream, "invoke-pi-default-byok")
		if payload["outcome"] != "completed" {
			t.Fatalf("expected BYOK pi-default to succeed without local lease, got %v", payload)
		}
	})
}

type piDefaultStubBackend struct {
	mu       sync.Mutex
	loaded   bool
	unloaded int
}

func (b *piDefaultStubBackend) Name() string { return "stub" }
func (b *piDefaultStubBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []localmodels.DirectPiModelSpec, error) {
	b.mu.Lock()
	state := "idle"
	if b.loaded {
		state = "loaded"
	}
	b.mu.Unlock()
	return wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{{
			ID:          "qwen3-pi-default",
			Name:        "Qwen3 Pi Default",
			Engine:      "stub",
			State:       state,
			PiModel:     "localmodels-lib-qwen3-pi-default/Qwen3-Pi-Default",
			MemoryBytes: 2 << 30,
		}},
	}, nil, nil
}
func (b *piDefaultStubBackend) Healthy(context.Context) bool                  { return true }
func (b *piDefaultStubBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return false }
func (b *piDefaultStubBackend) Close(context.Context) error                   { return nil }
func (b *piDefaultStubBackend) HandlesModel(row wire.LocalModel) bool         { return row.Engine == "stub" }
func (b *piDefaultStubBackend) IsModelPinned(string) bool                     { return false }
func (b *piDefaultStubBackend) UnloadModel(context.Context, string) error {
	b.mu.Lock()
	b.loaded = false
	b.unloaded++
	b.mu.Unlock()
	return nil
}

func TestPiDefaultSelectorHoldsActiveLeaseAndBlocksConcurrentIdleUnload(t *testing.T) {
	t.Parallel()
	backend := &piDefaultStubBackend{loaded: true}
	lib := localmodels.New(localmodels.Options{
		ActionTimeout: 2 * time.Second,
		Backends:      []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	_ = lib.Refresh(context.Background())

	invoker := newFakeModelInvoker()
	d, stream := modelInvokeFixture(t, invoker)
	d.localModels = lib

	cmd := modelInvokeCommand("invoke-pi-default", map[string]any{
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

	if leases := lib.ActiveUseLeaseCount(); leases != 1 {
		t.Fatalf("ActiveUseLeaseCount during pi-default invoke = %d, want 1", leases)
	}

	// Concurrent idle unload MUST be blocked while pi-default holds its lease.
	rep := lib.UnloadIdleModels(context.Background(), "qwen3-pi-default")
	if rep.Confirmed != 0 || rep.SkippedBusy != 1 || rep.Failed != 1 {
		t.Fatalf("UnloadIdleModels during pi-default invoke = %+v, want blocked (Confirmed=0, SkippedBusy=1, Failed=1)", rep)
	}
	if len(rep.Failures) == 0 || rep.Failures[0].Code != "model_busy" {
		t.Fatalf("UnloadIdleModels failures = %+v, want model_busy", rep.Failures)
	}

	close(invoker.release)
	payload := waitForModelInvoked(t, stream, "invoke-pi-default")
	if payload["outcome"] != "completed" {
		t.Fatalf("payload = %v, want completed", payload)
	}
	d.WaitForOperations()

	if leases := lib.ActiveUseLeaseCount(); leases != 0 {
		t.Fatalf("ActiveUseLeaseCount after pi-default invoke = %d, want 0", leases)
	}

	// Once released, idle unload succeeds cleanly.
	repAfter := lib.UnloadIdleModels(context.Background(), "qwen3-pi-default")
	if repAfter.Confirmed != 1 || repAfter.Failed != 0 {
		t.Fatalf("UnloadIdleModels after release = %+v, want Confirmed=1 Failed=0", repAfter)
	}

	// After the last model is unloaded, wake_local_model=false with pi-default
	// MUST return standby rather than invoking unleased.
	standbyCmd := modelInvokeCommand("invoke-pi-default-standby", map[string]any{
		"model":            "pi-default",
		"wake_local_model": false,
	})
	standbyCmd.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, standbyCmd); err != nil {
		t.Fatal(err)
	}
	standbyPayload := waitForModelInvoked(t, stream, "invoke-pi-default-standby")
	if standbyPayload["outcome"] != "unavailable" || standbyPayload["reason"] != "Local model is on standby" {
		t.Fatalf("standby payload = %v, want unavailable standby", standbyPayload)
	}
	if invoker.calls() != 1 {
		t.Fatalf("invoker calls = %d, want 1 (standby pi-default must not invoke unleased)", invoker.calls())
	}

	// After the last model is unloaded in a real *localmodels.Library, an empty
	// selector ("") with wake_local_model=true MUST NOT bypass leases and invoke
	// unleased when the unloaded model cannot be reloaded to loaded state.
	emptyAfterUnloadCmd := modelInvokeCommand("invoke-empty-real-lib-after-unload", map[string]any{
		"model":            "",
		"wake_local_model": true,
	})
	emptyAfterUnloadCmd.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, emptyAfterUnloadCmd); err != nil {
		t.Fatal(err)
	}
	emptyAfterUnloadPayload := waitForModelInvoked(t, stream, "invoke-empty-real-lib-after-unload")
	if emptyAfterUnloadPayload["outcome"] == "completed" {
		t.Fatalf("empty selector after real Library last-model unload must fail closed when model stays unloaded, got %v", emptyAfterUnloadPayload)
	}
	if invoker.calls() != 1 {
		t.Fatalf("invoker calls = %d, want 1 (empty selector after unload must not invoke unleased)", invoker.calls())
	}
	if leases := lib.ActiveUseLeaseCount(); leases != 0 {
		t.Fatalf("ActiveUseLeaseCount after failed empty invoke = %d, want 0 (no leaked lease)", leases)
	}
}

func TestPiDefaultSessionCompactHoldsSingleLeaseWithoutDoubleLeaseDeadlock(t *testing.T) {
	t.Parallel()
	backend := &piDefaultStubBackend{loaded: true}
	lib := localmodels.New(localmodels.Options{
		ActionTimeout: 2 * time.Second,
		Backends:      []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	_ = lib.Refresh(context.Background())

	session := newFakeParkedSession(native.CompactResult{Outcome: "compacted"})
	session.modelID = "pi-default"
	d, stream, _ := sessionCompactFixture(t, session, nil)
	d.localModels = lib
	d.takeParkedSession = func(runtimeType, contextKey string) parkedSession {
		if runtimeType == "pi" && contextKey == "context-1" {
			return session
		}
		return nil
	}

	if err := d.handleSessionCompact(context.Background(), stream, piSessionCompactCommand("compact-pi-default")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-session.started:
	case <-time.After(2 * time.Second):
		t.Fatal("pi-default compaction did not start")
	}

	if leases := lib.ActiveUseLeaseCount(); leases != 1 {
		t.Fatalf("ActiveUseLeaseCount during pi-default compact = %d, want 1", leases)
	}
	rep := lib.UnloadIdleModels(context.Background(), "qwen3-pi-default")
	if rep.Confirmed != 0 || rep.SkippedBusy != 1 {
		t.Fatalf("UnloadIdleModels during pi-default compact = %+v, want blocked", rep)
	}

	close(session.release)
	payload := waitForSessionCompacted(t, stream, "compact-pi-default")
	if payload["outcome"] != "compacted" {
		t.Fatalf("payload = %v, want compacted", payload)
	}
	if leases := lib.ActiveUseLeaseCount(); leases != 0 {
		t.Fatalf("ActiveUseLeaseCount after pi-default compact = %d, want 0", leases)
	}
}
