package computemesh

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strings"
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

		// (b) Future LastSeenAt (+1h) at ingestion must be rejected immediately without inserting a ghost peer.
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
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.71:8080/v1", RTTMs: 3.0},
			},
			LastSeenAt:   t1000.Add(time.Hour),
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer future: %v", err)
		}
		if snaps := routerFuture.SnapshotPeers(); len(snaps) != 0 {
			t.Fatalf("future LastSeenAt peer must not be inserted: %+v", snaps)
		}
		now = t1000.Add(61 * time.Second)
		if dec, err := routerFuture.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("future LastSeenAt admitted peer: %+v", dec)
		}
		if dec, ok := routerFuture.SelectFailoverPeer(); ok {
			t.Fatalf("future LastSeenAt kept failover eligible: %+v", dec)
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

	t.Run("P3_1_DuplicateEndpointDedupCommutativeValidAndLowestRTT", func(t *testing.T) {
		now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
		snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
		u := "http://192.168.1.75:8080/v1"

		for _, tc := range []struct {
			name    string
			primary float64
			alt     float64
			wantRTT float64
		}{
			{name: "valid_then_invalid", primary: 9.0, alt: -1.0, wantRTT: 9.0},
			{name: "invalid_then_valid", primary: -1.0, alt: 9.0, wantRTT: 9.0},
			{name: "higher_then_lower", primary: 9.0, alt: 1.5, wantRTT: 1.5},
			{name: "lower_then_higher", primary: 1.5, alt: 9.0, wantRTT: 1.5},
		} {
			t.Run(tc.name, func(t *testing.T) {
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-dup",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     u,
					RTTMs:           tc.primary,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceMDNS, URL: u, RTTMs: tc.alt},
					},
					LastSeenAt:   now,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer: %v", err)
				}
				dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
				if err != nil || dec.TargetPeerID != "peer-dup" {
					t.Fatalf("SelectPeer failed: dec=%+v err=%v", dec, err)
				}
				if gotRTT := router.SnapshotPeers()[0].RTTMs; gotRTT != tc.wantRTT {
					t.Fatalf("dedup RTT = %v, want %v", gotRTT, tc.wantRTT)
				}
			})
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

		// Replaying original input struct after rollback before t0 (t0-10s) must also stay expired.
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
}

func TestR11SimplifiedHeartbeatFloorAndInvariants(t *testing.T) {
	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
	throttledSnap := makeDiscreteTelemetry(24, 18, 85, 92, 0, 4, 0, true)

	t.Run("FutureLastSeenRejectedWithoutInsertEvictionOrMutation", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			MaxPeers:     1,
			Now:          func() time.Time { return now },
		})

		// Brand-new peer with future LastSeenAt (+30s) must not be inserted.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "future-newcomer",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.201:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer future newcomer: %v", err)
		}
		if snaps := router.SnapshotPeers(); len(snaps) != 0 {
			t.Fatalf("future newcomer must not be inserted, got %+v", snaps)
		}

		// Register healthy peer-a filling MaxPeers=1.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-a",
			DisplayName:     "Peer-A-Healthy",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.202:8080/v1",
			RTTMs:           5.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer peer-a: %v", err)
		}

		// Future newcomer peer-b must NOT evict peer-a.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-b",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.203:8080/v1",
			RTTMs:           1.0,
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer future peer-b: %v", err)
		}

		// Future upsert for existing peer-a must NOT mutate peer-a's health or endpoints.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-a",
			DisplayName:     "Peer-A-Poisoned",
			Online:          false,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.202:8080/v1",
			RTTMs:           999.0,
			LastSeenAt:      t0.Add(time.Hour),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       throttledSnap,
		}); err != nil {
			t.Fatalf("UpsertPeer future peer-a: %v", err)
		}

		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.TargetPeerID != "peer-a" || dec.DisplayName != "Peer-A-Healthy" {
			t.Fatalf("future upsert evicted or mutated peer-a: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("LiveUpdateTelemetryBlocksEqualExplicitLastSeenReplayAcrossRewind", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-live",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.204:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0: %v", err)
		}

		// Live UpdateTelemetry (throttled + 500ms) at +30s.
		now = t0.Add(30 * time.Second)
		router.UpdateTelemetry("peer-live", throttledSnap, 500.0)

		// Explicit healthy snapshot stamped +30s delivered at +31s MUST stay rejected!
		now = t0.Add(31 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-live",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.204:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +30s replay at +31s: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("explicit +30s snapshot overwrote live UpdateTelemetry from +30s: %+v", dec)
		}
		st := router.SnapshotPeers()[0]
		if st.ThermallyHealthy || st.RTTMs != 500.0 {
			t.Fatalf("explicit +30s replay clobbered live state: healthy=%v rtt=%v", st.ThermallyHealthy, st.RTTMs)
		}

		// Rewind to +20s, then jump back to +30s: pre-rewind live +30s cutoff stays preserved!
		now = t0.Add(20 * time.Second)
		_ = router.SnapshotPeers()
		now = t0.Add(30 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-live",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.204:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +30s replay after rewind: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("explicit +30s snapshot revived peer after rewind catch-up: %+v", dec)
		}
	})

	t.Run("EndpointPruningAndBoundingCap16", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		alts := make([]PeerEndpoint, 0, 24)
		for i := 1; i <= 24; i++ {
			alts = append(alts, PeerEndpoint{
				Source: DiscoverySourceTailscale,
				URL:    fmt.Sprintf("http://100.64.2.%d:8080/v1", i),
				RTTMs:  float64(300 + i),
			})
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-bound",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.205:8080/v1",
			RTTMs:           10.0,
			AltEndpoints:    alts,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer 25 endpoints: %v", err)
		}
		snaps := router.SnapshotPeers()
		if len(snaps[0].AltEndpoints) != maxTrackedEndpointsPerPeer-1 {
			t.Fatalf("AltEndpoints len = %d, want %d", len(snaps[0].AltEndpoints), maxTrackedEndpointsPerPeer-1)
		}

		// At +61s, UpdateTelemetry refreshes ONLY primary mDNS; expired non-primary alternates are pruned.
		now = t0.Add(61 * time.Second)
		router.UpdateTelemetry("peer-bound", snap, 10.0)
		snapsAfter := router.SnapshotPeers()
		if len(snapsAfter[0].AltEndpoints) != 0 {
			t.Fatalf("expected 0 expired alternates after +61s refresh, got %d", len(snapsAfter[0].AltEndpoints))
		}
		router.mu.RLock()
		activeLen := len(router.peers["peer-bound"].endpoints)
		router.mu.RUnlock()
		if activeLen != 1 {
			t.Fatalf("active rec.endpoints len = %d, want 1", activeLen)
		}
	})

	t.Run("R10_P2_4_ExpiredHeartbeatNotReanchoredOnClockRewind", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-exp",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.206:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0: %v", err)
		}

		// Expire at +61s.
		now = t0.Add(61 * time.Second)
		_ = router.SnapshotPeers()

		// Rewind clock to t0-10s -> already-expired LastSeenAt MUST stay t0 (NOT rewritten to t0-10s!).
		now = t0.Add(-10 * time.Second)
		snaps := router.SnapshotPeers()
		if !snaps[0].LastSeenAt.Equal(t0) {
			t.Fatalf("already-expired LastSeenAt was re-anchored on rewind: got %v, want %v", snaps[0].LastSeenAt, t0)
		}
		router.mu.RLock()
		needsRe := router.needsReconcileLocked(now)
		router.mu.RUnlock()
		if needsRe {
			t.Fatal("needsReconcileLocked stayed true after reconciling already-expired peer on rewind")
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("already-expired peer revived on rewind: %+v", dec)
		}

		// Brand-new peer inserted with already-expired past LastSeenAt also must not re-anchor on rewind.
		now = t0
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-born-expired",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.207:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0.Add(-100 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer born expired: %v", err)
		}
		now = t0.Add(-120 * time.Second)
		_ = router.SnapshotPeers()
		router.mu.RLock()
		bornRec := router.peers["peer-born-expired"]
		bornLastSeen := bornRec.node.LastSeenAt
		bornNeedsRe := router.needsReconcileLocked(now)
		router.mu.RUnlock()
		if !bornLastSeen.Equal(t0.Add(-100 * time.Second)) {
			t.Fatalf("born-expired LastSeenAt re-anchored to %v, want %v", bornLastSeen, t0.Add(-100*time.Second))
		}
		if bornNeedsRe {
			t.Fatal("needsReconcileLocked remained true for born-expired peer after rewind")
		}
	})

	t.Run("R10_P3_1_NestedRewindPreservesIndividualSupersessionCutoffs", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
		now := t0.Add(-10 * time.Second)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		urlA := "http://192.168.1.208:8080/v1"

		upsertAt := func(ts time.Time, rtt float64) PeerNode {
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-nested",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     urlA,
				RTTMs:           rtt,
				LastSeenAt:      ts,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer(%v): %v", ts, err)
			}
			return router.SnapshotPeers()[0].PeerNode
		}

		// Save -10s, supersede at -5s, supersede at 0s.
		savedMinus10 := upsertAt(t0.Add(-10*time.Second), 2.0)
		now = t0.Add(-5 * time.Second)
		savedMinus5 := upsertAt(t0.Add(-5*time.Second), 2.0)
		now = t0
		savedZero := upsertAt(t0, 2.0)

		// Rewind 1 to -7200s (-2h), expire at -7139s -> genuine explicit -7138s MUST be accepted!
		now = t0.Add(-7200 * time.Second)
		_ = router.SnapshotPeers()
		now = t0.Add(-7139 * time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected expiry at -7139s, got %+v", dec)
		}

		now = t0.Add(-7138 * time.Second)
		savedMinus7138 := upsertAt(now, 3.0)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-nested" {
			t.Fatalf("genuine explicit -7138s rejected during -2h rollback: dec=%+v err=%v", dec, err)
		}

		// Nested rewind 2: supersede at -7130s, rewind to -14400s (-4h), expire at -14339s -> genuine -14338s accepted!
		now = t0.Add(-7130 * time.Second)
		_ = upsertAt(now, 3.0)
		now = t0.Add(-14400 * time.Second)
		_ = router.SnapshotPeers()
		now = t0.Add(-14339 * time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected expiry at -14339s, got %+v", dec)
		}
		now = t0.Add(-14338 * time.Second)
		_ = upsertAt(now, 4.0)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-nested" {
			t.Fatalf("genuine explicit -14338s rejected during nested -4h rollback: dec=%+v err=%v", dec, err)
		}

		// Expire -14338s, then jump forward to -7138s, -10s, -5s, and 0s -> EVERY superseded snapshot MUST stay rejected!
		now = now.Add(61 * time.Second)
		_ = router.SnapshotPeers()

		for _, tc := range []struct {
			name string
			at   time.Time
			node PeerNode
		}{
			{name: "saved_-7138s", at: t0.Add(-7138 * time.Second), node: savedMinus7138},
			{name: "saved_-10s", at: t0.Add(-10 * time.Second), node: savedMinus10},
			{name: "saved_-5s", at: t0.Add(-5 * time.Second), node: savedMinus5},
			{name: "saved_0s", at: t0, node: savedZero},
		} {
			now = tc.at
			if err := router.UpsertPeer(tc.node); err != nil {
				t.Fatalf("UpsertPeer %s: %v", tc.name, err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("%s revived expired peer at %v: %+v", tc.name, tc.at, dec)
			}
			if fo, ok := router.SelectFailoverPeer(); ok {
				t.Fatalf("SelectFailoverPeer revived %s at %v: %+v", tc.name, tc.at, fo)
			}
		}

		// Genuine +1s after catch-up recovers cleanly.
		now = t0.Add(time.Second)
		_ = upsertAt(now, 2.0)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-nested" {
			t.Fatalf("genuine +1s failed to recover after nested rewind catch-up: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("TwentyRewindsPreserveGreatestPreRollbackHeartbeat", func(t *testing.T) {
		for _, rewinds := range []int{8, 9, 20} {
			t.Run(fmt.Sprintf("rewinds_%d", rewinds), func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-rewinds",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.209:8080/v1",
					RTTMs:           2.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}
				savedT0 := router.SnapshotPeers()[0].PeerNode

				for i := 1; i <= rewinds; i++ {
					now = t0.Add(-time.Duration(i) * time.Second)
					_ = router.SnapshotPeers()
				}

				// Expire after 61s past final re-anchored timestamp.
				now = t0.Add(time.Duration(61-rewinds) * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("rewinds=%d: expected expiry at %v, got %+v", rewinds, now, dec)
				}
				if err := router.UpsertPeer(savedT0); err != nil {
					t.Fatalf("UpsertPeer savedT0: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("rewinds=%d: savedT0 revived expired peer: %+v", rewinds, dec)
				}
			})
		}
	})

	t.Run("StaleHeartbeatRejectedAsWholePreservesEndpoints", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-whole",
			DisplayName:     "Old-Fast",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "http://100.64.1.10:8080/v1",
			RTTMs:           9.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer t0: %v", err)
		}
		savedT0 := router.SnapshotPeers()[0].PeerNode

		// Advance to +10s with slower 500ms endpoint (omitting old 9ms endpoint).
		now = t0.Add(10 * time.Second)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-whole",
			DisplayName:     "New-Slow",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.210:8080/v1",
			RTTMs:           500.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer +10s: %v", err)
		}

		// Replaying savedT0 at +15s must be rejected as a whole (preserving New-Slow 500ms, never reviving old 9ms).
		now = t0.Add(15 * time.Second)
		if err := router.UpsertPeer(savedT0); err != nil {
			t.Fatalf("UpsertPeer savedT0: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("stale t0 heartbeat revived omitted 9ms endpoint: %+v", dec)
		}
		st := router.SnapshotPeers()[0]
		if st.DisplayName != "New-Slow" || st.EndpointURL != "http://192.168.1.210:8080/v1" || len(st.AltEndpoints) != 0 {
			t.Fatalf("stale heartbeat mutated peer state: name=%q url=%q alts=%+v", st.DisplayName, st.EndpointURL, st.AltEndpoints)
		}
	})
}

