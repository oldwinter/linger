package computemesh

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func bptr(v bool) *bool { return &v }

func TestMeshRouterRejectsNonFiniteMaxRTTAndInvalidPeerRTT(t *testing.T) {
	now := time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC)

	t.Run("NonFiniteMaxAcceptableRTTFallsBackToDefaultCap", func(t *testing.T) {
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: time.Minute,
			Now:          func() time.Time { return now },
		})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-slow",
			DisplayName:     "Slow Remote",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.99:8080/v1",
			RTTMs:           5000.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 18, 10, 55, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		for _, badMax := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
			dec, err := router.SelectPeer(RouteRequest{
				ModelID:            "qwen3-8b",
				MaxAcceptableRTTMs: badMax,
			})
			if err == nil {
				t.Fatalf("MaxAcceptableRTTMs=%v unexpectedly selected slow 5000ms peer: %+v", badMax, dec)
			}
			if len(dec.Candidates) != 1 || dec.Candidates[0].RejectReason != "rtt_exceeds_limit" {
				t.Fatalf("MaxAcceptableRTTMs=%v expected rtt_exceeds_limit, got %+v", badMax, dec.Candidates)
			}
		}
	})

	t.Run("RemotePeerWithOnlyInvalidRTTCannotBypassCapOrBeatHealthyPeer", func(t *testing.T) {
		for _, badRTT := range []float64{math.NaN(), math.Inf(1), math.Inf(-1), -5.0} {
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: time.Minute,
				Now:          func() time.Time { return now },
			})
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-bad-rtt",
				DisplayName:     "Bad RTT",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.9:8080/v1",
				RTTMs:           badRTT,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: "http://100.64.0.9:8080/v1", RTTMs: badRTT},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    makeDiscreteTelemetry(24, 18, 10, 55, 0, 4, 0, false),
			}); err != nil {
				t.Fatalf("UpsertPeer badRTT=%v: %v", badRTT, err)
			}
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-good-rtt",
				DisplayName:     "Good RTT",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.10:8080/v1",
				RTTMs:           12.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       makeDiscreteTelemetry(24, 18, 10, 55, 0, 4, 0, false),
			}); err != nil {
				t.Fatalf("UpsertPeer good: %v", err)
			}

			// SnapshotPeers must always remain JSON-marshalable (no NaN/Inf in AltEndpoints).
			if _, err := json.Marshal(router.SnapshotPeers()); err != nil {
				t.Fatalf("SnapshotPeers JSON marshal failed for badRTT=%v: %v", badRTT, err)
			}

			dec, err := router.SelectPeer(RouteRequest{
				ModelID:            "qwen3-8b",
				MaxAcceptableRTTMs: 50.0,
			})
			if err != nil {
				t.Fatalf("SelectPeer badRTT=%v error: %v", badRTT, err)
			}
			if dec.TargetPeerID != "peer-good-rtt" {
				t.Fatalf("badRTT=%v selected %q instead of peer-good-rtt (candidates=%+v)", badRTT, dec.TargetPeerID, dec.Candidates)
			}
			var badCand *CandidateEvaluation
			for i := range dec.Candidates {
				if dec.Candidates[i].PeerID == "peer-bad-rtt" {
					badCand = &dec.Candidates[i]
				}
			}
			if badCand == nil || badCand.Eligible || badCand.RejectReason != "invalid_rtt" {
				t.Fatalf("badRTT=%v expected ineligible invalid_rtt candidate, got %+v", badRTT, badCand)
			}

			// Once valid telemetry RTT arrives, the peer recovers and becomes eligible.
			if ok := router.UpdateTelemetry("peer-bad-rtt", makeDiscreteTelemetry(24, 18, 10, 55, 0, 4, 0, false), 2.0); !ok {
				t.Fatalf("UpdateTelemetry failed")
			}
			decAfter, err := router.SelectPeer(RouteRequest{
				ModelID:            "qwen3-8b",
				MaxAcceptableRTTMs: 50.0,
			})
			if err != nil || decAfter.TargetPeerID != "peer-bad-rtt" {
				t.Fatalf("expected peer-bad-rtt to recover after valid RTT update, got %+v (err=%v)", decAfter, err)
			}
		}
	})

	t.Run("DirectEvaluateCandidateRejectsNonFiniteOrNegativeRTT", func(t *testing.T) {
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		for _, badRTT := range []float64{math.NaN(), math.Inf(1), math.Inf(-1), -1.0} {
			peer := PeerNode{
				PeerID:          "peer-direct",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.20:8080/v1",
				RTTMs:           badRTT,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       makeDiscreteTelemetry(24, 18, 10, 55, 0, 4, 0, false),
			}
			eval, _ := router.evaluateCandidate(peer, CircuitClosed, RouteRequest{ModelID: "qwen3-8b"}, 100.0, now)
			if eval.Eligible {
				t.Fatalf("evaluateCandidate accepted invalid RTT=%v: %+v", badRTT, eval)
			}
			if eval.RejectReason != "invalid_rtt" {
				t.Fatalf("evaluateCandidate invalid RTT=%v reject_reason=%q, want invalid_rtt", badRTT, eval.RejectReason)
			}
		}
	})
}

func TestMeshRouterDeterministicLocalPickAndTrimmedFilters(t *testing.T) {
	now := time.Date(2026, 12, 28, 2, 0, 0, 0, time.UTC)
	router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})

	// Register two local peers with different scores (local-b is warm and should always win).
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "local-a",
		DisplayName:     "Local Cold",
		IsLocal:         true,
		Online:          true,
		EndpointURL:     "http://127.0.0.1:8081/v1",
		AvailableModels: []string{"qwen3-8b"},
		LastSeenAt:      now,
		Telemetry:       makeDiscreteTelemetry(24, 16, 15, 55, 0, 2, 0, false),
	}); err != nil {
		t.Fatalf("upsert local-a: %v", err)
	}
	if err := router.UpsertPeer(PeerNode{
		PeerID:       "local-b",
		DisplayName:  "Local Warm",
		IsLocal:      true,
		Online:       true,
		EndpointURL:  "http://127.0.0.1:8082/v1",
		LoadedModels: []string{"qwen3-8b"},
		LastSeenAt:   now,
		Telemetry:    makeDiscreteTelemetry(24, 18, 15, 55, 0, 2, 0, false),
	}); err != nil {
		t.Fatalf("upsert local-b: %v", err)
	}

	// Repeat enough times to defeat Go map iteration randomization.
	for i := range 50 {
		dec, err := router.SelectPeer(RouteRequest{
			ModelID:       "qwen3-8b",
			AllowColdLoad: true,
		})
		if err != nil {
			t.Fatalf("iter %d SelectPeer: %v", i, err)
		}
		if dec.TargetPeerID != "local-b" {
			t.Fatalf("iter %d selected %q, want higher-scoring local-b", i, dec.TargetPeerID)
		}
		if dec.ReasonCode != "local_only_node" {
			t.Fatalf("iter %d ReasonCode=%q, want local_only_node when no remote peers exist", i, dec.ReasonCode)
		}
	}

	// Trimmed ExcludePeerIDs must exclude local-b even with surrounding whitespace.
	dec, err := router.SelectPeer(RouteRequest{
		ModelID:        "qwen3-8b",
		AllowColdLoad:  true,
		ExcludePeerIDs: []string{"  local-b  "},
	})
	if err != nil {
		t.Fatalf("SelectPeer with whitespace exclude: %v", err)
	}
	if dec.TargetPeerID != "local-a" {
		t.Fatalf("expected local-a after excluding whitespace-padded local-b, got %q", dec.TargetPeerID)
	}

	// Case-insensitive / whitespace-padded critical memory pressure must reject peer.
	critSnap := makeDiscreteTelemetry(24, 2, 15, 55, 0, 2, 0, false)
	critSnap.Hardware.Memory.MemoryPressure = "  CRITICAL  "
	router.UpdateTelemetry("local-a", critSnap, 0)
	_, err = router.SelectPeer(RouteRequest{
		ModelID:        "qwen3-8b",
		AllowColdLoad:  true,
		ExcludePeerIDs: []string{"local-b"},
	})
	if err == nil {
		t.Fatal("expected rejection for critical memory pressure with mixed case and whitespace")
	}
}

func TestMeshRouterThermalNonFiniteGuardsAndQueueSaturation(t *testing.T) {
	now := time.Date(2026, 12, 28, 3, 0, 0, 0, time.UTC)

	t.Run("InvalidThermalMetricsDoNotFalselyThrottleOrHideSocTemp", func(t *testing.T) {
		// Uninitialized 0C / 0C throttle temp must not falsely mark healthy peer throttled.
		zeroTempSnap := makeDiscreteTelemetry(24, 18, 10, 0, 0, 2, 0, false)
		zeroTempSnap.Hardware.Thermal.ThrottleTempC = fptr(0)
		if isPeerThermallyUnhealthy(zeroTempSnap) {
			t.Fatal("0C/0C uninitialized thermal threshold falsely marked peer thermally unhealthy")
		}

		// Non-finite +Inf GpuTempC or negative/-Inf CpuSpeedLimitPct must not falsely throttle.
		infTempSnap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		infTempSnap.Hardware.Thermal.GpuTempC = fptr(math.Inf(1))
		if isPeerThermallyUnhealthy(infTempSnap) {
			t.Fatal("+Inf GpuTempC falsely marked peer thermally unhealthy")
		}

		negLimitSnap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		negLimitSnap.Hardware.Thermal.CpuSpeedLimitPct = fptr(math.Inf(-1))
		if isPeerThermallyUnhealthy(negLimitSnap) {
			t.Fatal("-Inf CpuSpeedLimitPct falsely marked peer thermally unhealthy")
		}

		// Trimmed critical thermal state must be detected.
		critStateSnap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		critStateSnap.Hardware.Thermal.State = "  Critical  "
		if !isPeerThermallyUnhealthy(critStateSnap) {
			t.Fatal("whitespace-padded Critical thermal state was not detected as unhealthy")
		}

		// NaN GpuTempC must fall through to valid SocTempC scoring instead of returning 10.0.
		hotSocScore := scoreThermalHealth(wire.SystemTelemetryThermal{
			GpuTempC:      fptr(math.NaN()),
			ThrottleTempC: fptr(84.0),
			SocTempC:      fptr(95.0),
			State:         "nominal",
		})
		if hotSocScore >= 10.0 {
			t.Fatalf("NaN GpuTempC hid hot 95C SocTempC: score=%v, want < 10.0", hotSocScore)
		}

		// +Inf SocTempC must be ignored rather than zeroing score.
		infSocScore := scoreThermalHealth(wire.SystemTelemetryThermal{
			SocTempC: fptr(math.Inf(1)),
			State:    "nominal",
		})
		if infSocScore != 10.0 {
			t.Fatalf("+Inf SocTempC penalized score to %v, want 10.0", infSocScore)
		}
	})

	t.Run("SnapshotQueueDepthSaturatesAndCircuitReanchorsOnNegativeClockStep", func(t *testing.T) {
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:     time.Minute,
			FailureThreshold: 1,
			OpenCooldown:     30 * time.Second,
			Now:              func() time.Time { return now },
		})

		overflowSnap := makeDiscreteTelemetry(24, 18, 10, 55, 0, 4, 0, false)
		overflowSnap.Inference.QueuedRequestsCount = math.MaxUint64 - 5
		overflowSnap.Inference.ActiveRequestsCount = 100
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-q",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.30:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       overflowSnap,
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		snaps := router.SnapshotPeers()
		if snaps[0].ActiveQueueDepth != math.MaxUint64 {
			t.Fatalf("ActiveQueueDepth wrapped to %d, want MaxUint64", snaps[0].ActiveQueueDepth)
		}

		// Trip circuit breaker, then step clock backwards by 1 hour.
		if st := router.RecordFailure("peer-q"); st != CircuitOpen {
			t.Fatalf("expected CircuitOpen, got %s", st)
		}
		now = now.Add(-time.Hour)

		// SnapshotPeers must bound CircuitOpensUntil to at most now + OpenCooldown.
		snapsAfterBack := router.SnapshotPeers()
		if snapsAfterBack[0].CircuitOpensUntil == nil || snapsAfterBack[0].CircuitOpensUntil.After(now.Add(30*time.Second)) {
			t.Fatalf("CircuitOpensUntil=%v exceeded now+OpenCooldown (%v) after negative clock step",
				snapsAfterBack[0].CircuitOpensUntil, now.Add(30*time.Second))
		}

		// SelectPeer triggers re-anchoring; advancing OpenCooldown must open half-open probe.
		_, _ = router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		now = now.Add(30 * time.Second)
		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetPeerID != "peer-q" {
			t.Fatalf("circuit breaker remained wedged after backward clock step + OpenCooldown: dec=%+v err=%v", dec, err)
		}
	})
}

func TestFreeAndTotalMemoryBytesSafety(t *testing.T) {
	t.Run("DiscreteExhaustedVRAMReturnsZeroNotSystemHeadroom", func(t *testing.T) {
		hw := wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Memory: wire.SystemTelemetryMemory{
				VramTotalBytes:    uptr(24 * giB),
				VramUsedBytes:     uptr(24 * giB),
				FreeHeadroomBytes: 16 * giB, // System RAM headroom must NOT leak as free VRAM.
			},
		}
		free, total := freeAndTotalMemoryBytes(hw)
		if free != 0 || total != 24*giB {
			t.Fatalf("discrete full VRAM = (%d, %d), want (0, %d)", free, total, 24*giB)
		}

		// Over-reported VramUsedBytes > VramTotalBytes must also saturate to 0.
		hw.Memory.VramUsedBytes = uptr(26 * giB)
		free, total = freeAndTotalMemoryBytes(hw)
		if free != 0 || total != 24*giB {
			t.Fatalf("discrete over-used VRAM = (%d, %d), want (0, %d)", free, total, 24*giB)
		}
	})

	t.Run("UMA24GBMacZeroHeadroomAndOverflowSafety", func(t *testing.T) {
		// 24 GB Mac completely exhausted by apps (UsedBytes == TotalBytes, FreeHeadroomBytes == 0).
		oomMac := wire.SystemTelemetryHardware{
			Architecture: "uma",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:                 24 * giB,
				UsedBytes:                  24 * giB,
				RecommendedWorkingSetBytes: uptr(18 * giB),
				ModelWeightsBytes:          4 * giB,
				ActiveAppsBytes:            20 * giB,
				FreeHeadroomBytes:          0,
			},
		}
		free, total := freeAndTotalMemoryBytes(oomMac)
		if free != 0 || total != 18*giB {
			t.Fatalf("OOM 24GB Mac = (%d, %d), want (0, %d)", free, total, 18*giB)
		}

		// Overflow in inference memory components must saturate to 0 free, never wrap around.
		overflowUMA := wire.SystemTelemetryHardware{
			Architecture: "uma",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:                 24 * giB,
				RecommendedWorkingSetBytes: uptr(18 * giB),
				ModelWeightsBytes:          math.MaxUint64 - 10,
				KvCacheBytes:               100,
				ComputeBufferBytes:         100,
			},
		}
		free, total = freeAndTotalMemoryBytes(overflowUMA)
		if free != 0 || total != 18*giB {
			t.Fatalf("overflow UMA = (%d, %d), want (0, %d)", free, total, 18*giB)
		}

		// Working set exceeding physical RAM must clamp total to physical RAM.
		badWorkingSet := wire.SystemTelemetryHardware{
			Architecture: "uma",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:                 24 * giB,
				UsedBytes:                  12 * giB,
				RecommendedWorkingSetBytes: uptr(64 * giB),
				FreeHeadroomBytes:          12 * giB,
			},
		}
		free, total = freeAndTotalMemoryBytes(badWorkingSet)
		if free != 12*giB || total != 24*giB {
			t.Fatalf("oversized working set = (%d, %d), want (%d, %d)", free, total, 12*giB, 24*giB)
		}
	})

	t.Run("Round1SanitizesNonFiniteAndNegativeZero", func(t *testing.T) {
		for _, v := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
			got := round1(v)
			if math.IsNaN(got) || math.IsInf(got, 0) || got != 0 {
				t.Fatalf("round1(%v) = %v, want 0", v, got)
			}
		}
		if math.Signbit(round1(-0.0001)) {
			t.Fatalf("round1(-0.0001) returned negative zero")
		}
	})
}

func TestGameModeYieldControllerPeerLossSwitchAndCooldownReentry(t *testing.T) {
	now := time.Date(2026, 12, 28, 4, 0, 0, 0, time.UTC)
	ctrl := NewGameModeYieldController(GameModeConfig{
		Enabled:                       true,
		EnterHoldDuration:             5 * time.Second,
		CooldownDuration:              30 * time.Second,
		ExternalGPUUtilThresholdPct:   65.0,
		FullscreenGPUUtilThresholdPct: 45.0,
		Now:                           func() time.Time { return now },
	})

	calm := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
	busy := makeDiscreteTelemetry(24, 14, 80, 68, 0, 2, 0, false)

	// Enter yielding migrated to peer-a.
	_ = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-a"})
	now = now.Add(5 * time.Second)
	act := ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-a"})
	if act.Kind != YieldActionMigrateToPeer || act.TargetPeerID != "peer-a" {
		t.Fatalf("expected initial migrate to peer-a, got %+v", act)
	}

	// While already yielding, peer-a fails over to peer-b -> must emit migrate_to_peer(peer-b).
	now = now.Add(2 * time.Second)
	act = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-b"})
	if act.Kind != YieldActionMigrateToPeer || act.TargetPeerID != "peer-b" || act.State != YieldStateYielding {
		t.Fatalf("expected peer switch migrate_to_peer -> peer-b, got %+v (status=%+v)", act, ctrl.Status())
	}
	if st := ctrl.Status(); st.TargetPeerID != "peer-b" || st.ActiveAction != YieldActionMigrateToPeer {
		t.Fatalf("status did not update to peer-b: %+v", st)
	}

	// Repeating with same peer-b must not re-emit migration.
	now = now.Add(2 * time.Second)
	act = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-b"})
	if act.Kind != YieldActionNone {
		t.Fatalf("expected YieldActionNone when peer-b remains stable, got %+v", act)
	}

	// While already yielding, peer-b dies and no healthy peer remains -> must fall back to pause_background_models!
	now = now.Add(2 * time.Second)
	act = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: ""})
	if act.Kind != YieldActionPauseBackgroundModels || act.TargetPeerID != "" || act.State != YieldStateYielding {
		t.Fatalf("expected fallback to pause_background_models on peer loss, got %+v (status=%+v)", act, ctrl.Status())
	}
	if st := ctrl.Status(); st.ActiveAction != YieldActionPauseBackgroundModels || st.TargetPeerID != "" {
		t.Fatalf("status remained stuck on dead peer after fallback: %+v", st)
	}

	// Subsequent pressure tick with no peer must not spam duplicate pause actions.
	now = now.Add(2 * time.Second)
	act = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: ""})
	if act.Kind != YieldActionNone {
		t.Fatalf("expected YieldActionNone on repeated paused tick, got %+v", act)
	}

	// Enter cooldown while paused, then pressure returns with peer-c newly online -> upgrade on re-entry.
	now = now.Add(2 * time.Second)
	_ = ctrl.Evaluate(calm, ForegroundContext{})
	if ctrl.Status().State != YieldStateCooldown {
		t.Fatalf("expected cooldown, got %+v", ctrl.Status())
	}
	now = now.Add(5 * time.Second)
	act = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: "peer-c"})
	if act.Kind != YieldActionMigrateToPeer || act.TargetPeerID != "peer-c" || act.State != YieldStateYielding {
		t.Fatalf("expected upgrade to peer-c on cooldown re-entry, got %+v (status=%+v)", act, ctrl.Status())
	}

	// Enter cooldown while migrated to peer-c, then pressure returns with peer-c GONE -> must fall back to pause!
	now = now.Add(2 * time.Second)
	_ = ctrl.Evaluate(calm, ForegroundContext{PreferredPeerID: "peer-c"})
	now = now.Add(5 * time.Second)
	act = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true, PreferredPeerID: ""})
	if act.Kind != YieldActionPauseBackgroundModels || act.TargetPeerID != "" || act.State != YieldStateYielding {
		t.Fatalf("expected fallback pause on cooldown re-entry after peer-c loss, got %+v (status=%+v)", act, ctrl.Status())
	}
}

