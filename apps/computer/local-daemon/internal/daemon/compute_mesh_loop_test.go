package daemon

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type countingTelemetryProvider struct {
	calls atomic.Int64
	snap  wire.SystemTelemetrySnapshot
}

func (p *countingTelemetryProvider) Sample(_ context.Context) (wire.SystemTelemetrySnapshot, error) {
	p.calls.Add(1)
	return p.snap, nil
}

func loadedLocalModelsSnapshot(modelID string) *wire.LocalModelsSnapshot {
	return &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:       modelID,
				Name:     modelID,
				Engine:   "omlx",
				State:    "loaded",
				Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18080/v1"},
			},
		},
	}
}

func idleLocalModelsSnapshot() *wire.LocalModelsSnapshot {
	return &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:     "qwen-idle",
				Name:   "qwen-idle",
				Engine: "omlx",
				State:  "downloaded",
			},
		},
	}
}

func TestIdleAwareForegroundProbeSkipsWhenIdleAndActivatesOnWorkload(t *testing.T) {
	t.Parallel()
	ctrl := NewLocalAiController("comp-idle-fg")
	tel := &countingTelemetryProvider{}
	ctrl.SetSystemTelemetry(tel)

	var mu sync.Mutex
	snap := idleLocalModelsSnapshot()
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		mu.Lock()
		defer mu.Unlock()
		return snap
	})

	var fgCalls atomic.Int64
	ctrl.installIdleAwareForegroundProbeWith(func(_ context.Context) computemesh.ForegroundContext {
		fgCalls.Add(1)
		return computemesh.ForegroundContext{ProcessName: "Safari"}
	})

	// 1. Completely idle host: foreground probe must be skipped (0 calls).
	ctrl.RefreshComputeMeshOnce(context.Background())
	if got := fgCalls.Load(); got != 0 {
		t.Fatalf("idle foreground probe calls = %d, want 0", got)
	}

	// 2. Telemetry-only UI demand with 0 loaded models & 0 remote peers still skips foreground probe.
	ctrl.NoteTelemetryDemand()
	ctrl.RefreshComputeMeshOnce(context.Background())
	if got := fgCalls.Load(); got != 0 {
		t.Fatalf("telemetry-demand-only foreground probe calls = %d, want 0", got)
	}

	// 3. Loading a local model activates foreground probing.
	mu.Lock()
	snap = loadedLocalModelsSnapshot("qwen-32b")
	mu.Unlock()
	ctrl.RefreshComputeMeshOnce(context.Background())
	if got := fgCalls.Load(); got != 1 {
		t.Fatalf("loaded-model foreground probe calls = %d, want 1", got)
	}

	// 4. Unloading the local model returns to skipping foreground probing.
	mu.Lock()
	snap = idleLocalModelsSnapshot()
	mu.Unlock()
	ctrl.RefreshComputeMeshOnce(context.Background())
	if got := fgCalls.Load(); got != 1 {
		t.Fatalf("post-unload foreground probe calls = %d, want 1", got)
	}

	// 5. Adding an online remote Compute Mesh peer activates foreground probing.
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-remote-1",
		DisplayName:     "Studio",
		IsLocal:         false,
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://10.0.0.5:18080/v1",
		LastSeenAt:      time.Now(),
	}); err != nil {
		t.Fatalf("UpsertPeer remote failed: %v", err)
	}
	ctrl.RefreshComputeMeshOnce(context.Background())
	if got := fgCalls.Load(); got != 2 {
		t.Fatalf("remote-peer foreground probe calls = %d, want 2", got)
	}
}

