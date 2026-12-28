package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"strings"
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

func TestComputeMeshR11StaleAndFutureHeartbeatsNeverHijackGameMode(t *testing.T) {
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

	// Register healthy peer at t0 and save snapshot.
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r11",
		DisplayName:     "Peer R11",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     "http://100.64.50.1:18100/v1",
		RTTMs:           9.0,
		LastSeenAt:      t0,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer t0: %v", err)
	}
	var savedT0 computemesh.PeerNode
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r11" {
			savedT0 = p.PeerNode
		}
	}

	// Control: at +6s, Game-Mode migrates cleanly to healthy peer-r11.
	_, actHold := ctrl.RefreshComputeMeshOnce(context.Background())
	if actHold.Kind != computemesh.YieldActionNone {
		t.Fatalf("t=0 expected hysteresis hold, got %+v", actHold)
	}
	setNow(t0.Add(6 * time.Second))
	_, actMigrate := ctrl.RefreshComputeMeshOnce(context.Background())
	if actMigrate.Kind != computemesh.YieldActionMigrateToPeer || actMigrate.TargetPeerID != "peer-r11" {
		t.Fatalf("expected initial migration to peer-r11, got %+v", actMigrate)
	}

	// Mark peer-r11 offline at +10s -> Game-Mode pauses locally.
	setNow(t0.Add(10 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r11",
		DisplayName:     "Peer R11 Offline",
		Online:          false,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     "http://100.64.50.1:18100/v1",
		RTTMs:           9.0,
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer offline: %v", err)
	}
	_, actPause := ctrl.RefreshComputeMeshOnce(context.Background())
	if actPause.Kind != computemesh.YieldActionPauseBackgroundModels || actPause.TargetPeerID != "" {
		t.Fatalf("expected pause after peer-r11 went offline, got %+v", actPause)
	}

	// Replaying stale savedT0 OR submitting future (+1h) healthy upsert must NOT revive peer-r11.
	setNow(t0.Add(12 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(savedT0); err != nil {
		t.Fatalf("UpsertPeer savedT0: %v", err)
	}
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r11",
		DisplayName:     "Peer R11 Future",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceTailscale,
		EndpointURL:     "http://100.64.50.1:18100/v1",
		RTTMs:           2.0,
		LastSeenAt:      clock().Add(time.Hour),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer future: %v", err)
	}
	_, actStayPaused := ctrl.RefreshComputeMeshOnce(context.Background())
	if actStayPaused.Kind != computemesh.YieldActionNone || actStayPaused.TargetPeerID != "" {
		t.Fatalf("stale or future heartbeat hijacked paused Game-Mode: %+v", actStayPaused)
	}
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	if got := status["failover_target_id"]; got != "" {
		t.Fatalf("mesh_status failover_target_id = %q after stale/future replay, want empty", got)
	}

	// Control recovery: genuine live UpdateTelemetry at +14s restores failover and Game-Mode migration.
	setNow(t0.Add(14 * time.Second))
	ctrl.MeshRouter().UpdateTelemetry("peer-r11", peerSnap, 4.0)
	_, actRecover := ctrl.RefreshComputeMeshOnce(context.Background())
	if actRecover.Kind != computemesh.YieldActionMigrateToPeer || actRecover.TargetPeerID != "peer-r11" {
		t.Fatalf("expected recovery migration to peer-r11 after live telemetry, got %+v", actRecover)
	}
}

func TestComputeMeshR12SnapshotBoundedLastSeenAndEqualTimestampStability(t *testing.T) {
	t.Parallel()

	t0 := time.Date(2026, 12, 28, 21, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	cur := t0
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return cur
	}
	setNow := func(next time.Time) {
		mu.Lock()
		cur = next
		mu.Unlock()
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
		ObservedAt: t0.Format(time.RFC3339),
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
		ObservedAt: t0.Format(time.RFC3339),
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
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r12",
		DisplayName:     "Peer R12",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.12:18100/v1",
		RTTMs:           11.0,
		AltEndpoints: []computemesh.PeerEndpoint{
			{Source: computemesh.DiscoverySourceTailscale, URL: "http://100.64.50.12:18100/v1", RTTMs: 9.0},
		},
		LastSeenAt: t0,
		Telemetry:  peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer t0: %v", err)
	}

	// Trigger initial Game-Mode migration cleanly at +6s.
	_, actHold := ctrl.RefreshComputeMeshOnce(context.Background())
	if actHold.Kind != computemesh.YieldActionNone {
		t.Fatalf("t=0 expected hysteresis hold, got %+v", actHold)
	}
	setNow(t0.Add(6 * time.Second))
	_, actMigrate := ctrl.RefreshComputeMeshOnce(context.Background())
	if actMigrate.Kind != computemesh.YieldActionMigrateToPeer || actMigrate.TargetPeerID != "peer-r12" {
		t.Fatalf("expected initial migration to peer-r12, got %+v", actMigrate)
	}

	// At +59s, degrade primary mDNS to 500ms while untouched TS 9ms remains at t0.
	setNow(t0.Add(59 * time.Second))
	ctrl.MeshRouter().UpdateTelemetry("peer-r12", peerSnap, 500.0)
	var savedPeerSnap computemesh.PeerNode
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r12" {
			savedPeerSnap = p.PeerNode
		}
	}
	meshPeers, _ := ctrl.MeshRouter().SnapshotMeshStatus()
	var savedMeshSnap computemesh.PeerNode
	for _, p := range meshPeers {
		if p.PeerID == "peer-r12" {
			savedMeshSnap = p.PeerNode
		}
	}
	if !savedPeerSnap.LastSeenAt.Equal(t0) || !savedMeshSnap.LastSeenAt.Equal(t0) {
		t.Fatalf("expected exported LastSeenAt bounded to t0 (%v), got peer=%v mesh=%v", t0, savedPeerSnap.LastSeenAt, savedMeshSnap.LastSeenAt)
	}

	// At +61s, untouched TS 9ms expires -> Game Mode pauses locally.
	setNow(t0.Add(61 * time.Second))
	_, actPause := ctrl.RefreshComputeMeshOnce(context.Background())
	if actPause.Kind != computemesh.YieldActionPauseBackgroundModels || actPause.TargetPeerID != "" {
		t.Fatalf("expected pause at +61s when TS 9ms expired, got %+v", actPause)
	}

	// Remove + reimport BOTH saved +59s snapshots at +61s must NOT migrate Game Mode.
	for _, tc := range []struct {
		name string
		node computemesh.PeerNode
	}{
		{name: "SnapshotPeers", node: savedPeerSnap},
		{name: "SnapshotMeshStatus", node: savedMeshSnap},
	} {
		ctrl.MeshRouter().RemovePeer("peer-r12")
		if err := ctrl.MeshRouter().UpsertPeer(tc.node); err != nil {
			t.Fatalf("%s reimport: %v", tc.name, err)
		}
		_, actAfter := ctrl.RefreshComputeMeshOnce(context.Background())
		if actAfter.Kind != computemesh.YieldActionNone || actAfter.TargetPeerID != "" {
			t.Fatalf("%s reimport hijacked paused Game-Mode at +61s: %+v", tc.name, actAfter)
		}
		status, err := ctrl.Execute("mesh_status", nil)
		if err != nil {
			t.Fatalf("mesh_status after %s reimport: %v", tc.name, err)
		}
		if got := status["failover_target_id"]; got != "" {
			t.Fatalf("%s reimport failover_target_id = %q, want empty", tc.name, got)
		}
	}

	// Equal-timestamp explicit UpsertPeer stability: fresh t1 valid cannot be corrupted by same-t1 invalid.
	t1 := t0.Add(70 * time.Second)
	setNow(t1)
	freshValid := computemesh.PeerNode{
		PeerID:          "peer-r12-eq",
		DisplayName:     "Peer R12 Eq",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.13:18100/v1",
		RTTMs:           8.0,
		LastSeenAt:      t1,
		Telemetry:       peerSnap,
	}
	if err := ctrl.MeshRouter().UpsertPeer(freshValid); err != nil {
		t.Fatalf("UpsertPeer freshValid: %v", err)
	}
	sameTSInvalid := freshValid
	sameTSInvalid.RTTInvalid = true
	sameTSInvalid.RTTMs = -1
	if err := ctrl.MeshRouter().UpsertPeer(sameTSInvalid); err != nil {
		t.Fatalf("UpsertPeer sameTSInvalid: %v", err)
	}
	_, actEqMigrate := ctrl.RefreshComputeMeshOnce(context.Background())
	if actEqMigrate.Kind != computemesh.YieldActionMigrateToPeer || actEqMigrate.TargetPeerID != "peer-r12-eq" {
		t.Fatalf("same-timestamp invalid corrupted healthy failover peer: %+v", actEqMigrate)
	}

	// Strictly newer (+1s) invalidation pauses cleanly, and replay of t1 valid cannot revive it.
	setNow(t1.Add(time.Second))
	newerInvalid := sameTSInvalid
	newerInvalid.LastSeenAt = t1.Add(time.Second)
	if err := ctrl.MeshRouter().UpsertPeer(newerInvalid); err != nil {
		t.Fatalf("UpsertPeer newerInvalid: %v", err)
	}
	_, actEqPause := ctrl.RefreshComputeMeshOnce(context.Background())
	if actEqPause.Kind != computemesh.YieldActionPauseBackgroundModels {
		t.Fatalf("expected pause after +1s invalidation, got %+v", actEqPause)
	}
	if err := ctrl.MeshRouter().UpsertPeer(freshValid); err != nil {
		t.Fatalf("UpsertPeer replay freshValid: %v", err)
	}
	_, actStay := ctrl.RefreshComputeMeshOnce(context.Background())
	if actStay.Kind != computemesh.YieldActionNone || actStay.TargetPeerID != "" {
		t.Fatalf("stale t1 valid replay hijacked paused Game-Mode: %+v", actStay)
	}
}