func TestR12AllSixClosures(t *testing.T) {
	t.Parallel()

	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	t.Run("P2_1_DiscreteCutoffsNeverFillGapsAfter1501HeartbeatsAndRewind", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 18, 0, 0, 0, time.UTC)
		now := t0.Add(-7500 * time.Second)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		savedBySec := make(map[int]PeerNode)
		// Submit 1,501 explicit heartbeats every 5s from -7500 to 0.
		for sec := -7500; sec <= 0; sec += 5 {
			now = t0.Add(time.Duration(sec) * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-gap",
				DisplayName:     fmt.Sprintf("Beat-%d", sec),
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.212:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer sec=%d: %v", sec, err)
			}
			if sec >= -315 {
				savedBySec[sec] = router.SnapshotPeers()[0].PeerNode
			}
		}

		// Rewind to -7200 and expire at -7139 (61s > 60s TTL).
		now = t0.Add(-7200 * time.Second)
		_ = router.SnapshotPeers()
		now = t0.Add(-7139 * time.Second)
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("expected peer expired at -7139, got %+v", dec)
		}

		// Every never-seen non-multiple-of-5 integer timestamp in [-7138, -74]
		// must be admitted (no gap-filling coalesced intervals!), while every
		// recent seen discrete cutoff in [-315, -75] stays rejected at catch-up.
		admittedNeverSeen := 0
		rejectedRecentSeen := 0
		for sec := -7138; sec <= -74; sec++ {
			now = t0.Add(time.Duration(sec) * time.Second)
			if sec%5 == 0 {
				if saved, ok := savedBySec[sec]; ok {
					if err := router.UpsertPeer(saved); err != nil {
						t.Fatalf("UpsertPeer replay seen sec=%d: %v", sec, err)
					}
					if st := router.SnapshotPeers()[0]; st.DisplayName == saved.DisplayName {
						t.Fatalf("recent seen discrete cutoff sec=%d was re-admitted at catch-up: %+v", sec, st)
					}
					rejectedRecentSeen++
				}
				continue
			}
			wantName := fmt.Sprintf("Fresh-%d", sec)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-gap",
				DisplayName:     wantName,
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.212:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer fresh sec=%d: %v", sec, err)
			}
			st := router.SnapshotPeers()[0]
			if st.DisplayName != wantName || !st.LastSeenAt.Equal(now) {
				t.Fatalf("never-seen sec=%d rejected: got name=%q lastSeen=%v, want name=%q lastSeen=%v",
					sec, st.DisplayName, st.LastSeenAt, wantName, now)
			}
			admittedNeverSeen++
		}
		if admittedNeverSeen < 5651 || rejectedRecentSeen != 49 {
			t.Fatalf("admittedNeverSeen=%d (want >=5651), rejectedRecentSeen=%d (want 49)", admittedNeverSeen, rejectedRecentSeen)
		}

		// Verify recent discrete seen cutoffs (-315..-75, plus -10, -5, 0) stay
		// rejected at catch-up even after expiring right before catch-up.
		for _, seenSec := range []int{-10, -5, 0} {
			now = t0.Add(time.Duration(seenSec) * time.Second)
			if err := router.UpsertPeer(savedBySec[seenSec]); err != nil {
				t.Fatalf("UpsertPeer replay seenSec=%d: %v", seenSec, err)
			}
			st := router.SnapshotPeers()[0]
			if st.DisplayName == savedBySec[seenSec].DisplayName {
				t.Fatalf("seen cutoff sec=%d was re-admitted on catch-up: %+v", seenSec, st)
			}
		}

		// Nested short-rewind check: save -10, supersede -5 and 0, rewind -7200,
		// expire -7139 -> genuine -7138 succeeds, replays -10/-5/0 all rejected, +1 succeeds.
		now = t0.Add(-10 * time.Second)
		nested := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		savedNested := make(map[int]PeerNode)
		for _, sec := range []int{-10, -5, 0} {
			now = t0.Add(time.Duration(sec) * time.Second)
			if err := nested.UpsertPeer(PeerNode{
				PeerID:          "peer-nested",
				DisplayName:     fmt.Sprintf("Seen-%d", sec),
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.213:8080/v1",
				RTTMs:           4.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("nested UpsertPeer %d: %v", sec, err)
			}
			savedNested[sec] = nested.SnapshotPeers()[0].PeerNode
		}
		now = t0.Add(-7200 * time.Second)
		_ = nested.SnapshotPeers()
		now = t0.Add(-7139 * time.Second)
		if dec, err := nested.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("nested expected expiry at -7139, got %+v", dec)
		}
		now = t0.Add(-7138 * time.Second)
		if err := nested.UpsertPeer(PeerNode{
			PeerID:          "peer-nested",
			DisplayName:     "Genuine-7138",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.213:8080/v1",
			RTTMs:           4.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("nested UpsertPeer -7138: %v", err)
		}
		if _, err := nested.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
			t.Fatalf("nested genuine -7138 should succeed: %v", err)
		}
		for _, sec := range []int{-10, -5, 0} {
			now = t0.Add(time.Duration(sec) * time.Second)
			if err := nested.UpsertPeer(savedNested[sec]); err != nil {
				t.Fatalf("nested replay %d: %v", sec, err)
			}
			if dec, err := nested.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("nested replay %d revived peer: %+v", sec, dec)
			}
		}
		now = t0.Add(1 * time.Second)
		if err := nested.UpsertPeer(PeerNode{
			PeerID:          "peer-nested",
			DisplayName:     "Genuine+1",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.213:8080/v1",
			RTTMs:           4.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("nested UpsertPeer +1: %v", err)
		}
		if _, err := nested.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
			t.Fatalf("nested genuine +1 should succeed: %v", err)
		}

		// Overflow >64 rewinds still preserves maxFutureCutoff so t0 replay stays rejected.
		now = t0
		overflow := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		if err := overflow.UpsertPeer(PeerNode{
			PeerID:          "peer-ovf",
			DisplayName:     "T0",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.214:8080/v1",
			RTTMs:           3.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("overflow UpsertPeer t0: %v", err)
		}
		savedOvfT0 := overflow.SnapshotPeers()[0].PeerNode
		for i := 1; i <= 80; i++ {
			now = t0.Add(-time.Duration(i) * time.Second)
			_ = overflow.SnapshotPeers()
		}
		now = t0.Add(-19 * time.Second) // 61s after -80s -> expires
		if dec, err := overflow.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("overflow expected expiry at -19s, got %+v", dec)
		}
		now = t0
		if err := overflow.UpsertPeer(savedOvfT0); err != nil {
			t.Fatalf("overflow replay t0: %v", err)
		}
		if dec, err := overflow.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("overflow replay t0 revived peer after 80 rewinds: %+v", dec)
		}
	})

	t.Run("P2_2_ExportedLastSeenAtBoundedByOldestValidEndpointAcrossRemoveAndReimport", func(t *testing.T) {
		t.Run("ReproA_UpdateTelemetryNaNAtPlus59s", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 19, 0, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				MaxPeers:     2,
				Now:          func() time.Time { return now },
			})

			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-nan",
				DisplayName:     "Peer-NaN",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.215:8080/v1",
				RTTMs:           10.0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer t0: %v", err)
			}

			now = t0.Add(59 * time.Second)
			if !router.UpdateTelemetry("peer-nan", snap, math.NaN()) {
				t.Fatalf("UpdateTelemetry NaN returned false")
			}
			savedSnap := router.SnapshotPeers()[0].PeerNode
			meshPeers, meshFailover := router.SnapshotMeshStatus()
			if !savedSnap.LastSeenAt.Equal(t0) {
				t.Fatalf("SnapshotPeers LastSeenAt = %v, want bounded oldest valid RTT time %v", savedSnap.LastSeenAt, t0)
			}
			if len(meshPeers) != 1 || !meshPeers[0].LastSeenAt.Equal(t0) || meshFailover == nil {
				t.Fatalf("SnapshotMeshStatus mismatch at +59s: peers=%+v failover=%+v", meshPeers, meshFailover)
			}

			// Advance to +61s -> expires. Remove AND evict + reimport must stay expired.
			now = t0.Add(61 * time.Second)
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("expected expiry at +61s, got %+v", dec)
			}

			router.RemovePeer("peer-nan")
			if err := router.UpsertPeer(savedSnap); err != nil {
				t.Fatalf("reimport savedSnap after RemovePeer: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("reimported +59s NaN snapshot revived SelectPeer at +61s: %+v", dec)
			}
			if dec, ok := router.SelectFailoverPeer(); ok {
				t.Fatalf("reimported +59s NaN snapshot revived SelectFailoverPeer at +61s: %+v", dec)
			}
			if _, fo := router.SnapshotMeshStatus(); fo != nil {
				t.Fatalf("reimported +59s NaN snapshot revived SnapshotMeshStatus failover at +61s: %+v", fo)
			}

			// Also verify capacity eviction + reimport of meshPeers snapshot.
			for i := 0; i < 2; i++ {
				if err := router.UpsertPeer(PeerNode{
					PeerID:          fmt.Sprintf("evictor-%d", i),
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     fmt.Sprintf("http://192.168.1.%d:8080/v1", 220+i),
					RTTMs:           500.0,
					LastSeenAt:      now,
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer evictor-%d: %v", i, err)
				}
			}
			if err := router.UpsertPeer(meshPeers[0].PeerNode); err != nil {
				t.Fatalf("reimport meshPeers snapshot after eviction: %v", err)
			}
			if dec, ok := router.SelectFailoverPeer(); ok {
				t.Fatalf("eviction + reimport revived SelectFailoverPeer at +61s: %+v", dec)
			}
		})

		t.Run("ReproB_UpdateTelemetryDegraded500msAtPlus59sWithUntouchedAlt", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 19, 30, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})

			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-dual",
				DisplayName:     "Peer-Dual",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.216:8080/v1",
				RTTMs:           11.0,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceTailscale, URL: "http://100.64.1.216:8080/v1", RTTMs: 9.0},
				},
				LastSeenAt:   t0,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    snap,
			}); err != nil {
				t.Fatalf("UpsertPeer t0: %v", err)
			}

			// At +59s, degrade primary mDNS to 500ms while untouched TS 9ms remains at t0.
			now = t0.Add(59 * time.Second)
			if !router.UpdateTelemetry("peer-dual", snap, 500.0) {
				t.Fatalf("UpdateTelemetry 500ms returned false")
			}
			savedSnap := router.SnapshotPeers()[0].PeerNode
			meshPeers, meshFailover := router.SnapshotMeshStatus()
			if !savedSnap.LastSeenAt.Equal(t0) {
				t.Fatalf("SnapshotPeers LastSeenAt = %v, want oldest valid endpoint time %v", savedSnap.LastSeenAt, t0)
			}
			if len(meshPeers) != 1 || !meshPeers[0].LastSeenAt.Equal(t0) || meshFailover == nil || meshFailover.TargetEndpoint != "http://100.64.1.216:8080/v1" {
				t.Fatalf("SnapshotMeshStatus at +59s unexpected: peers=%+v failover=%+v", meshPeers, meshFailover)
			}

			// At +61s WITHOUT removing: untouched TS 9ms expires & is pruned; only mDNS 500ms @ +59s remains.
			now = t0.Add(61 * time.Second)
			stAt61 := router.SnapshotPeers()[0]
			if len(stAt61.AltEndpoints) != 0 {
				t.Fatalf("expected expired TS alt pruned at +61s, got %+v", stAt61.AltEndpoints)
			}
			if stAt61.EndpointURL != "http://192.168.1.216:8080/v1" || stAt61.RTTMs != 500.0 {
				t.Fatalf("expected degraded primary mDNS 500ms at +61s, got url=%q rtt=%v", stAt61.EndpointURL, stAt61.RTTMs)
			}
			if !stAt61.LastSeenAt.Equal(t0.Add(59 * time.Second)) {
				t.Fatalf("expected LastSeenAt=+59s once TS alt expired, got %v", stAt61.LastSeenAt)
			}
			if dec, ok := router.SelectFailoverPeer(); ok {
				t.Fatalf("expected no failover at +61s with only 500ms primary, got %+v", dec)
			}

			// Remove & reimport BOTH saved +59s snapshots at +61s -> MUST stay expired!
			for _, tc := range []struct {
				name string
				node PeerNode
			}{
				{name: "SnapshotPeers", node: savedSnap},
				{name: "SnapshotMeshStatus", node: meshPeers[0].PeerNode},
			} {
				router.RemovePeer("peer-dual")
				if err := router.UpsertPeer(tc.node); err != nil {
					t.Fatalf("%s reimport: %v", tc.name, err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("%s reimport revived SelectPeer at +61s: %+v", tc.name, dec)
				}
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("%s reimport revived SelectFailoverPeer at +61s: %+v", tc.name, dec)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("%s reimport revived SnapshotMeshStatus failover at +61s: %+v", tc.name, fo)
				}
			}
		})
	})

	t.Run("P2_3_EqualTimestampExplicitUpsertIsIdempotentNoOpInBothOrders", func(t *testing.T) {
		t.Run("Order1_ValidThenEqualInvalidThenReplayValid", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 20, 0, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})

			validNode := PeerNode{
				PeerID:          "peer-eq-1",
				DisplayName:     "Valid-T0",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.217:8080/v1",
				RTTMs:           10.0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}
			invalidNode := validNode
			invalidNode.DisplayName = "Invalid-T0"
			invalidNode.RTTInvalid = true
			invalidNode.RTTMs = -1

			if err := router.UpsertPeer(validNode); err != nil {
				t.Fatalf("UpsertPeer valid t0: %v", err)
			}
			savedValid := router.SnapshotPeers()[0].PeerNode

			// Same-timestamp explicit RTTInvalid must be an idempotent no-op.
			if err := router.UpsertPeer(invalidNode); err != nil {
				t.Fatalf("UpsertPeer equal-timestamp invalid: %v", err)
			}
			if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
				t.Fatalf("equal-timestamp invalid corrupted valid peer: %v", err)
			}
			if got := router.SnapshotPeers()[0].DisplayName; got != "Valid-T0" {
				t.Fatalf("equal-timestamp invalid mutated peer name to %q", got)
			}

			// Strictly newer (+1s) explicit invalidation succeeds, and replay of t0 valid stays rejected.
			now = t0.Add(time.Second)
			newerInvalid := invalidNode
			newerInvalid.LastSeenAt = now
			if err := router.UpsertPeer(newerInvalid); err != nil {
				t.Fatalf("UpsertPeer +1s invalid: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("expected +1s invalid to block routing, got %+v", dec)
			}
			if err := router.UpsertPeer(savedValid); err != nil {
				t.Fatalf("UpsertPeer replay savedValid: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("stale t0 valid replay flipped +1s invalidation: %+v", dec)
			}

			// Live untimestamped correction (LastSeenAt == Zero) still updates cleanly at same clock.
			liveValid := validNode
			liveValid.DisplayName = "Live-Repaired"
			liveValid.LastSeenAt = time.Time{}
			if err := router.UpsertPeer(liveValid); err != nil {
				t.Fatalf("UpsertPeer live repair: %v", err)
			}
			if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
				t.Fatalf("live repair failed: %v", err)
			}
		})

		t.Run("Order2_InvalidThenEqualValidThenRepairAndReplayInvalid", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 20, 10, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})

			invalidNode := PeerNode{
				PeerID:          "peer-eq-2",
				DisplayName:     "Invalid-T0",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.218:8080/v1",
				RTTMs:           -1,
				RTTInvalid:      true,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}
			validNode := invalidNode
			validNode.DisplayName = "Valid-T0"
			validNode.RTTInvalid = false
			validNode.RTTMs = 10.0

			if err := router.UpsertPeer(invalidNode); err != nil {
				t.Fatalf("UpsertPeer invalid t0: %v", err)
			}
			savedInvalid := router.SnapshotPeers()[0].PeerNode

			// Same-timestamp explicit valid must be an idempotent no-op.
			if err := router.UpsertPeer(validNode); err != nil {
				t.Fatalf("UpsertPeer equal-timestamp valid: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("equal-timestamp valid flipped invalid peer: %+v", dec)
			}

			// Strictly newer (+1s) explicit repair succeeds, and replay of t0 invalid stays rejected.
			now = t0.Add(time.Second)
			newerValid := validNode
			newerValid.LastSeenAt = now
			if err := router.UpsertPeer(newerValid); err != nil {
				t.Fatalf("UpsertPeer +1s valid: %v", err)
			}
			if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
				t.Fatalf("+1s valid repair failed: %v", err)
			}
			if err := router.UpsertPeer(savedInvalid); err != nil {
				t.Fatalf("UpsertPeer replay savedInvalid: %v", err)
			}
			if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
				t.Fatalf("stale t0 invalid replay dropped +1s repaired route: %v", err)
			}
		})
	})

	t.Run("P3_1_FutureUpsertRejectedBeforeGlobalReconcilePreservesHealthyPeer", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 20, 20, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-healthy-a",
			DisplayName:     "Healthy-A",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.219:8080/v1",
			RTTMs:           8.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer healthy A: %v", err)
		}

		// Rewind clock by -2h and attempt future newcomer + future existing + invalid-URL future upserts.
		now = t0.Add(-2 * time.Hour)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-future-b",
			DisplayName:     "Future-B",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.220:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("future newcomer B returned error: %v", err)
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-healthy-a",
			DisplayName:     "Future-A",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.219:8080/v1",
			RTTMs:           1.0,
			LastSeenAt:      t0.Add(30 * time.Second),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("future existing A returned error: %v", err)
		}
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-bad-url",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "ftp://192.168.1.221:8080/v1",
			RTTMs:           2.0,
			LastSeenAt:      t0.Add(30 * time.Second),
			Telemetry:       snap,
		}); !errors.Is(err, ErrInvalidPeer) {
			t.Fatalf("expected ErrInvalidPeer for invalid future URL, got %v", err)
		}

		// Restore clock to t0 + 10s -> peer A must NEVER have been re-anchored to -2h.
		now = t0.Add(10 * time.Second)
		snaps := router.SnapshotPeers()
		if len(snaps) != 1 || snaps[0].PeerID != "peer-healthy-a" {
			t.Fatalf("unexpected peers after future rejection: %+v", snaps)
		}
		if !snaps[0].LastSeenAt.Equal(t0) {
			t.Fatalf("healthy peer A LastSeenAt = %v, want untouched %v", snaps[0].LastSeenAt, t0)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-healthy-a" {
			t.Fatalf("healthy peer A lost after future upsert during rewind: dec=%+v err=%v", dec, err)
		}
		if _, fo := router.SnapshotMeshStatus(); fo == nil || fo.TargetPeerID != "peer-healthy-a" {
			t.Fatalf("healthy peer A failover lost: %+v", fo)
		}
	})

	t.Run("P3_2_PrunedInvalidAndExpiredAlternatesContract", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 20, 30, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// Mixed valid and invalid alternates: invalid alternates are pruned immediately.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-alts",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.222:8080/v1",
			RTTMs:           12.0,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.1.222:8080/v1", RTTMs: 20.0},
				{Source: DiscoverySourceManual, URL: "http://10.0.0.1:8080/v1", RTTMs: -1},
				{Source: DiscoverySourceManual, URL: "http://10.0.0.2:8080/v1", RTTMs: math.NaN()},
			},
			LastSeenAt: t0,
			Telemetry:  snap,
		}); err != nil {
			t.Fatalf("UpsertPeer peer-alts: %v", err)
		}
		st := router.SnapshotPeers()[0]
		if len(st.AltEndpoints) != 1 || st.AltEndpoints[0].URL != "http://100.64.1.222:8080/v1" || st.AltEndpoints[0].RTTMs != 20.0 {
			t.Fatalf("invalid alternates not pruned cleanly: %+v", st.AltEndpoints)
		}

		// All-invalid remote peer keeps primary with RTTInvalid=true, RTTMs=0 and nil AltEndpoints.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-all-invalid",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.223:8080/v1",
			RTTMs:           -1,
			RTTInvalid:      true,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.1.223:8080/v1", RTTMs: -5},
			},
			LastSeenAt: t0,
			Telemetry:  snap,
		}); err != nil {
			t.Fatalf("UpsertPeer peer-all-invalid: %v", err)
		}
		for _, p := range router.SnapshotPeers() {
			if p.PeerID == "peer-all-invalid" {
				if !p.RTTInvalid || p.RTTMs != 0 || len(p.AltEndpoints) != 0 {
					t.Fatalf("all-invalid remote peer contract mismatch: rttInvalid=%v rtt=%v alts=%+v", p.RTTInvalid, p.RTTMs, p.AltEndpoints)
				}
			}
		}

		// Refresh primary of peer-alts at +59s, advance to +61s -> expired alt is pruned (never exported as -1).
		now = t0.Add(59 * time.Second)
		router.UpdateTelemetry("peer-alts", snap, 15.0)
		now = t0.Add(61 * time.Second)
		for _, p := range router.SnapshotPeers() {
			if p.PeerID == "peer-alts" && len(p.AltEndpoints) != 0 {
				t.Fatalf("expired alternate was not pruned: %+v", p.AltEndpoints)
			}
		}
		meshPeers, _ := router.SnapshotMeshStatus()
		for _, p := range meshPeers {
			if p.PeerID == "peer-alts" && len(p.AltEndpoints) != 0 {
				t.Fatalf("SnapshotMeshStatus exported expired alternate: %+v", p.AltEndpoints)
			}
		}
	})

	t.Run("P3_3_LocalPeerEndpointsBoundedToMax16", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 20, 40, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return t0 },
		})

		alts := make([]PeerEndpoint, 0, 26)
		for i := 24; i >= 1; i-- {
			alts = append(alts, PeerEndpoint{
				Source: DiscoverySourceMDNS,
				URL:    fmt.Sprintf("http://192.168.10.%d:8080/v1", i),
				RTTMs:  float64(i),
			})
		}
		alts = append(alts,
			PeerEndpoint{Source: DiscoverySourceManual, URL: "http://10.10.0.1:8080/v1", RTTMs: -1},
			PeerEndpoint{Source: DiscoverySourceManual, URL: "http://10.10.0.2:8080/v1", RTTMs: math.NaN()},
		)

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "local-bounded",
			IsLocal:         true,
			Online:          true,
			DiscoverySource: DiscoverySourceLocal,
			EndpointURL:     "http://127.0.0.1:8080/v1",
			RTTMs:           0,
			AltEndpoints:    alts,
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer local-bounded: %v", err)
		}

		router.mu.RLock()
		storedLen := len(router.peers["local-bounded"].endpoints)
		router.mu.RUnlock()
		if storedLen != maxTrackedEndpointsPerPeer {
			t.Fatalf("local stored endpoints = %d, want %d", storedLen, maxTrackedEndpointsPerPeer)
		}
		st := router.SnapshotPeers()[0]
		if st.EndpointURL != "http://127.0.0.1:8080/v1" {
			t.Fatalf("local primary changed unexpectedly: %q", st.EndpointURL)
		}
		if len(st.AltEndpoints) != maxTrackedEndpointsPerPeer-1 {
			t.Fatalf("local AltEndpoints len = %d, want %d", len(st.AltEndpoints), maxTrackedEndpointsPerPeer-1)
		}
		for i, ep := range st.AltEndpoints {
			wantRTT := float64(i + 1)
			if ep.RTTMs != wantRTT {
				t.Fatalf("local AltEndpoints[%d] = %+v, want deterministic lowest RTT %v", i, ep, wantRTT)
			}
		}
	})
}