func TestGameModeNonFiniteConfigAndMetricsAndOOM24GBMacTrigger(t *testing.T) {
	now := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)

	t.Run("NonFiniteConfigThresholdsFallbackToDefaults", func(t *testing.T) {
		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:                       true,
			EnterHoldDuration:             5 * time.Second,
			CooldownDuration:              20 * time.Second,
			ExternalGPUUtilThresholdPct:   math.NaN(),
			FullscreenGPUUtilThresholdPct: math.Inf(1),
			LowHeadroomThresholdPct:       math.Inf(1),
			Now:                           func() time.Time { return now },
		})

		// Calm snap with 4 GiB external apps and plenty of free RAM must NOT false-trigger despite LowHeadroomThresholdPct=+Inf.
		calmWithApps := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		calmWithApps.Hardware.Memory.ActiveAppsBytes = 4 * giB
		_ = ctrl.Evaluate(calmWithApps, ForegroundContext{})
		now = now.Add(10 * time.Second)
		if act := ctrl.Evaluate(calmWithApps, ForegroundContext{}); act.Kind != YieldActionNone {
			t.Fatalf("false-triggered yield with +Inf LowHeadroomThresholdPct: %+v", act)
		}

		// Real GPU surge must still trigger despite NaN/+Inf configured GPU thresholds.
		busy := makeDiscreteTelemetry(24, 14, 80, 65, 0, 2, 0, false)
		_ = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Blender", IsFullscreen: true})
		now = now.Add(5 * time.Second)
		act := ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Blender", IsFullscreen: true})
		if act.Kind != YieldActionPauseBackgroundModels {
			t.Fatalf("NaN/+Inf config thresholds disabled yield detection: %+v", act)
		}
	})

	t.Run("NonFiniteGPUCountersAndDecodeTokS", func(t *testing.T) {
		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			CooldownDuration:  10 * time.Second,
			Now:               func() time.Time { return now },
		})

		// +Inf GPU utilization must NOT trigger false-positive yield.
		infSnap := makeDiscreteTelemetry(24, 18, math.Inf(1), 50, 0, 2, 0, false)
		_ = ctrl.Evaluate(infSnap, ForegroundContext{ExternalGPUUtilPct: fptr(math.Inf(1))})
		now = now.Add(6 * time.Second)
		if act := ctrl.Evaluate(infSnap, ForegroundContext{ExternalGPUUtilPct: fptr(math.Inf(1))}); act.Kind != YieldActionNone {
			t.Fatalf("+Inf GPU utilization triggered false-positive yield: %+v", act)
		}

		// NaN ExternalGPUUtilPct must fall through to valid snap.Hardware.Gpu.UtilPct,
		// and NaN DecodeTokS with 0 active requests must not block llmQuiet detection.
		busyWithNaN := makeDiscreteTelemetry(24, 18, 85, 60, 0, 2, 0, false)
		busyWithNaN.Inference.DecodeTokS = math.NaN()
		_ = ctrl.Evaluate(busyWithNaN, ForegroundContext{ProcessName: "Blender", ExternalGPUUtilPct: fptr(math.NaN())})
		now = now.Add(5 * time.Second)
		act := ctrl.Evaluate(busyWithNaN, ForegroundContext{ProcessName: "Blender", ExternalGPUUtilPct: fptr(math.NaN())})
		if act.Kind != YieldActionPauseBackgroundModels {
			t.Fatalf("NaN ExternalGPUUtilPct or DecodeTokS blocked valid GPU surge yield: %+v", act)
		}
	})

	t.Run("OOM24GBMacTriggersVRAMHeadroomDropAndSubMillisecondCooldownCeil", func(t *testing.T) {
		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			CooldownDuration:  10 * time.Second,
			Now:               func() time.Time { return now },
		})
		oomMacSnap := wire.SystemTelemetrySnapshot{
			Hardware: wire.SystemTelemetryHardware{
				Architecture: "uma",
				Thermal:      wire.SystemTelemetryThermal{State: "nominal"},
				Memory: wire.SystemTelemetryMemory{
					TotalBytes:                 24 * giB,
					UsedBytes:                  24 * giB,
					RecommendedWorkingSetBytes: uptr(18 * giB),
					ModelWeightsBytes:          4 * giB,
					ActiveAppsBytes:            20 * giB,
					FreeHeadroomBytes:          0,
				},
			},
		}
		_ = ctrl.Evaluate(oomMacSnap, ForegroundContext{ProcessName: "UnrealEditor"})
		now = now.Add(5 * time.Second)
		act := ctrl.Evaluate(oomMacSnap, ForegroundContext{ProcessName: "UnrealEditor"})
		if act.Kind != YieldActionPauseBackgroundModels || act.ReasonCode != "vram_headroom_drop" {
			t.Fatalf("OOM 24GB Mac did not trigger vram_headroom_drop: %+v", act)
		}

		// Enter cooldown and advance to 500us before completion: CooldownRemainingS must still be 1.
		calmSnap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		now = now.Add(time.Second)
		_ = ctrl.Evaluate(calmSnap, ForegroundContext{})
		now = now.Add(10*time.Second - 500*time.Microsecond)
		if rem := ctrl.Status().CooldownRemainingS; rem != 1 {
			t.Fatalf("CooldownRemainingS = %d with 500us left, want 1", rem)
		}
	})
}

func collectSharedRefPaths(a, b reflect.Value, path string, shared *[]string) {
	if !a.IsValid() || !b.IsValid() {
		return
	}
	switch a.Kind() {
	case reflect.Pointer:
		if a.IsNil() || b.IsNil() {
			return
		}
		if a.Pointer() == b.Pointer() {
			*shared = append(*shared, path)
			return
		}
		collectSharedRefPaths(a.Elem(), b.Elem(), path, shared)
	case reflect.Slice:
		if a.Len() == 0 || b.Len() == 0 {
			return
		}
		if a.Pointer() == b.Pointer() {
			*shared = append(*shared, path)
			return
		}
		n := min(a.Len(), b.Len())
		for i := range n {
			collectSharedRefPaths(a.Index(i), b.Index(i), path+"[]", shared)
		}
	case reflect.Struct:
		t := a.Type()
		for i := range a.NumField() {
			if !t.Field(i).IsExported() {
				continue
			}
			collectSharedRefPaths(a.Field(i), b.Field(i), path+"."+t.Field(i).Name, shared)
		}
	}
}

func buildFullyPopulatedTelemetrySnapshot() wire.SystemTelemetrySnapshot {
	return wire.SystemTelemetrySnapshot{
		ObservedAt:       "2026-12-28T06:00:00Z",
		SampleIntervalMs: uptr(1000),
		HistoryDelta:     bptr(true),
		EventsDelta:      bptr(false),
		History: []wire.SystemTelemetryHistorySample{
			{
				TimestampMs:   1000,
				DecodeTokS:    42.0,
				PrefillTokS:   200.0,
				TtftMs:        fptr(120.0),
				MemoryUsedPct: 55.0,
				SwapUsedBytes: uptr(128 << 20),
				GpuUtilPct:    fptr(35.0),
				SystemPowerW:  fptr(24.0),
				GpuTempC:      fptr(58.0),
				ActiveSlots:   1,
			},
		},
		Events: []wire.SystemTelemetryEvent{
			{
				ID:          "ev-1",
				TimestampMs: 1000,
				Kind:        "info",
				Severity:    "info",
				ModelID:     "qwen3-8b",
				Subsystem:   "mesh",
				Summary:     "loaded",
				Detail:      json.RawMessage(`{"k":"v"}`),
			},
		},
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Platform:     "darwin",
			Arch:         "arm64",
			Hostname:     "mac-24gb.local",
			ChipName:     "Apple M4",
			OsLabel:      "macOS",
			GpuName:      "Apple M4 GPU",
			GpuCoreCount: uptr(10),
			AneCores:     uptr(16),
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:                 24 * giB,
				UsedBytes:                  12 * giB,
				RecommendedWorkingSetBytes: uptr(18 * giB),
				ModelWeightsBytes:          4 * giB,
				KvCacheBytes:               1 * giB,
				ComputeBufferBytes:         512 << 20,
				PinnedRetrievalBytes:       uptr(256 << 20),
				PinnedRetrievalSource:      "measured",
				MultimodalBytes:            uptr(512 << 20),
				VoiceBytes:                 uptr(256 << 20),
				OsWiredBytes:               uptr(3 * giB),
				ActiveAppsBytes:            2 * giB,
				CompressedBytes:            uptr(512 << 20),
				FreeHeadroomBytes:          12 * giB,
				VramTotalBytes:             uptr(18 * giB),
				VramUsedBytes:              uptr(6 * giB),
				VramFreeBytes:              uptr(12 * giB),
				SystemRamTotalBytes:        24 * giB,
				SystemRamUsedBytes:         12 * giB,
				SystemRamAvailableBytes:    12 * giB,
				MemoryPressure:             "normal",
				SwapUsedBytes:              uptr(64 << 20),
				SwapTotalBytes:             uptr(2 * giB),
				SwapIoMbS:                  fptr(0.5),
			},
			Bandwidth: wire.SystemTelemetryBandwidth{
				EffectiveDecodeGbS: fptr(90.0),
				TheoreticalGbS:     fptr(120.0),
				UtilizationPct:     fptr(75.0),
				Source:             "measured",
			},
			Disk: wire.SystemTelemetryDisk{
				TotalBytes:      uptr(512 * giB),
				FreeBytes:       uptr(200 * giB),
				ModelCacheBytes: uptr(30 * giB),
				ReadMbS:         fptr(10.0),
				WriteMbS:        fptr(5.0),
			},
			Cpu: wire.SystemTelemetryCpu{
				TotalCores:     10,
				LogicalThreads: uptr(10),
				LoadPct:        fptr(25.0),
				LoadAvg:        []float64{1.0, 0.8, 0.6},
				Clusters: []wire.SystemTelemetryCpuCluster{
					{ID: "p", Name: "P", Kind: "performance", Cores: 4, LoadPct: fptr(30.0), FreqGhz: fptr(4.0)},
				},
			},
			Gpu: wire.SystemTelemetryGpu{
				UtilPct:          fptr(20.0),
				RendererPct:      fptr(15.0),
				TilerPct:         fptr(5.0),
				AllocSystemBytes: uptr(6 * giB),
				InUseSystemBytes: uptr(5 * giB),
				FreqMhz:          fptr(1200.0),
				MaxFreqMhz:       fptr(1400.0),
				AneUtilPct:       fptr(10.0),
			},
			Power: wire.SystemTelemetryPower{
				PackageW: fptr(18.0),
				LimitW:   fptr(30.0),
				CpuW:     fptr(6.0),
				GpuW:     fptr(10.0),
				AneW:     fptr(2.0),
			},
			Thermal: wire.SystemTelemetryThermal{
				SocTempC:         fptr(55.0),
				GpuTempC:         fptr(54.0),
				ThrottleTempC:    fptr(95.0),
				State:            "nominal",
				CpuSpeedLimitPct: fptr(100.0),
				FanRpm:           fptr(1500.0),
				FanMaxRpm:        fptr(5000.0),
				FanPct:           fptr(30.0),
			},
		},
		Inference: wire.SystemTelemetryInference{
			TtftLiveMs:                   fptr(95.0),
			TtftP50Ms:                    fptr(100.0),
			TtftP95Ms:                    fptr(180.0),
			TheoreticalDecodeCeilingTokS: fptr(80.0),
			BandwidthEfficiencyPct:       fptr(70.0),
			RequestsDeferred:             uptr(2),
			KvCacheUsedPct:               fptr(25.0),
			KvCacheUsageRatio:            fptr(0.25),
			PrefixCacheHitRatePct:        fptr(80.0),
			LoadedModels: []wire.SystemTelemetryLoadedModel{
				{
					ID:                     "qwen3-8b",
					Name:                   "Qwen3 8B",
					Engine:                 "omlx",
					Quant:                  "4bit",
					VramBytes:              4 * giB,
					KvBytes:                uptr(1 * giB),
					RamBytes:               uptr(4 * giB),
					ContextWindow:          32768,
					Slots:                  2,
					ActiveSlots:            1,
					KeepAliveRemainingSec:  uptr(300),
					Status:                 "loaded",
					WarmDecodeTokS:         fptr(55.0),
					WarmPrefillTokS:        fptr(450.0),
					TrainedContextTokens:   uptr(32768),
					KvCacheUsageRatio:      fptr(0.25),
					RequestsDeferred:       uptr(1),
					HotCacheUsedBytes:      uptr(512 << 20),
					HotCacheMaxBytes:       uptr(2 * giB),
					PagedSsdCacheUsedBytes: uptr(1 * giB),
					PagedSsdCacheMaxBytes:  uptr(16 * giB),
					CacheEfficiency:        fptr(0.9),
					AvgPrefillTps:          fptr(400.0),
					AvgGenerationTps:       fptr(52.0),
					AnePrefillAvailable:    bptr(true),
					NativeKernelActive:     bptr(true),
					CustomKernelsAvailable: uptr(4),
					CustomKernelsTotal:     uptr(4),
					WaitingRequests:        uptr(0),
					PrefillingRequests:     uptr(0),
					GeneratingRequests:     uptr(1),
					PreflightRejections:    uptr(0),
					OldestActiveSeconds:    fptr(1.5),
					Stalled:                bptr(false),
					MemoryGuardMode:        "strict",
					MemoryGuardGb:          uptr(18),
					MemoryPressureLevel:    "normal",
				},
			},
			Slots: []wire.SystemTelemetrySlot{
				{
					ID:                 0,
					ModelID:            "qwen3-8b",
					Busy:               true,
					NCtx:               uptr(8192),
					PromptTokens:       uptr(512),
					PromptProcessed:    uptr(512),
					CachedPromptTokens: uptr(256),
					DecodedTokens:      uptr(64),
					LiveDecodeTokS:     fptr(55.0),
					Client:             "room-1",
				},
			},
			Requests: []wire.SystemTelemetryRequest{
				{
					ID:             "req-1",
					Client:         "room-1",
					ModelID:        "qwen3-8b",
					ModelName:      "Qwen3 8B",
					Stage:          "decoding",
					SlotID:         uptr(0),
					TtftMs:         fptr(95.0),
					LiveDecodeTokS: fptr(55.0),
					ContextUsedPct: fptr(12.5),
					CompletedAtMs:  uptr(2000),
				},
			},
			Bottleneck: wire.SystemTelemetryBottleneck{
				Kind:              "healthy",
				Severity:          "healthy",
				DominantFactorPct: fptr(50.0),
				ReasonCode:        "ok",
			},
		},
	}
}

func TestCloneTelemetrySnapshotFullFieldIsolationAndRaceSafety(t *testing.T) {
	orig := buildFullyPopulatedTelemetrySnapshot()
	cloned := cloneTelemetrySnapshot(orig)

	var shared []string
	collectSharedRefPaths(reflect.ValueOf(orig), reflect.ValueOf(cloned), "Snapshot", &shared)
	if len(shared) > 0 {
		t.Fatalf("cloneTelemetrySnapshot aliased %d pointer/slice fields: %v", len(shared), shared)
	}

	router := NewMeshRouter(RouterConfig{})
	if err := router.UpsertPeer(PeerNode{
		PeerID:       "peer-full",
		Online:       true,
		EndpointURL:  "http://192.168.1.40:8080/v1",
		RTTMs:        2.0,
		LoadedModels: []string{"qwen3-8b"},
		Telemetry:    orig,
	}); err != nil {
		t.Fatalf("UpsertPeer: %v", err)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := range 200 {
			*orig.Hardware.Memory.PinnedRetrievalBytes = uint64(i)
			*orig.Hardware.Memory.MultimodalBytes = uint64(i)
			*orig.Hardware.Memory.VoiceBytes = uint64(i)
			*orig.Inference.RequestsDeferred = uint64(i)
			*orig.Inference.LoadedModels[0].AnePrefillAvailable = (i%2 == 0)
			*orig.Inference.LoadedModels[0].HotCacheUsedBytes = uint64(i)
			*orig.HistoryDelta = (i%2 == 0)
			*orig.History[0].TtftMs = float64(i)
			orig.Events[0].Detail[0] = '{'
		}
	}()
	go func() {
		defer wg.Done()
		for range 200 {
			peers := router.SnapshotPeers()
			for _, p := range peers {
				if _, err := json.Marshal(p); err != nil {
					t.Errorf("json.Marshal snapshot: %v", err)
					return
				}
			}
		}
	}()
	wg.Wait()
}

func TestMeshRouterAndGameModeConcurrentHardening(t *testing.T) {
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 28, 7, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}

	router := NewMeshRouter(RouterConfig{
		PeerStaleTTL:     30 * time.Second,
		FailureThreshold: 2,
		OpenCooldown:     10 * time.Second,
		MaxPeers:         8,
		Now:              clock,
	})
	ctrl := NewGameModeYieldController(GameModeConfig{
		Enabled:           true,
		EnterHoldDuration: 2 * time.Second,
		CooldownDuration:  5 * time.Second,
		Now:               clock,
	})

	healthySnap := makeDiscreteTelemetry(24, 16, 15, 55, 0, 4, 0, false)
	busySnap := makeDiscreteTelemetry(24, 12, 85, 68, 0, 4, 0, false)

	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		for i := range 200 {
			rtt := 5.0
			if i%5 == 0 {
				rtt = math.NaN()
			}
			_ = router.UpsertPeer(PeerNode{
				PeerID:       "peer-a",
				Online:       true,
				EndpointURL:  "http://192.168.1.50:8080/v1",
				RTTMs:        rtt,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    healthySnap,
			})
			if i%7 == 0 {
				router.RecordFailure("peer-a")
			} else if i%11 == 0 {
				router.RecordSuccess("peer-a")
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := range 200 {
			clockMu.Lock()
			if i%13 == 0 {
				now = now.Add(-time.Minute)
			} else {
				now = now.Add(time.Second)
			}
			clockMu.Unlock()
			maxRTT := 100.0
			if i%4 == 0 {
				maxRTT = math.NaN()
			}
			_, _ = router.SelectPeer(RouteRequest{
				ModelID:            "qwen3-8b",
				MaxAcceptableRTTMs: maxRTT,
			})
			_ = router.SnapshotPeers()
		}
	}()
	go func() {
		defer wg.Done()
		peers := []string{"peer-a", "peer-b", ""}
		for i := range 200 {
			snap := busySnap
			if i%6 == 0 {
				snap = healthySnap
			}
			_ = ctrl.Evaluate(snap, ForegroundContext{
				ProcessName:     "Cyberpunk2077",
				IsFullscreen:    true,
				PreferredPeerID: peers[i%len(peers)],
			})
		}
	}()
	go func() {
		defer wg.Done()
		for i := range 200 {
			st := ctrl.Status()
			if st.CooldownRemainingS < 0 || st.CooldownRemainingS > 5 {
				t.Errorf("CooldownRemainingS out of bounds: %d", st.CooldownRemainingS)
				return
			}
			if i%29 == 0 {
				_ = ctrl.SetEnabled(false)
				_ = ctrl.SetEnabled(true)
			}
		}
	}()
	wg.Wait()
}

func TestR2DiscreteVRAMReconciledAndNoHostRAMFallback(t *testing.T) {
	now := time.Date(2026, 12, 28, 11, 0, 0, 0, time.UTC)

	t.Run("P2_2_RawVramFreeCannotOverrideReconciledSpillover", func(t *testing.T) {
		// Replays internal/telemetry/telemetry_test.go:774-800,834-840:
		// 16 GiB total VRAM, 2 GiB raw used, 14 GiB raw free, 16+2+1 GiB reconciled spillover.
		hw := wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Platform:     "windows",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:              16 * giB,
				UsedBytes:               16 * giB,
				ModelWeightsBytes:       16 * giB,
				KvCacheBytes:            2 * giB,
				ComputeBufferBytes:      1 * giB,
				FreeHeadroomBytes:       0,
				VramTotalBytes:          uptr(16 * giB),
				VramUsedBytes:           uptr(2 * giB),
				VramFreeBytes:           uptr(14 * giB),
				SystemRamTotalBytes:     32 * giB,
				SystemRamAvailableBytes: 20 * giB,
			},
		}
		free, total := freeAndTotalMemoryBytes(hw)
		if free != 0 || total != 16*giB {
			t.Fatalf("spillover discrete free/total = (%d, %d), want (0, %d)", free, total, 16*giB)
		}

		// Router must reject 4 GiB cold load on this peer.
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "win-spillover",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.61:8080/v1",
			RTTMs:           3.0,
			LastSeenAt:      now,
			AvailableModels: []string{"qwen3-8b"},
			Telemetry:       wire.SystemTelemetrySnapshot{Hardware: hw},
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{
			ModelID:             "qwen3-8b",
			RequiredMemoryBytes: 4 * giB,
			AllowColdLoad:       true,
		}); err == nil {
			t.Fatalf("router admitted 4 GiB cold load despite reconciled zero VRAM: %+v", dec)
		}

		// WDDM under-report: 16 GiB total, 2 GiB raw used, 14 GiB raw free, 12 GiB reconciled used -> 4 GiB free.
		wddmUnder := wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Platform:     "windows",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:         16 * giB,
				UsedBytes:          12 * giB,
				ModelWeightsBytes:  10 * giB,
				KvCacheBytes:       1 * giB,
				ComputeBufferBytes: 1 * giB,
				FreeHeadroomBytes:  4 * giB,
				VramTotalBytes:     uptr(16 * giB),
				VramUsedBytes:      uptr(2 * giB),
				VramFreeBytes:      uptr(14 * giB),
			},
		}
		freeUnder, totalUnder := freeAndTotalMemoryBytes(wddmUnder)
		if freeUnder != 4*giB || totalUnder != 16*giB {
			t.Fatalf("WDDM under-report free/total = (%d, %d), want (%d, %d)", freeUnder, totalUnder, 4*giB, 16*giB)
		}
	})

	t.Run("P2_3_DiscreteWithoutVramTotalNeverFallsThroughToHostRAM", func(t *testing.T) {
		// NVIDIA discrete GPU with total N/A (nil or 0), used 8 GiB, free 0, host 24 GiB w/ 16 GiB avail.
		for _, totalPtr := range []*uint64{nil, uptr(0)} {
			hw := wire.SystemTelemetryHardware{
				Architecture: "discrete",
				Platform:     "linux",
				Memory: wire.SystemTelemetryMemory{
					TotalBytes:              24 * giB,
					UsedBytes:               8 * giB,
					FreeHeadroomBytes:       16 * giB,
					SystemRamTotalBytes:     24 * giB,
					SystemRamUsedBytes:      8 * giB,
					SystemRamAvailableBytes: 16 * giB,
					VramTotalBytes:          totalPtr,
					VramUsedBytes:           uptr(8 * giB),
					VramFreeBytes:           uptr(0),
				},
			}
			free, total := freeAndTotalMemoryBytes(hw)
			if free != 0 {
				t.Fatalf("discrete without VramTotal leaked host RAM: free=%d total=%d, want free=0", free, total)
			}

			router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "nvidia-no-total",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.62:8080/v1",
				RTTMs:           2.0,
				LastSeenAt:      now,
				AvailableModels: []string{"qwen3-8b"},
				Telemetry:       wire.SystemTelemetrySnapshot{Hardware: hw},
			}); err != nil {
				t.Fatalf("UpsertPeer: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{
				ModelID:             "qwen3-8b",
				RequiredMemoryBytes: 4 * giB,
				AllowColdLoad:       true,
			}); err == nil {
				t.Fatalf("discrete GPU without VramTotal admitted 4 GiB cold load using host RAM: %+v", dec)
			}
		}
	})

	t.Run("P3_1_MissingVMStatOnMacUMADoesNotSynthesizeFullRAM", func(t *testing.T) {
		// 24 GiB Mac, working set 18 GiB, model weights 4 GiB, missing vm_stat:
		// collector.go yields TotalBytes=24GiB, UsedBytes=4GiB, FreeHeadroomBytes=20GiB,
		// SystemRamTotalBytes=24GiB, SystemRamAvailableBytes=0, SystemRamUsedBytes=24GiB.
		hw := wire.SystemTelemetryHardware{
			Architecture: "uma",
			Platform:     "darwin",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:                 24 * giB,
				UsedBytes:                  4 * giB,
				RecommendedWorkingSetBytes: uptr(18 * giB),
				ModelWeightsBytes:          4 * giB,
				OsWiredBytes:               uptr(0),
				CompressedBytes:            uptr(0),
				ActiveAppsBytes:            0,
				FreeHeadroomBytes:          20 * giB,
				SystemRamTotalBytes:        24 * giB,
				SystemRamUsedBytes:         24 * giB,
				SystemRamAvailableBytes:    0,
			},
		}
		free, total := freeAndTotalMemoryBytes(hw)
		if free != 14*giB || total != 18*giB {
			t.Fatalf("missing vm_stat 24GB Mac free/total = (%d, %d), want (%d, %d)", free, total, 14*giB, 18*giB)
		}
	})
}

