package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestComputeMeshFailoverAndGameModeRejectInvalidAndStalePeers(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	ctrl := NewLocalAiController("comp-mac-24gb")
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              30 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		Now:                           clock,
	})

	extGPU := 85.0
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		return computemesh.ForegroundContext{
			ProcessName:        "Cyberpunk2077",
			IsFullscreen:       true,
			ExternalGPUUtilPct: &extGPU,
		}
	})

	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)

	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	healthyPeerSnap := wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:        vramTotal,
				UsedBytes:         vramUsed,
				FreeHeadroomBytes: vramFree,
				VramTotalBytes:    &vramTotal,
				VramUsedBytes:     &vramUsed,
				VramFreeBytes:     &vramFree,
				MemoryPressure:    "normal",
			},
			Thermal: wire.SystemTelemetryThermal{State: "nominal"},
		},
	}

	// Register healthy remote peer "b" (5 ms).
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "b",
		DisplayName:     "Peer B",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.20:18100/v1",
		RTTMs:           5.0,
		LastSeenAt:      now,
		Telemetry:       healthyPeerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer b: %v", err)
	}

	// t=0 holds hysteresis, t=+6s migrates to "b".
	_, act0 := ctrl.RefreshComputeMeshOnce(context.Background())
	if act0.Kind != computemesh.YieldActionNone {
		t.Fatalf("t=0 expected hysteresis hold, got %+v", act0)
	}
	advance(6 * time.Second)
	_, act1 := ctrl.RefreshComputeMeshOnce(context.Background())
	if act1.Kind != computemesh.YieldActionMigrateToPeer || act1.TargetPeerID != "b" {
		t.Fatalf("t=+6s expected migrate_to_peer -> b, got %+v", act1)
	}

	// Add lexicographically earlier peer "a" with NaN RTT.
	// Neither Game-Mode migration nor mesh_status failover_target_id may switch to "a".
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "a",
		DisplayName:     "Peer A Invalid RTT",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.10:18100/v1",
		RTTMs:           math.NaN(),
		LastSeenAt:      clock(),
		Telemetry:       healthyPeerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer a: %v", err)
	}

	advance(2 * time.Second)
	_, act2 := ctrl.RefreshComputeMeshOnce(context.Background())
	if act2.Kind != computemesh.YieldActionNone || act2.TargetPeerID != "b" {
		t.Fatalf("invalid-RTT peer a hijacked Game-Mode migration from b: act=%+v status=%+v", act2, ctrl.GameModeController().Status())
	}
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	if got := status["failover_target_id"]; got != "b" {
		t.Fatalf("mesh_status failover_target_id = %q, want b (peer a has invalid RTT)", got)
	}

	// Give peer "a" a valid RTT, then remove "b" -> should switch cleanly to "a".
	ctrl.MeshRouter().UpdateTelemetry("a", healthyPeerSnap, 4.0)
	ctrl.MeshRouter().RemovePeer("b")
	advance(2 * time.Second)
	_, act3 := ctrl.RefreshComputeMeshOnce(context.Background())
	if act3.Kind != computemesh.YieldActionMigrateToPeer || act3.TargetPeerID != "a" {
		t.Fatalf("expected failover switch to healthy peer a after b removed, got %+v", act3)
	}

	// Advance clock past PeerStaleTTL (60s) without refreshing "a" -> "a" is stale.
	// Game-Mode must fall back to pause_background_models and mesh_status must advertise "".
	advance(65 * time.Second)
	_, act4 := ctrl.RefreshComputeMeshOnce(context.Background())
	if act4.Kind != computemesh.YieldActionPauseBackgroundModels || act4.TargetPeerID != "" {
		t.Fatalf("stale peer a remained selected instead of falling back to pause: act=%+v status=%+v", act4, ctrl.GameModeController().Status())
	}
	statusAfterStale, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status after stale: %v", err)
	}
	if got := statusAfterStale["failover_target_id"]; got != "" {
		t.Fatalf("mesh_status failover_target_id = %q for stale peer a, want empty", got)
	}
}

