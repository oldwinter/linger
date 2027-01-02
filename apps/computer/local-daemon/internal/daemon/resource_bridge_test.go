package daemon

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	hosttelemetry "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestCancelOperationByIDReturnsNotFoundForExpiredOperation(t *testing.T) {
	t.Parallel()
	d := &Daemon{
		activeOperations: map[string]*activeOperation{},
	}
	found, reap, err := d.CancelOperationByID("op-already-finished", "Stopped from Resource Manager")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if found {
		t.Fatal("expected found=false for non-active expired operation")
	}
	if reap.Matched != 0 || reap.Signaled != 0 || reap.Killed != 0 {
		t.Fatalf("expired stop_operation must not reap lineage, got %+v", reap)
	}
}

func TestMemoryPressurePolicyToWireMatchesDefaultsAndCustomSettings(t *testing.T) {
	t.Parallel()
	const gib = uint64(1 << 30)

	defWire := DefaultMemoryPressurePolicy().ToWire()
	if defWire.StaggerEnabled {
		t.Fatal("expected default stagger_enabled=false")
	}
	if defWire.SwapWarningBytes == nil || *defWire.SwapWarningBytes != 4*gib ||
		defWire.SwapWarningExitBytes == nil || *defWire.SwapWarningExitBytes != 3*gib ||
		defWire.SwapCriticalBytes == nil || *defWire.SwapCriticalBytes != 8*gib ||
		defWire.SwapCriticalExitBytes == nil || *defWire.SwapCriticalExitBytes != 6*gib {
		t.Fatalf("unexpected default swap thresholds: %+v", defWire)
	}
	if defWire.RamWarningAvailPct == nil || *defWire.RamWarningAvailPct != 15 ||
		defWire.RamWarningExitAvailPct == nil || *defWire.RamWarningExitAvailPct != 20 ||
		defWire.RamCriticalAvailPct == nil || *defWire.RamCriticalAvailPct != 8 ||
		defWire.RamCriticalExitAvailPct == nil || *defWire.RamCriticalExitAvailPct != 12 {
		t.Fatalf("unexpected default RAM thresholds: %+v", defWire)
	}

	optInStagger := MemoryPressurePolicy{
		StaggerEnabled:      true,
		SwapWarningBytes:    int64(6 * gib),
		SwapCriticalBytes:   int64(12 * gib),
		RAMWarningAvailPct:  20,
		RAMCriticalAvailPct: 10,
	}
	customWire := optInStagger.ToWire()
	if !customWire.StaggerEnabled {
		t.Fatal("expected custom stagger_enabled=true")
	}
	if *customWire.SwapWarningBytes != 6*gib || *customWire.SwapCriticalBytes != 12*gib {
		t.Fatalf("unexpected custom swap bytes: warn=%d crit=%d", *customWire.SwapWarningBytes, *customWire.SwapCriticalBytes)
	}
	if *customWire.SwapWarningExitBytes >= *customWire.SwapWarningBytes ||
		*customWire.SwapCriticalExitBytes >= *customWire.SwapCriticalBytes ||
		*customWire.SwapCriticalExitBytes <= *customWire.SwapWarningExitBytes {
		t.Fatalf("invalid custom swap exit hysteresis ordering: %+v", customWire)
	}
	if *customWire.RamWarningExitAvailPct <= *customWire.RamWarningAvailPct ||
		*customWire.RamCriticalExitAvailPct <= *customWire.RamCriticalAvailPct ||
		*customWire.RamCriticalExitAvailPct >= *customWire.RamWarningExitAvailPct {
		t.Fatalf("invalid custom RAM exit hysteresis ordering: %+v", customWire)
	}
}