func TestR2EndpointValidationRTTFreshnessCapSelectionJSONAndHalfOpen(t *testing.T) {
	t.Run("P2_4_RejectsUnparsableAltEndpointBeforeRanking", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})

		// Primary "http://p" with NaN RTT + unparsable alt "http://[" with 1ms RTT must NOT pick "http://[".
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-malformed-alt",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://p",
			RTTMs:           math.NaN(),
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://[", RTTMs: 1.0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
		}); err != nil {
			t.Fatalf("UpsertPeer with valid primary http://p failed: %v", err)
		}
		snaps := router.SnapshotPeers()
		if len(snaps) != 1 || snaps[0].EndpointURL != "http://p" {
			t.Fatalf("malformed alt URL was selected: %+v", snaps)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected invalid_rtt rejection when only malformed alt had finite RTT, got %+v", dec)
		}

		// Peer with ONLY unparsable/invalid-scheme endpoints must be rejected by UpsertPeer.
		if err := router.UpsertPeer(PeerNode{
			PeerID:      "peer-all-bad-url",
			Online:      true,
			EndpointURL: "http://[",
			RTTMs:       1.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "ftp://192.168.1.9:8080", RTTMs: 1.0},
				{Source: DiscoverySourceTailscale, URL: "http:///nohost", RTTMs: 1.0},
			},
		}); err == nil {
			t.Fatal("expected ErrInvalidPeer when all remote endpoints are unparsable or invalid")
		}
	})

	t.Run("P3_2_SnapshotRoundTripAndStaleInvalidRTTDoNotExtendEligibility", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// (a) Upsert NaN RTT -> rejected -> round-trip SnapshotPeers().PeerNode back to UpsertPeer -> still rejected!
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-nan",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.70:8080/v1",
			RTTMs:           math.NaN(),
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer peer-nan: %v", err)
		}
		if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatal("expected initial NaN RTT rejection")
		}
		roundTripped := router.SnapshotPeers()[0].PeerNode
		if err := router.UpsertPeer(roundTripped); err != nil {
			t.Fatalf("round-trip UpsertPeer: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("round-tripped NaN peer unexpectedly admitted at 0ms: %+v", dec)
		}

		// (b) 1ms valid RTT at t=0 followed at +61s by NaN RTT UpdateTelemetry must NOT stay eligible!
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-stale-rtt",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.71:8080/v1",
			RTTMs:           1.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer peer-stale-rtt: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-stale-rtt" {
			t.Fatalf("expected peer-stale-rtt eligible at t=0, got %+v err=%v", dec, err)
		}
		now = now.Add(61 * time.Second)
		router.UpdateTelemetry("peer-stale-rtt", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), math.NaN())
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("NaN RTT update at +61s refreshed eligibility indefinitely: %+v", dec)
		}
	})

	t.Run("P3_3_TransportPreferenceAppliesAfterMaxRTTCap", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-dual",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.77:8080/v1",
			RTTMs:           9.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://192.168.1.77:8080/v1", RTTMs: 11.0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer peer-dual: %v", err)
		}

		// With cap=10ms, Tailscale 9ms must be selected rather than rejecting via mDNS 11ms.
		dec, err := router.SelectPeer(RouteRequest{
			ModelID:            "qwen3-8b",
			MaxAcceptableRTTMs: 10.0,
		})
		if err != nil {
			t.Fatalf("SelectPeer cap=10ms failed instead of choosing 9ms Tailscale endpoint: %v (candidates=%+v)", err, dec.Candidates)
		}
		if dec.TargetEndpoint != "http://100.64.0.77:8080/v1" || dec.DiscoverySource != DiscoverySourceTailscale {
			t.Fatalf("expected Tailscale 9ms endpoint, got %s (%s)", dec.TargetEndpoint, dec.DiscoverySource)
		}

		// With cap=50ms, both are in-cap so mDNS 11ms wins via 3ms LAN preference.
		decWide, err := router.SelectPeer(RouteRequest{
			ModelID:            "qwen3-8b",
			MaxAcceptableRTTMs: 50.0,
		})
		if err != nil || decWide.TargetEndpoint != "http://192.168.1.77:8080/v1" || decWide.DiscoverySource != DiscoverySourceMDNS {
			t.Fatalf("expected mDNS 11ms under 50ms cap, got %+v err=%v", decWide, err)
		}
	})

	t.Run("P3_4_FullJSONSafeTelemetrySanitization", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})

		badSnap := buildFullyPopulatedTelemetrySnapshot()
		badSnap.Hardware.Thermal.GpuTempC = fptr(math.Inf(1))
		badSnap.Hardware.Cpu.LoadAvg = []float64{math.NaN(), math.Inf(-1)}
		badSnap.Inference.DecodeTokS = math.NaN()
		badSnap.Inference.LoadedModels[0].WarmDecodeTokS = fptr(math.Inf(1))
		badSnap.History[0].TtftMs = fptr(math.NaN())
		badSnap.Events[0].Detail = json.RawMessage(`{"bad":NaN}`)

		if err := router.UpsertPeer(PeerNode{
			PeerID:       "peer-json",
			Online:       true,
			EndpointURL:  "http://192.168.1.80:8080/v1",
			RTTMs:        2.0,
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    badSnap,
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		if _, err := json.Marshal(router.SnapshotPeers()); err != nil {
			t.Fatalf("SnapshotPeers JSON marshal failed after UpsertPeer with non-finite telemetry: %v", err)
		}

		badSnap2 := makeDiscreteTelemetry(24, 18, math.NaN(), math.Inf(1), 0, 4, 0, false)
		badSnap2.Inference.DecodeTokS = math.NaN()
		badSnap2.Events = []wire.SystemTelemetryEvent{
			{ID: "e2", TimestampMs: 1, Kind: "err", Severity: "warn", Subsystem: "mesh", Summary: "x", Detail: json.RawMessage(`Infinity`)},
		}
		router.UpdateTelemetry("peer-json", badSnap2, 2.5)
		if _, err := json.Marshal(router.SnapshotPeers()); err != nil {
			t.Fatalf("SnapshotPeers JSON marshal failed after UpdateTelemetry with non-finite telemetry: %v", err)
		}
	})

	t.Run("P3_5_SnapshotAndSelectPersistCircuitRollbackReanchorConsistently", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:     2 * time.Hour,
			FailureThreshold: 1,
			OpenCooldown:     30 * time.Second,
			Now:              func() time.Time { return now },
		})
		if err := router.UpsertPeer(PeerNode{
			PeerID:       "peer-cb",
			Online:       true,
			EndpointURL:  "http://192.168.1.85:8080/v1",
			RTTMs:        2.0,
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		// Circuit opens at 12:00:00; clock rolls back to 11:00:00.
		if st := router.RecordFailure("peer-cb"); st != CircuitOpen {
			t.Fatalf("expected CircuitOpen, got %s", st)
		}
		now = time.Date(2026, 12, 28, 11, 0, 0, 0, time.UTC)
		snaps := router.SnapshotPeers()
		wantExpiry := now.Add(30 * time.Second)
		if snaps[0].CircuitOpensUntil == nil || !snaps[0].CircuitOpensUntil.Equal(wantExpiry) {
			t.Fatalf("SnapshotPeers CircuitOpensUntil = %v, want %v", snaps[0].CircuitOpensUntil, wantExpiry)
		}

		// At exact promised expiry (11:00:30), SelectPeer must allow half-open probe instead of shifting expiry to 11:01:00.
		now = wantExpiry
		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetPeerID != "peer-cb" {
			t.Fatalf("SelectPeer at SnapshotPeers promised expiry %v failed: dec=%+v err=%v", wantExpiry, dec, err)
		}
	})

	t.Run("P3_6_AtomicHalfOpenSingleProbeReservation", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:     time.Minute,
			FailureThreshold: 1,
			OpenCooldown:     20 * time.Second,
			Now:              func() time.Time { return now },
		})
		if err := router.UpsertPeer(PeerNode{
			PeerID:       "peer-ho",
			Online:       true,
			EndpointURL:  "http://192.168.1.86:8080/v1",
			RTTMs:        2.0,
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		_ = router.RecordFailure("peer-ho")
		now = now.Add(20 * time.Second)
		router.UpdateTelemetry("peer-ho", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), 2.0)

		// First SelectPeer wins the single half-open probe.
		dec1, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec1.TargetPeerID != "peer-ho" {
			t.Fatalf("first half-open SelectPeer failed: dec=%+v err=%v", dec1, err)
		}

		// Second SelectPeer before RecordSuccess/RecordFailure must be rejected (probe already in flight).
		dec2, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err == nil {
			t.Fatalf("second SelectPeer also won single half-open probe: %+v", dec2)
		}

		// After probe timeout fallback without settlement, a new probe is allowed (no permanent wedge).
		now = now.Add(20 * time.Second)
		router.UpdateTelemetry("peer-ho", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), 2.0)
		dec3, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec3.TargetPeerID != "peer-ho" {
			t.Fatalf("half-open probe did not recover after timeout fallback: dec=%+v err=%v", dec3, err)
		}

		// Concurrent race: only 1 of 16 goroutines can win a single half-open probe.
		router.RecordFailure("peer-ho")
		now = now.Add(20 * time.Second)
		router.UpdateTelemetry("peer-ho", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), 2.0)
		var (
			wg   sync.WaitGroup
			mu   sync.Mutex
			wins int
		)
		for range 16 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if d, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil && d.TargetPeerID == "peer-ho" {
					mu.Lock()
					wins++
					mu.Unlock()
				}
			}()
		}
		wg.Wait()
		if wins != 1 {
			t.Fatalf("concurrent half-open probe wins = %d, want exactly 1", wins)
		}
		router.RecordSuccess("peer-ho")
	})

	t.Run("P2_1_SelectFailoverPeerStrictlyClosedRemoteAndReadOnlyHalfOpen", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:     60 * time.Second,
			FailureThreshold: 1,
			OpenCooldown:     20 * time.Second,
			Now:              func() time.Time { return now },
		})

		// Local peer must never be selected as failover target.
		if err := router.UpsertPeer(PeerNode{
			PeerID:      "local",
			IsLocal:     true,
			Online:      true,
			EndpointURL: "http://127.0.0.1:8080/v1",
			LastSeenAt:  now,
			Telemetry:   makeDiscreteTelemetry(24, 20, 5, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("upsert local: %v", err)
		}

		// Peer with 0 free VRAM out of 24 GiB must be rejected as failover.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "a-full-vram",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.90:8080/v1",
			RTTMs:           1.0,
			LastSeenAt:      now,
			Telemetry:       makeDiscreteTelemetry(24, 0, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("upsert a-full-vram: %v", err)
		}

		// Half-open peer must NOT be selected by SelectFailoverPeer, and calling
		// SelectFailoverPeer must NOT consume its single half-open probe reservation.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "b-half-open",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.91:8080/v1",
			RTTMs:           1.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 20, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("upsert b-half-open: %v", err)
		}
		_ = router.RecordFailure("b-half-open")
		now = now.Add(20 * time.Second)
		router.UpdateTelemetry("b-half-open", makeDiscreteTelemetry(24, 20, 10, 50, 0, 4, 0, false), 1.0)

		if dec, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer unexpectedly selected non-closed or zero-headroom peer: %+v", dec)
		}

		// Confirm SelectFailoverPeer did NOT consume b-half-open's single probe slot.
		probeDec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || probeDec.TargetPeerID != "b-half-open" {
			t.Fatalf("SelectFailoverPeer consumed or blocked b-half-open probe: dec=%+v err=%v", probeDec, err)
		}

		// Add two healthy closed remote peers: c-slow (Tailscale 80ms) and d-fast (mDNS 2ms).
		// SelectFailoverPeer must rank d-fast above lexicographically earlier c-slow.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "c-slow",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.92:8080/v1",
			RTTMs:           80.0,
			LastSeenAt:      now,
			Telemetry:       makeDiscreteTelemetry(24, 10, 20, 60, 2, 4, 1, false),
		}); err != nil {
			t.Fatalf("upsert c-slow: %v", err)
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "d-fast",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.93:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			Telemetry:       makeDiscreteTelemetry(24, 20, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("upsert d-fast: %v", err)
		}

		dec, ok := router.SelectFailoverPeer()
		if !ok || dec.TargetPeerID != "d-fast" {
			t.Fatalf("SelectFailoverPeer = (%+v, %v), want d-fast", dec, ok)
		}
	})
}

