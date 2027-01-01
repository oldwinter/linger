package computemesh

import (
	"errors"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const giB = uint64(1) << 30

func fptr(v float64) *float64 { return &v }
func uptr(v uint64) *uint64   { return &v }

func makeDiscreteTelemetry(vramTotalGB, vramFreeGB uint64, gpuUtilPct, tempC float64, activeSlots, totalSlots, queued uint64, throttling bool) wire.SystemTelemetrySnapshot {
	total := vramTotalGB * giB
	free := vramFreeGB * giB
	used := total - free
	return wire.SystemTelemetrySnapshot{
		ObservedAt: "2026-12-03T01:00:00Z",
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Platform:     "linux",
			Arch:         "amd64",
			GpuName:      "NVIDIA GeForce RTX 4090",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:        total,
				UsedBytes:         used,
				FreeHeadroomBytes: free,
				VramTotalBytes:    uptr(total),
				VramUsedBytes:     uptr(used),
				VramFreeBytes:     uptr(free),
				MemoryPressure:    "normal",
			},
			Gpu: wire.SystemTelemetryGpu{
				UtilPct: fptr(gpuUtilPct),
			},
			Thermal: wire.SystemTelemetryThermal{
				GpuTempC:      fptr(tempC),
				ThrottleTempC: fptr(84.0),
				Throttling:    throttling,
				State:         "nominal",
			},
		},
		Inference: wire.SystemTelemetryInference{
			ActiveSlots:         activeSlots,
			TotalSlots:          totalSlots,
			QueuedRequestsCount: queued,
			ActiveRequestsCount: activeSlots,
		},
	}
}

func TestMeshRouterScoringMDNSOverTailscaleAndFailoverCircuitBreaker(t *testing.T) {
	now := time.Date(2026, 12, 3, 2, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	router := NewMeshRouter(RouterConfig{
		PeerStaleTTL:     30 * time.Second,
		FailureThreshold: 2,
		OpenCooldown:     20 * time.Second,
		Now:              clock,
	})

	// Local laptop with limited headroom & cold model
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "local-laptop",
		DisplayName:     "MacBook Air",
		IsLocal:         true,
		Online:          true,
		DiscoverySource: DiscoverySourceLocal,
		EndpointURL:     "http://127.0.0.1:8080/v1",
		AvailableModels: []string{"qwen2.5-32b"},
		Telemetry:       makeDiscreteTelemetry(16, 12, 15, 58, 0, 1, 0, false),
	}); err != nil {
		t.Fatalf("UpsertPeer local: %v", err)
	}

	// Remote studio desktop reachable over both LAN mDNS (2ms) and Tailscale (18ms) with warm model
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-studio",
		DisplayName:     "Studio RTX 4090",
		Online:          true,
		DiscoverySource: DiscoverySourceTailscale,
		EndpointURL:     "http://100.64.0.12:8080/v1",
		RTTMs:           18.0,
		AltEndpoints: []PeerEndpoint{
			{Source: DiscoverySourceMDNS, URL: "http://192.168.1.44:8080/v1", RTTMs: 2.0},
			{Source: DiscoverySourceTailscale, URL: "http://100.64.0.12:8080/v1", RTTMs: 18.0},
		},
		LoadedModels: []string{"qwen2.5-32b"},
		Telemetry:    makeDiscreteTelemetry(24, 18, 20, 62, 0, 4, 0, false),
	}); err != nil {
		t.Fatalf("UpsertPeer studio: %v", err)
	}

	// Remote thermally throttled peer must be rejected.
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-hot",
		DisplayName:     "Hot Rig",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.55:8080/v1",
		RTTMs:           1.5,
		LoadedModels:    []string{"qwen2.5-32b"},
		Telemetry:       makeDiscreteTelemetry(24, 20, 90, 83, 0, 4, 0, true),
	}); err != nil {
		t.Fatalf("UpsertPeer hot: %v", err)
	}

	decision, err := router.SelectPeer(RouteRequest{
		ModelID:             "qwen2.5-32b",
		RequiredMemoryBytes: 10 * giB,
		AllowColdLoad:       true,
	})
	if err != nil {
		t.Fatalf("SelectPeer error = %v", err)
	}
	if decision.TargetPeerID != "peer-studio" {
		t.Fatalf("TargetPeerID = %q, want peer-studio", decision.TargetPeerID)
	}
	if decision.DiscoverySource != DiscoverySourceMDNS || decision.TargetEndpoint != "http://192.168.1.44:8080/v1" {
		t.Fatalf("expected mDNS LAN endpoint selection, got %s %s", decision.DiscoverySource, decision.TargetEndpoint)
	}
	if decision.IsLocalFallback || !decision.ModelWarm {
		t.Fatalf("expected warm remote selection, got %+v", decision)
	}

	// Trip peer-studio's circuit breaker with 2 failures -> router must fall back to local-laptop.
	router.RecordFailure("peer-studio")
	state := router.RecordFailure("peer-studio")
	if state != CircuitOpen {
		t.Fatalf("circuit state = %q, want open", state)
	}

	fallback, err := router.SelectPeer(RouteRequest{
		ModelID:             "qwen2.5-32b",
		RequiredMemoryBytes: 10 * giB,
		AllowColdLoad:       true,
	})
	if err != nil {
		t.Fatalf("SelectPeer fallback error = %v", err)
	}
	if fallback.TargetPeerID != "local-laptop" || !fallback.IsLocalFallback || fallback.ReasonCode != "fallback_to_local" {
		t.Fatalf("expected fallback to local-laptop, got %+v", fallback)
	}

	// Advance clock past OpenCooldown -> peer-studio enters HalfOpen and can win probe, then RecordSuccess closes it.
	now = now.Add(25 * time.Second)
	// Refresh heartbeat so it is not stale after advancing clock
	router.UpdateTelemetry("peer-studio", makeDiscreteTelemetry(24, 18, 20, 60, 0, 4, 0, false), 2.0)

	probeDecision, err := router.SelectPeer(RouteRequest{
		ModelID:             "qwen2.5-32b",
		RequiredMemoryBytes: 10 * giB,
		AllowColdLoad:       true,
	})
	if err != nil || probeDecision.TargetPeerID != "peer-studio" {
		t.Fatalf("expected half-open probe on peer-studio, got %+v (err=%v)", probeDecision, err)
	}

	router.RecordSuccess("peer-studio")
	for _, status := range router.SnapshotPeers() {
		if status.PeerID == "peer-studio" && status.CircuitState != CircuitClosed {
			t.Fatalf("expected closed circuit after RecordSuccess, got %q", status.CircuitState)
		}
	}
}