func TestCancelOperationByIDPreservesFullLedgerIdentity(t *testing.T) {
	t.Parallel()
	var cancelled atomic.Bool
	d := &Daemon{
		activeOperations: map[string]*activeOperation{
			"op-ledger-live": {
				identity: OperationIdentity{
					ProtocolVersion:     "2",
					HostAccess:          "local",
					TenantID:            "tenant-1",
					RunnerID:            "runner-1",
					OwnerActorID:        "actor-1",
					RegistrationID:      "reg-1",
					AssignmentRevision:  3,
					AgentID:             "agent-1",
					OperationID:         "op-ledger-live",
					ConnectionEpoch:     7,
					RunnerRevision:      2,
					Generation:          1,
					ExecutionLeaseID:    "lease-1",
					WorkspaceGrantID:    "grant-1",
					RuntimeType:         "codex",
					OperationKind:       "turn",
					ExecutionContextKey: "ctx-key-abc",
					RuntimeInstanceID:   "rt-inst-xyz",
					ContextViewRef:      `{"context_view_id":"view-1","revision":4}`,
				},
				cancel: func(error) { cancelled.Store(true) },
			},
		},
	}

	found, _, err := d.CancelOperationByID("op-ledger-live", "Stopped from Resource Manager")
	if errors.Is(err, ErrLedgerIdentityConflict) {
		t.Fatalf("CancelOperationByID triggered ErrLedgerIdentityConflict: %v", err)
	}
	if err != nil {
		t.Fatalf("CancelOperationByID unexpected error: %v", err)
	}
	if !found {
		t.Fatal("expected found=true for active operation")
	}
	if !cancelled.Load() {
		t.Fatal("expected active operation cancel callback to be invoked")
	}
	if got := d.activeOperations["op-ledger-live"].reason; got != "Stopped from Resource Manager" {
		t.Fatalf("cancel reason = %q, want %q", got, "Stopped from Resource Manager")
	}
}

func TestSampleHostMemorySnapshotSeparatesNativeAndRatioPressure(t *testing.T) {
	t.Parallel()
	prev := CurrentMemoryPressurePolicy()
	t.Cleanup(func() { SetMemoryPressurePolicy(prev) })

	const gib int64 = 1 << 30
	SetMemoryPressurePolicy(MemoryPressurePolicy{
		StaggerEnabled:      true,
		SwapWarningBytes:    4 * gib,
		SwapCriticalBytes:   8 * gib,
		RAMWarningAvailPct:  5,
		RAMCriticalAvailPct: 2,
	})

	// 1. Linux/Windows non-native snapshot at 7% avail RAM, 0 swap -> MUST be "normal"
	// under custom warn=5%/crit=2% policy (and wire pressure stays empty).
	dNonNative := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				RAMTotalBytes:     100 * gib,
				RAMAvailableBytes: 7 * gib,
				SwapUsedBytes:     0,
				HasPressure:       false,
				NativePressure:    false,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		},
	}
	wirePressure, _, _, _, effective := dNonNative.sampleHostMemorySnapshot()
	if wirePressure != "" || effective != "normal" {
		t.Fatalf("non-native 7%% avail under warn=5%%/crit=2%% got wire=%q effective=%q, want wire=\"\" effective=\"normal\"", wirePressure, effective)
	}

	// 2. Non-native snapshot with legacy synthesized Pressure string (NativePressure=false)
	// must NOT override custom warn=5%/crit=2% thresholds.
	dDerived := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				Pressure:          "critical",
				HasPressure:       true,
				NativePressure:    false,
				RAMTotalBytes:     100 * gib,
				RAMAvailableBytes: 7 * gib,
				SwapUsedBytes:     0,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		},
	}
	wirePressure, _, _, _, effective = dDerived.sampleHostMemorySnapshot()
	if wirePressure != "" || effective != "normal" {
		t.Fatalf("derived pressure must not override custom policy: got wire=%q effective=%q", wirePressure, effective)
	}

	// 3. Native kernel pressure (e.g. macOS kern.memorystatus_vm_pressure_level)
	// continues to report effectivePressure even when StaggerEnabled=false so
	// local idle resident eviction and speculative prewarm skipping keep working.
	dNative := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				Pressure:          "warning",
				HasPressure:       true,
				NativePressure:    true,
				RAMTotalBytes:     100 * gib,
				RAMAvailableBytes: 25 * gib,
				SwapUsedBytes:     0,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		},
	}
	wirePressure, _, _, _, effective = dNative.sampleHostMemorySnapshot()
	if wirePressure != "warning" || effective != "warning" {
		t.Fatalf("native macOS kernel warning got wire=%q effective=%q, want warning/warning", wirePressure, effective)
	}

	SetMemoryPressurePolicy(MemoryPressurePolicy{
		StaggerEnabled:      false,
		SwapWarningBytes:    4 * gib,
		SwapCriticalBytes:   8 * gib,
		RAMWarningAvailPct:  5,
		RAMCriticalAvailPct: 2,
	})
	_, _, _, _, effective = dNative.sampleHostMemorySnapshot()
	if effective != "warning" {
		t.Fatalf("staggerEnabled=false must still report effectivePressure=warning for local alerts/eviction, got %q", effective)
	}
}

