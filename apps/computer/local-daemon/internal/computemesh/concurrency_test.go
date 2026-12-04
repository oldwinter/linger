package computemesh

import (
	"errors"
	"fmt"
	"math"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestMeshRouterTelemetryDeepClonePreventsDataRace(t *testing.T) {
	router := NewMeshRouter(RouterConfig{
		PeerStaleTTL:     time.Minute,
		FailureThreshold: 3,
		OpenCooldown:     30 * time.Second,
	})

	snap := makeDiscreteTelemetry(24, 18, 25, 60, 1, 4, 0, false)
	snap.Hardware.Cpu.LoadAvg = []float64{1.5, 1.2, 1.0}
	snap.Hardware.Cpu.Clusters = []wire.SystemTelemetryCpuCluster{
		{ID: "p-core", Name: "Performance", Kind: "performance", Cores: 8, LoadPct: fptr(40), FreqGhz: fptr(3.8)},
	}
	snap.Inference.LoadedModels = []wire.SystemTelemetryLoadedModel{
		{ID: "qwen2.5-32b", Name: "Qwen", Engine: "llama.cpp", Quant: "Q4", VramBytes: 12 * giB, KvBytes: uptr(2 * giB), ContextWindow: 32768, Slots: 4, ActiveSlots: 1, Status: "loaded"},
	}

	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-1",
		DisplayName:     "Studio",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.10:8080/v1",
		RTTMs:           2.0,
		LoadedModels:    []string{"qwen2.5-32b"},
		Telemetry:       snap,
	}); err != nil {
		t.Fatalf("UpsertPeer: %v", err)
	}

	var wg sync.WaitGroup
	// Mutate the caller's original telemetry pointers and slices concurrently
	// with SelectPeer, SnapshotPeers, and UpdateTelemetry.
	wg.Add(4)
	go func() {
		defer wg.Done()
		for i := range 200 {
			*snap.Hardware.Memory.VramFreeBytes = uint64(i) * giB
			*snap.Hardware.Thermal.GpuTempC = float64(50 + i%30)
			snap.Hardware.Cpu.LoadAvg[0] = float64(i)
			*snap.Hardware.Cpu.Clusters[0].LoadPct = float64(i % 100)
			*snap.Inference.LoadedModels[0].KvBytes = uint64(i)
		}
	}()
	go func() {
		defer wg.Done()
		for i := range 200 {
			next := makeDiscreteTelemetry(24, uint64(10+i%10), 20, 62, 0, 4, 0, false)
			next.Hardware.Cpu.LoadAvg = []float64{2.0}
			router.UpdateTelemetry("peer-1", next, 2.0)
			// Mutate immediately after UpdateTelemetry returns.
			*next.Hardware.Memory.VramFreeBytes = 0
			*next.Hardware.Thermal.GpuTempC = 99.0
			next.Hardware.Cpu.LoadAvg[0] = 99.0
		}
	}()
	go func() {
		defer wg.Done()
		for range 200 {
			peers := router.SnapshotPeers()
			for _, p := range peers {
				if p.Telemetry.Hardware.Memory.VramFreeBytes != nil {
					*p.Telemetry.Hardware.Memory.VramFreeBytes = 1
				}
				if p.Telemetry.Hardware.Thermal.GpuTempC != nil {
					*p.Telemetry.Hardware.Thermal.GpuTempC = 120.0
				}
				if len(p.Telemetry.Hardware.Cpu.LoadAvg) > 0 {
					p.Telemetry.Hardware.Cpu.LoadAvg[0] = -1
				}
			}
		}
	}()
	go func() {
		defer wg.Done()
		for range 200 {
			_, _ = router.SelectPeer(RouteRequest{
				ModelID:             "qwen2.5-32b",
				RequiredMemoryBytes: 4 * giB,
				AllowColdLoad:       true,
			})
		}
	}()
	wg.Wait()
}

func TestMeshRouterBoundsPeerMapAndRejectsBlankAltEndpointsAndNonFiniteRTT(t *testing.T) {
	now := time.Date(2026, 12, 5, 1, 0, 0, 0, time.UTC)
	router := NewMeshRouter(RouterConfig{
		PeerStaleTTL: 30 * time.Second,
		MaxPeers:     4,
		Now:          func() time.Time { return now },
	})

	// Whitespace-only alt endpoints must be rejected for remote peers.
	err := router.UpsertPeer(PeerNode{
		PeerID: "peer-blank",
		Online: true,
		AltEndpoints: []PeerEndpoint{
			{Source: DiscoverySourceMDNS, URL: "   ", RTTMs: 1.0},
		},
	})
	if !errors.Is(err, ErrInvalidPeer) {
		t.Fatalf("expected ErrInvalidPeer for blank endpoints, got %v", err)
	}

	// Register local peer plus 3 remote peers (fills MaxPeers=4).
	if err := router.UpsertPeer(PeerNode{
		PeerID:      "local",
		IsLocal:     true,
		Online:      true,
		EndpointURL: "http://127.0.0.1:8080/v1",
		LastSeenAt:  now,
	}); err != nil {
		t.Fatalf("upsert local: %v", err)
	}
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "remote-offline",
		Online:          false,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.2:8080/v1",
		RTTMs:           math.NaN(),
		AltEndpoints: []PeerEndpoint{
			{Source: DiscoverySourceMDNS, URL: "http://192.168.1.20:8080/v1", RTTMs: 3.5},
		},
		LastSeenAt: now,
	}); err != nil {
		t.Fatalf("upsert remote-offline: %v", err)
	}
	// Non-finite RTT on UpdateTelemetry must not corrupt stored RTTMs.
	if ok := router.UpdateTelemetry("remote-offline", makeDiscreteTelemetry(16, 12, 10, 50, 0, 2, 0, false), math.Inf(1)); !ok {
		t.Fatal("UpdateTelemetry returned false for existing peer")
	}
	for _, p := range router.SnapshotPeers() {
		if p.PeerID == "remote-offline" && (math.IsInf(p.RTTMs, 0) || math.IsNaN(p.RTTMs) || p.RTTMs != 3.5) {
			t.Fatalf("expected finite alt RTT 3.5, got %v (url=%s)", p.RTTMs, p.EndpointURL)
		}
	}

	// Mark one peer stale, then churn beyond MaxPeers and verify cap + local survival.
	if err := router.UpsertPeer(PeerNode{
		PeerID:      "remote-stale",
		Online:      true,
		EndpointURL: "http://192.168.1.3:8080/v1",
		RTTMs:       4.0,
		LastSeenAt:  now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("upsert remote-stale: %v", err)
	}
	for i := range 20 {
		now = now.Add(time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:      fmt.Sprintf("peer-churn-%d", i),
			Online:      true,
			EndpointURL: fmt.Sprintf("http://192.168.1.%d:8080/v1", 30+i),
			RTTMs:       2.0,
			LastSeenAt:  now,
		}); err != nil {
			t.Fatalf("upsert churn %d: %v", i, err)
		}
	}
	peers := router.SnapshotPeers()
	if len(peers) > 4 {
		t.Fatalf("expected peer count <= MaxPeers(4), got %d", len(peers))
	}
	hasLocal := false
	for _, p := range peers {
		if p.PeerID == "local" {
			hasLocal = true
		}
	}
	if !hasLocal {
		t.Fatal("local node must never be evicted when bounding peer table")
	}
}