func TestComputeMeshStatusAtomicEndpointConsistencyAndCalmCooldownPeerLoss(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 28, 11, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	ctrl := NewLocalAiController("comp-mac-24gb")
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              30 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		Now:                           clock,
	})

	var fgMu sync.Mutex
	extGPU := 85.0
	fgCtx := computemesh.ForegroundContext{
		ProcessName:        "Cyberpunk2077",
		IsFullscreen:       true,
		ExternalGPUUtilPct: &extGPU,
		PreferredPeerID:    "nonexistent-stale-peer",
	}
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		fgMu.Lock()
		defer fgMu.Unlock()
		return fgCtx
	})

	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)

	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	peerSnap := wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:        vramTotal,
				UsedBytes:         vramUsed,
				FreeHeadroomBytes: vramFree,
				VramTotalBytes:    &vramTotal,
				VramUsedBytes:     &vramUsed,
				VramFreeBytes:     &vramFree,
				MemoryPressure:    "normal",
			},
			Thermal: wire.SystemTelemetryThermal{State: "nominal"},
		},
	}

	// Register peer-p with mDNS 10ms + Tailscale 249ms, then degrade mDNS to 251ms (> 250ms cap).
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-p",
		DisplayName:     "Peer P",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.60:18100/v1",
		RTTMs:           10.0,
		AltEndpoints: []computemesh.PeerEndpoint{
			{Source: computemesh.DiscoverySourceTailscale, URL: "http://100.64.0.60:18100/v1", RTTMs: 249.0},
		},
		LastSeenAt: now,
		Telemetry:  peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer peer-p: %v", err)
	}
	advance(2 * time.Second)
	ctrl.MeshRouter().UpdateTelemetry("peer-p", peerSnap, 251.0)

	// mesh_status must advertise Tailscale 249ms in BOTH the healthy peer row and failover_target_id.
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	if status["failover_target_id"] != "peer-p" {
		t.Fatalf("failover_target_id = %v, want peer-p", status["failover_target_id"])
	}
	peers := status["peers"].([]map[string]any)
	foundP := false
	for _, p := range peers {
		if p["id"] == "peer-p" {
			foundP = true
			if p["transport"] != string(computemesh.DiscoverySourceTailscale) || p["latency_ms"] != 249.0 || p["healthy"] != true {
				t.Fatalf("mesh_status peer-p row advertised stale/over-cap endpoint: %+v", p)
			}
		}
	}
	if !foundP {
		t.Fatalf("peer-p missing from mesh_status peers: %+v", peers)
	}

	// Custom invalid PreferredPeerID from probe must be overridden by router-eligible peer-p.
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
	advance(6 * time.Second)
	_, actMigrate := ctrl.RefreshComputeMeshOnce(context.Background())
	if actMigrate.Kind != computemesh.YieldActionMigrateToPeer || actMigrate.TargetPeerID != "peer-p" {
		t.Fatalf("expected migrate to router-eligible peer-p (ignoring nonexistent probe peer), got %+v", actMigrate)
	}

	// Pressure clears on the exact tick peer-p is removed -> FIRST calm cooldown tick must
	// immediately reconcile rerouted_peer_id to "" and emit pause_background_models.
	lowGPU := 5.0
	fgMu.Lock()
	fgCtx = computemesh.ForegroundContext{ProcessName: "Notes", IsFullscreen: false, ExternalGPUUtilPct: &lowGPU}
	fgMu.Unlock()
	ctrl.MeshRouter().RemovePeer("peer-p")
	advance(2 * time.Second)
	_, actCalmDrop := ctrl.RefreshComputeMeshOnce(context.Background())
	if actCalmDrop.Kind != computemesh.YieldActionPauseBackgroundModels || actCalmDrop.State != computemesh.YieldStateCooldown || actCalmDrop.TargetPeerID != "" {
		t.Fatalf("first calm cooldown tick did not immediately reconcile peer-p removal: %+v", actCalmDrop)
	}
	statusCooldown, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status during cooldown: %v", err)
	}
	gm := statusCooldown["game_mode"].(map[string]any)
	if gm["state"] != string(computemesh.YieldStateCooldown) || gm["rerouted_peer_id"] != "" || statusCooldown["failover_target_id"] != "" {
		t.Fatalf("first calm cooldown mesh_status retained dead rerouted_peer_id: gm=%+v failover=%v", gm, statusCooldown["failover_target_id"])
	}

	// Second calm cooldown tick must not emit a duplicate pause action.
	advance(5 * time.Second)
	_, actSecondCalm := ctrl.RefreshComputeMeshOnce(context.Background())
	if actSecondCalm.Kind != computemesh.YieldActionNone || actSecondCalm.State != computemesh.YieldStateCooldown || actSecondCalm.TargetPeerID != "" {
		t.Fatalf("second calm cooldown tick emitted duplicate action or stale target: %+v", actSecondCalm)
	}
}