type daemonBlockingUnloadBackend struct {
	started chan string
	release chan struct{}
}

func (b *daemonBlockingUnloadBackend) Name() string { return "stub" }
func (b *daemonBlockingUnloadBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []localmodels.DirectPiModelSpec, error) {
	return wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "qwen3-daemon-unload", Name: "Qwen3", Engine: "stub", State: "loaded", PiModel: "localmodels-lib/qwen3-daemon-unload", MemoryBytes: 2 << 30},
		},
	}, nil, nil
}
func (b *daemonBlockingUnloadBackend) Healthy(context.Context) bool                  { return true }
func (b *daemonBlockingUnloadBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return false }
func (b *daemonBlockingUnloadBackend) Close(context.Context) error                   { return nil }
func (b *daemonBlockingUnloadBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == "stub"
}
func (b *daemonBlockingUnloadBackend) IsModelPinned(string) bool { return false }
func (b *daemonBlockingUnloadBackend) UnloadModel(ctx context.Context, modelID string) error {
	select {
	case b.started <- modelID:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-b.release:
	case <-ctx.Done():
		return ctx.Err()
	}
	return nil
}

func TestDaemonEmptyModelChecksRespectUnloadingReservationConcurrent(t *testing.T) {
	t.Parallel()
	backend := &daemonBlockingUnloadBackend{
		started: make(chan string, 1),
		release: make(chan struct{}),
	}
	lib := localmodels.New(localmodels.Options{
		ActionTimeout: 2 * time.Second,
		Backends:      []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	_ = lib.Refresh(context.Background())

	d := &Daemon{localModels: lib}
	if !d.isLocalModelLoadedHealthy(context.Background(), "pi", "") {
		t.Fatal("expected empty-model Pi check healthy before unload starts")
	}

	var unloadWG sync.WaitGroup
	var rep localmodels.IdleModelUnloadReport
	unloadWG.Add(1)
	go func() {
		defer unloadWG.Done()
		rep = lib.UnloadIdleModels(context.Background(), "qwen3-daemon-unload")
	}()

	if got := <-backend.started; got != "qwen3-daemon-unload" {
		t.Fatalf("unexpected model started unloading: %q", got)
	}

	// Daemon empty-model helpers MUST NOT skip the unloading reservation check.
	if d.isLocalModelLoadedHealthy(context.Background(), "pi", "") {
		t.Fatal("expected daemon isLocalModelLoadedHealthy(\"pi\", \"\") == false during active unload")
	}
	ensureDone := make(chan error, 1)
	go func() {
		_, err := d.ensureLocalModel(context.Background(), "pi", "")
		ensureDone <- err
	}()
	select {
	case err := <-ensureDone:
		t.Fatalf("daemon ensureLocalModel(\"pi\", \"\") returned early during unload: %v", err)
	case <-time.After(30 * time.Millisecond):
	}

	// Concurrent acquireLocalModelUse("pi", "") must not panic, race, or block unload.
	var leaseWG sync.WaitGroup
	for range 6 {
		leaseWG.Add(1)
		go func() {
			defer leaseWG.Done()
			rel := d.acquireLocalModelUse("pi", "")
			rel()
		}()
	}
	leaseWG.Wait()

	close(backend.release)
	unloadWG.Wait()
	if rep.Confirmed != 1 || rep.Failed != 0 {
		t.Fatalf("unexpected unload report: %+v", rep)
	}
	select {
	case err := <-ensureDone:
		if err != nil {
			t.Fatalf("daemon ensureLocalModel(\"pi\", \"\") error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("daemon ensureLocalModel(\"pi\", \"\") did not unblock after unload finished")
	}
	if !d.isLocalModelLoadedHealthy(context.Background(), "pi", "") {
		t.Fatal("expected daemon isLocalModelLoadedHealthy(\"pi\", \"\") == true after unload finished")
	}
}

func TestBuildHeartbeatPayloadLegacyVsPolicyAwarePeer(t *testing.T) {
	t.Parallel()
	prev := CurrentMemoryPressurePolicy()
	t.Cleanup(func() { SetMemoryPressurePolicy(prev) })

	const gib int64 = 1 << 30
	SetMemoryPressurePolicy(MemoryPressurePolicy{
		StaggerEnabled:      true,
		SwapWarningBytes:    12 * gib,
		SwapCriticalBytes:   16 * gib,
		RAMWarningAvailPct:  5,
		RAMCriticalAvailPct: 2,
	})

	// Host has 7% available RAM and 10 GiB swap: would trip legacy hardcoded
	// 8% RAM / 8 GiB swap critical rules, but evaluates to "normal" under
	// user-configured warn=5%/crit=2% and swap=12/16 GiB.
	sampler := func() hosttelemetry.HostMemorySnapshot {
		return hosttelemetry.HostMemorySnapshot{
			RAMTotalBytes:     100 * gib,
			RAMAvailableBytes: 7 * gib,
			SwapUsedBytes:     10 * gib,
			HasPressure:       false,
			NativePressure:    false,
			HasRAMTotal:       true,
			HasRAMAvailable:   true,
			HasSwap:           true,
		}
	}

	// 1. Legacy Agent Service (only host_memory_pressure, NO host_memory_pressure_policy):
	// MUST send effective pressure ("normal") and OMIT raw swap_used / ram_available.
	legacyDaemon := &Daemon{sampleHostMemory: sampler}
	legacyDaemon.hostMemoryPressureFeature.Store(true)
	legacyDaemon.hostMemoryPressurePolicyFeature.Store(false)

	legacyPayload, effective := legacyDaemon.buildHeartbeatPayload()
	if effective != "normal" || legacyPayload.HostMemoryPressure != "normal" {
		t.Fatalf("legacy peer pressure = %q (effective=%q), want normal", legacyPayload.HostMemoryPressure, effective)
	}
	if legacyPayload.HostRAMAvailableBytes != nil || legacyPayload.HostSwapUsedBytes != nil || legacyPayload.PressurePolicy != nil {
		t.Fatalf("legacy peer must omit raw ram_available/swap_used/policy, got %+v", legacyPayload)
	}
	if legacyPayload.HostRAMTotalBytes == nil || *legacyPayload.HostRAMTotalBytes != uint64(100*gib) {
		t.Fatalf("expected ram_total_bytes preserved on legacy heartbeat, got %+v", legacyPayload.HostRAMTotalBytes)
	}

	// Legacy peer when custom threshold IS exceeded (4% avail < warn=5%) sends "warning" without raw fields.
	legacyWarnDaemon := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			s := sampler()
			s.RAMAvailableBytes = 4 * gib
			return s
		},
	}
	legacyWarnDaemon.hostMemoryPressureFeature.Store(true)
	warnPayload, warnEff := legacyWarnDaemon.buildHeartbeatPayload()
	if warnEff != "warning" || warnPayload.HostMemoryPressure != "warning" {
		t.Fatalf("legacy warn payload = %+v (effective=%q), want warning", warnPayload, warnEff)
	}
	if warnPayload.HostRAMAvailableBytes != nil || warnPayload.HostSwapUsedBytes != nil {
		t.Fatalf("legacy warn payload must omit raw swap/avail, got %+v", warnPayload)
	}

	// Legacy peer with staggerEnabled=false sends "normal" on the wire (disabling peer staggering)
	// while keeping local effectivePressure="critical" so idle resident eviction and prewarm skip remain active.
	SetMemoryPressurePolicy(MemoryPressurePolicy{
		StaggerEnabled:      false,
		SwapWarningBytes:    4 * gib,
		SwapCriticalBytes:   8 * gib,
		RAMWarningAvailPct:  15,
		RAMCriticalAvailPct: 8,
	})
	legacyDisabledDaemon := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				Pressure:          "critical",
				HasPressure:       true,
				NativePressure:    true,
				RAMTotalBytes:     100 * gib,
				RAMAvailableBytes: 3 * gib,
				SwapUsedBytes:     10 * gib,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		},
	}
	legacyDisabledDaemon.hostMemoryPressureFeature.Store(true)
	disabledPayload, disabledEff := legacyDisabledDaemon.buildHeartbeatPayload()
	if disabledEff != "critical" || disabledPayload.HostMemoryPressure != "normal" || disabledPayload.HostRAMAvailableBytes != nil || disabledPayload.HostSwapUsedBytes != nil {
		t.Fatalf("legacy staggerEnabled=false payload = %+v (effective=%q), want local effective=critical and wire normal with omitted raw fields", disabledPayload, disabledEff)
	}

	// 2. Policy-aware Agent Service (host_memory_pressure_policy negotiated):
	// MUST transmit full raw metrics + host_memory_pressure_policy.
	SetMemoryPressurePolicy(MemoryPressurePolicy{
		StaggerEnabled:      true,
		SwapWarningBytes:    12 * gib,
		SwapCriticalBytes:   16 * gib,
		RAMWarningAvailPct:  5,
		RAMCriticalAvailPct: 2,
	})
	modernDaemon := &Daemon{sampleHostMemory: sampler}
	modernDaemon.hostMemoryPressureFeature.Store(true)
	modernDaemon.hostMemoryPressurePolicyFeature.Store(true)

	modernPayload, _ := modernDaemon.buildHeartbeatPayload()
	if modernPayload.HostRAMAvailableBytes == nil || *modernPayload.HostRAMAvailableBytes != uint64(7*gib) {
		t.Fatalf("modern peer missing raw ram_available_bytes: %+v", modernPayload)
	}
	if modernPayload.HostSwapUsedBytes == nil || *modernPayload.HostSwapUsedBytes != uint64(10*gib) {
		t.Fatalf("modern peer missing raw swap_used_bytes: %+v", modernPayload)
	}
	if modernPayload.PressurePolicy == nil || !modernPayload.PressurePolicy.StaggerEnabled || modernPayload.PressurePolicy.RamWarningAvailPct == nil || *modernPayload.PressurePolicy.RamWarningAvailPct != 5 {
		t.Fatalf("modern peer missing full host_memory_pressure_policy: %+v", modernPayload.PressurePolicy)
	}
}