func TestR3FindingsRedToGreen(t *testing.T) {
	t.Run("A_PerEndpointSampleFreshness", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-dual",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.10:8080/v1",
			RTTMs:           9.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://192.168.1.10:8080/v1", RTTMs: 11.0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		// At t0+61s, UpdateTelemetry updates ONLY active mDNS RTT to 500ms;
		// untouched 9ms Tailscale endpoint is expired and must NOT be selected.
		now = now.Add(61 * time.Second)
		router.UpdateTelemetry("peer-dual", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), 500.0)

		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer chose expired 9ms Tailscale endpoint after mDNS degraded to 500ms: %+v", dec)
		}
		if dec, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer chose expired 9ms Tailscale endpoint: %+v", dec)
		}
	})

	t.Run("B_UMAPhysicalRAMBoundsWithoutWorkingSet", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
		hw := wire.SystemTelemetryHardware{
			Architecture: "uma",
			Platform:     "darwin",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:              24 * giB,
				UsedBytes:               19 * giB,
				FreeHeadroomBytes:       5 * giB,
				ActiveAppsBytes:         15 * giB,
				SystemRamTotalBytes:     24 * giB,
				SystemRamUsedBytes:      23 * giB,
				SystemRamAvailableBytes: 1 * giB,
			},
		}
		free, total := freeAndTotalMemoryBytes(hw)
		if free != 1*giB || total != 24*giB {
			t.Fatalf("UMA without working set free/total = (%d, %d), want (%d, %d)", free, total, 1*giB, 24*giB)
		}

		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "mac-no-ws",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.21:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			AvailableModels: []string{"qwen3-8b"},
			Telemetry:       wire.SystemTelemetrySnapshot{Hardware: hw},
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{
			ModelID:             "qwen3-8b",
			RequiredMemoryBytes: 4 * giB,
			AllowColdLoad:       true,
		}); err == nil {
			t.Fatalf("UMA without working set admitted 4 GiB cold load with only 1 GiB SystemRamAvailable: %+v", dec)
		}

		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			CooldownDuration:  10 * time.Second,
			Now:               func() time.Time { return now },
		})
		snap := wire.SystemTelemetrySnapshot{Hardware: hw}
		_ = ctrl.Evaluate(snap, ForegroundContext{ProcessName: "Blender"})
		now = now.Add(5 * time.Second)
		act := ctrl.Evaluate(snap, ForegroundContext{ProcessName: "Blender"})
		if act.Kind != YieldActionPauseBackgroundModels || act.ReasonCode != "vram_headroom_drop" {
			t.Fatalf("UMA without working set missed Game-Mode yield: %+v", act)
		}
	})

	t.Run("C_DiscreteProvenanceAndEmptyArchitectureVRAM", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)

		// (a) Discrete with VramTotal=8GiB, no VramUsed/VramFree, TotalBytes=0, host RAM 24/16 GiB.
		hwNoProv := wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:              0,
				FreeHeadroomBytes:       16 * giB,
				SystemRamTotalBytes:     24 * giB,
				SystemRamAvailableBytes: 16 * giB,
				VramTotalBytes:          uptr(8 * giB),
			},
		}
		freeA, _ := freeAndTotalMemoryBytes(hwNoProv)
		if freeA != 0 {
			t.Fatalf("discrete without GPU provenance reported free=%d, want 0", freeA)
		}
		routerA := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		_ = routerA.UpsertPeer(PeerNode{
			PeerID:          "disc-noprov",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.22:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			AvailableModels: []string{"qwen3-8b"},
			Telemetry:       wire.SystemTelemetrySnapshot{Hardware: hwNoProv},
		})
		if dec, err := routerA.SelectPeer(RouteRequest{ModelID: "qwen3-8b", RequiredMemoryBytes: 4 * giB, AllowColdLoad: true}); err == nil {
			t.Fatalf("discrete without GPU provenance admitted 4 GiB cold load: %+v", dec)
		}

		// (b) Empty Architecture with explicit zero VramFreeBytes and positive VramUsedBytes.
		hwEmptyArch := wire.SystemTelemetryHardware{
			Architecture: "",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:              24 * giB,
				FreeHeadroomBytes:       16 * giB,
				SystemRamTotalBytes:     24 * giB,
				SystemRamAvailableBytes: 16 * giB,
				VramUsedBytes:           uptr(8 * giB),
				VramFreeBytes:           uptr(0),
			},
		}
		freeB, _ := freeAndTotalMemoryBytes(hwEmptyArch)
		if freeB != 0 {
			t.Fatalf("empty architecture with explicit zero VramFreeBytes leaked host RAM free=%d", freeB)
		}
	})

	t.Run("D_CanonicalLosslessSnapshotRoundTripAndInvalidHeartbeat", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// (a) Tailscale 9ms + mDNS 11ms round-trip via SnapshotPeers must preserve Tailscale 9ms without duplicating mDNS.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-rt",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.30:8080/v1",
			RTTMs:           9.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://192.168.1.30:8080/v1", RTTMs: 11.0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		snap1 := router.SnapshotPeers()[0].PeerNode
		for _, alt := range snap1.AltEndpoints {
			if alt.URL == snap1.EndpointURL && alt.Source == snap1.DiscoverySource {
				t.Fatalf("SnapshotPeers duplicated primary endpoint in AltEndpoints: primary=%s alts=%+v", snap1.EndpointURL, snap1.AltEndpoints)
			}
		}
		if err := router.UpsertPeer(snap1); err != nil {
			t.Fatalf("round-trip UpsertPeer: %v", err)
		}
		decCap10, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b", MaxAcceptableRTTMs: 10.0})
		if err != nil || decCap10.TargetEndpoint != "http://100.64.0.30:8080/v1" {
			t.Fatalf("round-trip lost Tailscale 9ms endpoint under 10ms cap: dec=%+v err=%v", decCap10, err)
		}

		// (b) +61s NaN update -> SnapshotPeers -> re-upsert must NOT revive stale mDNS or stale Tailscale.
		now = now.Add(61 * time.Second)
		router.UpdateTelemetry("peer-rt", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), math.NaN())
		snapStale := router.SnapshotPeers()[0].PeerNode
		if err := router.UpsertPeer(snapStale); err != nil {
			t.Fatalf("re-upsert stale snap: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("re-upserting stale +61s snapshot revived expired peer: %+v", dec)
		}

		// (c) +59s invalid NaN heartbeat + snapshot re-upsert must NOT extend RTT past t0+60s.
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now = t0
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-59s",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.31:8080/v1",
			RTTMs:           1.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer peer-59s: %v", err)
		}
		now = t0.Add(59 * time.Second)
		router.UpdateTelemetry("peer-59s", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), math.NaN())
		snap59 := router.SnapshotPeers()[0].PeerNode
		if err := router.UpsertPeer(snap59); err != nil {
			t.Fatalf("re-upsert +59s snap: %v", err)
		}
		now = t0.Add(61 * time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("+59s invalid heartbeat extended single RTT past t0+60s: %+v", dec)
		}
	})

	t.Run("E_StrictHostValidationAndZonedIPv6", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})

		badAlts := []PeerEndpoint{
			{Source: DiscoverySourceMDNS, URL: "http://bad..host", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "http://bad\u00a0host", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "http://bad\xffhost", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "http://bad%C2%A0host", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "http://bad%FFhost", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "http://-leading-dash.local", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "http://192.168.1.999:8080/v1", RTTMs: 1.0},
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-bad-hosts",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.40:8080/v1",
			RTTMs:           9.0,
			AltEndpoints:    badAlts,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetEndpoint != "http://100.64.0.40:8080/v1" {
			t.Fatalf("invalid host alt beat valid 9ms primary: dec=%+v err=%v", dec, err)
		}

		// Valid zoned IPv6 literal WITHOUT explicit port must be accepted!
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-ipv6-zone",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "https://[fe80::1%25en0]",
			RTTMs:           1.5,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("valid zoned IPv6 literal without port was rejected: %v", err)
		}
	})

	t.Run("F_UnknownDiscreteCapacityNoBogusPauseAndRejectsFailover", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)

		// 32 GiB Windows discrete host with 12 GiB host apps and 8 GiB weights:
		// 1) Only VramUsedBytes=8GiB -> must NOT falsely trigger Game-Mode pause and must NOT win failover.
		usedOnlyHW := wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Platform:     "windows",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:              32 * giB,
				UsedBytes:               20 * giB,
				ModelWeightsBytes:       8 * giB,
				ActiveAppsBytes:         12 * giB,
				FreeHeadroomBytes:       12 * giB,
				SystemRamTotalBytes:     32 * giB,
				SystemRamAvailableBytes: 12 * giB,
				VramUsedBytes:           uptr(8 * giB),
			},
		}
		ctrl1 := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			Now:               func() time.Time { return now },
		})
		_ = ctrl1.Evaluate(wire.SystemTelemetrySnapshot{Hardware: usedOnlyHW}, ForegroundContext{ProcessName: "App"})
		now = now.Add(6 * time.Second)
		if act := ctrl1.Evaluate(wire.SystemTelemetrySnapshot{Hardware: usedOnlyHW}, ForegroundContext{ProcessName: "App"}); act.Kind != YieldActionNone {
			t.Fatalf("VramUsedBytes-only discrete host falsely paused Game-Mode: %+v", act)
		}

		// 2) Only VramFreeBytes=6GiB -> must NOT invent 0/6 (0%) or falsely pause Game-Mode.
		freeOnlyHW := usedOnlyHW
		freeOnlyHW.Memory.VramUsedBytes = nil
		freeOnlyHW.Memory.VramFreeBytes = uptr(6 * giB)
		ctrl2 := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			Now:               func() time.Time { return now },
		})
		_ = ctrl2.Evaluate(wire.SystemTelemetrySnapshot{Hardware: freeOnlyHW}, ForegroundContext{ProcessName: "App"})
		now = now.Add(6 * time.Second)
		if act := ctrl2.Evaluate(wire.SystemTelemetrySnapshot{Hardware: freeOnlyHW}, ForegroundContext{ProcessName: "App"}); act.Kind != YieldActionNone {
			t.Fatalf("VramFreeBytes-only discrete host falsely paused Game-Mode: %+v", act)
		}

		// 3) No GPU counters at all on discrete host -> must NOT be eligible for failover.
		noGPUHW := usedOnlyHW
		noGPUHW.Memory.VramUsedBytes = nil
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		_ = router.UpsertPeer(PeerNode{
			PeerID:          "win-no-gpu-counters",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.45:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			Telemetry:       wire.SystemTelemetrySnapshot{Hardware: noGPUHW},
		})
		if dec, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("discrete host with 0/0 unknown GPU counters won failover: %+v", dec)
		}
	})

	t.Run("I_DoubleRollbackReanchorsAtomically", func(t *testing.T) {
		t0900 := time.Date(2026, 12, 28, 9, 0, 0, 0, time.UTC)
		t0800 := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)
		t0700 := time.Date(2026, 12, 28, 7, 0, 0, 0, time.UTC)
		times := []time.Time{t0900, t0900, t0800, t0700, t0700, t0700}
		idx := 0
		clock := func() time.Time {
			if idx >= len(times) {
				return t0700
			}
			ts := times[idx]
			idx++
			return ts
		}
		router := NewMeshRouter(RouterConfig{
			FailureThreshold: 1,
			OpenCooldown:     10 * time.Second,
			Now:              clock,
		})
		_ = router.UpsertPeer(PeerNode{
			PeerID:       "peer-dbl",
			Online:       true,
			EndpointURL:  "http://192.168.1.46:8080/v1",
			RTTMs:        2.0,
			LastSeenAt:   t0900,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		})
		// Call 1 (t0900): opens circuit at 09:00.
		_ = router.RecordFailure("peer-dbl")
		// Simulate double rollback: RLock observes 08:00, write lock re-anchors at 08:00 or 07:00
		// and executes the read callback under that exact same lock (zero TOCTOU).
		times = []time.Time{t0800, t0800, t0700, t0700}
		idx = 0
		snaps1 := router.SnapshotPeers()
		wantExpiry0800 := t0800.Add(10 * time.Second)
		if snaps1[0].CircuitOpensUntil == nil || !snaps1[0].CircuitOpensUntil.Equal(wantExpiry0800) {
			t.Fatalf("first SnapshotPeers under double rollback returned %v, want %v", snaps1[0].CircuitOpensUntil, wantExpiry0800)
		}
		// Next SnapshotPeers sees 07:00 and re-anchors atomically to 07:00:10.
		snaps2 := router.SnapshotPeers()
		wantExpiry0700 := t0700.Add(10 * time.Second)
		if snaps2[0].CircuitOpensUntil == nil || !snaps2[0].CircuitOpensUntil.Equal(wantExpiry0700) {
			t.Fatalf("second SnapshotPeers after further rollback returned %v, want %v", snaps2[0].CircuitOpensUntil, wantExpiry0700)
		}
		// Third SnapshotPeers at 07:00 stays stably anchored at 07:00:10.
		snaps3 := router.SnapshotPeers()
		if snaps3[0].CircuitOpensUntil == nil || !snaps3[0].CircuitOpensUntil.Equal(wantExpiry0700) {
			t.Fatalf("third SnapshotPeers drifted to %v, want %v", snaps3[0].CircuitOpensUntil, wantExpiry0700)
		}
	})

	t.Run("G_AtomicSnapshotMeshStatusAndConsistentInCapEndpoint", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// Tailscale 249ms vs mDNS 251ms under default 250ms cap: both peer row and failover
		// must consistently report Tailscale 249ms.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-edge-cap",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.48:8080/v1",
			RTTMs:           10.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.48:8080/v1", RTTMs: 249.0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		// Degrade active mDNS to 251ms (> 250ms cap) while Tailscale 249ms remains fresh and in-cap.
		now = now.Add(5 * time.Second)
		router.UpdateTelemetry("peer-edge-cap", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), 251.0)

		peers, failover := router.SnapshotMeshStatus()
		if failover == nil || failover.TargetPeerID != "peer-edge-cap" {
			t.Fatalf("expected failover to peer-edge-cap, got %+v", failover)
		}
		if failover.DiscoverySource != DiscoverySourceTailscale || failover.TargetEndpoint != "http://100.64.0.48:8080/v1" {
			t.Fatalf("failover did not pick in-cap Tailscale 249ms: %+v", failover)
		}
		if len(peers) != 1 || peers[0].DiscoverySource != DiscoverySourceTailscale || peers[0].EndpointURL != "http://100.64.0.48:8080/v1" || peers[0].RTTMs != 249.0 {
			t.Fatalf("SnapshotMeshStatus peer row mismatched failover endpoint: %+v", peers)
		}

		// Concurrent insertion invariant: failover TargetPeerID must ALWAYS exist in the returned peers slice.
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := range 200 {
				id := "peer-b"
				if i%2 == 0 {
					router.RemovePeer(id)
				} else {
					_ = router.UpsertPeer(PeerNode{
						PeerID:          id,
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     "http://192.168.1.49:8080/v1",
						RTTMs:           1.0,
						LastSeenAt:      now,
						Telemetry:       makeDiscreteTelemetry(24, 20, 10, 50, 0, 4, 0, false),
					})
				}
			}
		}()
		go func() {
			defer wg.Done()
			for range 200 {
				ps, fo := router.SnapshotMeshStatus()
				if fo == nil {
					continue
				}
				found := false
				for _, p := range ps {
					if p.PeerID == fo.TargetPeerID {
						found = true
						break
					}
				}
				if !found {
					t.Errorf("SnapshotMeshStatus returned failover %q absent from peers slice", fo.TargetPeerID)
					return
				}
			}
		}()
		wg.Wait()
	})

	t.Run("H_HalfOpenProbeGenerationIgnoresObsoleteSettlements", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:         time.Minute,
			FailureThreshold:     1,
			OpenCooldown:         10 * time.Second,
			HalfOpenProbeTimeout: 2 * time.Second,
			Now:                  func() time.Time { return now },
		})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-gen",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.51:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false),
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		// Open at t=0, Probe A starts at t=10s.
		_ = router.RecordFailure("peer-gen")
		now = now.Add(10 * time.Second)
		router.UpdateTelemetry("peer-gen", makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false), 2.0)

		decA, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || decA.ProbeGeneration == 0 {
			t.Fatalf("Probe A expected non-zero ProbeGeneration, got %+v err=%v", decA, err)
		}

		// Probe A times out at t=12s; Probe B starts with a newer ProbeGeneration.
		now = now.Add(2 * time.Second)
		decB, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || decB.ProbeGeneration <= decA.ProbeGeneration {
			t.Fatalf("Probe B expected higher ProbeGeneration > %d, got %+v err=%v", decA.ProbeGeneration, decB, err)
		}

		// Late Probe A RecordProbeSuccess must NOT close circuit during Probe B.
		if applied := router.RecordProbeSuccess("peer-gen", decA.ProbeGeneration); applied {
			t.Fatal("obsolete Probe A RecordProbeSuccess was applied during Probe B")
		}
		if st := router.SnapshotPeers()[0].CircuitState; st != CircuitHalfOpen {
			t.Fatalf("late Probe A success closed circuit prematurely: state=%s", st)
		}

		// Late Probe A RecordProbeFailure must NOT reopen circuit during Probe B.
		if st, applied := router.RecordProbeFailure("peer-gen", decA.ProbeGeneration); applied || st != CircuitHalfOpen {
			t.Fatalf("obsolete Probe A RecordProbeFailure mutated circuit: state=%s applied=%v", st, applied)
		}
		if st := router.SnapshotPeers()[0].CircuitState; st != CircuitHalfOpen {
			t.Fatalf("late Probe A failure reopened circuit during Probe B: state=%s", st)
		}

		// Probe B RecordProbeSuccess closes circuit cleanly.
		if applied := router.RecordProbeSuccess("peer-gen", decB.ProbeGeneration); !applied {
			t.Fatal("active Probe B RecordProbeSuccess was not applied")
		}
		if st := router.SnapshotPeers()[0].CircuitState; st != CircuitClosed {
			t.Fatalf("expected CircuitClosed after Probe B success, got %s", st)
		}
	})

	t.Run("J_CalmCooldownReconcilesRemovedAndSwitchedTargetPeer", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			CooldownDuration:  30 * time.Second,
			Now:               func() time.Time { return now },
		})
		calm := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		busy := makeDiscreteTelemetry(24, 14, 80, 68, 0, 2, 0, false)

		// Enter yielding migrated to peer-p.
		_ = ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true, PreferredPeerID: "peer-p"})
		now = now.Add(5 * time.Second)
		act := ctrl.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true, PreferredPeerID: "peer-p"})
		if act.Kind != YieldActionMigrateToPeer || act.TargetPeerID != "peer-p" {
			t.Fatalf("expected migrate to peer-p, got %+v", act)
		}

		// Pressure clears -> enter cooldown.
		now = now.Add(2 * time.Second)
		_ = ctrl.Evaluate(calm, ForegroundContext{PreferredPeerID: "peer-p"})
		if ctrl.Status().State != YieldStateCooldown {
			t.Fatalf("expected cooldown, got %+v", ctrl.Status())
		}

		// Peer switches to peer-q during calm cooldown -> updates TargetPeerID while staying in cooldown.
		now = now.Add(5 * time.Second)
		actSwitch := ctrl.Evaluate(calm, ForegroundContext{PreferredPeerID: "peer-q"})
		if actSwitch.Kind != YieldActionMigrateToPeer || actSwitch.TargetPeerID != "peer-q" || actSwitch.State != YieldStateCooldown {
			t.Fatalf("expected calm cooldown switch to peer-q, got %+v (status=%+v)", actSwitch, ctrl.Status())
		}

		// Peer peer-q is removed during calm cooldown -> clears TargetPeerID and emits pause while staying in cooldown.
		now = now.Add(5 * time.Second)
		actDrop := ctrl.Evaluate(calm, ForegroundContext{PreferredPeerID: ""})
		if actDrop.Kind != YieldActionPauseBackgroundModels || actDrop.TargetPeerID != "" || actDrop.State != YieldStateCooldown {
			t.Fatalf("expected calm cooldown peer-loss pause, got %+v (status=%+v)", actDrop, ctrl.Status())
		}
		if st := ctrl.Status(); st.TargetPeerID != "" || st.State != YieldStateCooldown {
			t.Fatalf("cooldown status still reported dead target peer: %+v", st)
		}

		// Full cooldown completes cleanly -> resumes local inference.
		now = now.Add(25 * time.Second)
		actResume := ctrl.Evaluate(calm, ForegroundContext{})
		if actResume.Kind != YieldActionResumeAfterCooldown || actResume.State != YieldStateNormal {
			t.Fatalf("expected resume after cooldown, got %+v", actResume)
		}
	})
}