func TestComputeMeshSetGameModeDisableDeliversResumeActionOnceOffLock(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	ctrl := NewLocalAiController("local-node")
	ctrl.SetStateDir(t.TempDir())
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:           true,
		EnterHoldDuration: 5 * time.Second,
		CooldownDuration:  30 * time.Second,
		Now:               clock,
	})

	var (
		actMu   sync.Mutex
		actions []computemesh.YieldAction
	)
	ctrl.SetOnYieldAction(func(act computemesh.YieldAction) {
		// Calling mesh_status and idempotent set_game_mode inside the callback verifies
		// neither ctrl.mu nor ctrl.persistMu is held when onYieldAction runs.
		if _, err := ctrl.Execute("mesh_status", nil); err != nil {
			t.Errorf("mesh_status inside onYieldAction failed: %v", err)
		}
		if act.Kind == computemesh.YieldActionResumeAfterCooldown && act.State == computemesh.YieldStateDisabled {
			if _, err := ctrl.Execute("set_game_mode", json.RawMessage(`{"enabled":false}`)); err != nil {
				t.Errorf("re-entrant set_game_mode(false) inside onYieldAction failed: %v", err)
			}
		}
		actMu.Lock()
		actions = append(actions, act)
		actMu.Unlock()
	})

	highGPU := 85.0
	var fgMu sync.Mutex
	fgCtx := computemesh.ForegroundContext{
		ProcessName:        "Cyberpunk2077",
		IsFullscreen:       true,
		ExternalGPUUtilPct: &highGPU,
	}
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		fgMu.Lock()
		defer fgMu.Unlock()
		return fgCtx
	})

	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)

	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-p",
		DisplayName:     "Peer P",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.65:18100/v1",
		RTTMs:           4.0,
		LastSeenAt:      now,
		Telemetry: wire.SystemTelemetrySnapshot{
			ObservedAt: now.Format(time.RFC3339),
			Hardware: wire.SystemTelemetryHardware{
				Architecture: "discrete",
				Memory: wire.SystemTelemetryMemory{
					TotalBytes:        vramTotal,
					UsedBytes:         vramUsed,
					FreeHeadroomBytes: vramFree,
					VramTotalBytes:    &vramTotal,
					VramUsedBytes:     &vramUsed,
					VramFreeBytes:     &vramFree,
					MemoryPressure:    "normal",
				},
				Thermal: wire.SystemTelemetryThermal{State: "nominal"},
			},
		},
	}); err != nil {
		t.Fatalf("UpsertPeer peer-p: %v", err)
	}

	// 1. Sustained pressure migrates to peer-p.
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
	advance(6 * time.Second)
	_, actMigrate := ctrl.RefreshComputeMeshOnce(context.Background())
	if actMigrate.Kind != computemesh.YieldActionMigrateToPeer || actMigrate.TargetPeerID != "peer-p" {
		t.Fatalf("expected migrate to peer-p, got %+v", actMigrate)
	}

	// 2. Pressure clears as peer-p is removed -> first calm cooldown tick pauses background models.
	lowGPU := 5.0
	fgMu.Lock()
	fgCtx = computemesh.ForegroundContext{ProcessName: "Notes", IsFullscreen: false, ExternalGPUUtilPct: &lowGPU}
	fgMu.Unlock()
	ctrl.MeshRouter().RemovePeer("peer-p")
	advance(2 * time.Second)
	_, actPause := ctrl.RefreshComputeMeshOnce(context.Background())
	if actPause.Kind != computemesh.YieldActionPauseBackgroundModels || actPause.State != computemesh.YieldStateCooldown {
		t.Fatalf("expected immediate pause on cooldown entry, got %+v", actPause)
	}

	// 3. Disabling Game-Mode via set_game_mode(false) MUST deliver resume_after_cooldown once off-lock.
	resp, err := ctrl.Execute("set_game_mode", json.RawMessage(`{"enabled":false}`))
	if err != nil {
		t.Fatalf("set_game_mode(false): %v", err)
	}
	if resp["enabled"] != false || resp["state"] != string(computemesh.YieldStateDisabled) {
		t.Fatalf("unexpected set_game_mode(false) response: %+v", resp)
	}

	// 4. Disabling again and ticking after +35s must NOT emit duplicate resume actions.
	if _, err := ctrl.Execute("set_game_mode", json.RawMessage(`{"enabled":false}`)); err != nil {
		t.Fatalf("second set_game_mode(false): %v", err)
	}
	advance(35 * time.Second)
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())

	actMu.Lock()
	got := append([]computemesh.YieldAction(nil), actions...)
	actMu.Unlock()
	if len(got) != 3 {
		t.Fatalf("expected 3 delivered yield actions [migrate, pause, resume], got %d: %+v", len(got), got)
	}
	if got[0].Kind != computemesh.YieldActionMigrateToPeer ||
		got[1].Kind != computemesh.YieldActionPauseBackgroundModels ||
		got[2].Kind != computemesh.YieldActionResumeAfterCooldown ||
		got[2].State != computemesh.YieldStateDisabled {
		t.Fatalf("unexpected delivered action sequence: %+v", got)
	}
}