func TestWindowsPagefileDoesNotEscalateDaemonMemoryPressureWithHealthyRAM(t *testing.T) {
	prev := CurrentMemoryPressurePolicy()
	t.Cleanup(func() { SetMemoryPressurePolicy(prev) })
	SetMemoryPressurePolicy(DefaultMemoryPressurePolicy())

	const gib int64 = 1 << 30
	snap := func(platform string, availBytes, swapBytes int64) func() hosttelemetry.HostMemorySnapshot {
		return func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				Platform:          platform,
				RAMTotalBytes:     32 * gib,
				RAMAvailableBytes: availBytes,
				SwapUsedBytes:     swapBytes,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		}
	}

	// 1. Windows 32 GiB workstation with 40% free physical RAM (~12.8 GiB) and
	// 12 GiB historical pagefile TotalInUse must stay "normal" while faithfully
	// reporting raw HostSwapUsedBytes for observability.
	winHealthy := &Daemon{sampleHostMemory: snap("windows", (32*gib*40)/100, 12*gib)}
	winHealthy.hostMemoryPressureFeature.Store(true)
	winHealthy.hostMemoryPressurePolicyFeature.Store(true)
	payload, effective := winHealthy.buildHeartbeatPayload()
	if effective != "normal" {
		t.Fatalf("windows 40%% free RAM + 12 GiB pagefile effective = %q, want normal", effective)
	}
	if payload.HostMemoryPressure != "" {
		t.Fatalf("windows policy-aware wire pressure = %q, want empty", payload.HostMemoryPressure)
	}
	if payload.HostSwapUsedBytes == nil || *payload.HostSwapUsedBytes != uint64(12*gib) {
		t.Fatalf("windows raw HostSwapUsedBytes = %v, want %d", payload.HostSwapUsedBytes, uint64(12*gib))
	}
	if got := winHealthy.CurrentHostMemoryPressure(); got != "normal" {
		t.Fatalf("CurrentHostMemoryPressure() = %q, want normal", got)
	}

	// 2. Windows 32 GiB host with tight RAM headroom (< 20%) + high pagefile
	// escalates cleanly to warning and critical.
	winTightWarn := &Daemon{sampleHostMemory: snap("windows", (32*gib*18)/100, 5*gib)}
	if _, _, _, _, eff := winTightWarn.sampleHostMemorySnapshot(); eff != "warning" {
		t.Fatalf("windows 18%% free RAM + 5 GiB pagefile = %q, want warning", eff)
	}
	winTightCrit := &Daemon{sampleHostMemory: snap("windows", (32*gib*18)/100, 12*gib)}
	if _, _, _, _, eff := winTightCrit.sampleHostMemorySnapshot(); eff != "critical" {
		t.Fatalf("windows 18%% free RAM + 12 GiB pagefile = %q, want critical", eff)
	}

	// 3. Windows host with critically low RAM (< 8%) and 0 pagefile escalates to critical.
	winLowRAM := &Daemon{sampleHostMemory: snap("windows", (32*gib*6)/100, 0)}
	if _, _, _, _, eff := winLowRAM.sampleHostMemorySnapshot(); eff != "critical" {
		t.Fatalf("windows 6%% free RAM + 0 pagefile = %q, want critical", eff)
	}

	// 4. Non-Windows (macOS / Linux) swap thresholds remain intact even at 40% free RAM.
	for _, platform := range []string{"darwin", "linux"} {
		dWarn := &Daemon{sampleHostMemory: snap(platform, (32*gib*40)/100, 5*gib)}
		if _, _, _, _, eff := dWarn.sampleHostMemorySnapshot(); eff != "warning" {
			t.Fatalf("%s 40%% free RAM + 5 GiB swap = %q, want warning", platform, eff)
		}
		dCrit := &Daemon{sampleHostMemory: snap(platform, (32*gib*40)/100, 12*gib)}
		if _, _, _, _, eff := dCrit.sampleHostMemorySnapshot(); eff != "critical" {
			t.Fatalf("%s 40%% free RAM + 12 GiB swap = %q, want critical", platform, eff)
		}
	}
}