func TestR4FindingsRedToGreen(t *testing.T) {
	t.Run("P2_1_FutureSampleClampingWritePathReanchorAndStickyExpiry", func(t *testing.T) {
		// (a) Clock rollback 09:00 -> 08:00 followed by UpdateTelemetry at 08:00 and 08:01:01
		// with no intervening read must re-anchor untouched Tailscale 9ms at 08:00 and expire it at 08:01:01.
		t0900 := time.Date(2026, 12, 28, 9, 0, 0, 0, time.UTC)
		t0800 := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)
		now := t0900
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-rollback",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.70:8080/v1",
			RTTMs:           9.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://192.168.1.70:8080/v1", RTTMs: 11.0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		now = t0800
		router.UpdateTelemetry("peer-rollback", snap, 500.0)
		now = t0800.Add(61 * time.Second)
		router.UpdateTelemetry("peer-rollback", snap, 500.0)

		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer selected expired Tailscale 9ms after write-path rollback: %+v", dec)
		}
		if dec, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer selected expired Tailscale 9ms after write-path rollback: %+v", dec)
		}

		// (b) Future MeasuredAt (+1h) at ingestion must be clamped to now so a delayed first read at +61s expires it.
		t1000 := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
		now = t1000
		routerFuture := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		if err := routerFuture.UpsertPeer(PeerNode{
			PeerID:          "peer-future",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.71:8080/v1",
			RTTMs:           2.0,
			RTTMeasuredAt:   t1000.Add(time.Hour),
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.71:8080/v1", RTTMs: 3.0, MeasuredAt: t1000.Add(time.Hour)},
			},
			LastSeenAt:   t1000.Add(time.Hour),
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer future: %v", err)
		}
		now = t1000.Add(61 * time.Second)
		if dec, err := routerFuture.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("future MeasuredAt extended freshness past TTL: %+v", dec)
		}
		if dec, ok := routerFuture.SelectFailoverPeer(); ok {
			t.Fatalf("future MeasuredAt kept failover eligible past TTL: %+v", dec)
		}

		// (c) Previously observed expired endpoint must stay sticky-expired even if the clock rolls back later.
		t1100 := time.Date(2026, 12, 28, 11, 0, 0, 0, time.UTC)
		now = t1100
		routerSticky := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		if err := routerSticky.UpsertPeer(PeerNode{
			PeerID:          "peer-sticky",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.72:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer sticky: %v", err)
		}
		// Observe expiry at +61s via read path (SnapshotPeers / SelectFailoverPeer).
		now = t1100.Add(61 * time.Second)
		_ = routerSticky.SnapshotPeers()
		if _, ok := routerSticky.SelectFailoverPeer(); ok {
			t.Fatal("expected peer-sticky to be expired at +61s")
		}
		// Roll clock back to +30s: expired endpoint must NOT revive!
		now = t1100.Add(30 * time.Second)
		if dec, err := routerSticky.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("clock rollback revived previously observed expired peer in SelectPeer: %+v", dec)
		}
		if dec, ok := routerSticky.SelectFailoverPeer(); ok {
			t.Fatalf("clock rollback revived previously observed expired peer in SelectFailoverPeer: %+v", dec)
		}
		// A brand-new valid telemetry measurement cleanly restores eligibility.
		routerSticky.UpdateTelemetry("peer-sticky", snap, 2.0)
		if dec, err := routerSticky.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-sticky" {
			t.Fatalf("fresh valid UpdateTelemetry did not restore peer-sticky: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("P2_2_UMAMeasuredZeroSystemRamAvailableNotMaskedByPositiveHeadroom", func(t *testing.T) {
		// Exact collector output for a 24 GiB Mac with 4 GiB wired, 4 GiB weights, 15 GiB active apps,
		// no Metal working-set limit, and measured SystemRamAvailableBytes == 0:
		// collector subtracts 4 GiB weights from 4 GiB wired -> OsWiredBytes=&0, ActiveAppsBytes=15 GiB,
		// UsedBytes=19 GiB, FreeHeadroomBytes=5 GiB, SystemRamUsedBytes=24 GiB, SystemRamAvailableBytes=0.
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		zeroU64 := uint64(0)
		measuredZeroNoWS := wire.SystemTelemetryHardware{
			Architecture: "uma",
			Platform:     "darwin",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:              24 * giB,
				UsedBytes:               19 * giB,
				FreeHeadroomBytes:       5 * giB,
				ModelWeightsBytes:       4 * giB,
				ActiveAppsBytes:         15 * giB,
				OsWiredBytes:            &zeroU64,
				CompressedBytes:         &zeroU64,
				SystemRamTotalBytes:     24 * giB,
				SystemRamUsedBytes:      24 * giB,
				SystemRamAvailableBytes: 0,
			},
		}

		free, total := freeAndTotalMemoryBytes(measuredZeroNoWS)
		if free != 0 || total != 24*giB {
			t.Fatalf("UMA measured zero SystemRamAvailableBytes free/total = (%d, %d), want (0, %d)", free, total, 24*giB)
		}

		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "mac-zero-avail",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.73:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			AvailableModels: []string{"qwen3-8b"},
			Telemetry:       wire.SystemTelemetrySnapshot{Hardware: measuredZeroNoWS},
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{
			ModelID:             "qwen3-8b",
			RequiredMemoryBytes: 4 * giB,
			AllowColdLoad:       true,
		}); err == nil {
			t.Fatalf("UMA with measured zero SystemRamAvailableBytes admitted 4 GiB cold load: %+v", dec)
		}
		if dec, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("UMA with measured zero SystemRamAvailableBytes won failover: %+v", dec)
		}

		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			CooldownDuration:  10 * time.Second,
			Now:               func() time.Time { return now },
		})
		snap := wire.SystemTelemetrySnapshot{Hardware: measuredZeroNoWS}
		_ = ctrl.Evaluate(snap, ForegroundContext{ProcessName: "Blender"})
		now = now.Add(6 * time.Second)
		act := ctrl.Evaluate(snap, ForegroundContext{ProcessName: "Blender"})
		if act.Kind != YieldActionPauseBackgroundModels || act.ReasonCode != "vram_headroom_drop" {
			t.Fatalf("UMA with measured zero SystemRamAvailableBytes missed Game-Mode yield: %+v", act)
		}

		// Missing vm_stat sample (even with sysctl MemoryPressure="normal" and SwapUsedBytes>0) must still
		// report 14 GiB free on a 24 GiB Mac with 18 GiB working set and 4 GiB model weights.
		missingVMStat := wire.SystemTelemetryHardware{
			Architecture: "uma",
			Platform:     "darwin",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:                 24 * giB,
				UsedBytes:                  4 * giB,
				FreeHeadroomBytes:          20 * giB,
				RecommendedWorkingSetBytes: uptr(18 * giB),
				ModelWeightsBytes:          4 * giB,
				ActiveAppsBytes:            0,
				OsWiredBytes:               &zeroU64,
				CompressedBytes:            &zeroU64,
				SwapUsedBytes:              uptr(512 << 20),
				MemoryPressure:             "normal",
				SystemRamTotalBytes:        24 * giB,
				SystemRamUsedBytes:         24 * giB,
				SystemRamAvailableBytes:    0,
			},
		}
		freeMissing, totalMissing := freeAndTotalMemoryBytes(missingVMStat)
		if freeMissing != 14*giB || totalMissing != 18*giB {
			t.Fatalf("missing vm_stat with sysctl pressure/swap free/total = (%d, %d), want (%d, %d)", freeMissing, totalMissing, 14*giB, 18*giB)
		}
	})

	t.Run("P2_3_DiscreteTotalOnlyWithoutMeasuredCountersIsUnknown", func(t *testing.T) {
		// Exact collector output for a Linux total-only 8 GiB discrete GPU with no loaded weights
		// and 24 GiB host RAM / 16 GiB available: collector sets TotalBytes=8GiB, UsedBytes=0, FreeHeadroomBytes=8GiB.
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		totalOnlyHW := wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Platform:     "linux",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:              8 * giB,
				UsedBytes:               0,
				FreeHeadroomBytes:       8 * giB,
				VramTotalBytes:          uptr(8 * giB),
				VramUsedBytes:           nil,
				VramFreeBytes:           nil,
				SystemRamTotalBytes:     24 * giB,
				SystemRamUsedBytes:      8 * giB,
				SystemRamAvailableBytes: 16 * giB,
			},
		}
		h := resolveMemoryHeadroom(totalOnlyHW)
		if h.freeKnown || h.freeBytes != 0 || !h.totalKnown || h.totalBytes != 8*giB {
			t.Fatalf("total-only discrete GPU headroom = %+v, want freeKnown=false free=0 total=8GiB", h)
		}

		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "linux-total-only",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.74:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			AvailableModels: []string{"qwen3-8b"},
			Telemetry:       wire.SystemTelemetrySnapshot{Hardware: totalOnlyHW},
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{
			ModelID:             "qwen3-8b",
			RequiredMemoryBytes: 4 * giB,
			AllowColdLoad:       true,
		}); err == nil {
			t.Fatalf("total-only discrete GPU admitted 4 GiB cold load: %+v", dec)
		}
		if dec, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("total-only discrete GPU won failover: %+v", dec)
		}

		// Must not fire a bogus Game-Mode vram_headroom_drop pause when free VRAM is unknown.
		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			Now:               func() time.Time { return now },
		})
		_ = ctrl.Evaluate(wire.SystemTelemetrySnapshot{Hardware: totalOnlyHW}, ForegroundContext{ProcessName: "Blender", ExternalVRAMBytes: 4 * giB})
		now = now.Add(6 * time.Second)
		if act := ctrl.Evaluate(wire.SystemTelemetrySnapshot{Hardware: totalOnlyHW}, ForegroundContext{ProcessName: "Blender", ExternalVRAMBytes: 4 * giB}); act.Kind != YieldActionNone {
			t.Fatalf("total-only discrete GPU falsely paused Game-Mode: %+v", act)
		}
	})

	t.Run("P3_1_DuplicateEndpointDedupPrefersNewestValidOverStaleLowerRTT", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-dup",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.75:8080/v1",
			RTTMs:           9.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://192.168.1.75:8080/v1", RTTMs: 1.0, MeasuredAt: now.Add(-61 * time.Second)},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetPeerID != "peer-dup" {
			t.Fatalf("SelectPeer rejected fresh 9ms primary due to stale 1ms duplicate: dec=%+v err=%v", dec, err)
		}
		if fo, ok := router.SelectFailoverPeer(); !ok || fo.TargetPeerID != "peer-dup" {
			t.Fatalf("SelectFailoverPeer rejected fresh 9ms primary due to stale 1ms duplicate: fo=%+v ok=%v", fo, ok)
		}
		if gotRTT := router.SnapshotPeers()[0].RTTMs; gotRTT != 9.0 {
			t.Fatalf("expected newest fresh 9ms RTT to win dedup, got %v", gotRTT)
		}

		// Even when both duplicates are fresh, strictly newer measurement wins over older lower RTT.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-dup-newer",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.76:8080/v1",
			RTTMs:           1.0,
			RTTMeasuredAt:   now.Add(-10 * time.Second),
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://192.168.1.76:8080/v1", RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer newer: %v", err)
		}
		for _, p := range router.SnapshotPeers() {
			if p.PeerID == "peer-dup-newer" && p.RTTMs != 9.0 {
				t.Fatalf("expected strictly newer 9ms measurement to beat older 1ms duplicate, got %v", p.RTTMs)
			}
		}
	})

	t.Run("P3_2_StrictBracketStructureAndIPv6ZoneValidation", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

		malformedAlts := []PeerEndpoint{
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25en0]]", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25en0]:80]", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25en0]]:80", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[[fe80::1%25en0]]", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25en0]extra", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25en%2F0]", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25en%200]:443", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25en0:1]:443", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "https://[fe80::1%25]", RTTMs: 1.0},
			{Source: DiscoverySourceMDNS, URL: "http://192.168.1.77:+80/v1", RTTMs: 1.0},
		}
		for _, alt := range malformedAlts {
			if isValidEndpointURL(alt.URL) {
				t.Fatalf("isValidEndpointURL accepted malformed URL %q", alt.URL)
			}
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-brackets",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.77:8080/v1",
			RTTMs:           9.0,
			AltEndpoints:    malformedAlts,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}
		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetEndpoint != "http://100.64.0.77:8080/v1" {
			t.Fatalf("malformed bracket/zone URL beat valid 9ms primary in SelectPeer: dec=%+v err=%v", dec, err)
		}
		fo, ok := router.SelectFailoverPeer()
		if !ok || fo.TargetEndpoint != "http://100.64.0.77:8080/v1" {
			t.Fatalf("malformed bracket/zone URL beat valid 9ms primary in SelectFailoverPeer: fo=%+v ok=%v", fo, ok)
		}

		// Valid zoned IPv6 URLs (implicit and explicit port) must remain accepted.
		for i, validURL := range []string{
			"https://[fe80::1%25en0]",
			"https://[fe80::1%25en0]:443",
			"https://[fe80::1%25en0.1_a-b]:8443/v1",
		} {
			if err := router.UpsertPeer(PeerNode{
				PeerID:          fmt.Sprintf("peer-v6-ok-%d", i),
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     validURL,
				RTTMs:           1.5,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("valid zoned IPv6 %q was rejected: %v", validURL, err)
			}
		}
	})

	t.Run("P3_3_TimedOutHalfOpenProbeTokenIgnoredBeforeNextProbeStarts", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:         time.Minute,
			FailureThreshold:     1,
			OpenCooldown:         10 * time.Second,
			HalfOpenProbeTimeout: 2 * time.Second,
			Now:                  func() time.Time { return now },
		})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-probe-timeout",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.78:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer: %v", err)
		}

		_ = router.RecordFailure("peer-probe-timeout")
		now = now.Add(10 * time.Second)
		router.UpdateTelemetry("peer-probe-timeout", snap, 2.0)

		decA, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || decA.ProbeGeneration == 0 {
			t.Fatalf("expected non-zero ProbeGeneration for Probe A, got dec=%+v err=%v", decA, err)
		}

		// Probe A times out at +12s BEFORE Probe B is reserved.
		now = now.Add(2 * time.Second)
		if applied := router.RecordProbeSuccess("peer-probe-timeout", decA.ProbeGeneration); applied {
			t.Fatal("timed-out Probe A RecordProbeSuccess was applied before Probe B started")
		}
		if st := router.SnapshotPeers()[0].CircuitState; st != CircuitHalfOpen {
			t.Fatalf("timed-out Probe A success closed circuit: state=%s", st)
		}
		if st, applied := router.RecordProbeFailure("peer-probe-timeout", decA.ProbeGeneration); applied || st != CircuitHalfOpen {
			t.Fatalf("timed-out Probe A RecordProbeFailure mutated circuit: state=%s applied=%v", st, applied)
		}

		// Next SelectPeer reserves Probe B cleanly and settles normally.
		decB, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || decB.ProbeGeneration <= decA.ProbeGeneration {
			t.Fatalf("expected Probe B generation > %d, got dec=%+v err=%v", decA.ProbeGeneration, decB, err)
		}
		if applied := router.RecordProbeSuccess("peer-probe-timeout", decB.ProbeGeneration); !applied {
			t.Fatal("active Probe B RecordProbeSuccess was not applied")
		}
		if st := router.SnapshotPeers()[0].CircuitState; st != CircuitClosed {
			t.Fatalf("expected CircuitClosed after Probe B success, got %s", st)
		}
	})

	t.Run("P3_4_RouterWideMonotonicProbeTokensAcrossPeerRemovalAndEviction", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:         time.Minute,
			FailureThreshold:     1,
			OpenCooldown:         10 * time.Second,
			HalfOpenProbeTimeout: 5 * time.Second,
			MaxPeers:             2,
			Now:                  func() time.Time { return now },
		})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		peerP := func(ts time.Time) PeerNode {
			return PeerNode{
				PeerID:          "peer-p",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.79:8080/v1",
				RTTMs:           2.0,
				LastSeenAt:      ts,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}
		}

		// Reserve Probe A on peer-p.
		_ = router.UpsertPeer(peerP(now))
		_ = router.RecordFailure("peer-p")
		now = now.Add(10 * time.Second)
		router.UpdateTelemetry("peer-p", snap, 2.0)
		decA, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || decA.ProbeGeneration == 0 {
			t.Fatalf("Probe A failed: dec=%+v err=%v", decA, err)
		}

		// Remove peer-p, re-add peer-p, trip circuit, reserve Probe B: token MUST strictly increase.
		router.RemovePeer("peer-p")
		_ = router.UpsertPeer(peerP(now))
		_ = router.RecordFailure("peer-p")
		now = now.Add(10 * time.Second)
		router.UpdateTelemetry("peer-p", snap, 2.0)
		decB, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || decB.ProbeGeneration <= decA.ProbeGeneration {
			t.Fatalf("re-inserted peer reused probe token: genA=%d genB=%d err=%v", decA.ProbeGeneration, decB.ProbeGeneration, err)
		}

		// Late Probe A must NOT settle Probe B; real Probe B settles cleanly.
		if applied := router.RecordProbeSuccess("peer-p", decA.ProbeGeneration); applied {
			t.Fatal("late Probe A settled re-inserted Probe B")
		}
		if applied := router.RecordProbeSuccess("peer-p", decB.ProbeGeneration); !applied {
			t.Fatal("active Probe B failed to settle")
		}

		// Evict peer-p via capacity overflow, re-insert, trip circuit -> Probe C token MUST exceed genB.
		_ = router.UpsertPeer(PeerNode{
			PeerID:          "peer-keep-1",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.80:8080/v1",
			RTTMs:           20.0,
			LastSeenAt:      now.Add(-1 * time.Second),
			Telemetry:       snap,
		})
		now = now.Add(2 * time.Second)
		// Mark peer-p oldest so peer-keep-2 evicts peer-p (MaxPeers=2).
		router.UpdateTelemetry("peer-keep-1", snap, 20.0)
		_ = router.UpsertPeer(PeerNode{
			PeerID:          "peer-keep-2",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.81:8080/v1",
			RTTMs:           20.0,
			LastSeenAt:      now,
			Telemetry:       snap,
		})
		_ = router.UpsertPeer(peerP(now))
		_ = router.RecordFailure("peer-p")
		now = now.Add(10 * time.Second)
		router.UpdateTelemetry("peer-p", snap, 2.0)
		decC, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b", ExcludePeerIDs: []string{"peer-keep-1", "peer-keep-2"}})
		if err != nil || decC.ProbeGeneration <= decB.ProbeGeneration {
			t.Fatalf("evicted+re-inserted peer did not advance probe token: genB=%d genC=%d err=%v", decB.ProbeGeneration, decC.ProbeGeneration, err)
		}
	})

	t.Run("P3_5_ReconcileTargetImmediatelyOnCooldownEntry", func(t *testing.T) {
		calm := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		busy := makeDiscreteTelemetry(24, 14, 80, 68, 0, 2, 0, false)

		// (a) Peer p vanishes on the exact tick pressure clears (Yielding -> Cooldown).
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		ctrlDrop := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			CooldownDuration:  30 * time.Second,
			Now:               func() time.Time { return now },
		})
		_ = ctrlDrop.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true, PreferredPeerID: "peer-p"})
		now = now.Add(5 * time.Second)
		if act := ctrlDrop.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true, PreferredPeerID: "peer-p"}); act.Kind != YieldActionMigrateToPeer || act.TargetPeerID != "peer-p" {
			t.Fatalf("expected migrate to peer-p, got %+v", act)
		}
		now = now.Add(2 * time.Second)
		actEntryDrop := ctrlDrop.Evaluate(calm, ForegroundContext{PreferredPeerID: ""})
		if actEntryDrop.Kind != YieldActionPauseBackgroundModels || actEntryDrop.State != YieldStateCooldown || actEntryDrop.TargetPeerID != "" {
			t.Fatalf("first calm tick on cooldown entry did not immediately clear vanished peer-p: %+v (status=%+v)", actEntryDrop, ctrlDrop.Status())
		}
		if st := ctrlDrop.Status(); st.State != YieldStateCooldown || st.TargetPeerID != "" || st.CooldownRemainingS != 30 {
			t.Fatalf("unexpected cooldown status after immediate peer-p drop: %+v", st)
		}
		// Second calm tick must NOT emit duplicate pause and must preserve cooldown deadline.
		now = now.Add(10 * time.Second)
		actSecond := ctrlDrop.Evaluate(calm, ForegroundContext{PreferredPeerID: ""})
		if actSecond.Kind != YieldActionNone || actSecond.State != YieldStateCooldown || actSecond.TargetPeerID != "" {
			t.Fatalf("second calm tick emitted duplicate action or stale target: %+v", actSecond)
		}
		if rem := ctrlDrop.Status().CooldownRemainingS; rem != 20 {
			t.Fatalf("cooldown deadline shifted after entry reconciliation: remaining=%ds want 20s", rem)
		}
		now = now.Add(20 * time.Second)
		if actResume := ctrlDrop.Evaluate(calm, ForegroundContext{}); actResume.Kind != YieldActionResumeAfterCooldown || actResume.State != YieldStateNormal {
			t.Fatalf("expected resume after 30s cooldown, got %+v", actResume)
		}

		// (b) Peer switches from p to q on the exact tick pressure clears (Yielding -> Cooldown).
		ctrlSwitch := NewGameModeYieldController(GameModeConfig{
			Enabled:           true,
			EnterHoldDuration: 5 * time.Second,
			CooldownDuration:  30 * time.Second,
			Now:               func() time.Time { return now },
		})
		_ = ctrlSwitch.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true, PreferredPeerID: "peer-p"})
		now = now.Add(5 * time.Second)
		if act := ctrlSwitch.Evaluate(busy, ForegroundContext{ProcessName: "Game", IsFullscreen: true, PreferredPeerID: "peer-p"}); act.Kind != YieldActionMigrateToPeer || act.TargetPeerID != "peer-p" {
			t.Fatalf("expected migrate to peer-p, got %+v", act)
		}
		now = now.Add(2 * time.Second)
		actEntrySwitch := ctrlSwitch.Evaluate(calm, ForegroundContext{PreferredPeerID: "peer-q"})
		if actEntrySwitch.Kind != YieldActionMigrateToPeer || actEntrySwitch.State != YieldStateCooldown || actEntrySwitch.TargetPeerID != "peer-q" {
			t.Fatalf("first calm tick on cooldown entry did not immediately switch to peer-q: %+v (status=%+v)", actEntrySwitch, ctrlSwitch.Status())
		}
		if st := ctrlSwitch.Status(); st.State != YieldStateCooldown || st.TargetPeerID != "peer-q" || st.CooldownRemainingS != 30 {
			t.Fatalf("unexpected cooldown status after immediate switch to peer-q: %+v", st)
		}
		// Second calm tick with same peer-q emits no duplicate action.
		now = now.Add(10 * time.Second)
		if actSecondSwitch := ctrlSwitch.Evaluate(calm, ForegroundContext{PreferredPeerID: "peer-q"}); actSecondSwitch.Kind != YieldActionNone || actSecondSwitch.TargetPeerID != "peer-q" {
			t.Fatalf("second calm tick with stable peer-q emitted duplicate action: %+v", actSecondSwitch)
		}
		now = now.Add(20 * time.Second)
		if actResume := ctrlSwitch.Evaluate(calm, ForegroundContext{PreferredPeerID: "peer-q"}); actResume.Kind != YieldActionResumeAfterCooldown || actResume.State != YieldStateNormal {
			t.Fatalf("expected resume after 30s cooldown, got %+v", actResume)
		}
	})
}

func TestR5FindingsRedToGreen(t *testing.T) {
	t.Run("P2_ReproA_UpsertReplayOfExpiredFutureEndpointStaysExpired", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		futureTS := t0.Add(time.Hour)

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-replay",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.90:8080/v1",
			RTTMs:           11.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.90:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer initial: %v", err)
		}

		// At t0+61s, UpdateTelemetry refreshes mDNS to 500ms; read observes TS expired & rejected.
		now = t0.Add(61 * time.Second)
		router.UpdateTelemetry("peer-replay", snap, 500.0)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected rejection at +61s before replay, got %+v", dec)
		}

		// Replay the exact same TS future MeasuredAt (t0+1h, 9ms) alongside fresh 500ms mDNS.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-replay",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.90:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.90:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer replay: %v", err)
		}

		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer revived sticky-expired future TS 9ms on UpsertPeer replay: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer revived sticky-expired future TS 9ms on UpsertPeer replay: %+v", fo)
		}
		if _, fo := router.SnapshotMeshStatus(); fo != nil {
			t.Fatalf("SnapshotMeshStatus revived sticky-expired future TS 9ms on UpsertPeer replay: %+v", fo)
		}

		// Even omitting TS on an intermediate UpsertPeer and re-adding the same expired future sample must stay blocked.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-replay",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.90:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer omit TS: %v", err)
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-replay",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.90:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.90:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer re-add expired TS: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("omit+re-add wiped TS expired watermark and revived stale 9ms endpoint: %+v", dec)
		}

		// A genuine real-time TS measurement at now (not future, > expired clamped t0) cleanly recovers
		// immediately without being blocked by the prior future clock skew.
		now = t0.Add(62 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-replay",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.90:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.90:8080/v1", RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer genuine realtime TS: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != "http://100.64.0.90:8080/v1" {
			t.Fatalf("genuine real-time TS sample failed to recover after future expiry: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("P2_ReproB_SavedSnapshotReplayAfterExpiryAndRollbackStaysExpired", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		origPeer := PeerNode{
			PeerID:          "peer-snap",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.91:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}
		if err := router.UpsertPeer(origPeer); err != nil {
			t.Fatalf("UpsertPeer initial: %v", err)
		}

		// Save fresh t0 snapshot.
		savedT0 := router.SnapshotPeers()[0].PeerNode

		// Advance to t0+61s and observe expiry on both heartbeat and endpoint RTT.
		now = t0.Add(61 * time.Second)
		_ = router.SnapshotPeers()
		if _, ok := router.SelectFailoverPeer(); ok {
			t.Fatal("expected peer-snap expired at +61s")
		}

		// Roll clock back to t0+30s and replay savedT0 snapshot -> MUST stay sticky-expired!
		now = t0.Add(30 * time.Second)
		if err := router.UpsertPeer(savedT0); err != nil {
			t.Fatalf("UpsertPeer savedT0: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer revived expired peer via saved t0 snapshot replay after rollback: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer revived expired peer via saved t0 snapshot replay after rollback: %+v", fo)
		}
		if _, fo := router.SnapshotMeshStatus(); fo != nil {
			t.Fatalf("SnapshotMeshStatus revived expired peer via saved t0 snapshot replay after rollback: %+v", fo)
		}

		// Replaying original input struct (explicit LastSeenAt=t0, zero RTTMeasuredAt) must also stay expired,
		// even if the clock rolls back before t0 (t0-10s).
		now = t0.Add(-10 * time.Second)
		if err := router.UpsertPeer(origPeer); err != nil {
			t.Fatalf("UpsertPeer origPeer before t0: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer revived expired peer via original input replay after rollback before t0: %+v", dec)
		}
		now = t0.Add(30 * time.Second)

		// Live UpdateTelemetry at t0+30s cleanly restores eligibility.
		router.UpdateTelemetry("peer-snap", snap, 2.0)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-snap" {
			t.Fatalf("live UpdateTelemetry did not restore peer-snap: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("P2_PreExpiryIdenticalFutureReplayRejectedImmediately", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		futureTS := t0.Add(time.Hour)

		// Future TS MeasuredAt (t0+1h) and future peer LastSeenAt (t0+1h) must be rejected immediately at ingestion.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-pre-future",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.92:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.92:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   futureTS,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer initial: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("future sample admitted at t0: %+v", dec)
		}

		// Replaying futureTS at t0+30s and t0+61s must stay rejected.
		now = t0.Add(30 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-pre-future",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.92:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.92:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   futureTS,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +30s replay: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("future sample admitted at +30s: %+v", dec)
		}
		now = t0.Add(61 * time.Second)
		router.UpdateTelemetry("peer-pre-future", snap, 500.0)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("future TS admitted after +61s refresh: %+v", dec)
		}
	})

	t.Run("P3_1_ElapsedHalfOpenProbeRetiredOnReadAndWriteBeforeClockRollback", func(t *testing.T) {
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		for _, tc := range []struct {
			name        string
			triggerAt12 func(r *MeshRouter)
		}{
			{
				name: "WritePathSelectPeerExcludingPeer",
				triggerAt12: func(r *MeshRouter) {
					_, _ = r.SelectPeer(RouteRequest{ModelID: "qwen3-8b", ExcludePeerIDs: []string{"peer-p"}})
				},
			},
			{
				name: "ReadPathSnapshotPeers",
				triggerAt12: func(r *MeshRouter) {
					_ = r.SnapshotPeers()
				},
			},
			{
				name: "ReadPathSelectFailoverPeer",
				triggerAt12: func(r *MeshRouter) {
					_, _ = r.SelectFailoverPeer()
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL:         time.Minute,
					FailureThreshold:     1,
					OpenCooldown:         10 * time.Second,
					HalfOpenProbeTimeout: 2 * time.Second,
					Now:                  func() time.Time { return now },
				})
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-p",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.93:8080/v1",
					RTTMs:           2.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer: %v", err)
				}

				_ = router.RecordFailure("peer-p")
				now = t0.Add(10 * time.Second)
				router.UpdateTelemetry("peer-p", snap, 2.0)

				decA, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
				if err != nil || decA.ProbeGeneration == 0 {
					t.Fatalf("expected Probe A reservation, got dec=%+v err=%v", decA, err)
				}

				// At +12.5s (past 2s probe timeout), observe elapsed reservation without reserving Probe B.
				now = t0.Add(12500 * time.Millisecond)
				tc.triggerAt12(router)

				// Roll clock back to +11.5s: retired Probe A must NEVER settle circuit!
				now = t0.Add(11500 * time.Millisecond)
				if applied := router.RecordProbeSuccess("peer-p", decA.ProbeGeneration); applied {
					t.Fatal("retired Probe A RecordProbeSuccess closed circuit after clock rollback")
				}
				if st := router.SnapshotPeers()[0].CircuitState; st != CircuitHalfOpen {
					t.Fatalf("circuit state after rejected Probe A success = %s, want half_open", st)
				}
				if st, applied := router.RecordProbeFailure("peer-p", decA.ProbeGeneration); applied || st != CircuitHalfOpen {
					t.Fatalf("retired Probe A RecordProbeFailure reopened circuit after clock rollback: state=%s applied=%v", st, applied)
				}

				// New probe B can be reserved cleanly at +11.5s and settles circuit.
				decB, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
				if err != nil || decB.ProbeGeneration <= decA.ProbeGeneration {
					t.Fatalf("expected new Probe B > %d after Probe A retirement, got dec=%+v err=%v", decA.ProbeGeneration, decB, err)
				}
				if applied := router.RecordProbeSuccess("peer-p", decB.ProbeGeneration); !applied {
					t.Fatal("active Probe B RecordProbeSuccess was not applied")
				}
				if st := router.SnapshotPeers()[0].CircuitState; st != CircuitClosed {
					t.Fatalf("expected CircuitClosed after Probe B success, got %s", st)
				}
			})
		}
	})
}