type blockingTransitionSlogHandler struct {
	next          slog.Handler
	targetProcess string
	targetAction  string
	onHit         func()
	hitOnce       sync.Once
}

func (h *blockingTransitionSlogHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *blockingTransitionSlogHandler) Handle(ctx context.Context, rec slog.Record) error {
	if rec.Message == "compute_mesh.game_mode_transition" {
		var action, proc string
		rec.Attrs(func(a slog.Attr) bool {
			switch a.Key {
			case "action":
				action = a.Value.String()
			case "trigger_process":
				proc = a.Value.String()
			}
			return true
		})
		if action == h.targetAction && proc == h.targetProcess {
			h.hitOnce.Do(h.onHit)
		}
	}
	return h.next.Handle(ctx, rec)
}

func (h *blockingTransitionSlogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &blockingTransitionSlogHandler{
		next:          h.next.WithAttrs(attrs),
		targetProcess: h.targetProcess,
		targetAction:  h.targetAction,
		onHit:         h.onHit,
	}
}

func (h *blockingTransitionSlogHandler) WithGroup(name string) slog.Handler {
	return &blockingTransitionSlogHandler{
		next:          h.next.WithGroup(name),
		targetProcess: h.targetProcess,
		targetAction:  h.targetAction,
		onHit:         h.onHit,
	}
}