func TestGameModeYieldControllerHandlesNegativeClockStep(t *testing.T) {
	now := time.Date(2026, 12, 5, 2, 0, 0, 0, time.UTC)
	ctrl := NewGameModeYieldController(GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              20 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		Now:                           func() time.Time { return now },
	})

	calm := makeDiscreteTelemetry(24, 16, 10, 50, 0, 2, 0, false)
	busy := makeDiscreteTelemetry(24, 14, 80, 68, 0, 2, 0, false)

	// Start hysteresis hold, then step clock backwards by 1 hour.
	_ = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true})
	now = now.Add(-time.Hour)
	_ = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true})
	// Advancing by EnterHoldDuration from the stepped-back time must still yield (not wedge for 1h).
	now = now.Add(5 * time.Second)
	act := ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true})
	if act.Kind != YieldActionPauseBackgroundModels || act.State != YieldStateYielding {
		t.Fatalf("expected yield after re-anchored hysteresis, got %+v", act)
	}

	// Clear pressure -> cooldown, then step clock backwards by 1 hour.
	now = now.Add(time.Second)
	_ = ctrl.Evaluate(calm, ForegroundContext{})
	now = now.Add(-time.Hour)
	st := ctrl.Status()
	if st.CooldownRemainingS > 21 {
		t.Fatalf("CooldownRemainingS = %d exceeded CooldownDuration on negative clock step", st.CooldownRemainingS)
	}
	_ = ctrl.Evaluate(calm, ForegroundContext{})
	now = now.Add(20 * time.Second)
	act = ctrl.Evaluate(calm, ForegroundContext{})
	if act.Kind != YieldActionResumeAfterCooldown || act.State != YieldStateNormal {
		t.Fatalf("expected resume after re-anchored cooldown, got %+v", act)
	}
}

func TestPlanClusterShardsNoUint64UnderflowOnSmallRounding(t *testing.T) {
	nodes := make([]ClusterNode, 4)
	for i := range nodes {
		nodes[i] = ClusterNode{
			NodeID:               fmt.Sprintf("node-%d", i),
			Platform:             "linux",
			Architecture:         "discrete",
			EndpointURL:          fmt.Sprintf("tcp://192.168.1.%d:50051", 10+i),
			Online:               true,
			TotalMemoryBytes:     24 * giB,
			AvailableMemoryBytes: 22 * giB,
			InterNodeRTTMs:       1.0,
			SupportsLlamaRPC:     true,
		}
	}
	// With 4 equal nodes and 4 layers, layerShare is 0.25.
	// math.Round(2 * 0.25) = math.Round(0.5) = 1, so the first 3 nodes would sum to 3 > 2
	// without clamping, causing uint64 underflow on the final shard.
	model := ModelPlacementSpec{
		ModelID:            "tiny-edge",
		TotalLayers:        4,
		WeightsBytes:       2,
		KVCacheBytes:       2,
		ComputeBufferBytes: 2,
	}
	topo, res := PlanClusterShards("cluster-edge", "Edge", ClusterBackendLlamaRPC, ParallelismPipeline, nodes, model)
	if !res.Valid {
		t.Fatalf("expected valid topology, got errors: %+v", res.Errors)
	}
	var sumWeights, sumKV, sumComp uint64
	for _, s := range topo.Shards {
		if s.AssignedWeightsBytes > model.WeightsBytes || s.AssignedKVBytes > model.KVCacheBytes || s.AssignedComputeBytes > model.ComputeBufferBytes {
			t.Fatalf("uint64 underflow detected in shard %+v", s)
		}
		sumWeights += s.AssignedWeightsBytes
		sumKV += s.AssignedKVBytes
		sumComp += s.AssignedComputeBytes
	}
	if sumWeights != model.WeightsBytes || sumKV != model.KVCacheBytes || sumComp != model.ComputeBufferBytes {
		t.Fatalf("shard totals mismatch: weights=%d kv=%d comp=%d", sumWeights, sumKV, sumComp)
	}
}