func TestR13AllFourClosures(t *testing.T) {
	t.Parallel()

	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	t.Run("P2_1_RecencyEvictionPreservesNestedWindowCutoffsAcrossSecondRewind", func(t *testing.T) {
		for _, beatCount := range []int{63, 64, 1501} {
			t.Run(fmt.Sprintf("beats_%d", beatCount), func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 22, 0, 0, 0, time.UTC)
				startSec := -(beatCount - 1) * 5
				now := t0.Add(time.Duration(startSec) * time.Second)
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				var savedT0 PeerNode
				for i := 0; i < beatCount; i++ {
					sec := startSec + i*5
					now = t0.Add(time.Duration(sec) * time.Second)
					if err := router.UpsertPeer(PeerNode{
						PeerID:          "peer-nested-recency",
						DisplayName:     fmt.Sprintf("Beat-%d", sec),
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     "http://192.168.1.230:8080/v1",
						RTTMs:           5.0,
						LastSeenAt:      now,
						LoadedModels:    []string{"qwen3-8b"},
						Telemetry:       snap,
					}); err != nil {
						t.Fatalf("UpsertPeer sec=%d: %v", sec, err)
					}
					if sec == 0 {
						savedT0 = router.SnapshotPeers()[0].PeerNode
					}
				}

				// First rewind to -7200, expire at -7139.
				now = t0.Add(-7200 * time.Second)
				_ = router.SnapshotPeers()
				now = t0.Add(-7139 * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("expected expiry at -7139, got %+v", dec)
				}

				// Accept healthy -7138, save snapshot, then supersede offline at -7130.
				now = t0.Add(-7138 * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-nested-recency",
					DisplayName:     "Healthy-7138",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.230:8080/v1",
					RTTMs:           5.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer -7138: %v", err)
				}
				savedHealthy7138 := router.SnapshotPeers()[0].PeerNode
				if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
					t.Fatalf("healthy -7138 should be routable: %v", err)
				}

				now = t0.Add(-7130 * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-nested-recency",
					DisplayName:     "Offline-7130",
					Online:          false,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.230:8080/v1",
					RTTMs:           5.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer offline -7130: %v", err)
				}

				// Second deeper rewind to -14400, expire at -14339.
				now = t0.Add(-14400 * time.Second)
				_ = router.SnapshotPeers()
				now = t0.Add(-14339 * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("expected expiry at -14339, got %+v", dec)
				}

				// Catch up to -7138 and replay savedHealthy7138 -> MUST be rejected!
				now = t0.Add(-7138 * time.Second)
				if err := router.UpsertPeer(savedHealthy7138); err != nil {
					t.Fatalf("replay savedHealthy7138: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("beats=%d: replayed -7138 revived offline peer on SelectPeer: %+v", beatCount, dec)
				}
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("beats=%d: replayed -7138 revived SelectFailoverPeer: %+v", beatCount, dec)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("beats=%d: replayed -7138 revived SnapshotMeshStatus failover: %+v", beatCount, fo)
				}

				// Genuine never-seen timestamp -7137 is still admitted (zero gap filling).
				now = t0.Add(-7137 * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-nested-recency",
					DisplayName:     "Fresh-7137",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.230:8080/v1",
					RTTMs:           5.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer fresh -7137: %v", err)
				}
				if _, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil {
					t.Fatalf("beats=%d: genuine -7137 should succeed: %v", beatCount, err)
				}

				// Outer maxFutureCutoff (0) stays preserved and still rejects savedT0 replay at 0.
				now = t0
				if err := router.UpsertPeer(savedT0); err != nil {
					t.Fatalf("replay savedT0: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("beats=%d: savedT0 revived peer at 0 catch-up: %+v", beatCount, dec)
				}
			})
		}
	})

	t.Run("P2_2_SyntheticRollbackAnchorDoesNotBlockFirstGenuineHeartbeatAtRewoundClock", func(t *testing.T) {
		for _, mode := range []string{"direct_rewind", "read_before_write", "double_rewind_forward"} {
			t.Run(mode, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 22, 10, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-rewound",
					DisplayName:     "Healthy-T0",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.231:8080/v1",
					RTTMs:           8.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				rewound := t0.Add(-7200 * time.Second)
				switch mode {
				case "direct_rewind":
					now = rewound
				case "read_before_write":
					now = rewound
					_ = router.SnapshotPeers()
				case "double_rewind_forward":
					now = rewound
					_ = router.SnapshotPeers()
					now = t0.Add(-14400 * time.Second)
					_ = router.SnapshotPeers()
					now = rewound
				}

				// First genuine offline heartbeat stamped at the rewound clock (-7200) MUST be accepted!
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-rewound",
					DisplayName:     "Offline-7200",
					Online:          false,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.231:8080/v1",
					RTTMs:           8.0,
					LastSeenAt:      rewound,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer offline -7200: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("%s: offline -7200 was rejected, peer still routable: %+v", mode, dec)
				}
				st := router.SnapshotPeers()[0]
				if st.Online || st.DisplayName != "Offline-7200" {
					t.Fatalf("%s: expected offline state after genuine -7200 write, got online=%v name=%q", mode, st.Online, st.DisplayName)
				}

				// Immediately replaying a second explicit healthy upsert stamped at the SAME -7200 MUST be rejected!
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-rewound",
					DisplayName:     "Healthy-Duplicate-7200",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.231:8080/v1",
					RTTMs:           8.0,
					LastSeenAt:      rewound,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer duplicate -7200: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("%s: equal-stamp -7200 duplicate flipped offline peer back online: %+v", mode, dec)
				}
			})
		}
	})

	t.Run("P3_1_RejectedTargetExplicitUpsertDuringRewindNeverReanchorsUnrelatedPeer", func(t *testing.T) {
		for _, tc := range []struct {
			name      string
			expireB   bool
			replaySec int
		}{
			{name: "equal_duplicate_B", replaySec: -7200},
			{name: "stale_B", replaySec: -7300},
			{name: "older_within_ttl_B", replaySec: -7210},
			{name: "expired_floor_B", expireB: true, replaySec: -7200},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 22, 20, 0, 0, time.UTC)
				now := t0.Add(-7200 * time.Second)
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-b",
					DisplayName:     "Peer-B",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.232:8080/v1",
					RTTMs:           12.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer B: %v", err)
				}
				if tc.expireB {
					now = t0.Add(-7139 * time.Second)
					_ = router.SnapshotPeers()
				}

				// Register unrelated healthy Peer A at t0.
				now = t0
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-a",
					DisplayName:     "Peer-A-Healthy",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.233:8080/v1",
					RTTMs:           6.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer A: %v", err)
				}

				// Rewind clock directly to -7200 and send ONLY a rejected explicit upsert for Peer B.
				now = t0.Add(-7200 * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-b",
					DisplayName:     "Peer-B-Replay",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.232:8080/v1",
					RTTMs:           12.0,
					LastSeenAt:      t0.Add(time.Duration(tc.replaySec) * time.Second),
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("rejected UpsertPeer B: %v", err)
				}

				// Return clock to +10s: unrelated Peer A must remain 100% healthy and untouched!
				now = t0.Add(10 * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-a" {
					t.Fatalf("%s: unrelated Peer A disrupted after rejected Peer B write: dec=%+v err=%v", tc.name, dec, err)
				}
				if _, fo := router.SnapshotMeshStatus(); fo == nil || fo.TargetPeerID != "peer-a" {
					t.Fatalf("%s: unrelated Peer A failover lost: %+v", tc.name, fo)
				}
				for _, p := range router.SnapshotPeers() {
					if p.PeerID == "peer-a" && !p.LastSeenAt.Equal(t0) {
						t.Fatalf("%s: Peer A LastSeenAt = %v, want untouched %v", tc.name, p.LastSeenAt, t0)
					}
				}
			})
		}
	})

	t.Run("P3_2_AllInvalidEndpointsPreserveCallerPrimaryOverInvalidMDNSAlt", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 22, 30, 0, 0, time.UTC)
		now := t0
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-ts-primary",
			DisplayName:     "TS-Primary",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "https://ts.example:8080/v1",
			RTTMs:           -1,
			RTTInvalid:      true,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceMDNS, URL: "http://mdns.local:8080/v1", RTTMs: -1},
			},
			LastSeenAt:   t0,
			LoadedModels: []string{"qwen3-8b"},
			Telemetry:    snap,
		}); err != nil {
			t.Fatalf("UpsertPeer peer-ts-primary: %v", err)
		}

		// Both SnapshotPeers and SnapshotMeshStatus must keep the caller's Tailscale primary.
		st := router.SnapshotPeers()[0]
		if st.EndpointURL != "https://ts.example:8080/v1" || st.DiscoverySource != DiscoverySourceTailscale || !st.RTTInvalid || st.RTTMs != 0 || len(st.AltEndpoints) != 0 {
			t.Fatalf("SnapshotPeers displaced caller primary: url=%q src=%q rttInvalid=%v rtt=%v alts=%+v",
				st.EndpointURL, st.DiscoverySource, st.RTTInvalid, st.RTTMs, st.AltEndpoints)
		}
		meshPeers, fo := router.SnapshotMeshStatus()
		if len(meshPeers) != 1 || meshPeers[0].EndpointURL != "https://ts.example:8080/v1" || meshPeers[0].DiscoverySource != DiscoverySourceTailscale || fo != nil {
			t.Fatalf("SnapshotMeshStatus displaced caller primary: peers=%+v failover=%+v", meshPeers, fo)
		}

		// UpdateTelemetry(9) must activate the caller's Tailscale primary, NOT the invalid mDNS alternate.
		now = t0.Add(time.Second)
		if !router.UpdateTelemetry("peer-ts-primary", snap, 9.0) {
			t.Fatalf("UpdateTelemetry returned false")
		}
		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil {
			t.Fatalf("SelectPeer after UpdateTelemetry(9): %v", err)
		}
		if dec.TargetEndpoint != "https://ts.example:8080/v1" || dec.DiscoverySource != DiscoverySourceTailscale {
			t.Fatalf("UpdateTelemetry(9) activated wrong endpoint: %+v", dec)
		}
		_, foAfter := router.SnapshotMeshStatus()
		if foAfter == nil || foAfter.TargetEndpoint != "https://ts.example:8080/v1" || foAfter.DiscoverySource != DiscoverySourceTailscale {
			t.Fatalf("SnapshotMeshStatus after UpdateTelemetry(9) targeted wrong endpoint: %+v", foAfter)
		}

		// Control: blank primary with all-invalid alternates still deterministically falls back to mDNS.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-blank-primary",
			Online:          true,
			DiscoverySource: DiscoverySourceTailscale,
			EndpointURL:     "   ",
			RTTInvalid:      true,
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "https://ts2.example:8080/v1", RTTMs: -1},
				{Source: DiscoverySourceMDNS, URL: "http://mdns2.local:8080/v1", RTTMs: -1},
			},
			LastSeenAt: now,
			Telemetry:  snap,
		}); err != nil {
			t.Fatalf("UpsertPeer blank primary: %v", err)
		}
		for _, p := range router.SnapshotPeers() {
			if p.PeerID == "peer-blank-primary" {
				if p.EndpointURL != "http://mdns2.local:8080/v1" || p.DiscoverySource != DiscoverySourceMDNS || !p.RTTInvalid {
					t.Fatalf("blank primary fallback mismatch: %+v", p)
				}
			}
		}
	})
}