func TestComputeMeshConcurrentPauseAndDisableDeliversFIFOOrder(t *testing.T) {
	now := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	ctrl := NewLocalAiController("local-fifo")
	ctrl.SetStateDir(t.TempDir())
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:           true,
		EnterHoldDuration: 5 * time.Second,
		CooldownDuration:  30 * time.Second,
		Now:               clock,
	})

	const uniqueProc = "Cyberpunk2077-R6OrderTest"
	pauseLoggingEntered := make(chan struct{})
	releasePauseLogging := make(chan struct{})

	prevLogger := slog.Default()
	slog.SetDefault(slog.New(&blockingTransitionSlogHandler{
		next:          slog.NewTextHandler(io.Discard, nil),
		targetProcess: uniqueProc,
		targetAction:  string(computemesh.YieldActionPauseBackgroundModels),
		onHit: func() {
			close(pauseLoggingEntered)
			<-releasePauseLogging
		},
	}))
	defer slog.SetDefault(prevLogger)

	var (
		actMu   sync.Mutex
		actions []computemesh.YieldAction
	)
	ctrl.SetOnYieldAction(func(act computemesh.YieldAction) {
		if _, err := ctrl.Execute("mesh_status", nil); err != nil {
			t.Errorf("mesh_status inside onYieldAction failed: %v", err)
		}
		actMu.Lock()
		actions = append(actions, act)
		actMu.Unlock()
	})

	highGPU := 85.0
	var fgMu sync.Mutex
	fgCtx := computemesh.ForegroundContext{
		ProcessName:        uniqueProc,
		IsFullscreen:       true,
		ExternalGPUUtilPct: &highGPU,
	}
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		fgMu.Lock()
		defer fgMu.Unlock()
		return fgCtx
	})

	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)

	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-p",
		DisplayName:     "Peer P",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.66:18100/v1",
		RTTMs:           4.0,
		LastSeenAt:      now,
		Telemetry: wire.SystemTelemetrySnapshot{
			ObservedAt: now.Format(time.RFC3339),
			Hardware: wire.SystemTelemetryHardware{
				Architecture: "discrete",
				Memory: wire.SystemTelemetryMemory{
					TotalBytes:        vramTotal,
					UsedBytes:         vramUsed,
					FreeHeadroomBytes: vramFree,
					VramTotalBytes:    &vramTotal,
					VramUsedBytes:     &vramUsed,
					VramFreeBytes:     &vramFree,
					MemoryPressure:    "normal",
				},
				Thermal: wire.SystemTelemetryThermal{State: "nominal"},
			},
		},
	}); err != nil {
		t.Fatalf("UpsertPeer peer-p: %v", err)
	}

	// 1. Migrate to peer-p.
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
	advance(6 * time.Second)
	_, actMigrate := ctrl.RefreshComputeMeshOnce(context.Background())
	if actMigrate.Kind != computemesh.YieldActionMigrateToPeer || actMigrate.TargetPeerID != "peer-p" {
		t.Fatalf("expected migrate to peer-p, got %+v", actMigrate)
	}

	// 2. Clear pressure and remove peer-p; RefreshComputeMeshOnce will emit pause and block inside slog.Info.
	lowGPU := 5.0
	fgMu.Lock()
	fgCtx = computemesh.ForegroundContext{ProcessName: "Notes", IsFullscreen: false, ExternalGPUUtilPct: &lowGPU}
	fgMu.Unlock()
	ctrl.MeshRouter().RemovePeer("peer-p")
	advance(2 * time.Second)

	refreshDone := make(chan computemesh.YieldAction, 1)
	go func() {
		_, act := ctrl.RefreshComputeMeshOnce(context.Background())
		refreshDone <- act
	}()

	select {
	case <-pauseLoggingEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RefreshComputeMeshOnce pause dispatch")
	}

	// 3. While RefreshComputeMeshOnce is paused mid-dispatch, concurrently disable Game-Mode.
	disableDone := make(chan error, 1)
	go func() {
		_, err := ctrl.Execute("set_game_mode", json.RawMessage(`{"enabled":false}`))
		disableDone <- err
	}()

	select {
	case err := <-disableDone:
		if err != nil {
			t.Fatalf("concurrent set_game_mode(false) failed: %v", err)
		}
	case <-time.After(3 * time.Second):
		close(releasePauseLogging)
		t.Fatal("concurrent set_game_mode(false) blocked while RefreshComputeMeshOnce paused off-lock")
	}

	close(releasePauseLogging)
	select {
	case actPause := <-refreshDone:
		if actPause.Kind != computemesh.YieldActionPauseBackgroundModels {
			t.Fatalf("expected pause action from RefreshComputeMeshOnce, got %+v", actPause)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RefreshComputeMeshOnce completion")
	}

	// 4. Advance +35s and tick again -> must stay disabled/resumed with no duplicate resume.
	advance(35 * time.Second)
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())

	actMu.Lock()
	got := append([]computemesh.YieldAction(nil), actions...)
	actMu.Unlock()
	if len(got) != 3 {
		t.Fatalf("expected 3 FIFO actions [migrate, pause, resume], got %d: %+v", len(got), got)
	}
	if got[0].Kind != computemesh.YieldActionMigrateToPeer ||
		got[1].Kind != computemesh.YieldActionPauseBackgroundModels ||
		got[2].Kind != computemesh.YieldActionResumeAfterCooldown ||
		got[2].State != computemesh.YieldStateDisabled {
		t.Fatalf("out-of-order yield action delivery (want [migrate, pause, resume]): %+v", got)
	}
}