func TestR6FindingsRedToGreen(t *testing.T) {
	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
	throttledSnap := makeDiscreteTelemetry(24, 18, 85, 92, 0, 4, 0, true)

	t.Run("P2_1a_ClampedSnapshotReupsertBeforeExpiryDoesNotEraseFutureReplay", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		futureTS := t0.Add(time.Hour)

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-1a",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.101:8080/v1",
			RTTMs:           11.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.101:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer initial: %v", err)
		}

		// Re-upsert clamped SnapshotPeers() at +30s before expiry.
		now = t0.Add(30 * time.Second)
		clampedSnap := router.SnapshotPeers()[0].PeerNode
		if err := router.UpsertPeer(clampedSnap); err != nil {
			t.Fatalf("UpsertPeer clamped snapshot: %v", err)
		}

		// Expire at +61s and update mDNS to 500ms.
		now = t0.Add(61 * time.Second)
		router.UpdateTelemetry("peer-1a", snap, 500.0)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected rejection at +61s before replay, got %+v", dec)
		}

		// Replay original future-stamped TS (t0+1h, 9ms) with fresh 500ms mDNS -> all 3 selectors MUST reject.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-1a",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.101:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.101:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer replay: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer revived future TS after clamped snapshot re-upsert: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer revived future TS after clamped snapshot re-upsert: %+v", fo)
		}
		if _, fo := router.SnapshotMeshStatus(); fo != nil {
			t.Fatalf("SnapshotMeshStatus revived future TS after clamped snapshot re-upsert: %+v", fo)
		}
	})

	t.Run("P2_1b_FutureEndpointRejectedImmediatelyAcrossOmitAndInvalidate", func(t *testing.T) {
		for _, mode := range []string{"omit", "invalidate"} {
			t.Run(mode, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				futureTS := t0.Add(time.Hour)

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-1b",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.102:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: "http://100.64.0.102:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer initial: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("future TS admitted at t0: %+v", dec)
				}

				// At +20s, omit OR invalidate TS.
				now = t0.Add(20 * time.Second)
				midNode := PeerNode{
					PeerID:          "peer-1b",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.102:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}
				if mode == "invalidate" {
					midNode.AltEndpoints = []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: "http://100.64.0.102:8080/v1", RTTMs: math.NaN()},
					}
				}
				if err := router.UpsertPeer(midNode); err != nil {
					t.Fatalf("UpsertPeer %s: %v", mode, err)
				}

				// At +30s and +61s, replaying future TS (+1h, 9ms) stays rejected immediately.
				for _, offset := range []time.Duration{30 * time.Second, 61 * time.Second} {
					now = t0.Add(offset)
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-1b",
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     "http://192.168.1.102:8080/v1",
						RTTMs:           500.0,
						RTTMeasuredAt:   now,
						AltEndpoints: []PeerEndpoint{
							{Source: DiscoverySourceTailscale, URL: "http://100.64.0.102:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
						},
						LastSeenAt:   now,
						LoadedModels: []string{"qwen3-8b"},
						Telemetry:    snap,
					}); err != nil {
						t.Fatalf("UpsertPeer +%s: %v", offset, err)
					}
					if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
						t.Fatalf("SelectPeer admitted future TS at +%s after %s: %+v", offset, mode, dec)
					}
					if fo, ok := router.SelectFailoverPeer(); ok {
						t.Fatalf("SelectFailoverPeer admitted future TS at +%s after %s: %+v", offset, mode, fo)
					}
				}
			})
		}
	})

	t.Run("P2_1c_RollbackBeforeExpiryPreservesRawReplayIdentity", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		for _, tc := range []struct {
			name     string
			rawStamp time.Time
		}{
			{name: "realtime_t0", rawStamp: t0},
			{name: "future_plus_1h", rawStamp: t0.Add(time.Hour)},
		} {
			t.Run(tc.name, func(t *testing.T) {
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-1c",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.103:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: "http://100.64.0.103:8080/v1", RTTMs: 9.0, MeasuredAt: tc.rawStamp},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer initial: %v", err)
				}

				// Rewind clock BEFORE expiry to t0-10s; read triggers rollback re-anchor to t0-10s.
				now = t0.Add(-10 * time.Second)
				_ = router.SnapshotPeers()

				// Advance 61s past re-anchored t0-10s -> t0+51s; expire TS.
				now = t0.Add(51 * time.Second)
				router.UpdateTelemetry("peer-1c", snap, 500.0)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("expected TS expired at (t0-10s)+61s, got %+v", dec)
				}

				// Replay original TS rawStamp -> MUST stay expired!
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-1c",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.103:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: "http://100.64.0.103:8080/v1", RTTMs: 9.0, MeasuredAt: tc.rawStamp},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer replay after rollback expiry: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("SelectPeer revived rolled-back expired TS (%s): %+v", tc.name, dec)
				}
				if fo, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("SelectFailoverPeer revived rolled-back expired TS (%s): %+v", tc.name, fo)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("SnapshotMeshStatus revived rolled-back expired TS (%s): %+v", tc.name, fo)
				}
			})
		}
	})

	t.Run("P2_1d_FutureStampRejectedUntilGenuinePastOrPresentSampleArrives", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		futureTS := t0.Add(time.Hour)

		// Future +1h TS sample is rejected immediately at t0 (never clamped into a valid route).
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-1d",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.104:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.104:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer initial: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer admitted future +1h sample at t0: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer admitted future +1h sample at t0: %+v", fo)
		}
		if _, fo := router.SnapshotMeshStatus(); fo != nil {
			t.Fatalf("SnapshotMeshStatus admitted future +1h sample at t0: %+v", fo)
		}

		// Still rejected at +61s and +3599s (whenever futureTS > now).
		for _, offset := range []time.Duration{61 * time.Second, 3599 * time.Second} {
			now = t0.Add(offset)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-1d",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.104:8080/v1",
				RTTMs:           500.0,
				RTTMeasuredAt:   now,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: "http://100.64.0.104:8080/v1", RTTMs: 9.0, MeasuredAt: futureTS},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer +%s: %v", offset, err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("SelectPeer admitted future +1h sample at +%s: %+v", offset, dec)
			}
		}

		// A genuinely new TS sample stamped now (+3601s) MUST succeed without being poisoned by earlier future rejections.
		now = t0.Add(3601 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-1d",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.104:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.104:8080/v1", RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer fresh +3601s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != "http://100.64.0.104:8080/v1" {
			t.Fatalf("genuinely new +3601s sample failed to restore TS: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("P2_2_RejectedStaleHeartbeatDoesNotOverwriteNewerPeerHealth", func(t *testing.T) {
		for _, mode := range []string{"offline_upsert", "throttled_update", "non_expired_older_offline"} {
			t.Run(mode, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-health",
					DisplayName:     "Healthy-Old",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.105:8080/v1",
					RTTMs:           2.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer initial: %v", err)
				}
				savedT0 := router.SnapshotPeers()[0].PeerNode

				switch mode {
				case "offline_upsert":
					now = t0.Add(61 * time.Second)
					_ = router.SnapshotPeers() // observe expiry
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-health",
						DisplayName:     "Offline-New",
						Online:          false,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     "http://192.168.1.105:8080/v1",
						RTTMs:           2.0,
						LastSeenAt:      now,
						LoadedModels:    []string{"qwen3-8b"},
						Telemetry:       snap,
					}); err != nil {
						t.Fatalf("UpsertPeer offline: %v", err)
					}
				case "throttled_update":
					now = t0.Add(61 * time.Second)
					_ = router.SnapshotPeers() // observe expiry
					router.UpdateTelemetry("peer-health", throttledSnap, 2.0)
				case "non_expired_older_offline":
					now = t0.Add(10 * time.Second)
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-health",
						DisplayName:     "Offline-New",
						Online:          false,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     "http://192.168.1.105:8080/v1",
						RTTMs:           2.0,
						LastSeenAt:      now,
						LoadedModels:    []string{"qwen3-8b"},
						Telemetry:       snap,
					}); err != nil {
						t.Fatalf("UpsertPeer offline: %v", err)
					}
					now = t0.Add(15 * time.Second)
				}

				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("expected peer rejected before stale replay, got %+v", dec)
				}

				// Replay saved healthy t0 snapshot -> MUST NOT overwrite newer offline/throttled health!
				if err := router.UpsertPeer(savedT0); err != nil {
					t.Fatalf("UpsertPeer savedT0 replay: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("SelectPeer selected peer after stale healthy snapshot overwrote %s: %+v", mode, dec)
				}
				if fo, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("SelectFailoverPeer selected peer after stale healthy snapshot overwrote %s: %+v", mode, fo)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("SnapshotMeshStatus selected peer after stale healthy snapshot overwrote %s: %+v", mode, fo)
				}
				st := router.SnapshotPeers()[0]
				if mode == "throttled_update" && st.ThermallyHealthy {
					t.Fatalf("stale replay cleared thermal throttling: %+v", st)
				}
				if (mode == "offline_upsert" || mode == "non_expired_older_offline") && (st.Online || st.DisplayName != "Offline-New") {
					t.Fatalf("stale replay overwrote offline peer metadata: online=%v name=%q", st.Online, st.DisplayName)
				}
			})
		}
	})

	t.Run("P2_3_DuplicateEndpointsResolveReplayHistoryBeforeDedup", func(t *testing.T) {
		for _, order := range []string{"future_first", "live_first"} {
			t.Run("3a_PreExpiry_"+order, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				futureTS := t0.Add(time.Hour)
				tsURL := "http://100.64.0.106:8080/v1"

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-3a",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.106:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: futureTS},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer initial: %v", err)
				}

				// At +30s, submit BOTH future replay (9ms, t0+1h -> resolved t0) AND live (500ms, t0+30s -> resolved t0+30s).
				now = t0.Add(30 * time.Second)
				alts := []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: futureTS},
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 500.0, MeasuredAt: now},
				}
				if order == "live_first" {
					alts[0], alts[1] = alts[1], alts[0]
				}
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-3a",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.106:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints:    alts,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer dup +30s: %v", err)
				}

				// Under 250ms default cap, BOTH endpoints are 500ms so peer MUST be rejected (NOT routed at stale 9ms!).
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("order=%s: future 9ms replay beat live 500ms sample during dedup: %+v", order, dec)
				}
				if fo, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("order=%s: SelectFailoverPeer picked future 9ms replay over live 500ms: %+v", order, fo)
				}
				// Under 600ms cap, peer routes cleanly at 500ms.
				dec600, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b", MaxAcceptableRTTMs: 600.0})
				if err != nil || dec600.TargetPeerID != "peer-3a" {
					t.Fatalf("order=%s: expected 500ms route under 600ms cap, got dec=%+v err=%v", order, dec600, err)
				}
				for _, alt := range router.SnapshotPeers()[0].AltEndpoints {
					if alt.URL == tsURL && alt.RTTMs != 500.0 {
						t.Fatalf("order=%s: TS alt RTT = %v, want 500.0", order, alt.RTTMs)
					}
				}
			})

			t.Run("3b_PostExpiry_"+order, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				futureTS := t0.Add(time.Hour)
				tsURL := "http://100.64.0.107:8080/v1"

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-3b",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.107:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: futureTS},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer initial: %v", err)
				}

				// Expire at +62s, then submit BOTH expired future replay (9ms, t0+1h) AND live (12ms, t0+62s).
				now = t0.Add(62 * time.Second)
				_ = router.SnapshotPeers()
				alts := []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: futureTS},
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 12.0, MeasuredAt: now},
				}
				if order == "live_first" {
					alts[0], alts[1] = alts[1], alts[0]
				}
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-3b",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.107:8080/v1",
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints:    alts,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer dup +62s: %v", err)
				}

				// Live 12ms MUST win over expired future 9ms replay in BOTH orders across all 3 selectors!
				dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
				if err != nil || dec.TargetEndpoint != tsURL {
					t.Fatalf("order=%s: SelectPeer failed to pick live 12ms over expired future 9ms: dec=%+v err=%v", order, dec, err)
				}
				fo, ok := router.SelectFailoverPeer()
				if !ok || fo.TargetEndpoint != tsURL {
					t.Fatalf("order=%s: SelectFailoverPeer failed to pick live 12ms: fo=%+v ok=%v", order, fo, ok)
				}
				peers, statusFO := router.SnapshotMeshStatus()
				if statusFO == nil || statusFO.TargetEndpoint != tsURL || len(peers) != 1 || peers[0].RTTMs != 12.0 {
					t.Fatalf("order=%s: SnapshotMeshStatus mismatched live 12ms: fo=%+v peers=%+v", order, statusFO, peers)
				}
			})
		}
	})
}

func TestR7SimplifiedFloorAndAllR6Findings(t *testing.T) {
	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
	throttledSnap := makeDiscreteTelemetry(24, 18, 85, 92, 0, 4, 0, true)

	t.Run("R6_P2_1_FutureRejectedImmediatelyAndRollbackReanchoredExpiryBlocksReplay", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// (a) Legitimate t0 snapshot -> rewind to -10s -> expire at +51s -> replay saved t0 snapshot stays rejected
		// on BOTH heartbeat and endpoint, while a genuine +52s sample recovers cleanly.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-1",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.120:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.120:8080/v1", RTTMs: 9.0, MeasuredAt: t0},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0: %v", err)
		}
		savedT0 := router.SnapshotPeers()[0].PeerNode

		now = t0.Add(-10 * time.Second)
		_ = router.SnapshotPeers()

		// Even mid-rollback at t0 (before expiry), replaying savedT0 must not extend the re-anchored t0-10s TTL.
		now = t0
		if err := router.UpsertPeer(savedT0); err != nil {
			t.Fatalf("UpsertPeer savedT0 mid-rollback: %v", err)
		}

		// At (t0-10s)+61s = t0+51s, both heartbeat and endpoint expire.
		now = t0.Add(51 * time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected peer expired at +51s after -10s rollback, got %+v", dec)
		}
		if err := router.UpsertPeer(savedT0); err != nil {
			t.Fatalf("UpsertPeer savedT0 replay after expiry: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer revived savedT0 after rollback expiry: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer revived savedT0 after rollback expiry: %+v", fo)
		}
		if _, fo := router.SnapshotMeshStatus(); fo != nil {
			t.Fatalf("SnapshotMeshStatus revived savedT0 after rollback expiry: %+v", fo)
		}

		// Genuine +52s sample recovers cleanly.
		now = t0.Add(52 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-1",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.120:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.120:8080/v1", RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +52s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != "http://100.64.0.120:8080/v1" {
			t.Fatalf("genuine +52s sample failed to recover: dec=%+v err=%v", dec, err)
		}

		// (b) Explicit +1h future sample is rejected immediately at t0 and never routes even after rewind.
		now = t0
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-future",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.0.121:8080/v1",
			RTTMs:           9.0,
			RTTMeasuredAt:   t0.Add(time.Hour),
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer future: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b", ExcludePeerIDs: []string{"peer-r7-1"}}); err == nil {
			t.Fatalf("future +1h sample admitted at t0: %+v", dec)
		}
		now = t0.Add(-10 * time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b", ExcludePeerIDs: []string{"peer-r7-1"}}); err == nil {
			t.Fatalf("future +1h sample admitted after rewind: %+v", dec)
		}
	})

	t.Run("R6_P2_2_Future30sRejectedAndLiveUpdateTelemetryBlocksEqualExplicitReplay", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// Future +30s stamp on a brand-new peer is rejected immediately at t0 without inserting a ghost peer.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-2",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.122:8080/v1",
			RTTMs:           2.0,
			RTTMeasuredAt:   t0.Add(30 * time.Second),
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +30s future at t0: %v", err)
		}
		if snaps := router.SnapshotPeers(); len(snaps) != 0 {
			t.Fatalf("brand-new future peer must not be inserted into router: %+v", snaps)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("+30s future stamp admitted at t0: %+v", dec)
		}

		// Register valid baseline at t0, then live UpdateTelemetry (throttled + 500ms) at +30s ->
		// explicit replay stamped +30s at +31s MUST stay rejected!
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-2",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.122:8080/v1",
			RTTMs:           2.0,
			RTTMeasuredAt:   t0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer valid baseline at t0: %v", err)
		}
		now = t0.Add(30 * time.Second)
		router.UpdateTelemetry("peer-r7-2", throttledSnap, 500.0)
		now = t0.Add(31 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-2",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.122:8080/v1",
			RTTMs:           2.0,
			RTTMeasuredAt:   t0.Add(30 * time.Second),
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +30s replay at +31s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("explicit +30s snapshot overwrote live UpdateTelemetry from +30s: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer accepted peer after explicit +30s replay: %+v", fo)
		}
		st := router.SnapshotPeers()[0]
		if st.ThermallyHealthy || st.RTTMs != 500.0 {
			t.Fatalf("explicit +30s replay clobbered live UpdateTelemetry state: healthy=%v rtt=%v", st.ThermallyHealthy, st.RTTMs)
		}
	})

	t.Run("R6_P2_3_Future3610sAnd65FutureStampsRejectedO1WithoutPoisoningLiveSamples", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// Register valid baseline mDNS 500ms at t0.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-3",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.123:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer baseline: %v", err)
		}

		// Flood with +3610s, +3605s, and 65 consecutive future stamps (+3600s..+3664s): ALL rejected immediately!
		futureOffsets := []int{3610, 3605}
		for i := range 65 {
			futureOffsets = append(futureOffsets, 3600+i)
		}
		for _, sec := range futureOffsets {
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r7-3",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.123:8080/v1",
				RTTMs:           500.0,
				RTTMeasuredAt:   now,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: "http://100.64.0.123:8080/v1", RTTMs: 9.0, MeasuredAt: t0.Add(time.Duration(sec) * time.Second)},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer future +%ds: %v", sec, err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("future +%ds stamp admitted TS 9ms: %+v", sec, dec)
			}
		}

		// Live real-time TS measurement at now+1s succeeds cleanly without being affected by the 67 future rejections.
		now = t0.Add(time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-3",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.123:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.123:8080/v1", RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer live recovery: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != "http://100.64.0.123:8080/v1" {
			t.Fatalf("live TS sample failed after future flood: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("R6_P2_4_InvalidatedEndpointFloorBlocksSavedT0SnapshotReplay", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// Register TS 9ms + mDNS 500ms at t0 and save entire snapshot.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.124:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.124:8080/v1", RTTMs: 9.0, MeasuredAt: t0},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0: %v", err)
		}
		savedT0 := router.SnapshotPeers()[0].PeerNode

		// Explicitly invalidate TS at +10s.
		now = t0.Add(10 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.124:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.124:8080/v1", RTTMs: math.NaN()},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer invalidate TS at +10s: %v", err)
		}

		// Replay entire saved t0 snapshot at +15s -> TS MUST stay rejected!
		now = t0.Add(15 * time.Second)
		if err := router.UpsertPeer(savedT0); err != nil {
			t.Fatalf("UpsertPeer savedT0 at +15s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("SelectPeer revived invalidated TS via savedT0 replay at +15s: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer revived invalidated TS via savedT0 replay at +15s: %+v", fo)
		}
		if _, fo := router.SnapshotMeshStatus(); fo != nil {
			t.Fatalf("SnapshotMeshStatus revived invalidated TS via savedT0 replay at +15s: %+v", fo)
		}

		// Even a fresh +15s heartbeat carrying old t0 TS must STILL keep TS rejected!
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.124:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.124:8080/v1", RTTMs: 9.0, MeasuredAt: t0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer fresh hb with old t0 TS: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("fresh heartbeat with stale t0 TS revived invalidated TS: %+v", dec)
		}

		// Re-enable TS at +20s, omit TS at +30s, then reject stale pre-omission +25s probe!
		now = t0.Add(20 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.124:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.124:8080/v1", RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer restore TS at +20s: %v", err)
		}
		now = t0.Add(30 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.124:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer omit TS at +30s: %v", err)
		}
		now = t0.Add(35 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.124:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.124:8080/v1", RTTMs: 9.0, MeasuredAt: t0.Add(25 * time.Second)},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer stale +25s TS after +30s omission: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("stale +25s probe resurrected TS omitted at +30s: %+v", dec)
		}
	})

	t.Run("R7_DoubleRollbackAndPreRollbackOlderReplayBlocked", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-dbl",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.127:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.127:8080/v1", RTTMs: 9.0, MeasuredAt: t0},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0: %v", err)
		}

		// First rollback to t0-10s and capture intermediate snapshot S1.
		now = t0.Add(-10 * time.Second)
		savedMinus10 := router.SnapshotPeers()[0].PeerNode

		// Second rollback to t0-20s.
		now = t0.Add(-20 * time.Second)
		_ = router.SnapshotPeers()

		// Advance to (t0-20s)+61s = t0+41s -> expires!
		now = t0.Add(41 * time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected expiry at +41s after double rollback, got %+v", dec)
		}

		// Replaying intermediate S1 (t0-10s) OR older pre-rollback sample (t0-5s) MUST stay rejected!
		if err := router.UpsertPeer(savedMinus10); err != nil {
			t.Fatalf("UpsertPeer savedMinus10: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("intermediate rollback snapshot S1 revived expired peer: %+v", dec)
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-dbl",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.127:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.127:8080/v1", RTTMs: 9.0, MeasuredAt: t0.Add(-5 * time.Second)},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer older t0-5s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("older pre-rollback timestamp (t0-5s) revived expired TS: %+v", dec)
		}
	})

	t.Run("R6_P2_5_DuplicateSameKeyWithFutureSampleDeterministicInBothOrdersOnInitialAndRepeat", func(t *testing.T) {
		for _, order := range []string{"valid_first", "future_first"} {
			t.Run(order, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.0.125:8080/v1"
				alts := []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 500.0, MeasuredAt: t0},
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0.Add(time.Hour)},
				}
				if order == "future_first" {
					alts[0], alts[1] = alts[1], alts[0]
				}

				for _, step := range []struct {
					name   string
					offset time.Duration
				}{
					{name: "initial_t0", offset: 0},
					{name: "repeat_plus_1s", offset: time.Second},
				} {
					now = t0.Add(step.offset)
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-r7-5",
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     "http://192.168.1.125:8080/v1",
						RTTMs:           500.0,
						RTTMeasuredAt:   now,
						AltEndpoints:    alts,
						LastSeenAt:      now,
						LoadedModels:    []string{"qwen3-8b"},
						Telemetry:       snap,
					}); err != nil {
						t.Fatalf("%s/%s UpsertPeer: %v", order, step.name, err)
					}
					if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
						t.Fatalf("%s/%s future 9ms beat valid 500ms: %+v", order, step.name, dec)
					}
					dec600, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b", MaxAcceptableRTTMs: 600.0})
					if err != nil || dec600.TargetPeerID != "peer-r7-5" {
						t.Fatalf("%s/%s expected 500ms route under 600ms cap, got dec=%+v err=%v", order, step.name, dec600, err)
					}
					for _, alt := range router.SnapshotPeers()[0].AltEndpoints {
						if alt.URL == tsURL && alt.RTTMs != 500.0 {
							t.Fatalf("%s/%s TS RTT = %v, want 500.0", order, step.name, alt.RTTMs)
						}
					}
				}
			})
		}
	})

	t.Run("R6_P3_StaleHeartbeatMergesPruneExpiredAndBoundActiveEndpoints", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r7-bound",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.126:8080/v1",
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer initial: %v", err)
		}

		// Refresh mDNS 500ms via UpdateTelemetry each second while submitting stale t0 heartbeat
		// with 1 brand-new 600ms URL stamped now, repeated 150 times.
		for i := 1; i <= 150; i++ {
			now = t0.Add(time.Duration(i) * time.Second)
			router.UpdateTelemetry("peer-r7-bound", snap, 500.0)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r7-bound",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.126:8080/v1",
				RTTMs:           500.0,
				RTTMeasuredAt:   t0,
				AltEndpoints: []PeerEndpoint{
					{
						Source:     DiscoverySourceTailscale,
						URL:        fmt.Sprintf("http://100.64.2.%d:8080/v1", i),
						RTTMs:      600.0,
						MeasuredAt: now,
					},
				},
				LastSeenAt:   t0,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer iter %d: %v", i, err)
			}
			snaps := router.SnapshotPeers()
			if len(snaps[0].AltEndpoints) >= maxTrackedEndpointsPerPeer {
				t.Fatalf("iter %d: exported AltEndpoints grew to %d (max %d)", i, len(snaps[0].AltEndpoints), maxTrackedEndpointsPerPeer-1)
			}
		}

		// At +211s (61s after last 600ms alternate), all expired merged alternates must be pruned cleanly.
		now = t0.Add(211 * time.Second)
		router.UpdateTelemetry("peer-r7-bound", snap, 500.0)
		snaps := router.SnapshotPeers()
		if len(snaps) != 1 || len(snaps[0].AltEndpoints) != 0 {
			t.Fatalf("at +211s expected 0 accumulated expired alternates, got %d: %+v", len(snaps[0].AltEndpoints), snaps[0].AltEndpoints)
		}
		router.mu.RLock()
		rec := router.peers["peer-r7-bound"]
		activeLen := len(rec.endpoints)
		floorLen := len(rec.endpointFloors)
		router.mu.RUnlock()
		if activeLen != 1 {
			t.Fatalf("at +211s active rec.endpoints len = %d, want 1", activeLen)
		}
		if floorLen > maxEndpointFloorsPerPeer {
			t.Fatalf("rec.endpointFloors len = %d exceeded bound %d", floorLen, maxEndpointFloorsPerPeer)
		}
	})
}