func TestR14AllFourClosures(t *testing.T) {
	t.Parallel()

	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	t.Run("P2_1_RollbackSnapshotKeepsGenuineLastSeenAtAndNeverRevivesOfflinePeer", func(t *testing.T) {
		for _, source := range []string{"SnapshotPeers", "SnapshotMeshStatus"} {
			t.Run(source, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 23, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-synth",
					DisplayName:     "Healthy-T0",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.240:8080/v1",
					RTTMs:           6.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				// Rewind to -7200 and capture JSON snapshot from SnapshotPeers or SnapshotMeshStatus.
				now = t0.Add(-7200 * time.Second)
				var raw []byte
				var err error
				if source == "SnapshotPeers" {
					snaps := router.SnapshotPeers()
					if len(snaps) != 1 || !snaps[0].LastSeenAt.Equal(t0) {
						t.Fatalf("SnapshotPeers at -7200 leaked synthetic LastSeenAt: %+v", snaps)
					}
					raw, err = json.Marshal(snaps[0].PeerNode)
				} else {
					meshPeers, _ := router.SnapshotMeshStatus()
					if len(meshPeers) != 1 || !meshPeers[0].LastSeenAt.Equal(t0) {
						t.Fatalf("SnapshotMeshStatus at -7200 leaked synthetic LastSeenAt: %+v", meshPeers)
					}
					raw, err = json.Marshal(meshPeers[0].PeerNode)
				}
				if err != nil {
					t.Fatalf("json.Marshal: %v", err)
				}
				var savedAtRewind PeerNode
				if err := json.Unmarshal(raw, &savedAtRewind); err != nil {
					t.Fatalf("json.Unmarshal: %v", err)
				}

				// Supersede offline at -7199, then rewind to -14400 and expire at -14339.
				now = t0.Add(-7199 * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-synth",
					DisplayName:     "Offline-7199",
					Online:          false,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.240:8080/v1",
					RTTMs:           6.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer offline -7199: %v", err)
				}
				now = t0.Add(-14400 * time.Second)
				_ = router.SnapshotPeers()
				now = t0.Add(-14339 * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("expected expiry at -14339, got %+v", dec)
				}

				// Replay saved snapshot at -7200 AND at t0 catch-up -> MUST NEVER revive!
				for _, replaySec := range []int{-7200, 0} {
					now = t0.Add(time.Duration(replaySec) * time.Second)
					if err := router.UpsertPeer(savedAtRewind); err != nil {
						t.Fatalf("UpsertPeer savedAtRewind at %d: %v", replaySec, err)
					}
					if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
						t.Fatalf("%s replay at %d revived offline peer on SelectPeer: %+v", source, replaySec, dec)
					}
					if dec, ok := router.SelectFailoverPeer(); ok {
						t.Fatalf("%s replay at %d revived SelectFailoverPeer: %+v", source, replaySec, dec)
					}
					if _, fo := router.SnapshotMeshStatus(); fo != nil {
						t.Fatalf("%s replay at %d revived SnapshotMeshStatus failover: %+v", source, replaySec, fo)
					}
				}
			})
		}
	})

	t.Run("P2_2_SyntheticExpiryNeverAllocatesSeqOrEvictsRealCutoffsOrBlocksFirstRealBeat", func(t *testing.T) {
		t0 := time.Date(2026, 12, 28, 23, 10, 0, 0, time.UTC)
		now := t0.Add(-315 * time.Second)
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})

		// Beat 1: save healthy -315.
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-64real",
			DisplayName:     "Healthy-315",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.241:8080/v1",
			RTTMs:           5.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer -315: %v", err)
		}
		savedHealthy315 := router.SnapshotPeers()[0].PeerNode

		// Beats 2..64: offline every 5s from -310 through 0 (64 real cutoffs total).
		for sec := -310; sec <= 0; sec += 5 {
			now = t0.Add(time.Duration(sec) * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-64real",
				DisplayName:     fmt.Sprintf("Offline-%d", sec),
				Online:          false,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.241:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer offline sec=%d: %v", sec, err)
			}
		}

		// Observe -7200 (synthetic rewind), -7139 (synthetic expiry), and -14400.
		now = t0.Add(-7200 * time.Second)
		_ = router.SnapshotPeers()
		now = t0.Add(-7139 * time.Second)
		_ = router.SnapshotPeers()
		now = t0.Add(-14400 * time.Second)
		_ = router.SnapshotPeers()

		// Replay saved healthy -315 at -315 catch-up -> real -315 cutoff must NOT have been evicted!
		now = t0.Add(-315 * time.Second)
		if err := router.UpsertPeer(savedHealthy315); err != nil {
			t.Fatalf("replay savedHealthy315: %v", err)
		}
		if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("synthetic expiry evicted real -315 cutoff (SelectPeer): %+v", dec)
		}
		if dec, ok := router.SelectFailoverPeer(); ok {
			t.Fatalf("synthetic expiry evicted real -315 cutoff (SelectFailoverPeer): %+v", dec)
		}
		if _, fo := router.SnapshotMeshStatus(); fo != nil {
			t.Fatalf("synthetic expiry evicted real -315 cutoff (SnapshotMeshStatus): %+v", fo)
		}

		// Also verify synthetic expiry at -7139 does NOT create a bogus floor blocking a first real -7200 beat!
		now = t0
		router2 := NewMeshRouter(RouterConfig{
			PeerStaleTTL: 60 * time.Second,
			Now:          func() time.Time { return now },
		})
		if err := router2.UpsertPeer(PeerNode{
			PeerID:          "peer-first-real",
			DisplayName:     "T0",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.242:8080/v1",
			RTTMs:           5.0,
			LastSeenAt:      t0,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer router2 t0: %v", err)
		}
		now = t0.Add(-7200 * time.Second)
		_ = router2.SnapshotPeers()
		now = t0.Add(-7139 * time.Second)
		if dec, err := router2.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
			t.Fatalf("router2 expected expiry at -7139, got %+v", dec)
		}
		now = t0.Add(-7200 * time.Second)
		if err := router2.UpsertPeer(PeerNode{
			PeerID:          "peer-first-real",
			DisplayName:     "FirstReal-7200",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.242:8080/v1",
			RTTMs:           5.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("router2 first real -7200: %v", err)
		}
		if dec, err := router2.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.DisplayName != "FirstReal-7200" {
			t.Fatalf("synthetic expiry blocked first genuine -7200 beat: dec=%+v err=%v", dec, err)
		}
	})

	t.Run("P3_1_PreflightRejectionPersistsElapsedTargetDeadlinesWithoutReanchoringOthers", func(t *testing.T) {
		t.Run("ReproA_SoleStaleReplayAtPlus61sPersistsExpiryBeforeRollbackToPlus30s", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 23, 20, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})

			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-p",
				DisplayName:     "Peer-P",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.243:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer t0: %v", err)
			}
			savedT0 := router.SnapshotPeers()[0].PeerNode

			// At +61s, the SOLE call is a stale t0 replay -> must persist p's TTL expiry!
			now = t0.Add(61 * time.Second)
			if err := router.UpsertPeer(savedT0); err != nil {
				t.Fatalf("UpsertPeer stale t0 at +61s: %v", err)
			}

			// Roll clock back to +30s -> p must stay expired!
			now = t0.Add(30 * time.Second)
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("peer revived at +30s after sole stale replay at +61s: %+v", dec)
			}
			if dec, ok := router.SelectFailoverPeer(); ok {
				t.Fatalf("failover revived at +30s after sole stale replay at +61s: %+v", dec)
			}
			if _, fo := router.SnapshotMeshStatus(); fo != nil {
				t.Fatalf("mesh status revived at +30s after sole stale replay at +61s: %+v", fo)
			}
		})

		t.Run("ReproB_EqualUpsertAtPlus13sRetiresElapsedHalfOpenProbeBeforeRollbackToPlus11s", func(t *testing.T) {
			t0 := time.Date(2026, 12, 28, 23, 30, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL:         60 * time.Second,
				FailureThreshold:     1,
				OpenCooldown:         10 * time.Second,
				HalfOpenProbeTimeout: 2 * time.Second,
				Now:                  func() time.Time { return now },
			})

			node := PeerNode{
				PeerID:          "peer-probe",
				DisplayName:     "Peer-Probe",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.244:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}
			if err := router.UpsertPeer(node); err != nil {
				t.Fatalf("UpsertPeer t0: %v", err)
			}
			if st := router.RecordFailure("peer-probe"); st != CircuitOpen {
				t.Fatalf("expected CircuitOpen, got %v", st)
			}

			// At +10s, reserve half-open probe (timeout 2s -> expires at +12s).
			now = t0.Add(10 * time.Second)
			dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
			if err != nil || dec.ProbeGeneration == 0 {
				t.Fatalf("expected half-open probe reservation at +10s, got dec=%+v err=%v", dec, err)
			}
			gen := dec.ProbeGeneration

			// At +13s, SOLE call is an equal-timestamp UpsertPeer for peer-probe -> must retire elapsed probe!
			now = t0.Add(13 * time.Second)
			if err := router.UpsertPeer(node); err != nil {
				t.Fatalf("equal UpsertPeer at +13s: %v", err)
			}

			// Roll clock back to +11s -> late RecordProbeSuccess / RecordProbeFailure MUST fail!
			now = t0.Add(11 * time.Second)
			if router.RecordProbeSuccess("peer-probe", gen) {
				t.Fatalf("late RecordProbeSuccess succeeded at +11s after elapsed probe at +13s")
			}
			if _, applied := router.RecordProbeFailure("peer-probe", gen); applied {
				t.Fatalf("late RecordProbeFailure succeeded at +11s after elapsed probe at +13s")
			}
		})
	})

	t.Run("P3_2_ObsoleteProbeSettlementNeverReanchorsUnrelatedHealthyPeer", func(t *testing.T) {
		for _, mode := range []string{"removed_peer_success", "removed_peer_failure", "mismatched_gen_success", "mismatched_gen_failure"} {
			t.Run(mode, func(t *testing.T) {
				t0 := time.Date(2026, 12, 28, 23, 40, 0, 0, time.UTC)
				now := t0.Add(-20 * time.Second)
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL:         60 * time.Second,
					FailureThreshold:     1,
					OpenCooldown:         10 * time.Second,
					HalfOpenProbeTimeout: 5 * time.Second,
					Now:                  func() time.Time { return now },
				})

				// Register Peer B at -20s, trip circuit, reserve probe at -10s.
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-b",
					DisplayName:     "Peer-B",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.245:8080/v1",
					RTTMs:           8.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer B: %v", err)
				}
				router.RecordFailure("peer-b")
				now = t0.Add(-10 * time.Second)
				decB, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
				if err != nil || decB.ProbeGeneration == 0 {
					t.Fatalf("reserve probe B: dec=%+v err=%v", decB, err)
				}
				genB := decB.ProbeGeneration

				if mode == "removed_peer_success" || mode == "removed_peer_failure" {
					router.RemovePeer("peer-b")
				} else {
					// Settle B so genB is now mismatched/obsolete.
					if !router.RecordProbeSuccess("peer-b", genB) {
						t.Fatalf("RecordProbeSuccess B control failed")
					}
				}

				// Register healthy Peer A at t0.
				now = t0
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-a",
					DisplayName:     "Peer-A-Healthy",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.246:8080/v1",
					RTTMs:           4.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer A: %v", err)
				}

				// Rewind directly to -7200 and submit obsolete probe settlement for B.
				now = t0.Add(-7200 * time.Second)
				switch mode {
				case "removed_peer_success", "mismatched_gen_success":
					if router.RecordProbeSuccess("peer-b", genB) {
						t.Fatalf("%s unexpectedly returned true", mode)
					}
				case "removed_peer_failure", "mismatched_gen_failure":
					if _, applied := router.RecordProbeFailure("peer-b", genB); applied {
						t.Fatalf("%s unexpectedly returned applied=true", mode)
					}
				}

				// Return clock to +10s -> unrelated Peer A must remain 100% healthy!
				now = t0.Add(10 * time.Second)
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err != nil || dec.TargetPeerID != "peer-a" {
					t.Fatalf("%s disrupted unrelated Peer A at +10s: dec=%+v err=%v", mode, dec, err)
				}
				if _, fo := router.SnapshotMeshStatus(); fo == nil || fo.TargetPeerID != "peer-a" {
					t.Fatalf("%s lost Peer A failover at +10s: %+v", mode, fo)
				}
			})
		}
	})
}