func TestComputeMeshFutureNewcomerNeverPromotesViaSnapshotRoundTrip(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	ctrl := NewLocalAiController("comp-mac-24gb")
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              30 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		Now:                           clock,
	})

	extGPU := 85.0
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		return computemesh.ForegroundContext{
			ProcessName:        "Cyberpunk2077",
			IsFullscreen:       true,
			ExternalGPUUtilPct: &extGPU,
		}
	})
	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)

	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	peerSnap := wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:        vramTotal,
				UsedBytes:         vramUsed,
				FreeHeadroomBytes: vramFree,
				VramTotalBytes:    &vramTotal,
				VramUsedBytes:     &vramUsed,
				VramFreeBytes:     &vramFree,
				MemoryPressure:    "normal",
			},
			Thermal: wire.SystemTelemetryThermal{State: "nominal"},
		},
	}

	// Upsert a brand-new remote peer with a future LastSeenAt (+30s) and valid 9ms RTT.
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "future-peer",
		DisplayName:     "Future Peer",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.250:18100/v1",
		RTTMs:           9.0,
		RTTMeasuredAt:   clock(),
		LastSeenAt:      clock().Add(30 * time.Second),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer future-peer: %v", err)
	}

	// SnapshotPeers must NOT contain the rejected future newcomer, so re-upserting snapshots at +1s
	// cannot promote it into a live peer or cause Game-Mode to migrate to it.
	advance(time.Second)
	for _, snapPeer := range ctrl.MeshRouter().SnapshotPeers() {
		if snapPeer.PeerID == "future-peer" {
			t.Fatalf("future newcomer appeared in SnapshotPeers: %+v", snapPeer)
		}
		if err := ctrl.MeshRouter().UpsertPeer(snapPeer.PeerNode); err != nil {
			t.Fatalf("UpsertPeer round-trip %s: %v", snapPeer.PeerID, err)
		}
	}

	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
	advance(6 * time.Second)
	_, act := ctrl.RefreshComputeMeshOnce(context.Background())
	if act.Kind != computemesh.YieldActionPauseBackgroundModels || act.TargetPeerID != "" {
		t.Fatalf("Game-Mode migrated to rejected future newcomer instead of pausing locally: %+v", act)
	}
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	if got := status["failover_target_id"]; got != "" {
		t.Fatalf("mesh_status failover_target_id = %q, want empty", got)
	}
}

