package computemesh

import (
	"encoding/json"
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
	_ = ctrl.Evaluate(calm, ForegroundContext{})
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