func TestR15FinalTwoP2Closures(t *testing.T) {
	t.Parallel()

	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	t.Run("P2_1_CrossRewindEndpointRTTNeverInheritsPostRewindHeartbeatInSnapshots", func(t *testing.T) {
		for _, source := range []string{"SnapshotPeers", "SnapshotMeshStatus"} {
			t.Run("ReproA_UpdateTelemetryNaN_"+source, func(t *testing.T) {
				t0 := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-cross-nan",
					DisplayName:     "Cross-NaN",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.250:8080/v1",
					RTTMs:           10.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				// Rewind and observe -7200 (internal rttTTLAnchorAt = -7200, observedRTTAt = t0).
				now = t0.Add(-7200 * time.Second)
				_ = router.SnapshotPeers()

				// At -7141 (59s after -7200), live UpdateTelemetry(NaN) refreshes heartbeat to -7141
				// while primary 10ms RTT remains pre-rewind (observedRTTAt = t0 > -7141).
				now = t0.Add(-7141 * time.Second)
				if !router.UpdateTelemetry("peer-cross-nan", snap, math.NaN()) {
					t.Fatalf("UpdateTelemetry NaN returned false")
				}
				// Live in-memory failover is still valid at -7141 (59s <= 60s).
				if _, ok := router.SelectFailoverPeer(); !ok {
					t.Fatalf("expected live in-memory failover still valid at -7141")
				}

				var exported PeerNode
				if source == "SnapshotPeers" {
					exported = router.SnapshotPeers()[0].PeerNode
				} else {
					meshPeers, _ := router.SnapshotMeshStatus()
					exported = meshPeers[0].PeerNode
				}
				raw, err := json.Marshal(exported)
				if err != nil {
					t.Fatalf("json.Marshal: %v", err)
				}
				var roundTripped PeerNode
				if err := json.Unmarshal(raw, &roundTripped); err != nil {
					t.Fatalf("json.Unmarshal: %v", err)
				}
				if !roundTripped.RTTInvalid || roundTripped.RTTMs != 0 {
					t.Fatalf("%s exported pre-rewind RTT under post-rewind LastSeenAt: %+v", source, roundTripped)
				}

				// Advance to -7139 (61s after -7200): confirm no failover, RemovePeer, reimport saved snapshot.
				now = t0.Add(-7139 * time.Second)
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("expected no failover at -7139, got %+v", dec)
				}
				router.RemovePeer("peer-cross-nan")
				if err := router.UpsertPeer(roundTripped); err != nil {
					t.Fatalf("reimport roundTripped: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("%s reimport revived expired cross-rewind RTT on SelectPeer: %+v", source, dec)
				}
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("%s reimport revived expired cross-rewind RTT on SelectFailoverPeer: %+v", source, dec)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("%s reimport revived expired cross-rewind RTT on SnapshotMeshStatus: %+v", source, fo)
				}
			})

			t.Run("ReproB_UpdateTelemetry500msWithPreRewindAlt_"+source, func(t *testing.T) {
				t0 := time.Date(2026, 12, 29, 0, 10, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-cross-dual",
					DisplayName:     "Cross-Dual",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.251:8080/v1",
					RTTMs:           10.0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: "http://100.64.1.251:8080/v1", RTTMs: 9.0},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				// Rewind and observe -7200.
				now = t0.Add(-7200 * time.Second)
				_ = router.SnapshotPeers()

				// At -7141, degrade primary mDNS to 500ms while untouched TS 9ms stays pre-rewind (observedRTTAt = t0).
				now = t0.Add(-7141 * time.Second)
				if !router.UpdateTelemetry("peer-cross-dual", snap, 500.0) {
					t.Fatalf("UpdateTelemetry 500ms returned false")
				}
				var exported PeerNode
				if source == "SnapshotPeers" {
					exported = router.SnapshotPeers()[0].PeerNode
				} else {
					meshPeers, fo := router.SnapshotMeshStatus()
					if fo == nil || fo.TargetEndpoint != "http://100.64.1.251:8080/v1" {
						t.Fatalf("expected live in-memory failover to TS 9ms at -7141, got %+v", fo)
					}
					exported = meshPeers[0].PeerNode
				}
				raw, err := json.Marshal(exported)
				if err != nil {
					t.Fatalf("json.Marshal: %v", err)
				}
				var roundTripped PeerNode
				if err := json.Unmarshal(raw, &roundTripped); err != nil {
					t.Fatalf("json.Unmarshal: %v", err)
				}
				if len(roundTripped.AltEndpoints) != 0 || roundTripped.EndpointURL != "http://192.168.1.251:8080/v1" || roundTripped.RTTMs != 500.0 {
					t.Fatalf("%s leaked pre-rewind TS 9ms alt into -7141 snapshot: %+v", source, roundTripped)
				}

				// Advance to -7139: confirm no failover, RemovePeer, reimport saved -7141 snapshot.
				now = t0.Add(-7139 * time.Second)
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("expected no failover at -7139, got %+v", dec)
				}
				router.RemovePeer("peer-cross-dual")
				if err := router.UpsertPeer(roundTripped); err != nil {
					t.Fatalf("reimport roundTripped: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("%s reimport revived pre-rewind TS 9ms on SelectPeer: %+v", source, dec)
				}
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("%s reimport revived pre-rewind TS 9ms on SelectFailoverPeer: %+v", source, dec)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("%s reimport revived pre-rewind TS 9ms on SnapshotMeshStatus: %+v", source, fo)
				}
			})
		}
	})

	t.Run("P2_2_ImmutableAcceptanceSeqPreservedAcrossCatchUpAndRewind", func(t *testing.T) {
		t.Run("ReproA_MaxFutureCutoffCatchUpAtT0NeverEvictsNewerMinus320", func(t *testing.T) {
			t0 := time.Date(2026, 12, 29, 0, 20, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})

			// seq 1: offline at t0.
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-seq-a",
				DisplayName:     "Offline-T0",
				Online:          false,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.252:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer offline t0: %v", err)
			}

			// seq 2: rewind to -320, accept & save healthy -320.
			now = t0.Add(-320 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-seq-a",
				DisplayName:     "Healthy-320",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.252:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer healthy -320: %v", err)
			}
			savedHealthy320 := router.SnapshotPeers()[0].PeerNode

			// seq 3..65: offline every 5s from -315 through -5 (63 beats -> 64 newest genuine beats are -320..-5).
			for sec := -315; sec <= -5; sec += 5 {
				now = t0.Add(time.Duration(sec) * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-seq-a",
					DisplayName:     fmt.Sprintf("Offline-%d", sec),
					Online:          false,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.252:8080/v1",
					RTTMs:           5.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer offline %d: %v", sec, err)
				}
			}

			// Observe -7200, then jump to t0 (synthetic expiry + catch-up of maxFutureCutoff t0 seq=1).
			now = t0.Add(-7200 * time.Second)
			_ = router.SnapshotPeers()
			now = t0
			_ = router.SnapshotPeers()

			// Rewind directly to -320 (and also test via -7200 -> -320) and replay savedHealthy320 -> MUST stay rejected!
			now = t0.Add(-320 * time.Second)
			if err := router.UpsertPeer(savedHealthy320); err != nil {
				t.Fatalf("replay savedHealthy320: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("catch-up of older t0 evicted newer -320 (SelectPeer): %+v", dec)
			}
			if dec, ok := router.SelectFailoverPeer(); ok {
				t.Fatalf("catch-up of older t0 evicted newer -320 (SelectFailoverPeer): %+v", dec)
			}
			if _, fo := router.SnapshotMeshStatus(); fo != nil {
				t.Fatalf("catch-up of older t0 evicted newer -320 (SnapshotMeshStatus): %+v", fo)
			}

			// Also verify deeper rewind -7200 then catch-up to -320 still rejects savedHealthy320.
			now = t0.Add(-7200 * time.Second)
			_ = router.SnapshotPeers()
			now = t0.Add(-320 * time.Second)
			if err := router.UpsertPeer(savedHealthy320); err != nil {
				t.Fatalf("replay savedHealthy320 after -7200: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("deep rewind after t0 catch-up evicted newer -320: %+v", dec)
			}
		})

		t.Run("ReproB_NonMaxFutureCutoffPromotionNeverEvictsNewerMinus315", func(t *testing.T) {
			t0 := time.Date(2026, 12, 29, 0, 30, 0, 0, time.UTC)
			now := t0
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})

			// seq 1: offline at t0.
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-seq-b",
				DisplayName:     "Offline-T0",
				Online:          false,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.253:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      t0,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer offline t0: %v", err)
			}

			// seq 2: rewind to -315, accept & save healthy -315.
			now = t0.Add(-315 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-seq-b",
				DisplayName:     "Healthy-315",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.253:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer healthy -315: %v", err)
			}
			savedHealthy315 := router.SnapshotPeers()[0].PeerNode

			// seq 3..64: offline every 5s from -310 through -5, then seq 65: offline at +5 (t0 is no longer max!).
			for sec := -310; sec <= -5; sec += 5 {
				now = t0.Add(time.Duration(sec) * time.Second)
				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-seq-b",
					DisplayName:     fmt.Sprintf("Offline-%d", sec),
					Online:          false,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.253:8080/v1",
					RTTMs:           5.0,
					LastSeenAt:      now,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer offline %d: %v", sec, err)
				}
			}
			now = t0.Add(5 * time.Second)
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-seq-b",
				DisplayName:     "Offline-+5",
				Online:          false,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.253:8080/v1",
				RTTMs:           5.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       snap,
			}); err != nil {
				t.Fatalf("UpsertPeer offline +5: %v", err)
			}

			// Expire at +66, rewind to -315, replay savedHealthy315 -> MUST stay rejected!
			now = t0.Add(66 * time.Second)
			_ = router.SnapshotPeers()

			now = t0.Add(-315 * time.Second)
			if err := router.UpsertPeer(savedHealthy315); err != nil {
				t.Fatalf("replay savedHealthy315: %v", err)
			}
			if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
				t.Fatalf("non-max t0 promotion evicted newer -315 (SelectPeer): %+v", dec)
			}
			if dec, ok := router.SelectFailoverPeer(); ok {
				t.Fatalf("non-max t0 promotion evicted newer -315 (SelectFailoverPeer): %+v", dec)
			}
			if _, fo := router.SnapshotMeshStatus(); fo != nil {
				t.Fatalf("non-max t0 promotion evicted newer -315 (SnapshotMeshStatus): %+v", fo)
			}
		})
	})
}