func TestComputeMeshR9LiveBatchPinningAndEventTimeInvalidation(t *testing.T) {
	t.Parallel()

	t0 := time.Date(2026, 12, 28, 17, 0, 0, 0, time.UTC)
	now := t0
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	setNow := func(ts time.Time) {
		clockMu.Lock()
		now = ts
		clockMu.Unlock()
	}

	ctrl := NewLocalAiController("comp-mac-24gb")
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              30 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		Now:                           clock,
	})

	extGPU := 85.0
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		return computemesh.ForegroundContext{
			ProcessName:        "Cyberpunk2077",
			IsFullscreen:       true,
			ExternalGPUUtilPct: &extGPU,
		}
	})
	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)

	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	peerSnap := wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:        vramTotal,
				UsedBytes:         vramUsed,
				FreeHeadroomBytes: vramFree,
				VramTotalBytes:    &vramTotal,
				VramUsedBytes:     &vramUsed,
				VramFreeBytes:     &vramFree,
				MemoryPressure:    "normal",
			},
			Thermal: wire.SystemTelemetryThermal{State: "nominal"},
		},
	}

	// 1. P2-1: single batch at t0 with live 500ms A + explicit 500ms A@t0 + 64 live 600ms URLs.
	urlA := "http://100.64.30.1:18100/v1"
	alts := make([]computemesh.PeerEndpoint, 0, 65)
	alts = append(alts, computemesh.PeerEndpoint{
		Source:     computemesh.DiscoverySourceTailscale,
		URL:        urlA,
		RTTMs:      500.0,
		MeasuredAt: t0,
	})
	for i := 1; i <= 64; i++ {
		alts = append(alts, computemesh.PeerEndpoint{
			Source: computemesh.DiscoverySourceTailscale,
			URL:    "http://100.64.31." + itoaSmall(i) + ":18100/v1",
			RTTMs:  600.0,
		})
	}
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-batch",
		DisplayName:     "Batch Peer",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           500.0,
		AltEndpoints:    alts,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer batch: %v", err)
	}
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())

	// At +1s, stale explicit 9ms A@t0 must NOT become eligible or attract Game-Mode migration.
	setNow(t0.Add(time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-batch",
		DisplayName:     "Batch Peer",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           9.0,
		RTTMeasuredAt:   t0,
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer stale A@t0: %v", err)
	}
	if _, ok := ctrl.MeshRouter().SelectFailoverPeer(); ok {
		t.Fatal("stale 9ms A@t0 became failover target after 65-key live batch")
	}

	// 2. P2-3: explicit +1s invalidation delivered at +4s must allow genuinely newer +3s 9ms sample at +5s,
	// letting Game-Mode migrate cleanly instead of pausing locally.
	setNow(t0.Add(4 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-batch",
		DisplayName:     "Batch Peer",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           -1.0,
		RTTMeasuredAt:   t0.Add(time.Second),
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer +1s invalid at +4s: %v", err)
	}
	setNow(t0.Add(5 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-batch",
		DisplayName:     "Batch Peer",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           9.0,
		RTTMeasuredAt:   t0.Add(3 * time.Second),
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer +3s valid at +5s: %v", err)
	}
	setNow(t0.Add(6 * time.Second))
	_, act := ctrl.RefreshComputeMeshOnce(context.Background())
	if act.Kind != computemesh.YieldActionMigrateToPeer || act.TargetPeerID != "peer-batch" {
		t.Fatalf("Game-Mode failed to migrate to peer-batch with genuine +3s valid RTT: %+v", act)
	}
}

func itoaSmall(n int) string {
	if n < 10 {
		return string(rune('0' + n))
	}
	return string([]rune{rune('0' + n/10), rune('0' + n%10)})
}

func TestComputeMeshR10SnapshotInvalidationDedupAndOmissionSafety(t *testing.T) {
	t.Parallel()

	t0 := time.Date(2026, 12, 28, 18, 0, 0, 0, time.UTC)
	now := t0
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	setNow := func(ts time.Time) {
		clockMu.Lock()
		now = ts
		clockMu.Unlock()
	}

	ctrl := NewLocalAiController("comp-mac-24gb")
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              30 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		Now:                           clock,
	})

	extGPU := 85.0
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		return computemesh.ForegroundContext{
			ProcessName:        "Cyberpunk2077",
			IsFullscreen:       true,
			ExternalGPUUtilPct: &extGPU,
		}
	})
	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)

	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	peerSnap := wire.SystemTelemetrySnapshot{
		ObservedAt: now.Format(time.RFC3339),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:        vramTotal,
				UsedBytes:         vramUsed,
				FreeHeadroomBytes: vramFree,
				VramTotalBytes:    &vramTotal,
				VramUsedBytes:     &vramUsed,
				VramFreeBytes:     &vramFree,
				MemoryPressure:    "normal",
			},
			Thermal: wire.SystemTelemetryThermal{State: "nominal"},
		},
	}

	urlA := "http://100.64.50.1:18100/v1"
	urlB := "http://192.168.50.1:18100/v1"

	// P2-4: Save B-only t0 snapshot, add A@+2s on t0 heartbeat, replay B-only t0 at +3s -> Game-Mode MUST still migrate!
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r10",
		DisplayName:     "Peer R10",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     urlB,
		RTTMs:           500.0,
		RTTMeasuredAt:   t0,
		LastSeenAt:      t0,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer B-only t0: %v", err)
	}
	var savedBOnly computemesh.PeerNode
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r10" {
			savedBOnly = p.PeerNode
		}
	}
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())

	setNow(t0.Add(2 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r10",
		DisplayName:     "Peer R10",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     urlB,
		RTTMs:           500.0,
		RTTMeasuredAt:   t0,
		AltEndpoints: []computemesh.PeerEndpoint{
			{Source: computemesh.DiscoverySourceTailscale, URL: urlA, RTTMs: 9.0, MeasuredAt: t0.Add(2 * time.Second)},
		},
		LastSeenAt: t0,
		Telemetry:  peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer add A@+2s: %v", err)
	}
	setNow(t0.Add(3 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(savedBOnly); err != nil {
		t.Fatalf("UpsertPeer replay savedBOnly: %v", err)
	}
	setNow(t0.Add(6 * time.Second))
	_, actMigrate := ctrl.RefreshComputeMeshOnce(context.Background())
	if actMigrate.Kind != computemesh.YieldActionMigrateToPeer || actMigrate.TargetPeerID != "peer-r10" {
		t.Fatalf("P2-4: expected Game-Mode migration to peer-r10 after B-only t0 replay, got %+v", actMigrate)
	}

	// P2-3: Rejected older heartbeat (+1s) carrying newer explicit invalidation (-1ms @ +7s) must pause Game-Mode!
	setNow(t0.Add(8 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r10",
		DisplayName:     "Peer R10",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     urlB,
		RTTMs:           500.0,
		RTTMeasuredAt:   t0.Add(6 * time.Second),
		LastSeenAt:      t0.Add(6 * time.Second),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer advance hb to +6s: %v", err)
	}
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r10",
		DisplayName:     "Peer R10",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           9.0,
		RTTMeasuredAt:   t0.Add(6 * time.Second),
		LastSeenAt:      t0.Add(6 * time.Second),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer A@+6s: %v", err)
	}
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r10",
		DisplayName:     "Peer R10 Stale",
		Online:          false,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           -1.0,
		RTTMeasuredAt:   t0.Add(7 * time.Second),
		LastSeenAt:      t0.Add(time.Second),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer rejected +1s hb with +7s invalidation: %v", err)
	}
	_, actPause := ctrl.RefreshComputeMeshOnce(context.Background())
	if actPause.Kind != computemesh.YieldActionPauseBackgroundModels || actPause.TargetPeerID != "" {
		t.Fatalf("P2-3: expected Game-Mode pause after +7s invalidation on rejected +1s hb, got %+v", actPause)
	}

	// P2-1 Repro A: Reimport SnapshotPeers() at +10s (heartbeat +10s, invalidAt +7s) then deliver valid +9s at +11s -> Game-Mode migrates!
	setNow(t0.Add(10 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r10",
		DisplayName:     "Peer R10",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           -1.0,
		RTTMeasuredAt:   t0.Add(7 * time.Second),
		LastSeenAt:      t0.Add(10 * time.Second),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer +10s hb with +7s invalid: %v", err)
	}
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r10" {
			if err := ctrl.MeshRouter().UpsertPeer(p.PeerNode); err != nil {
				t.Fatalf("UpsertPeer reimport snapshot: %v", err)
			}
		}
	}
	setNow(t0.Add(11 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r10",
		DisplayName:     "Peer R10",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     urlA,
		RTTMs:           9.0,
		RTTMeasuredAt:   t0.Add(9 * time.Second),
		LastSeenAt:      t0.Add(11 * time.Second),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer valid +9s at +11s: %v", err)
	}
	_, actRecover := ctrl.RefreshComputeMeshOnce(context.Background())
	if actRecover.Kind != computemesh.YieldActionMigrateToPeer || actRecover.TargetPeerID != "peer-r10" {
		t.Fatalf("P2-1: expected Game-Mode recovery with +9s valid RTT after snapshot reimport, got %+v", actRecover)
	}
}
