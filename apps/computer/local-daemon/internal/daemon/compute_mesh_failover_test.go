package daemon

import (
	"context"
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