func TestRunAdaptiveComputeMeshLoopThrottlesIdleAndWakesOnModelLoad(t *testing.T) {
	t.Parallel()
	ctrl := NewLocalAiController("comp-adaptive")
	tel := &countingTelemetryProvider{}
	ctrl.SetSystemTelemetry(tel)
	ctrl.SetComputeMeshLoopInterval(20 * time.Millisecond)
	ctrl.SetComputeMeshIdleInterval(500 * time.Millisecond)

	var mu sync.Mutex
	snap := idleLocalModelsSnapshot()
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		mu.Lock()
		defer mu.Unlock()
		return snap
	})

	var fgCalls atomic.Int64
	ctrl.installIdleAwareForegroundProbeWith(func(_ context.Context) computemesh.ForegroundContext {
		fgCalls.Add(1)
		return computemesh.ForegroundContext{}
	})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ctrl.RunAdaptiveComputeMeshLoop(ctx)
	}()

	// Wait for the immediate startup sample.
	deadline := time.Now().Add(time.Second)
	for tel.calls.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if tel.calls.Load() != 1 {
		t.Fatalf("initial telemetry calls = %d, want 1", tel.calls.Load())
	}

	// Stay idle for 150ms (> 7x activeInterval, < idleInterval): must NOT re-sample or probe foreground.
	// Also send repeated idle local-model snapshots to verify they do not wake the loop.
	ctrl.NotifyComputeMeshLocalModels(*idleLocalModelsSnapshot())
	time.Sleep(150 * time.Millisecond)
	if calls := tel.calls.Load(); calls != 1 {
		t.Fatalf("idle telemetry calls after 150ms = %d, want 1 (idle throttling failed)", calls)
	}
	if got := fgCalls.Load(); got != 0 {
		t.Fatalf("idle foreground probe calls = %d, want 0", got)
	}

	// Load a local model and notify: loop must wake immediately and switch to activeInterval (20ms).
	loadedSnap := loadedLocalModelsSnapshot("qwen-7b")
	mu.Lock()
	snap = loadedSnap
	mu.Unlock()
	ctrl.NotifyComputeMeshLocalModels(*loadedSnap)

	deadline = time.Now().Add(time.Second)
	for (tel.calls.Load() < 4 || fgCalls.Load() < 3) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if tel.calls.Load() < 4 {
		t.Fatalf("active telemetry calls after model load = %d, want >= 4", tel.calls.Load())
	}
	if fgCalls.Load() < 3 {
		t.Fatalf("active foreground probe calls after model load = %d, want >= 3", fgCalls.Load())
	}

	// Unload the local model: loop must publish empty loaded models and drop back to idle cadence.
	idleSnap := idleLocalModelsSnapshot()
	mu.Lock()
	snap = idleSnap
	mu.Unlock()
	ctrl.NotifyComputeMeshLocalModels(*idleSnap)

	deadline = time.Now().Add(time.Second)
	for ctrl.localPeerHasLoadedModels() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if ctrl.localPeerHasLoadedModels() {
		t.Fatal("local peer still advertised loaded models after unload notification")
	}

	// Record counts after unload settles, then verify idle throttling resumes.
	time.Sleep(30 * time.Millisecond)
	callsAfterUnload := tel.calls.Load()
	fgAfterUnload := fgCalls.Load()
	time.Sleep(150 * time.Millisecond)
	if delta := tel.calls.Load() - callsAfterUnload; delta > 1 {
		t.Fatalf("telemetry calls after returning to idle increased by %d, want <= 1", delta)
	}
	if delta := fgCalls.Load() - fgAfterUnload; delta != 0 {
		t.Fatalf("foreground calls after returning to idle increased by %d, want 0", delta)
	}

	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("RunAdaptiveComputeMeshLoop did not exit after cancel()")
	}
}

func TestRunAdaptiveComputeMeshLoopTelemetryDemandAndCoalescing(t *testing.T) {
	t.Parallel()
	var clockMu sync.Mutex
	fakeNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fakeNow
	}

	ctrl := NewLocalAiController("comp-demand")
	ctrl.mu.Lock()
	ctrl.now = nowFn
	ctrl.mu.Unlock()

	tel := &countingTelemetryProvider{}
	ctrl.SetSystemTelemetry(tel)
	ctrl.SetComputeMeshLoopInterval(25 * time.Millisecond)
	ctrl.SetComputeMeshIdleInterval(600 * time.Millisecond)
	ctrl.SetLocalModelsSnapshotter(idleLocalModelsSnapshot)

	var fgCalls atomic.Int64
	ctrl.installIdleAwareForegroundProbeWith(func(_ context.Context) computemesh.ForegroundContext {
		fgCalls.Add(1)
		return computemesh.ForegroundContext{}
	})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ctrl.RunAdaptiveComputeMeshLoop(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()

	// Wait for initial tick, then let 30ms pass so wake triggers immediately.
	deadline := time.Now().Add(time.Second)
	for tel.calls.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(35 * time.Millisecond)

	// Burst 10 telemetry demand notifications at once; must coalesce without a fork storm.
	for range 10 {
		ctrl.NoteTelemetryDemand()
	}
	time.Sleep(90 * time.Millisecond)
	callsDuringDemand := tel.calls.Load()
	if callsDuringDemand < 3 {
		t.Fatalf("telemetry calls during demand = %d, want >= 3", callsDuringDemand)
	}
	if callsDuringDemand > 8 {
		t.Fatalf("telemetry calls during burst = %d, want <= 8 (coalescing failed)", callsDuringDemand)
	}
	if got := fgCalls.Load(); got != 0 {
		t.Fatalf("foreground calls during telemetry-only demand = %d, want 0", got)
	}

	// Expire telemetry demand TTL; loop must drop back to idleInterval.
	clockMu.Lock()
	fakeNow = fakeNow.Add(computeMeshTelemetryDemandTTL + time.Second)
	clockMu.Unlock()
	time.Sleep(40 * time.Millisecond)
	settledCalls := tel.calls.Load()
	time.Sleep(150 * time.Millisecond)
	if delta := tel.calls.Load() - settledCalls; delta > 1 {
		t.Fatalf("telemetry calls after demand TTL expired increased by %d, want <= 1", delta)
	}
}

func TestRunAdaptiveComputeMeshLoopPreservesCustomForegroundProbe(t *testing.T) {
	t.Parallel()
	ctrl := NewLocalAiController("comp-custom-fg")
	tel := &countingTelemetryProvider{}
	ctrl.SetSystemTelemetry(tel)
	ctrl.SetLocalModelsSnapshotter(idleLocalModelsSnapshot)

	var customCalls atomic.Int64
	ctrl.SetForegroundProbe(func(_ context.Context) computemesh.ForegroundContext {
		customCalls.Add(1)
		return computemesh.ForegroundContext{}
	})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ctrl.RunAdaptiveComputeMeshLoop(ctx)
	}()

	deadline := time.Now().Add(time.Second)
	for customCalls.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done

	if customCalls.Load() < 1 {
		t.Fatalf("custom foreground probe calls = %d, want >= 1", customCalls.Load())
	}
}