func TestR8ResidualsAllEight(t *testing.T) {
	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	t.Run("A_and_G_FutureNewcomerNeverInsertedAndNeverEvictsHealthyPeer", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now := t0

		// A: brand-new peer with future LastSeenAt (+30s) and valid 9ms RTT must NOT be stored or promoted via SnapshotPeers round-trip.
		rA := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		if err := rA.UpsertPeer(PeerNode{
			PeerID:          "future-newcomer",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.201:8080/v1",
			RTTMs:           9.0,
			RTTMeasuredAt:   t0,
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer future newcomer: %v", err)
		}
		if snaps := rA.SnapshotPeers(); len(snaps) != 0 {
			t.Fatalf("future newcomer must not be inserted into peers map, got %+v", snaps)
		}
		if _, err := rA.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatal("future newcomer must not be routable")
		}
		if _, ok := rA.SelectFailoverPeer(); ok {
			t.Fatal("future newcomer must not be selectable as failover")
		}

		// G: MaxPeers=1 with healthy peer A -> future newcomer B (future LastSeenAt OR all-future RTTs) must NOT evict healthy peer A.
		rG := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			MaxPeers:     1,
			Now:          func() time.Time { return now },
		})
		if err := rG.UpsertPeer(PeerNode{
			PeerID:          "peer-a",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.202:8080/v1",
			RTTMs:           5.0,
			RTTMeasuredAt:   t0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer peer-a: %v", err)
		}
		// Variant 1: future LastSeenAt (+30s) + future RTT.
		if err := rG.UpsertPeer(PeerNode{
			PeerID:          "peer-b-future-hb",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.203:8080/v1",
			RTTMs:           1.0,
			RTTMeasuredAt:   t0.Add(30 * time.Second),
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer peer-b-future-hb: %v", err)
		}
		// Variant 2: valid LastSeenAt (t0) but ALL endpoints have future MeasuredAt (+1h).
		if err := rG.UpsertPeer(PeerNode{
			PeerID:          "peer-b-future-rtt",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.204:8080/v1",
			RTTMs:           1.0,
			RTTMeasuredAt:   t0.Add(time.Hour),
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer peer-b-future-rtt: %v", err)
		}
		dec, err := rG.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetPeerID != "peer-a" {
			t.Fatalf("healthy peer-a was evicted by future newcomer: dec=%+v err=%v snaps=%+v", dec, err, rG.SnapshotPeers())
		}
	})

	t.Run("B_FutureMeasuredAtRejectedBeforeInvalidationPreservesValidRTTAndFloor", func(t *testing.T) {
		for _, mode := range []string{"alt_negative_rtt", "primary_rtt_invalid"} {
			t.Run(mode, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.0.210:8080/v1"
				mdnsURL := "http://192.168.1.210:8080/v1"

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-b",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				// At +1s, submit invalid TS with FUTURE MeasuredAt (+1h) -> must be ignored BEFORE invalidation!
				now = t0.Add(time.Second)
				futureAt := t0.Add(time.Hour)
				upd := PeerNode{
					PeerID:          "peer-b",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}
				if mode == "alt_negative_rtt" {
					upd.AltEndpoints = []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: -1.0, MeasuredAt: futureAt},
					}
				} else {
					upd.DiscoverySource = DiscoverySourceTailscale
					upd.EndpointURL = tsURL
					upd.RTTMs = 0
					upd.RTTInvalid = true
					upd.RTTMeasuredAt = futureAt
					upd.AltEndpoints = []PeerEndpoint{
						{Source: DiscoverySourceMDNS, URL: mdnsURL, RTTMs: 500.0, MeasuredAt: now},
					}
				}
				if err := router.UpsertPeer(upd); err != nil {
					t.Fatalf("UpsertPeer future invalid (%s): %v", mode, err)
				}

				// Valid 9ms TS must still be active and routable!
				dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
				if err != nil || dec.TargetEndpoint != tsURL {
					t.Fatalf("mode=%s: future-stamped invalidation deleted valid 9ms TS: dec=%+v err=%v", mode, dec, err)
				}

				// A genuine +1s sample for TS delivered at +2s must NOT be blocked by a bogus +1s floor!
				now = t0.Add(2 * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-b",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 7.0, MeasuredAt: t0.Add(time.Second)},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer genuine +1s TS at +2s: %v", err)
				}
				dec2, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
				if err != nil || dec2.TargetEndpoint != tsURL {
					t.Fatalf("mode=%s: genuine +1s TS sample blocked after future invalidation: dec=%+v err=%v", mode, dec2, err)
				}
				if st := router.SnapshotPeers()[0]; st.RTTMs != 7.0 {
					t.Fatalf("mode=%s: expected TS RTT updated to 7.0, got %v", mode, st.RTTMs)
				}
			})
		}
	})

	t.Run("C_NeverAdmittedPlaceholderExcludedFromOmissionFloor", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		urlA := "http://100.64.0.211:8080/v1"
		urlB := "http://192.168.1.211:8080/v1"

		// At t0: register peer with ONLY a future-stamped RTT for endpoint A (never admitted placeholder).
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-c",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     urlA,
			RTTMs:           9.0,
			RTTMeasuredAt:   t0.Add(time.Hour),
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0 placeholder A: %v", err)
		}
		if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatal("future-stamped placeholder A must not route at t0")
		}

		// At +1s: heartbeat registers endpoint B (500ms) omitting A.
		now = t0.Add(time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-c",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     urlB,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +1s B omitting A: %v", err)
		}

		// At +2s: genuine A measured at +1s arrives -> MUST be accepted (omitting never-admitted A must not set +1s floor)!
		now = t0.Add(2 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-c",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     urlB,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: urlA, RTTMs: 9.0, MeasuredAt: t0.Add(time.Second)},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +2s genuine A@+1s: %v", err)
		}
		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetEndpoint != urlA {
			t.Fatalf("genuine A measured at +1s blocked by omission of never-admitted placeholder: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("D_LiveCandidatePreferredOnExactTimestampAndRTTTieInBothOrders", func(t *testing.T) {
		for _, order := range []string{"live_first", "explicit_first"} {
			t.Run(order, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.0.212:8080/v1"
				mdnsURL := "http://192.168.1.212:8080/v1"

				// No LastSeenAt; same TS 500ms appears twice at t0: one implicit live (MeasuredAt=0) and one explicit (MeasuredAt=t0).
				alts := []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 500.0},
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 500.0, MeasuredAt: t0},
				}
				if order == "explicit_first" {
					alts[0], alts[1] = alts[1], alts[0]
				}
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-d",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					AltEndpoints:    alts,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0 (%s): %v", order, err)
				}

				// At +1s, explicit TS 9ms @ t0 must be REJECTED in BOTH orders because live write recorded lastLiveAt=t0!
				now = t0.Add(time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-d",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer +1s (%s): %v", order, err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("order=%s: explicit 9ms@t0 bypassed live tie-break floor: %+v", order, dec)
				}
				if fo, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("order=%s: SelectFailoverPeer picked 9ms@t0: %+v", order, fo)
				}
			})
		}
	})

	t.Run("E_OverCapPrunedEndpointsPreserveSupersessionFloorMatches16Control", func(t *testing.T) {
		for _, totalEndpoints := range []int{16, 17} {
			t.Run(fmt.Sprintf("endpoints_%d", totalEndpoints), func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.0.213:8080/v1"
				mdnsURL := "http://192.168.1.213:8080/v1"

				// t0: peer has TS 9ms @ t0.
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-e",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				// +10s: accepted heartbeat carries (totalEndpoints-1) faster URLs (300ms..315ms) PLUS TS 600ms @ +10s.
				now = t0.Add(10 * time.Second)
				alts := make([]PeerEndpoint, 0, totalEndpoints-1)
				for i := 1; i < totalEndpoints-1; i++ {
					alts = append(alts, PeerEndpoint{
						Source:     DiscoverySourceTailscale,
						URL:        fmt.Sprintf("http://100.64.9.%d:8080/v1", i),
						RTTMs:      300.0 + float64(i),
						MeasuredAt: now,
					})
				}
				alts = append(alts, PeerEndpoint{
					Source:     DiscoverySourceTailscale,
					URL:        tsURL,
					RTTMs:      600.0,
					MeasuredAt: now,
				})
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-e",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           300.0,
					RTTMeasuredAt:   now,
					AltEndpoints:    alts,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer +10s (%d eps): %v", totalEndpoints, err)
				}

				// +11s: heartbeat carrying stale TS 9ms @ t0 OR @ +5s must stay REJECTED for both 16 and 17 endpoints!
				now = t0.Add(11 * time.Second)
				for _, staleAt := range []time.Time{t0, t0.Add(5 * time.Second)} {
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-e",
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     mdnsURL,
						RTTMs:           500.0,
						RTTMeasuredAt:   now,
						AltEndpoints: []PeerEndpoint{
							{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: staleAt},
						},
						LastSeenAt:   now,
						LoadedModels: []string{"qwen3-8b"},
						Telemetry:    snap,
					}); err != nil {
						t.Fatalf("UpsertPeer +11s stale %v: %v", staleAt, err)
					}
					if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
						t.Fatalf("endpoints=%d: stale TS (%v) revived after over-cap pruning: %+v", totalEndpoints, staleAt, dec)
					}
				}

				// Genuine +11s TS 9ms succeeds cleanly.
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-e",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: now},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer +11s fresh TS: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
					t.Fatalf("endpoints=%d: fresh +11s TS did not recover: dec=%+v err=%v", totalEndpoints, dec, err)
				}
			})
		}
	})

	t.Run("F_EndpointFloorOverflowWatermarkBlocksEvictedKeyReplayAfter65Rotations", func(t *testing.T) {
		for _, rotations := range []int{64, 65} {
			t.Run(fmt.Sprintf("rotations_%d", rotations), func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.0.214:8080/v1"
				mdnsURL := "http://192.168.1.214:8080/v1"

				// t0: peer has mDNS 500ms + TS 9ms.
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-f",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				// +10s: omit TS (floorAt = +10s).
				now = t0.Add(10 * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-f",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer omit TS at +10s: %v", err)
				}

				// Rotate 64 or 65 new 600ms alternates (keeping mDNS RTT stamp at t0) to evict TS from the 64-entry map.
				for i := 1; i <= rotations; i++ {
					now = t0.Add(10*time.Second + time.Duration(i)*20*time.Millisecond)
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-f",
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     mdnsURL,
						RTTMs:           500.0,
						RTTMeasuredAt:   t0,
						AltEndpoints: []PeerEndpoint{
							{
								Source:     DiscoverySourceTailscale,
								URL:        fmt.Sprintf("http://100.64.10.%d:8080/v1", i),
								RTTMs:      600.0,
								MeasuredAt: now,
							},
						},
						LastSeenAt:   now,
						LoadedModels: []string{"qwen3-8b"},
						Telemetry:    snap,
					}); err != nil {
						t.Fatalf("UpsertPeer rotation %d: %v", i, err)
					}
				}

				// +15s: fresh heartbeat carrying stale TS 9ms @ t0 (and even repeat @ +5s) MUST stay REJECTED!
				now = t0.Add(15 * time.Second)
				for _, staleAt := range []time.Time{t0, t0.Add(5 * time.Second)} {
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-f",
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     mdnsURL,
						RTTMs:           500.0,
						RTTMeasuredAt:   now,
						AltEndpoints: []PeerEndpoint{
							{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: staleAt},
						},
						LastSeenAt:   now,
						LoadedModels: []string{"qwen3-8b"},
						Telemetry:    snap,
					}); err != nil {
						t.Fatalf("UpsertPeer stale replay %v: %v", staleAt, err)
					}
					if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
						t.Fatalf("rotations=%d: evicted TS (%v) revived after map overflow: %+v", rotations, staleAt, dec)
					}
					if fo, ok := router.SelectFailoverPeer(); ok {
						t.Fatalf("rotations=%d: SelectFailoverPeer revived evicted TS (%v): %+v", rotations, staleAt, fo)
					}
				}

				// Genuine fresh TS measured at +15s succeeds cleanly!
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-f",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: now},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer fresh +15s TS: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
					t.Fatalf("rotations=%d: genuine +15s TS blocked by overflow watermark: dec=%+v err=%v", rotations, dec, err)
				}
			})
		}
	})

	t.Run("H_NineAndTwentyRewindsPreserveGreatestPreRollbackTimestampAcrossExpiry", func(t *testing.T) {
		for _, rewinds := range []int{8, 9, 20} {
			t.Run(fmt.Sprintf("rewinds_%d", rewinds), func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.0.215:8080/v1"
				mdnsURL := "http://192.168.1.215:8080/v1"

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-h",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}
				savedT0 := router.SnapshotPeers()[0].PeerNode

				// Perform N observed 1-second rewinds, pushing t0 beyond the 8-entry slice bound when N > 8.
				for i := 1; i <= rewinds; i++ {
					now = t0.Add(-time.Duration(i) * time.Second)
					_ = router.SnapshotPeers()
				}

				// Advance 61s past final re-anchored time (t0 - N + 61s) -> observe expiry.
				now = t0.Add(time.Duration(61-rewinds) * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("rewinds=%d: expected expiry at %v, got %+v", rewinds, now, dec)
				}

				// Replay savedT0 (both direct snapshot AND fresh heartbeat carrying t0 TS) -> MUST stay REJECTED!
				if err := router.UpsertPeer(savedT0); err != nil {
					t.Fatalf("UpsertPeer savedT0: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("rewinds=%d: savedT0 revived expired peer: %+v", rewinds, dec)
				}
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-h",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer fresh hb with t0 TS: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("rewinds=%d: t0 TS revived after rewind-slice overflow: %+v", rewinds, dec)
				}
			})
		}

		// Huge-rollback (> TTL) overflow catch-up: 10 rewinds past -2h -> expire while t0 > now ->
		// clock catches up to t0 -> maxReanchoredExpiredAt promotes floorAt to t0, blocking t0 replay!
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		tsURL := "http://100.64.0.216:8080/v1"
		mdnsURL := "http://192.168.1.216:8080/v1"
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-h-catchup",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     mdnsURL,
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0 catchup: %v", err)
		}
		for i := range 10 {
			now = t0.Add(-2*time.Hour - time.Duration(i)*time.Second)
			_ = router.SnapshotPeers()
		}
		now = t0.Add(-2*time.Hour + 52*time.Second)
		if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatal("expected expiry during huge rollback")
		}
		now = t0
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-h-catchup",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     mdnsURL,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer catchup t0 replay: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("huge-rollback t0 replay revived at catch-up: %+v", dec)
		}
		now = t0.Add(time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-h-catchup",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     mdnsURL,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer catchup t0+1s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
			t.Fatalf("genuine t0+1s failed after catch-up: dec=%+v err=%v", dec, err)
		}
	})
}