func TestR16ShortRewindSnapshotsAndLiveRuntimeFields(t *testing.T) {
	t.Parallel()

	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)

	profiles := []struct {
		name      string
		rewindSec int
		saveSec   int
		expireSec int
	}{
		{name: "short_rewind_30s", rewindSec: -30, saveSec: 29, expireSec: 31},
		{name: "short_rewind_59s", rewindSec: -59, saveSec: 0, expireSec: 2},
		{name: "long_rewind_7200s", rewindSec: -7200, saveSec: -7141, expireSec: -7139},
	}

	for _, prof := range profiles {
		for _, source := range []string{"SnapshotPeers", "SnapshotMeshStatus"} {
			t.Run(prof.name+"_NaN_"+source, func(t *testing.T) {
				t0 := time.Date(2026, 12, 29, 2, 0, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r16-nan",
					DisplayName:     "R16-NaN",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.254:8080/v1",
					RTTMs:           10.0,
					LastSeenAt:      t0,
					LoadedModels:    []string{"qwen3-8b"},
					Telemetry:       snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				now = t0.Add(time.Duration(prof.rewindSec) * time.Second)
				_ = router.SnapshotPeers()

				now = t0.Add(time.Duration(prof.saveSec) * time.Second)
				if !router.UpdateTelemetry("peer-r16-nan", snap, math.NaN()) {
					t.Fatalf("UpdateTelemetry NaN returned false")
				}

				var status PeerRuntimeStatus
				if source == "SnapshotPeers" {
					status = router.SnapshotPeers()[0]
				} else {
					meshPeers, fo := router.SnapshotMeshStatus()
					if fo == nil || fo.TargetEndpoint != "http://192.168.1.254:8080/v1" {
						t.Fatalf("expected live failover at saveSec=%d, got %+v", prof.saveSec, fo)
					}
					status = meshPeers[0]
				}
				// Live fields must report real 10ms in-memory selection while PeerNode export stays filtered.
				if status.LiveEndpointURL != "http://192.168.1.254:8080/v1" || status.LiveDiscoverySource != DiscoverySourceMDNS || status.LiveRTTMs != 10.0 || !status.LiveRTTValid {
					t.Fatalf("unexpected live runtime fields: url=%q src=%q rtt=%v valid=%v",
						status.LiveEndpointURL, status.LiveDiscoverySource, status.LiveRTTMs, status.LiveRTTValid)
				}
				if !status.RTTInvalid || status.RTTMs != 0 {
					t.Fatalf("exported PeerNode leaked rewound primary RTT: %+v", status.PeerNode)
				}

				// Round-trip BOTH PeerRuntimeStatus JSON and PeerNode JSON into PeerNode (json:"-" prevents Live* leakage).
				statusJSON, err := json.Marshal(status)
				if err != nil {
					t.Fatalf("json.Marshal(status): %v", err)
				}
				nodeJSON, err := json.Marshal(status.PeerNode)
				if err != nil {
					t.Fatalf("json.Marshal(node): %v", err)
				}
				var fromStatus, fromNode PeerNode
				if err := json.Unmarshal(statusJSON, &fromStatus); err != nil {
					t.Fatalf("json.Unmarshal(statusJSON): %v", err)
				}
				if err := json.Unmarshal(nodeJSON, &fromNode); err != nil {
					t.Fatalf("json.Unmarshal(nodeJSON): %v", err)
				}

				now = t0.Add(time.Duration(prof.expireSec) * time.Second)
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("expected expiry at expireSec=%d, got %+v", prof.expireSec, dec)
				}
				for _, reimport := range []PeerNode{fromStatus, fromNode} {
					router.RemovePeer("peer-r16-nan")
					if err := router.UpsertPeer(reimport); err != nil {
						t.Fatalf("reimport: %v", err)
					}
					if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
						t.Fatalf("reimport revived expired rewound RTT (SelectPeer): %+v", dec)
					}
					if dec, ok := router.SelectFailoverPeer(); ok {
						t.Fatalf("reimport revived expired rewound RTT (SelectFailoverPeer): %+v", dec)
					}
					if _, fo := router.SnapshotMeshStatus(); fo != nil {
						t.Fatalf("reimport revived expired rewound RTT (SnapshotMeshStatus): %+v", fo)
					}
				}
			})

			t.Run(prof.name+"_Dual500ms_"+source, func(t *testing.T) {
				t0 := time.Date(2026, 12, 29, 2, 10, 0, 0, time.UTC)
				now := t0
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-r16-dual",
					DisplayName:     "R16-Dual",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.249:8080/v1",
					RTTMs:           10.0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: "http://100.64.1.249:8080/v1", RTTMs: 9.0},
					},
					LastSeenAt:   t0,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0: %v", err)
				}

				now = t0.Add(time.Duration(prof.rewindSec) * time.Second)
				_ = router.SnapshotPeers()

				now = t0.Add(time.Duration(prof.saveSec) * time.Second)
				if !router.UpdateTelemetry("peer-r16-dual", snap, 500.0) {
					t.Fatalf("UpdateTelemetry 500ms returned false")
				}

				var status PeerRuntimeStatus
				if source == "SnapshotPeers" {
					status = router.SnapshotPeers()[0]
					if status.LiveEndpointURL != "http://192.168.1.249:8080/v1" || status.LiveRTTMs != 500.0 || !status.LiveRTTValid {
						t.Fatalf("SnapshotPeers unexpected live fields: %+v", status)
					}
				} else {
					meshPeers, fo := router.SnapshotMeshStatus()
					if fo == nil || fo.TargetEndpoint != "http://100.64.1.249:8080/v1" {
						t.Fatalf("expected live failover to TS 9ms at saveSec=%d, got %+v", prof.saveSec, fo)
					}
					status = meshPeers[0]
					if status.LiveEndpointURL != "http://100.64.1.249:8080/v1" || status.LiveDiscoverySource != DiscoverySourceTailscale || status.LiveRTTMs != 9.0 || !status.LiveRTTValid {
						t.Fatalf("SnapshotMeshStatus live fields did not match selected TS 9ms: url=%q src=%q rtt=%v valid=%v",
							status.LiveEndpointURL, status.LiveDiscoverySource, status.LiveRTTMs, status.LiveRTTValid)
					}
				}
				if len(status.AltEndpoints) != 0 || status.EndpointURL != "http://192.168.1.249:8080/v1" || status.RTTMs != 500.0 {
					t.Fatalf("exported PeerNode leaked rewound TS 9ms alt: %+v", status.PeerNode)
				}

				statusJSON, err := json.Marshal(status)
				if err != nil {
					t.Fatalf("json.Marshal(status): %v", err)
				}
				var fromStatus PeerNode
				if err := json.Unmarshal(statusJSON, &fromStatus); err != nil {
					t.Fatalf("json.Unmarshal(statusJSON): %v", err)
				}

				now = t0.Add(time.Duration(prof.expireSec) * time.Second)
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("expected expiry at expireSec=%d, got %+v", prof.expireSec, dec)
				}
				router.RemovePeer("peer-r16-dual")
				if err := router.UpsertPeer(fromStatus); err != nil {
					t.Fatalf("reimport fromStatus: %v", err)
				}
				if dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"}); err == nil {
					t.Fatalf("reimport revived expired rewound TS 9ms (SelectPeer): %+v", dec)
				}
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("reimport revived expired rewound TS 9ms (SelectFailoverPeer): %+v", dec)
				}
				if _, fo := router.SnapshotMeshStatus(); fo != nil {
					t.Fatalf("reimport revived expired rewound TS 9ms (SnapshotMeshStatus): %+v", fo)
				}
			})
		}
	}
}