func TestComputeMeshR13NestedRewindRecencyAndDirectRewoundOfflineYield(t *testing.T) {
	t.Parallel()

	t0 := time.Date(2026, 12, 28, 22, 40, 0, 0, time.UTC)
	var mu sync.Mutex
	cur := t0.Add(-315 * time.Second)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return cur
	}
	setNow := func(next time.Time) {
		mu.Lock()
		cur = next
		mu.Unlock()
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
		ObservedAt: t0.Format(time.RFC3339),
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
		ObservedAt: t0.Format(time.RFC3339),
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

	// P2-1 end-to-end: 64 explicit heartbeats (-315..0), rewind -7200, expire -7139,
	// save healthy -7138, supersede offline -7130, rewind -14400, expire -14339,
	// replay -7138 at -7138 catch-up -> Game Mode must NOT migrate!
	for sec := -315; sec <= 0; sec += 5 {
		ts := t0.Add(time.Duration(sec) * time.Second)
		setNow(ts)
		if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
			PeerID:          "peer-r13-nested",
			DisplayName:     "Peer R13 Nested",
			Online:          true,
			DiscoverySource: computemesh.DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.50.30:18100/v1",
			RTTMs:           8.0,
			LastSeenAt:      ts,
			Telemetry:       peerSnap,
		}); err != nil {
			t.Fatalf("UpsertPeer sec=%d: %v", sec, err)
		}
	}
	setNow(t0.Add(-7200 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()
	setNow(t0.Add(-7139 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()

	setNow(t0.Add(-7138 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r13-nested",
		DisplayName:     "Healthy-7138",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.30:18100/v1",
		RTTMs:           8.0,
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer -7138: %v", err)
	}
	var saved7138 computemesh.PeerNode
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r13-nested" {
			saved7138 = p.PeerNode
		}
	}

	setNow(t0.Add(-7130 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r13-nested",
		DisplayName:     "Offline-7130",
		Online:          false,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.30:18100/v1",
		RTTMs:           8.0,
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer offline -7130: %v", err)
	}

	setNow(t0.Add(-14400 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()
	setNow(t0.Add(-14339 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()

	setNow(t0.Add(-7138 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(saved7138); err != nil {
		t.Fatalf("replay saved7138: %v", err)
	}
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
	setNow(t0.Add(-7132 * time.Second))
	_, actNested := ctrl.RefreshComputeMeshOnce(context.Background())
	if actNested.Kind == computemesh.YieldActionMigrateToPeer || actNested.TargetPeerID != "" {
		t.Fatalf("replayed -7138 hijacked Game-Mode migration: %+v", actNested)
	}
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	if got := status["failover_target_id"]; got != "" {
		t.Fatalf("mesh_status failover_target_id = %q after nested -7138 replay, want empty", got)
	}

	// P2-2 end-to-end: healthy peer at t0 migrating Game Mode -> rewind directly to -7200
	// -> very first call at -7200 upserts offline stamped -7200 -> Game Mode pauses!
	ctrl.MeshRouter().RemovePeer("peer-r13-nested")
	setNow(t0)
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r13-rewound",
		DisplayName:     "Healthy-T0",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.31:18100/v1",
		RTTMs:           7.0,
		LastSeenAt:      t0,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer peer-r13-rewound: %v", err)
	}
	setNow(t0.Add(6 * time.Second))
	_, actMig := ctrl.RefreshComputeMeshOnce(context.Background())
	if actMig.Kind != computemesh.YieldActionMigrateToPeer || actMig.TargetPeerID != "peer-r13-rewound" {
		t.Fatalf("expected migration to peer-r13-rewound, got %+v", actMig)
	}

	rewound := t0.Add(-7200 * time.Second)
	setNow(rewound)
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r13-rewound",
		DisplayName:     "Offline-Rewound",
		Online:          false,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.31:18100/v1",
		RTTMs:           7.0,
		LastSeenAt:      rewound,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer direct rewound offline -7200: %v", err)
	}
	_, actPause := ctrl.RefreshComputeMeshOnce(context.Background())
	if actPause.Kind != computemesh.YieldActionPauseBackgroundModels || actPause.TargetPeerID != "" {
		t.Fatalf("expected Game-Mode pause after direct rewound offline -7200, got %+v", actPause)
	}

	// Duplicate healthy -7200 replay right after stays rejected.
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r13-rewound",
		DisplayName:     "Healthy-Dup-7200",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.31:18100/v1",
		RTTMs:           7.0,
		LastSeenAt:      rewound,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer duplicate healthy -7200: %v", err)
	}
	_, actStayPaused := ctrl.RefreshComputeMeshOnce(context.Background())
	if actStayPaused.Kind != computemesh.YieldActionNone || actStayPaused.TargetPeerID != "" {
		t.Fatalf("equal-stamp healthy -7200 hijacked paused Game-Mode: %+v", actStayPaused)
	}
}

func TestComputeMeshR14InternalRollbackAnchorsAndNoSyntheticEviction(t *testing.T) {
	t.Parallel()

	t0 := time.Date(2026, 12, 28, 23, 50, 0, 0, time.UTC)
	var mu sync.Mutex
	cur := t0
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return cur
	}
	setNow := func(next time.Time) {
		mu.Lock()
		cur = next
		mu.Unlock()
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
		ObservedAt: t0.Format(time.RFC3339),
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
		ObservedAt: t0.Format(time.RFC3339),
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

	// P2-1 end-to-end: healthy peer at t0, save snapshot at -7200 (must keep genuine LastSeenAt=t0),
	// supersede offline -7199, rewind -14400, expire -14339, replay saved snapshot at -7200 -> NO migration!
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r14-p21",
		DisplayName:     "Healthy-T0",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.40:18100/v1",
		RTTMs:           6.0,
		LastSeenAt:      t0,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer t0: %v", err)
	}
	setNow(t0.Add(-7200 * time.Second))
	var savedRewind computemesh.PeerNode
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r14-p21" {
			savedRewind = p.PeerNode
		}
	}
	if !savedRewind.LastSeenAt.Equal(t0) {
		t.Fatalf("rewind snapshot exported synthetic LastSeenAt=%v, want genuine %v", savedRewind.LastSeenAt, t0)
	}

	setNow(t0.Add(-7199 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r14-p21",
		DisplayName:     "Offline-7199",
		Online:          false,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.40:18100/v1",
		RTTMs:           6.0,
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer offline -7199: %v", err)
	}
	setNow(t0.Add(-14400 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()
	setNow(t0.Add(-14339 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()

	setNow(t0.Add(-7200 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(savedRewind); err != nil {
		t.Fatalf("replay savedRewind: %v", err)
	}
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
	setNow(t0.Add(-7194 * time.Second))
	_, actP21 := ctrl.RefreshComputeMeshOnce(context.Background())
	if actP21.Kind == computemesh.YieldActionMigrateToPeer || actP21.TargetPeerID != "" {
		t.Fatalf("P2-1 replay hijacked Game-Mode migration: %+v", actP21)
	}

	// P2-2 end-to-end: 64 real beats (-315 healthy + -310..0 offline), observe -7200/-7139/-14400,
	// replay healthy -315 at -315 -> Game Mode must NOT migrate!
	ctrl.MeshRouter().RemovePeer("peer-r14-p21")
	setNow(t0.Add(-315 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r14-p22",
		DisplayName:     "Healthy-315",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.41:18100/v1",
		RTTMs:           5.0,
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer -315: %v", err)
	}
	var saved315 computemesh.PeerNode
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r14-p22" {
			saved315 = p.PeerNode
		}
	}
	for sec := -310; sec <= 0; sec += 5 {
		ts := t0.Add(time.Duration(sec) * time.Second)
		setNow(ts)
		if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
			PeerID:          "peer-r14-p22",
			DisplayName:     "Offline",
			Online:          false,
			DiscoverySource: computemesh.DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.50.41:18100/v1",
			RTTMs:           5.0,
			LastSeenAt:      ts,
			Telemetry:       peerSnap,
		}); err != nil {
			t.Fatalf("UpsertPeer offline %d: %v", sec, err)
		}
	}
	setNow(t0.Add(-7200 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()
	setNow(t0.Add(-7139 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()
	setNow(t0.Add(-14400 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()

	setNow(t0.Add(-315 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(saved315); err != nil {
		t.Fatalf("replay saved315: %v", err)
	}
	_, actP22 := ctrl.RefreshComputeMeshOnce(context.Background())
	if actP22.Kind == computemesh.YieldActionMigrateToPeer || actP22.TargetPeerID != "" {
		t.Fatalf("P2-2 replay of -315 hijacked Game-Mode migration: %+v", actP22)
	}
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	if got := status["failover_target_id"]; got != "" {
		t.Fatalf("mesh_status failover_target_id = %q after -315 replay, want empty", got)
	}
}

func TestComputeMeshR15CrossRewindSnapshotAndImmutableCutoffSeq(t *testing.T) {
	t.Parallel()

	t0 := time.Date(2026, 12, 29, 1, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	cur := t0
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return cur
	}
	setNow := func(next time.Time) {
		mu.Lock()
		cur = next
		mu.Unlock()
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
		ObservedAt: t0.Format(time.RFC3339),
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
		ObservedAt: t0.Format(time.RFC3339),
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

	// P2-1 end-to-end (Repro B): mDNS 10ms + TS 9ms at t0, rewind -7200, UpdateTelemetry(500ms) at -7141,
	// save SnapshotMeshStatus at -7141, verify no failover at -7139, RemovePeer + reimport -> NO Game-Mode migration!
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r15-cross",
		DisplayName:     "Peer R15 Cross",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.50:18100/v1",
		RTTMs:           10.0,
		AltEndpoints: []computemesh.PeerEndpoint{
			{Source: computemesh.DiscoverySourceTailscale, URL: "http://100.64.50.50:18100/v1", RTTMs: 9.0},
		},
		LastSeenAt: t0,
		Telemetry:  peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer t0: %v", err)
	}
	setNow(t0.Add(-7200 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()

	setNow(t0.Add(-7141 * time.Second))
	ctrl.MeshRouter().UpdateTelemetry("peer-r15-cross", peerSnap, 500.0)
	meshPeers, _ := ctrl.MeshRouter().SnapshotMeshStatus()
	var savedCross computemesh.PeerNode
	for _, p := range meshPeers {
		if p.PeerID == "peer-r15-cross" {
			savedCross = p.PeerNode
		}
	}

	setNow(t0.Add(-7139 * time.Second))
	ctrl.MeshRouter().RemovePeer("peer-r15-cross")
	if err := ctrl.MeshRouter().UpsertPeer(savedCross); err != nil {
		t.Fatalf("reimport savedCross: %v", err)
	}
	_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
	setNow(t0.Add(-7133 * time.Second))
	_, actCross := ctrl.RefreshComputeMeshOnce(context.Background())
	if actCross.Kind == computemesh.YieldActionMigrateToPeer || actCross.TargetPeerID != "" {
		t.Fatalf("P2-1 cross-rewind reimport hijacked Game-Mode: %+v", actCross)
	}

	// P2-2 end-to-end: offline at t0 (seq 1), healthy -320 (seq 2), offline -315..-5 (seq 3..65),
	// observe -7200 then t0 catch-up, replay -320 at -320 -> NO Game-Mode migration!
	ctrl.MeshRouter().RemovePeer("peer-r15-cross")
	setNow(t0)
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r15-seq",
		DisplayName:     "Offline-T0",
		Online:          false,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.51:18100/v1",
		RTTMs:           5.0,
		LastSeenAt:      t0,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer offline t0: %v", err)
	}
	setNow(t0.Add(-320 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-r15-seq",
		DisplayName:     "Healthy-320",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.51:18100/v1",
		RTTMs:           5.0,
		LastSeenAt:      clock(),
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer healthy -320: %v", err)
	}
	var saved320 computemesh.PeerNode
	for _, p := range ctrl.MeshRouter().SnapshotPeers() {
		if p.PeerID == "peer-r15-seq" {
			saved320 = p.PeerNode
		}
	}
	for sec := -315; sec <= -5; sec += 5 {
		ts := t0.Add(time.Duration(sec) * time.Second)
		setNow(ts)
		if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
			PeerID:          "peer-r15-seq",
			DisplayName:     "Offline",
			Online:          false,
			DiscoverySource: computemesh.DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.50.51:18100/v1",
			RTTMs:           5.0,
			LastSeenAt:      ts,
			Telemetry:       peerSnap,
		}); err != nil {
			t.Fatalf("UpsertPeer offline %d: %v", sec, err)
		}
	}
	setNow(t0.Add(-7200 * time.Second))
	_ = ctrl.MeshRouter().SnapshotPeers()
	setNow(t0)
	_ = ctrl.MeshRouter().SnapshotPeers()

	setNow(t0.Add(-320 * time.Second))
	if err := ctrl.MeshRouter().UpsertPeer(saved320); err != nil {
		t.Fatalf("replay saved320: %v", err)
	}
	_, actSeq := ctrl.RefreshComputeMeshOnce(context.Background())
	if actSeq.Kind == computemesh.YieldActionMigrateToPeer || actSeq.TargetPeerID != "" {
		t.Fatalf("P2-2 replay of -320 hijacked Game-Mode: %+v", actSeq)
	}
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	if got := status["failover_target_id"]; got != "" {
		t.Fatalf("mesh_status failover_target_id = %q after -320 replay, want empty", got)
	}
}

func TestComputeMeshR16ShortRewindAndLiveMeshStatusParity(t *testing.T) {
	t.Parallel()

	profiles := []struct {
		name      string
		rewindSec int
		saveSec   int
		expireSec int
	}{
		{name: "short_30s", rewindSec: -30, saveSec: 29, expireSec: 31},
		{name: "short_59s", rewindSec: -59, saveSec: 0, expireSec: 2},
		{name: "long_7200s", rewindSec: -7200, saveSec: -7141, expireSec: -7139},
	}

	findMeshPeerRow := func(t *testing.T, status map[string]any, peerID string) map[string]any {
		t.Helper()
		rows, ok := status["peers"].([]map[string]any)
		if !ok {
			t.Fatalf("unexpected peers type %T", status["peers"])
		}
		for _, row := range rows {
			if row["id"] == peerID {
				return row
			}
		}
		t.Fatalf("peer %q not found in mesh_status rows %+v", peerID, rows)
		return nil
	}

	for _, prof := range profiles {
		t.Run(prof.name, func(t *testing.T) {
			t0 := time.Date(2026, 12, 29, 3, 0, 0, 0, time.UTC)
			var mu sync.Mutex
			cur := t0
			clock := func() time.Time {
				mu.Lock()
				defer mu.Unlock()
				return cur
			}
			setNow := func(next time.Time) {
				mu.Lock()
				cur = next
				mu.Unlock()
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
				ObservedAt: t0.Format(time.RFC3339),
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
				ObservedAt: t0.Format(time.RFC3339),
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

			// Repro A: 10ms primary + UpdateTelemetry(NaN) at saveSec -> mesh_status shows healthy 10ms;
			// reimport at expireSec must NOT migrate Game Mode!
			if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
				PeerID:          "peer-r16-a",
				DisplayName:     "Peer R16 A",
				Online:          true,
				DiscoverySource: computemesh.DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.50.60:18100/v1",
				RTTMs:           10.0,
				LastSeenAt:      t0,
				Telemetry:       peerSnap,
			}); err != nil {
				t.Fatalf("UpsertPeer A: %v", err)
			}
			setNow(t0.Add(time.Duration(prof.rewindSec) * time.Second))
			_ = ctrl.MeshRouter().SnapshotPeers()
			setNow(t0.Add(time.Duration(prof.saveSec) * time.Second))
			ctrl.MeshRouter().UpdateTelemetry("peer-r16-a", peerSnap, math.NaN())

			statusA, err := ctrl.Execute("mesh_status", nil)
			if err != nil {
				t.Fatalf("mesh_status A: %v", err)
			}
			rowA := findMeshPeerRow(t, statusA, "peer-r16-a")
			if rowA["healthy"] != true || rowA["endpoint_url"] != "http://192.168.50.60:18100/v1" || rowA["transport"] != "mdns" || rowA["latency_ms"] != 10.0 {
				t.Fatalf("Repro A mesh_status row mismatch at saveSec=%d: %+v", prof.saveSec, rowA)
			}
			if statusA["failover_target_id"] != "peer-r16-a" {
				t.Fatalf("Repro A failover_target_id = %v, want peer-r16-a", statusA["failover_target_id"])
			}

			meshPeersA, _ := ctrl.MeshRouter().SnapshotMeshStatus()
			var savedA computemesh.PeerNode
			for _, p := range meshPeersA {
				if p.PeerID == "peer-r16-a" {
					savedA = p.PeerNode
				}
			}

			setNow(t0.Add(time.Duration(prof.expireSec) * time.Second))
			ctrl.MeshRouter().RemovePeer("peer-r16-a")
			if err := ctrl.MeshRouter().UpsertPeer(savedA); err != nil {
				t.Fatalf("reimport savedA: %v", err)
			}
			_, _ = ctrl.RefreshComputeMeshOnce(context.Background())
			setNow(t0.Add(time.Duration(prof.expireSec+6) * time.Second))
			_, actA := ctrl.RefreshComputeMeshOnce(context.Background())
			if actA.Kind == computemesh.YieldActionMigrateToPeer || actA.TargetPeerID != "" {
				t.Fatalf("Repro A reimport hijacked Game-Mode: %+v", actA)
			}

			// Repro B: mDNS 10ms + Tailscale 9ms + UpdateTelemetry(500ms) at saveSec ->
			// mesh_status shows healthy selected tailscale 9ms; reimport at expireSec must NOT migrate!
			ctrl.MeshRouter().RemovePeer("peer-r16-a")
			setNow(t0)
			if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
				PeerID:          "peer-r16-b",
				DisplayName:     "Peer R16 B",
				Online:          true,
				DiscoverySource: computemesh.DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.50.61:18100/v1",
				RTTMs:           10.0,
				AltEndpoints: []computemesh.PeerEndpoint{
					{Source: computemesh.DiscoverySourceTailscale, URL: "http://100.64.50.61:18100/v1", RTTMs: 9.0},
				},
				LastSeenAt: t0,
				Telemetry:  peerSnap,
			}); err != nil {
				t.Fatalf("UpsertPeer B: %v", err)
			}
			setNow(t0.Add(time.Duration(prof.rewindSec) * time.Second))
			_ = ctrl.MeshRouter().SnapshotPeers()
			setNow(t0.Add(time.Duration(prof.saveSec) * time.Second))
			ctrl.MeshRouter().UpdateTelemetry("peer-r16-b", peerSnap, 500.0)

			statusB, err := ctrl.Execute("mesh_status", nil)
			if err != nil {
				t.Fatalf("mesh_status B: %v", err)
			}
			rowB := findMeshPeerRow(t, statusB, "peer-r16-b")
			if rowB["healthy"] != true || rowB["endpoint_url"] != "http://100.64.50.61:18100/v1" || rowB["transport"] != "tailscale" || rowB["latency_ms"] != 9.0 {
				t.Fatalf("Repro B mesh_status row mismatch at saveSec=%d: %+v", prof.saveSec, rowB)
			}
			if statusB["failover_target_id"] != "peer-r16-b" {
				t.Fatalf("Repro B failover_target_id = %v, want peer-r16-b", statusB["failover_target_id"])
			}

			meshPeersB, _ := ctrl.MeshRouter().SnapshotMeshStatus()
			var savedB computemesh.PeerNode
			for _, p := range meshPeersB {
				if p.PeerID == "peer-r16-b" {
					savedB = p.PeerNode
				}
			}

			setNow(t0.Add(time.Duration(prof.expireSec) * time.Second))
			ctrl.MeshRouter().RemovePeer("peer-r16-b")
			if err := ctrl.MeshRouter().UpsertPeer(savedB); err != nil {
				t.Fatalf("reimport savedB: %v", err)
			}
			_, actB := ctrl.RefreshComputeMeshOnce(context.Background())
			if actB.Kind == computemesh.YieldActionMigrateToPeer || actB.TargetPeerID != "" {
				t.Fatalf("Repro B reimport hijacked Game-Mode: %+v", actB)
			}
			statusAfter, err := ctrl.Execute("mesh_status", nil)
			if err != nil {
				t.Fatalf("mesh_status after Repro B reimport: %v", err)
			}
			if got := statusAfter["failover_target_id"]; got != "" {
				t.Fatalf("Repro B failover_target_id = %q after reimport, want empty", got)
			}
		})
	}
}

func TestComputeMeshR17ProductionTimeNowStripsMonotonicReadings(t *testing.T) {
	t.Parallel()

	// Production NewLocalAiController uses real time.Now without a custom clock override.
	ctrl := NewLocalAiController("comp-prod-mono")
	vramTotal := uint64(24) << 30
	vramFree := uint64(18) << 30
	vramUsed := uint64(6) << 30
	peerSnap := wire.SystemTelemetrySnapshot{
		ObservedAt: time.Now().UTC().Format(time.RFC3339),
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

	incoming := time.Now()
	if !strings.Contains(incoming.String(), " m=") {
		t.Fatalf("expected time.Now() to carry monotonic reading, got %q", incoming.String())
	}
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-prod-mono",
		DisplayName:     "Peer Prod Mono",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.50.70:18100/v1",
		RTTMs:           9.0,
		LastSeenAt:      incoming,
		Telemetry:       peerSnap,
	}); err != nil {
		t.Fatalf("UpsertPeer: %v", err)
	}

	for _, st := range ctrl.MeshRouter().SnapshotPeers() {
		if strings.Contains(st.LastSeenAt.String(), " m=") {
			t.Fatalf("SnapshotPeers leaked monotonic reading on %s: %q", st.PeerID, st.LastSeenAt.String())
		}
	}
	meshPeers, fo := ctrl.MeshRouter().SnapshotMeshStatus()
	if fo == nil || fo.TargetPeerID != "peer-prod-mono" {
		t.Fatalf("expected healthy failover to peer-prod-mono, got %+v", fo)
	}
	for _, st := range meshPeers {
		if strings.Contains(st.LastSeenAt.String(), " m=") {
			t.Fatalf("SnapshotMeshStatus leaked monotonic reading on %s: %q", st.PeerID, st.LastSeenAt.String())
		}
		if st.PeerID == "peer-prod-mono" {
			raw, err := json.Marshal(st.PeerNode)
			if err != nil {
				t.Fatalf("json.Marshal: %v", err)
			}
			var decoded computemesh.PeerNode
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("json.Unmarshal: %v", err)
			}
			if !decoded.LastSeenAt.Equal(st.LastSeenAt) {
				t.Fatalf("JSON round-trip LastSeenAt mismatch: got %v, want %v", decoded.LastSeenAt, st.LastSeenAt)
			}
		}
	}
}