func TestMeshRouterReturnsErrNoEligiblePeerWhenAllUnavailable(t *testing.T) {
	router := NewMeshRouter(RouterConfig{})
	if _, err := router.SelectPeer(RouteRequest{ModelID: "llama-3"}); !errors.Is(err, ErrNoEligiblePeer) {
		t.Fatalf("expected ErrNoEligiblePeer, got %v", err)
	}
}

func TestGameModeYieldControllerHysteresisAndCooldown(t *testing.T) {
	now := time.Date(2026, 12, 3, 3, 0, 0, 0, time.UTC)
	ctrl := NewGameModeYieldController(GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              30 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		LowHeadroomThresholdPct:       15.0,
		Now:                           func() time.Time { return now },
	})

	calmSnap := makeDiscreteTelemetry(24, 16, 10, 52, 0, 2, 0, false)
	gameSnap := makeDiscreteTelemetry(24, 14, 78, 68, 0, 2, 0, false)

	// Brief 2-second spike must NOT trigger yield (hysteresis).
	act := ctrl.Evaluate(gameSnap, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-studio"})
	if act.Kind != YieldActionNone || ctrl.Status().State != YieldStateNormal {
		t.Fatalf("unexpected immediate yield on first spike: %+v", act)
	}
	now = now.Add(2 * time.Second)
	act = ctrl.Evaluate(calmSnap, ForegroundContext{})
	if act.Kind != YieldActionNone || ctrl.Status().State != YieldStateNormal {
		t.Fatalf("transient spike should reset cleanly: %+v", act)
	}

	// Sustained fullscreen GPU surge >= 5s emits migrate_to_peer when peer available.
	now = now.Add(1 * time.Second)
	_ = ctrl.Evaluate(gameSnap, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-studio"})
	now = now.Add(6 * time.Second)
	act = ctrl.Evaluate(gameSnap, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-studio"})
	if act.Kind != YieldActionMigrateToPeer || act.TargetPeerID != "peer-studio" || act.State != YieldStateYielding {
		t.Fatalf("expected migrate_to_peer yield action, got %+v", act)
	}

	// Pressure clears while peer-studio remains healthy -> enters cooldown (does NOT immediately resume).
	now = now.Add(5 * time.Second)
	act = ctrl.Evaluate(calmSnap, ForegroundContext{PreferredPeerID: "peer-studio"})
	if act.Kind != YieldActionNone || ctrl.Status().State != YieldStateCooldown {
		t.Fatalf("expected cooldown state, got action=%+v status=%+v", act, ctrl.Status())
	}
	if ctrl.Status().CooldownRemainingS <= 0 {
		t.Fatalf("expected positive cooldown remaining, got %+v", ctrl.Status())
	}

	// Re-spike mid-cooldown returns to yielding and resets cooldown timer.
	now = now.Add(10 * time.Second)
	_ = ctrl.Evaluate(gameSnap, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-studio"})
	if ctrl.Status().State != YieldStateYielding {
		t.Fatalf("expected return to yielding on mid-cooldown re-spike, got %+v", ctrl.Status())
	}

	// Clear again and wait full 30s cooldown -> emits resume_after_cooldown.
	now = now.Add(2 * time.Second)
	_ = ctrl.Evaluate(calmSnap, ForegroundContext{})
	now = now.Add(31 * time.Second)
	act = ctrl.Evaluate(calmSnap, ForegroundContext{})
	if act.Kind != YieldActionResumeAfterCooldown || act.State != YieldStateNormal {
		t.Fatalf("expected resume_after_cooldown, got %+v", act)
	}

	// Without a remote peer, sustained pressure emits pause_background_models.
	now = now.Add(1 * time.Second)
	_ = ctrl.Evaluate(gameSnap, ForegroundContext{ProcessName: "Blender", ExternalGPUUtilPct: fptr(88.0)})
	now = now.Add(6 * time.Second)
	act = ctrl.Evaluate(gameSnap, ForegroundContext{ProcessName: "Blender", ExternalGPUUtilPct: fptr(88.0)})
	if act.Kind != YieldActionPauseBackgroundModels {
		t.Fatalf("expected pause_background_models without peer, got %+v", act)
	}

	// Disabling Game-Mode while yielding cleanly resumes background models.
	disableAct := ctrl.SetEnabled(false)
	if disableAct.Kind != YieldActionResumeAfterCooldown || disableAct.State != YieldStateDisabled {
		t.Fatalf("expected resume on disable, got %+v", disableAct)
	}
}