func TestR17StripsMonotonicClockReadingsAcrossRouterAndSnapshots(t *testing.T) {
	t.Parallel()

	snap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 4, 0, false)
	assertWallOnly := func(t *testing.T, label string, ts time.Time) {
		t.Helper()
		if ts.IsZero() {
			return
		}
		if strings.Contains(ts.String(), " m=") {
			t.Fatalf("%s retained monotonic clock reading: %q", label, ts.String())
		}
	}

	t.Run("RealTimeNowAndDirectNowSwapStripEveryInternalAndExportedTimestamp", func(t *testing.T) {
		liveNow := time.Now()
		if !strings.Contains(liveNow.String(), " m=") {
			t.Fatalf("expected time.Now() to carry a monotonic reading in Go runtime, got %q", liveNow.String())
		}

		// Use default time.Now clock AND also test swapping r.now directly to time.Now.
		router := NewMeshRouter(RouterConfig{
			PeerStaleTTL:         60 * time.Second,
			FailureThreshold:     1,
			OpenCooldown:         time.Nanosecond,
			HalfOpenProbeTimeout: 5 * time.Second,
		})
		router.now = time.Now

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "local-mono",
			IsLocal:         true,
			Online:          true,
			DiscoverySource: DiscoverySourceLocal,
			EndpointURL:     "http://127.0.0.1:8080/v1",
			LastSeenAt:      time.Now(),
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer local: %v", err)
		}

		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-mono",
			DisplayName:     "Peer-Mono",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.248:8080/v1",
			RTTMs:           10.0,
			LastSeenAt:      time.Now(),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer remote: %v", err)
		}

		if !router.UpdateTelemetry("peer-mono", snap, 9.0) {
			t.Fatalf("UpdateTelemetry returned false")
		}
		if st := router.RecordFailure("peer-mono"); st != CircuitOpen {
			t.Fatalf("expected CircuitOpen, got %v", st)
		}
		// Inspect CircuitOpensUntil before cooldown elapses on a longer-cooldown router.
		openRouter := NewMeshRouter(RouterConfig{
			PeerStaleTTL:     60 * time.Second,
			FailureThreshold: 1,
			OpenCooldown:     30 * time.Second,
			Now:              time.Now,
		})
		if err := openRouter.UpsertPeer(PeerNode{
			PeerID:          "peer-open-mono",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.247:8080/v1",
			RTTMs:           8.0,
			LastSeenAt:      time.Now(),
			Telemetry:       snap,
		}); err != nil {
			t.Fatalf("UpsertPeer openRouter: %v", err)
		}
		openRouter.RecordFailure("peer-open-mono")
		openSnaps := openRouter.SnapshotPeers()
		if len(openSnaps) != 1 || openSnaps[0].CircuitOpensUntil == nil {
			t.Fatalf("expected CircuitOpensUntil populated, got %+v", openSnaps)
		}
		assertWallOnly(t, "openRouter.CircuitOpensUntil", *openSnaps[0].CircuitOpensUntil)
		assertWallOnly(t, "openRouter.LastSeenAt", openSnaps[0].LastSeenAt)

		// Reserve half-open probe on router (OpenCooldown = 1ns).
		time.Sleep(time.Millisecond)
		dec, err := router.SelectPeer(RouteRequest{ModelID: "qwen3-8b"})
		if err != nil || dec.ProbeGeneration == 0 {
			t.Fatalf("expected half-open probe reservation, got dec=%+v err=%v", dec, err)
		}

		router.mu.RLock()
		rec := router.peers["peer-mono"]
		localRec := router.peers["local-mono"]
		assertWallOnly(t, "local.node.LastSeenAt", localRec.node.LastSeenAt)
		assertWallOnly(t, "remote.node.LastSeenAt", rec.node.LastSeenAt)
		assertWallOnly(t, "remote.acceptedLastSeen.at", rec.acceptedLastSeen.at)
		assertWallOnly(t, "remote.ttlAnchorAt", rec.ttlAnchorAt)
		assertWallOnly(t, "remote.openedAt", rec.openedAt)
		assertWallOnly(t, "remote.halfOpenProbeSince", rec.halfOpenProbeSince)
		assertWallOnly(t, "remote.heartbeatFloor.floorAt", rec.heartbeatFloor.floorAt.at)
		assertWallOnly(t, "remote.heartbeatFloor.lastLiveAt", rec.heartbeatFloor.lastLiveAt.at)
		assertWallOnly(t, "remote.heartbeatFloor.maxFutureCutoff", rec.heartbeatFloor.maxFutureCutoff.at)
		for i, ep := range rec.endpoints {
			assertWallOnly(t, fmt.Sprintf("ep[%d].observedRTTAt", i), ep.observedRTTAt)
			assertWallOnly(t, fmt.Sprintf("ep[%d].rttTTLAnchorAt", i), ep.rttTTLAnchorAt)
		}
		router.mu.RUnlock()

		for _, st := range router.SnapshotPeers() {
			assertWallOnly(t, "SnapshotPeers."+st.PeerID+".LastSeenAt", st.LastSeenAt)
			if st.CircuitOpensUntil != nil {
				assertWallOnly(t, "SnapshotPeers."+st.PeerID+".CircuitOpensUntil", *st.CircuitOpensUntil)
			}
		}
		meshPeers, _ := router.SnapshotMeshStatus()
		for _, st := range meshPeers {
			assertWallOnly(t, "SnapshotMeshStatus."+st.PeerID+".LastSeenAt", st.LastSeenAt)
			if st.CircuitOpensUntil != nil {
				assertWallOnly(t, "SnapshotMeshStatus."+st.PeerID+".CircuitOpensUntil", *st.CircuitOpensUntil)
			}
		}
	})

	t.Run("MonotonicBearingBaseWithWallRewindMatchesJSONRoundTrip", func(t *testing.T) {
		for _, prof := range []struct {
			name      string
			rewindSec int
			saveSec   int
			expireSec int
		}{
			{name: "rewind_30s", rewindSec: -30, saveSec: 29, expireSec: 31},
			{name: "rewind_59s", rewindSec: -59, saveSec: 0, expireSec: 2},
		} {
			t.Run(prof.name, func(t *testing.T) {
				t0Mono := time.Now()
				if !strings.Contains(t0Mono.String(), " m=") {
					t.Fatalf("expected monotonic reading on time.Now(), got %q", t0Mono.String())
				}
				now := t0Mono
				router := NewMeshRouter(RouterConfig{
					PeerStaleTTL: 60 * time.Second,
					Now:          func() time.Time { return now },
				})

				if err := router.UpsertPeer(PeerNode{
					PeerID:          "peer-ntp",
					DisplayName:     "Peer-NTP",
					Online:          true,
					DiscoverySource: DiscoverySourceMDNS,
					EndpointURL:     "http://192.168.1.246:8080/v1",
					RTTMs:           10.0,
					AltEndpoints: []PeerEndpoint{
						{Source: DiscoverySourceTailscale, URL: "http://100.64.1.246:8080/v1", RTTMs: 9.0},
					},
					LastSeenAt:   t0Mono,
					LoadedModels: []string{"qwen3-8b"},
					Telemetry:    snap,
				}); err != nil {
					t.Fatalf("UpsertPeer t0Mono: %v", err)
				}

				// Simulate NTP wall step backward (wall-only timestamp, or monotonic-bearing shifted time).
				now = t0Mono.Round(0).Add(time.Duration(prof.rewindSec) * time.Second)
				_ = router.SnapshotPeers()

				now = t0Mono.Add(time.Duration(prof.saveSec) * time.Second)
				if !router.UpdateTelemetry("peer-ntp", snap, 500.0) {
					t.Fatalf("UpdateTelemetry 500ms returned false")
				}
				meshPeers, fo := router.SnapshotMeshStatus()
				if fo == nil || fo.TargetEndpoint != "http://100.64.1.246:8080/v1" {
					t.Fatalf("expected live failover to TS 9ms at saveSec=%d, got %+v", prof.saveSec, fo)
				}
				if len(meshPeers[0].AltEndpoints) != 0 {
					t.Fatalf("monotonic reading hid wall rewind and leaked TS 9ms into snapshot: %+v", meshPeers[0].PeerNode)
				}
				assertWallOnly(t, "meshPeers[0].LastSeenAt", meshPeers[0].LastSeenAt)

				raw, err := json.Marshal(meshPeers[0].PeerNode)
				if err != nil {
					t.Fatalf("json.Marshal: %v", err)
				}
				var decoded PeerNode
				if err := json.Unmarshal(raw, &decoded); err != nil {
					t.Fatalf("json.Unmarshal: %v", err)
				}

				now = t0Mono.Add(time.Duration(prof.expireSec) * time.Second)
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("expected expiry at expireSec=%d, got %+v", prof.expireSec, dec)
				}
				router.RemovePeer("peer-ntp")
				if err := router.UpsertPeer(decoded); err != nil {
					t.Fatalf("reimport decoded: %v", err)
				}
				if dec, ok := router.SelectFailoverPeer(); ok {
					t.Fatalf("reimport revived expired RTT after monotonic-stripped wall rewind: %+v", dec)
				}
			})
		}
	})
}