func TestR9ResidualsAllFour(t *testing.T) {
	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	t.Run("P2_1_SingleBatch65LiveKeysPinsSurvivingEndpointsAndRetainsLastLiveAt", func(t *testing.T) {
		for _, extraCount := range []int{63, 64, 100} {
			t.Run(fmt.Sprintf("total_keys_%d", 1+extraCount), func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				urlA := "http://100.64.20.1:8080/v1"

				// Single UpsertPeer at t0 with live 500ms A + explicit 500ms A@t0 + extraCount other live 600ms URLs.
				alts := make([]PeerEndpoint, 0, 1+extraCount)
				alts = append(alts, PeerEndpoint{
					Source:     DiscoverySourceTailscale,
					URL:        urlA,
					RTTMs:      500.0,
					MeasuredAt: t0,
				})
				for i := 1; i <= extraCount; i++ {
					alts = append(alts, PeerEndpoint{
						Source: DiscoverySourceTailscale,
						URL:    fmt.Sprintf("http://100.64.21.%d:8080/v1", i),
						RTTMs:  600.0,
					})
				}
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r9-1",
					Online:          true,
					DiscoverySource: DiscoverySourceTailscale,
					EndpointURL:     urlA,
					RTTMs:           500.0,
					AltEndpoints:    alts,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer batch (%d keys): %v", 1+extraCount, err)
				}

				// At +1s, explicit 9ms A@t0 MUST stay REJECTED across all 3 selectors regardless of batch size!
				now = t0.Add(time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r9-1",
					Online:          true,
					DiscoverySource: DiscoverySourceTailscale,
					EndpointURL:     urlA,
					RTTMs:           9.0,
					RTTMeasuredAt:   t0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer stale A@t0: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("keys=%d: SelectPeer accepted stale 9ms A@t0 after large live batch: %+v", 1+extraCount, dec)
				}
				if fo, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("keys=%d: SelectFailoverPeer accepted stale 9ms A@t0: %+v", 1+extraCount, fo)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("keys=%d: SnapshotMeshStatus accepted stale 9ms A@t0: %+v", 1+extraCount, fo)
				}

				// Genuine 9ms A@+1s succeeds cleanly!
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r9-1",
					Online:          true,
					DiscoverySource: DiscoverySourceTailscale,
					EndpointURL:     urlA,
					RTTMs:           9.0,
					RTTMeasuredAt:   now,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer fresh A@+1s: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != urlA {
					t.Fatalf("keys=%d: fresh A@+1s failed: dec=%+v err=%v", 1+extraCount, dec, err)
				}
			})
		}
	})

	t.Run("P2_2_FallbackRawAtAdmissionForInvalidRTTProtectsNewerAndSameHeartbeatValidRTT", func(t *testing.T) {
		t.Run("ReproA_FallbackPlus1sInvalidDoesNotWipePlus2sValidRTT", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
			now := t0.Add(2 * time.Second)
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			tsURL := "http://100.64.22.1:8080/v1"
			mdnsURL := "http://192.168.22.1:8080/v1"

			// Peer has heartbeat t0 with valid 9ms TS measured at +2s.
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-2a",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     mdnsURL,
				RTTMs:           500.0,
				RTTMeasuredAt:   t0,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0.Add(2 * time.Second)},
				},
				LastSeenAt:   t0,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer initial: %v", err)
			}

			// At +3s, heartbeat stamped +1s carries -1ms TS with NO explicit MeasuredAt (fallback rawAt = +1s < +2s).
			now = t0.Add(3 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-2a",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     mdnsURL,
				RTTMs:           500.0,
				RTTMeasuredAt:   t0.Add(time.Second),
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: -1.0},
				},
				LastSeenAt:   t0.Add(time.Second),
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer +1s invalid fallback: %v", err)
			}

			// Newer +2s 9ms TS MUST remain intact and routable!
			dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
			if err != nil || dec.TargetEndpoint != tsURL {
				t.Fatalf("fallback +1s invalid RTT wiped newer +2s 9ms TS: dec=%+v err=%v", dec, err)
			}
			if fo, ok := router.SelectFailoverPeer(); !ok || fo.TargetEndpoint != tsURL {
				t.Fatalf("SelectFailoverPeer lost +2s 9ms TS: fo=%+v ok=%v", fo, ok)
			}
		})

		t.Run("ReproB_PlaceholderSnapshotReplayDoesNotWipeSameHeartbeatValidRTT", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			urlA := "http://100.64.22.2:8080/v1"

			// Register future-only placeholder on heartbeat t0 and save its snapshot (LastSeenAt=t0, RTTInvalid=true, RTTMeasuredAt=0).
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-2b",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           9.0,
				RTTMeasuredAt:   t0.Add(time.Hour),
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer placeholder: %v", err)
			}
			placeholderSnap := router.SnapshotPeers()[0].PeerNode

			// Record valid 9ms RTT on the SAME heartbeat t0.
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-2b",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           9.0,
				RTTMeasuredAt:   t0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer valid t0: %v", err)
			}

			// Replay placeholderSnap (fallback rawAt = t0 <= prev.lastValidRTTAt t0) -> MUST NOT wipe valid 9ms RTT!
			now = t0.Add(time.Second)
			if err := router.UpsertPeer(placeholderSnap); err != nil {
				t.Fatalf("UpsertPeer placeholderSnap replay: %v", err)
			}
			dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
			if err != nil || dec.TargetEndpoint != urlA {
				t.Fatalf("placeholder snapshot replay wiped valid same-heartbeat 9ms RTT: dec=%+v err=%v", dec, err)
			}
		})
	})

	t.Run("P2_3_InvalidationAdvancesFloorByEventRawAtNotWallNow", func(t *testing.T) {
		t.Run("ReproA_ExplicitPlus1sInvalidAtPlus4sAllowsPlus3sValidAtPlus5s", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			tsURL := "http://100.64.23.1:8080/v1"
			mdnsURL := "http://192.168.23.1:8080/v1"

			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-3a",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     mdnsURL,
				RTTMs:           500.0,
				RTTMeasuredAt:   t0,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
				},
				LastSeenAt:   t0,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer t0: %v", err)
			}

			// At +4s, deliver explicit invalid TS stamped +1s (+1s > t0 -> admitted; floor MUST become +1s, NOT +4s!).
			now = t0.Add(4 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-3a",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     mdnsURL,
				RTTMs:           500.0,
				RTTMeasuredAt:   now,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: -1.0, MeasuredAt: t0.Add(time.Second)},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer +1s invalid at +4s: %v", err)
			}
			if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatal("expected TS invalidated after +1s explicit invalidation")
			}

			// Replay of +1s or t0 stays rejected (<= +1s floor).
			now = t0.Add(5 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-3a",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     mdnsURL,
				RTTMs:           500.0,
				RTTMeasuredAt:   now,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0.Add(time.Second)},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer stale +1s at +5s: %v", err)
			}
			if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatal("stale +1s sample must remain blocked by +1s invalidation floor")
			}

			// Genuinely newer valid 9ms sample measured at +3s delivered on +5s heartbeat MUST be accepted!
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-3a",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     mdnsURL,
				RTTMs:           500.0,
				RTTMeasuredAt:   now,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0.Add(3 * time.Second)},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer genuine +3s at +5s: %v", err)
			}
			dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
			if err != nil || dec.TargetEndpoint != tsURL {
				t.Fatalf("genuine +3s valid sample blocked by +1s invalidation delivered at +4s: dec=%+v err=%v", dec, err)
			}
		})

		t.Run("ReproB_ReimportingPlaceholderSnapshotAtPlus1sAllowsPlus1sValidAtPlus2s", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			urlA := "http://100.64.23.2:8080/v1"
			urlB := "http://192.168.23.2:8080/v1"

			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-3b",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           9.0,
				RTTMeasuredAt:   t0.Add(time.Hour),
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer placeholder A: %v", err)
			}
			placeholderSnap := router.SnapshotPeers()[0].PeerNode

			// At +1s, reimport placeholderSnap before registering B.
			now = t0.Add(time.Second)
			if err := router.UpsertPeer(placeholderSnap); err != nil {
				t.Fatalf("UpsertPeer reimport placeholderSnap at +1s: %v", err)
			}
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-3b",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     urlB,
				RTTMs:           500.0,
				RTTMeasuredAt:   now,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer B at +1s: %v", err)
			}

			// At +2s, genuine A measured at +1s MUST be accepted!
			now = t0.Add(2 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r9-3b",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     urlB,
				RTTMs:           500.0,
				RTTMeasuredAt:   now,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: urlA, RTTMs: 9.0, MeasuredAt: t0.Add(time.Second)},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer genuine A@+1s at +2s: %v", err)
			}
			dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
			if err != nil || dec.TargetEndpoint != urlA {
				t.Fatalf("placeholder reimport at +1s poisoned A floor and blocked genuine A@+1s: dec=%+v err=%v", dec, err)
			}
		})
	})

	t.Run("P3_DisplacedIntermediateAnchorBlockedThroughCatchUpWhileGenuineRolledBackSampleAdmitted", func(t *testing.T) {
		for _, furtherRewinds := range []int{8, 9, 20} {
			t.Run(fmt.Sprintf("further_rewinds_%d", furtherRewinds), func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.24.1:8080/v1"
				mdnsURL := "http://192.168.24.1:8080/v1"

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r9-p3",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   t0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				// First rewind to t0-1s and save 9ms snapshot S1 at t0-1s.
				now = t0.Add(-time.Second)
				savedMinus1s := router.SnapshotPeers()[0].PeerNode

				// Observe furtherRewinds rewinds from t0-2h-2s through t0-2h-(1+furtherRewinds)s.
				for i := 2; i <= 1+furtherRewinds; i++ {
					now = t0.Add(-2*time.Hour - time.Duration(i)*time.Second)
					_ = router.SnapshotPeers()
				}

				// Expire after 61s past the final re-anchored timestamp.
				finalAnchor := t0.Add(-2*time.Hour - time.Duration(1+furtherRewinds)*time.Second)
				now = finalAnchor.Add(61 * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("further=%d: expected expiry at %v, got %+v", furtherRewinds, now, dec)
				}

				// Genuine fresh sample at t0-2h+52s (while still in -2h rollback window!) MUST be accepted!
				genuineRolledBack := t0.Add(-2*time.Hour + 52*time.Second)
				if !genuineRolledBack.After(now) {
					genuineRolledBack = now.Add(time.Second)
				}
				now = genuineRolledBack
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r9-p3",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 12.0, MeasuredAt: now},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer genuine rolled-back sample: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
					t.Fatalf("further=%d: genuine rolled-back sample blocked by displaced interval: dec=%+v err=%v", furtherRewinds, dec, err)
				}

				// Let that sample expire too, then jump clock forward to t0-1s (t0 still future!) and replay savedMinus1s -> MUST stay REJECTED!
				now = now.Add(61 * time.Second)
				_ = router.SnapshotPeers()

				now = t0.Add(-time.Second)
				if err := router.UpsertPeer(savedMinus1s); err != nil {
					t.Fatalf("UpsertPeer savedMinus1s at t0-1s: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("further=%d: displaced t0-1s snapshot revived expired peer at t0-1s: %+v", furtherRewinds, dec)
				}
				if fo, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("further=%d: SelectFailoverPeer revived displaced t0-1s snapshot: %+v", furtherRewinds, fo)
				}
				// Even a fresh t0-1s heartbeat carrying saved t0-1s TS must stay REJECTED!
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r9-p3",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0.Add(-time.Second)},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer fresh hb with displaced t0-1s TS: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("further=%d: displaced t0-1s TS revived at t0-1s: %+v", furtherRewinds, dec)
				}

				// Once clock catches up past t0 (+1s), genuine t0+1s sample recovers cleanly!
				now = t0.Add(time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r9-p3",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: now},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer genuine t0+1s after catch-up: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
					t.Fatalf("further=%d: genuine t0+1s failed after catch-up: dec=%+v err=%v", furtherRewinds, dec, err)
				}
			})
		}
	})
}

func TestR10ResidualsAllFive(t *testing.T) {
	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	t.Run("P2_1_SnapshotPreservesInvalidAtAndPlaceholderNeverInventsFloor", func(t *testing.T) {
		t.Run("ReproA_ReimportingInvalidatedSnapshotPreservesPlus1sFloorOverPlus4sHeartbeat", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			urlA := "http://100.64.40.1:8080/v1"

			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r10-1a",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           9.0,
				RTTMeasuredAt:   t0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer t0: %v", err)
			}

			// At +4s, explicit invalid stamped +1s on +4s heartbeat -> floorAt = +1s, invalidAt = +1s.
			now = t0.Add(4 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r10-1a",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           -1.0,
				RTTMeasuredAt:   t0.Add(time.Second),
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer +1s invalid on +4s hb: %v", err)
			}

			// Export & reimport SnapshotPeers() TWICE to verify RTTMeasuredAt=+1s survives repeated round-trips!
			for i := range 2 {
				exported := router.SnapshotPeers()[0].PeerNode
				if !exported.RTTInvalid || !exported.RTTMeasuredAt.Equal(t0.Add(time.Second)) {
					t.Fatalf("round-trip %d: exported invalid=%v measuredAt=%v, want true / %v", i, exported.RTTInvalid, exported.RTTMeasuredAt, t0.Add(time.Second))
				}
				if err := router.UpsertPeer(exported); err != nil {
					t.Fatalf("UpsertPeer reimport %d: %v", i, err)
				}
			}

			// At +5s, valid +3s sample MUST be accepted (reimport did NOT move floorAt to +4s!).
			now = t0.Add(5 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r10-1a",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           9.0,
				RTTMeasuredAt:   t0.Add(3 * time.Second),
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer +3s valid at +5s: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != urlA {
				t.Fatalf("reimport poisoned floorAt to +4s and blocked genuine +3s sample: dec=%+v err=%v", dec, err)
			}
			if fo, ok := router.SelectFailoverPeer(); !ok || fo.TargetEndpoint != urlA {
				t.Fatalf("SelectFailoverPeer blocked genuine +3s sample: fo=%+v ok=%v", fo, ok)
			}
		})

		t.Run("ReproB_ReimportingFutureOnlyPlaceholderAllowsGenuineT0RTT", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			urlA := "http://100.64.40.2:8080/v1"

			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r10-1b",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           9.0,
				RTTMeasuredAt:   t0.Add(time.Hour),
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer future placeholder: %v", err)
			}
			placeholderSnap := router.SnapshotPeers()[0].PeerNode
			if !placeholderSnap.RTTInvalid || !placeholderSnap.RTTMeasuredAt.IsZero() {
				t.Fatalf("expected never-admitted placeholder snapshot with RTTInvalid=true and zero MeasuredAt, got %+v", placeholderSnap)
			}

			// Reimport placeholder snapshot at +1s -> must NOT invent a t0 floor on A!
			now = t0.Add(time.Second)
			if err := router.UpsertPeer(placeholderSnap); err != nil {
				t.Fatalf("UpsertPeer placeholderSnap: %v", err)
			}

			// Deliver genuine A RTT measured at t0 -> MUST be accepted!
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-r10-1b",
				Online:          true,
				DiscoverySource: DiscoverySourceTailscale,
				EndpointURL:     urlA,
				RTTMs:           9.0,
				RTTMeasuredAt:   t0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer genuine A@t0: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != urlA {
				t.Fatalf("reimported future-only placeholder invented t0 floor and blocked genuine A@t0: dec=%+v err=%v", dec, err)
			}
		})
	})

	t.Run("P2_2_DedupRanksEventTimeBeforeValidOverInvalidInBothOrders", func(t *testing.T) {
		for _, order := range []string{"valid_then_invalid", "invalid_then_valid"} {
			t.Run(order, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
				now := t0.Add(2 * time.Second)
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				tsURL := "http://100.64.41.1:8080/v1"
				mdnsURL := "http://192.168.41.1:8080/v1"

				alts := []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
					{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: -1.0, MeasuredAt: t0.Add(time.Second)},
				}
				if order == "invalid_then_valid" {
					alts[0], alts[1] = alts[1], alts[0]
				}
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r10-2",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints:    alts,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer (%s): %v", order, err)
				}

				// Newer -1ms @ +1s MUST defeat older 9ms @ t0 in BOTH orders!
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("order=%s: older 9ms@t0 beat newer -1ms@+1s during dedup: %+v", order, dec)
				}
				if fo, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("order=%s: SelectFailoverPeer picked older 9ms@t0 over -1ms@+1s: %+v", order, fo)
				}

				// Because -1ms@+1s defeated valid 9ms@t0, floorAt=+1s must block a follow-up 9ms@+1s replay
				// while accepting a genuinely newer 9ms@+2s!
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r10-2",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0.Add(time.Second)},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer stale +1s (%s): %v", order, err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("order=%s: stale 9ms@+1s bypassed defeated-valid invalidation floor: %+v", order, dec)
				}
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r10-2",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     mdnsURL,
					RTTMs:           500.0,
					RTTMeasuredAt:   now,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: now},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer fresh +2s (%s): %v", order, err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
					t.Fatalf("order=%s: genuine +2s sample failed after +1s invalidation: dec=%+v err=%v", order, dec, err)
				}
			})
		}
	})

	t.Run("P2_3_RejectedOlderHeartbeatAppliesIndependentlyAdmittedNewerInvalidation", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
		now := t0.Add(2 * time.Second)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		urlA := "http://100.64.42.1:8080/v1"

		// Heartbeat +2s with valid 9ms @ t0 and DisplayName "Newer-Health".
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-3",
			DisplayName:     "Newer-Health",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     urlA,
			RTTMs:           9.0,
			RTTMeasuredAt:   t0,
			LastSeenAt:      t0.Add(2 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +2s: %v", err)
		}

		// At +4s, rejected older heartbeat +1s arrives carrying -1ms @ +3s (strictly newer than t0!).
		now = t0.Add(4 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-3",
			DisplayName:     "Older-Stale-Health",
			Online:          false,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     urlA,
			RTTMs:           -1.0,
			RTTMeasuredAt:   t0.Add(3 * time.Second),
			LastSeenAt:      t0.Add(time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer rejected +1s hb with +3s invalidation: %v", err)
		}

		// Endpoint MUST be invalidated (all 3 selectors reject), while newer peer health is preserved!
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("rejected heartbeat dropped independently admitted +3s invalidation: %+v", dec)
		}
		if fo, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("SelectFailoverPeer kept routing after +3s invalidation: %+v", fo)
		}
		st := router.SnapshotPeers()[0]
		if !st.Online || st.DisplayName != "Newer-Health" || !st.LastSeenAt.Equal(t0.Add(2*time.Second)) {
			t.Fatalf("rejected heartbeat overwrote newer peer health: online=%v name=%q seen=%v", st.Online, st.DisplayName, st.LastSeenAt)
		}
		if !st.RTTInvalid || !st.RTTMeasuredAt.Equal(t0.Add(3*time.Second)) {
			t.Fatalf("expected invalidAt=+3s projected after freshOnly invalidation, got invalid=%v measuredAt=%v", st.RTTInvalid, st.RTTMeasuredAt)
		}

		// Stale +2s replay stays rejected (floorAt=+3s); genuine +4s recovers cleanly.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-3",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     urlA,
			RTTMs:           9.0,
			RTTMeasuredAt:   t0.Add(2 * time.Second),
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer stale +2s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("stale +2s sample bypassed +3s invalidation floor: %+v", dec)
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-3",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     urlA,
			RTTMs:           9.0,
			RTTMeasuredAt:   now,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer fresh +4s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != urlA {
			t.Fatalf("genuine +4s failed to recover: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("P2_4_OlderOmissionHeartbeatRetainsNewerEndpointRTT", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		urlA := "http://100.64.43.1:8080/v1"
		urlB := "http://192.168.43.1:8080/v1"

		// Save B-only 500ms snapshot at t0 (LastSeenAt = t0).
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     urlB,
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer B-only t0: %v", err)
		}
		savedBOnlyT0 := router.SnapshotPeers()[0].PeerNode

		// At +2s, add endpoint A 9ms @ +2s on the SAME t0 heartbeat.
		now = t0.Add(2 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     urlB,
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: urlA, RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer add A@+2s on t0 hb: %v", err)
		}

		// At +3s, replay saved B-only t0 snapshot -> MUST retain newer A@+2s and NOT omit it!
		now = t0.Add(3 * time.Second)
		if err := router.UpsertPeer(savedBOnlyT0); err != nil {
			t.Fatalf("UpsertPeer replay savedBOnlyT0: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != urlA {
			t.Fatalf("replayed B-only t0 snapshot deleted newer A@+2s: dec=%+v err=%v", dec, err)
		}
		if fo, ok := router.SelectFailoverPeer(); !ok || fo.TargetEndpoint != urlA {
			t.Fatalf("SelectFailoverPeer lost A@+2s after B-only t0 replay: fo=%+v ok=%v", fo, ok)
		}

		// Meanwhile an accepted NEWER heartbeat (+4s >= +2s) omitting A DOES omit A and sets its floor!
		now = t0.Add(4 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-4",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     urlB,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer newer +4s omitting A: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("newer +4s heartbeat failed to omit older A@+2s: %+v", dec)
		}
	})

	t.Run("P3_PreRewindSupersessionFloorShelvedDuringRollbackAndRestoredAtCatchUp", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
		now := t0.Add(-5 * time.Second)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		tsURL := "http://100.64.44.1:8080/v1"
		mdnsURL := "http://192.168.44.1:8080/v1"

		// Prepend t0-5s observation before t0 so t0 supersedes t0-5s (floorAt = t0-5s on both heartbeat and TS).
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-p3",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     mdnsURL,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0-5s: %v", err)
		}
		savedMinus5s := router.SnapshotPeers()[0].PeerNode

		now = t0
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-p3",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     mdnsURL,
			RTTMs:           500.0,
			RTTMeasuredAt:   t0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: t0},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0: %v", err)
		}

		// Rewind to t0-1s and save snapshot; then 9 further rewinds to t0-2h-2s .. t0-2h-10s.
		now = t0.Add(-time.Second)
		savedMinus1s := router.SnapshotPeers()[0].PeerNode
		for i := 2; i <= 10; i++ {
			now = t0.Add(-2*time.Hour - time.Duration(i)*time.Second)
			_ = router.SnapshotPeers()
		}

		// Expire after 61s -> now = t0-2h+51s.
		now = t0.Add(-2*time.Hour + 51*time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected expiry at t0-2h+51s, got %+v", dec)
		}

		// Genuine EXPLICIT sample at t0-2h+52s MUST be accepted on BOTH heartbeat and endpoint floors!
		now = t0.Add(-2*time.Hour + 52*time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-p3",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     mdnsURL,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 12.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer genuine explicit -2h+52s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
			t.Fatalf("pre-rewind t0-5s supersession floor blocked genuine explicit -2h+52s sample: dec=%+v err=%v", dec, err)
		}

		// Expire that sample, jump forward to t0-1s -> BOTH savedMinus5s (via promoted preRewindFloorAt)
		// AND savedMinus1s (via displaced interval [t0-1s, t0]) MUST stay rejected!
		now = now.Add(61 * time.Second)
		_ = router.SnapshotPeers()

		now = t0.Add(-time.Second)
		for _, tc := range []struct {
			name string
			node PeerNode
		}{
			{name: "savedMinus5s", node: savedMinus5s},
			{name: "savedMinus1s", node: savedMinus1s},
		} {
			if err := router.UpsertPeer(tc.node); err != nil {
				t.Fatalf("UpsertPeer %s at t0-1s: %v", tc.name, err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("%s revived expired peer after catch-up to t0-1s: %+v", tc.name, dec)
			}
		}

		// Genuine t0+1s after catching up past t0 succeeds cleanly.
		now = t0.Add(time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-r10-p3",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     mdnsURL,
			RTTMs:           500.0,
			RTTMeasuredAt:   now,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: tsURL, RTTMs: 9.0, MeasuredAt: now},
			},
			LastSeenAt:   now,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer genuine t0+1s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetEndpoint != tsURL {
			t.Fatalf("genuine t0+1s failed after catch-up: dec=%+v err=%v", dec, err)
		}
	})
}
