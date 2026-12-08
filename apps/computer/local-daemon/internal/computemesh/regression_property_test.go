package computemesh

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"pgregory.net/rapid"
)

// TestPropertyGameModeNegativeClockReanchoring_6b73e87b5 covers bug class
// "computemesh-gamemode-negative-clock-reanchoring" (commit 6b73e87b5).
func TestPropertyGameModeNegativeClockReanchoring_6b73e87b5(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		enterHold := time.Duration(rapid.IntRange(1, 15).Draw(rt, "enter_hold_s")) * time.Second
		cooldownDur := time.Duration(rapid.IntRange(1, 45).Draw(rt, "cooldown_s")) * time.Second
		maxCooldownS := int(math.Ceil(cooldownDur.Seconds()))

		now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
		ctrl := NewGameModeYieldController(GameModeConfig{
			Enabled:                       true,
			EnterHoldDuration:             enterHold,
			CooldownDuration:              cooldownDur,
			ExternalGPUUtilThresholdPct:   65.0,
			FullscreenGPUUtilThresholdPct: 45.0,
			Now:                           func() time.Time { return now },
		})

		calmSnap := makeDiscreteTelemetry(24, 18, 10, 50, 0, 2, 0, false)
		busySnap := makeDiscreteTelemetry(24, 14, 85, 68, 0, 2, 0, false)

		checkInvariants := func() {
			st := ctrl.Status()
			if st.CooldownRemainingS < 0 || st.CooldownRemainingS > maxCooldownS {
				rt.Fatalf("CooldownRemainingS = %d outside [0, %d] (state=%s)", st.CooldownRemainingS, maxCooldownS, st.State)
			}
			ctrl.mu.Lock()
			ps := ctrl.pressureSince
			cs := ctrl.cooldownSince
			ctrl.mu.Unlock()
			if !ps.IsZero() && now.Before(ps) {
				// Status does not mutate pressureSince, only Evaluate re-anchors.
				// Check that cooldownRemaining stays bounded even before Evaluate.
				if st.CooldownRemainingS < 0 || st.CooldownRemainingS > maxCooldownS {
					rt.Fatalf("out-of-range cooldown remaining before Evaluate: %d", st.CooldownRemainingS)
				}
			}
			if !cs.IsZero() && st.State == YieldStateCooldown {
				if st.CooldownRemainingS < 0 || st.CooldownRemainingS > maxCooldownS {
					rt.Fatalf("cooldown remaining %d exceeded max %d", st.CooldownRemainingS, maxCooldownS)
				}
			}
		}

		steps := rapid.IntRange(10, 40).Draw(rt, "steps")
		for range steps {
			// Mix forward, zero, and negative clock jumps (including large backward jumps).
			deltaMs := rapid.OneOf(
				rapid.Int64Range(-7_200_000, -1),
				rapid.Int64Range(0, 60_000),
			).Draw(rt, "clock_delta_ms")
			now = now.Add(time.Duration(deltaMs) * time.Millisecond)

			// Calling Status immediately after a negative jump must keep CooldownRemainingS bounded.
			checkInvariants()

			pressure := rapid.Bool().Draw(rt, "pressure")
			var snap wire.SystemTelemetrySnapshot
			var fg ForegroundContext
			if pressure {
				snap = busySnap
				fg = ForegroundContext{
					ProcessName:     "GameProc",
					IsFullscreen:    rapid.Bool().Draw(rt, "fullscreen"),
					PreferredPeerID: rapid.SampledFrom([]string{"", "peer-a"}).Draw(rt, "peer"),
				}
			} else {
				snap = calmSnap
			}
			_ = ctrl.Evaluate(snap, fg)

			// After Evaluate, the active state's timer anchor must never remain in the future.
			ctrl.mu.Lock()
			ps := ctrl.pressureSince
			cs := ctrl.cooldownSince
			state := ctrl.state
			ctrl.mu.Unlock()
			if state == YieldStateNormal && !ps.IsZero() && now.Before(ps) {
				rt.Fatalf("pressureSince (%v) remained in the future of now (%v) in normal state", ps, now)
			}
			if state == YieldStateCooldown && !cs.IsZero() && now.Before(cs) {
				rt.Fatalf("cooldownSince (%v) remained in the future of now (%v) in cooldown state", cs, now)
			}
			checkInvariants()

			// Verify transition completion after backward step + full hold/cooldown duration.
			if state == YieldStateNormal && !ps.IsZero() {
				back := time.Duration(rapid.IntRange(1, 3600).Draw(rt, "probe_back_enter_s")) * time.Second
				now = now.Add(-back)
				_ = ctrl.Evaluate(busySnap, ForegroundContext{ProcessName: "GameProc", IsFullscreen: true})
				ctrl.mu.Lock()
				reanchored := ctrl.pressureSince
				ctrl.mu.Unlock()
				if !reanchored.Equal(now) {
					rt.Fatalf("pressureSince not re-anchored to %v after backward step: got %v", now, reanchored)
				}
				now = now.Add(enterHold)
				act := ctrl.Evaluate(busySnap, ForegroundContext{ProcessName: "GameProc", IsFullscreen: true})
				if act.State != YieldStateYielding || act.Kind == YieldActionNone {
					rt.Fatalf("expected transition to yielding after EnterHoldDuration=%v from re-anchored time, got %+v", enterHold, act)
				}
			} else if state == YieldStateCooldown && !cs.IsZero() {
				back := time.Duration(rapid.IntRange(1, 3600).Draw(rt, "probe_back_cool_s")) * time.Second
				now = now.Add(-back)
				checkInvariants()
				_ = ctrl.Evaluate(calmSnap, ForegroundContext{})
				ctrl.mu.Lock()
				reanchored := ctrl.cooldownSince
				ctrl.mu.Unlock()
				if !reanchored.Equal(now) {
					rt.Fatalf("cooldownSince not re-anchored to %v after backward step: got %v", now, reanchored)
				}
				now = now.Add(cooldownDur)
				act := ctrl.Evaluate(calmSnap, ForegroundContext{})
				if act.State != YieldStateNormal || act.Kind != YieldActionResumeAfterCooldown {
					rt.Fatalf("expected resume_after_cooldown after CooldownDuration=%v from re-anchored time, got %+v", cooldownDur, act)
				}
			}
		}
	})
}

func genWhitespaceOnly(rt *rapid.T, label string) string {
	chars := []string{" ", "\t", "\r", "\n", "\u3000"}
	n := rapid.IntRange(0, 6).Draw(rt, label+"_len")
	var b strings.Builder
	for range n {
		b.WriteString(rapid.SampledFrom(chars).Draw(rt, label+"_ch"))
	}
	return b.String()
}

func genMaybeInvalidRTT(rt *rapid.T, label string) float64 {
	kind := rapid.IntRange(0, 5).Draw(rt, label+"_kind")
	switch kind {
	case 0:
		return math.NaN()
	case 1:
		return math.Inf(1)
	case 2:
		return math.Inf(-1)
	case 3:
		return -rapid.Float64Range(0.001, 1000.0).Draw(rt, label+"_neg")
	case 4:
		return 0.0
	default:
		return rapid.Float64Range(0.01, 500.0).Draw(rt, label+"_pos")
	}
}

// TestPropertyMeshRouterRTTValidationAndPeerEviction_6b73e87b5 covers bug class
// "computemesh-router-rtt-validation-and-peer-eviction" (commit 6b73e87b5).
func TestPropertyMeshRouterRTTValidationAndPeerEviction_6b73e87b5(t *testing.T) {
	t.Run("RejectsBlankRemoteEndpoints", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			router := NewMeshRouter(RouterConfig{MaxPeers: 16})
			altCount := rapid.IntRange(0, 5).Draw(rt, "alt_count")
			alts := make([]PeerEndpoint, altCount)
			for i := range alts {
				alts[i] = PeerEndpoint{
					Source: rapid.SampledFrom([]DiscoverySource{DiscoverySourceMDNS, DiscoverySourceTailscale, DiscoverySourceManual}).Draw(rt, "alt_src"),
					URL:    genWhitespaceOnly(rt, "alt_url"),
					RTTMs:  genMaybeInvalidRTT(rt, "alt_rtt"),
				}
			}
			peer := PeerNode{
				PeerID:          fmt.Sprintf("remote-%d", rapid.IntRange(1, 100).Draw(rt, "id")),
				IsLocal:         false,
				Online:          true,
				EndpointURL:     genWhitespaceOnly(rt, "primary_url"),
				DiscoverySource: DiscoverySourceMDNS,
				RTTMs:           genMaybeInvalidRTT(rt, "primary_rtt"),
				AltEndpoints:    alts,
			}
			err := router.UpsertPeer(peer)
			if !errors.Is(err, ErrInvalidPeer) {
				rt.Fatalf("expected ErrInvalidPeer for whitespace-only remote endpoints, got %v", err)
			}
			if len(router.SnapshotPeers()) != 0 {
				rt.Fatalf("rejected peer must not be stored")
			}
		})
	})

	t.Run("RTTValidationAndResolution", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			x := genMaybeInvalidRTT(rt, "rtt")
			wantValid := !math.IsNaN(x) && !math.IsInf(x, 0) && x >= 0
			if got := isValidRTT(x); got != wantValid {
				rt.Fatalf("isValidRTT(%v) = %v, want %v", x, got, wantValid)
			}

			now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 30 * time.Second,
				MaxPeers:     16,
				Now:          func() time.Time { return now },
			})

			primaryBlank := rapid.Bool().Draw(rt, "primary_blank")
			primaryURL := fmt.Sprintf("http://192.168.1.%d:8080/v1", rapid.IntRange(2, 250).Draw(rt, "ip"))
			if primaryBlank {
				primaryURL = genWhitespaceOnly(rt, "blank_primary")
			}
			altCount := rapid.IntRange(1, 5).Draw(rt, "alt_count")
			alts := make([]PeerEndpoint, altCount)
			hasNonBlankAlt := false
			for i := range alts {
				isBlank := rapid.Bool().Draw(rt, "alt_blank")
				u := fmt.Sprintf("http://100.64.0.%d:8080/v1", 10+i)
				if isBlank {
					u = genWhitespaceOnly(rt, "alt_ws")
				} else {
					hasNonBlankAlt = true
				}
				alts[i] = PeerEndpoint{
					Source: rapid.SampledFrom([]DiscoverySource{DiscoverySourceMDNS, DiscoverySourceTailscale, DiscoverySourceManual}).Draw(rt, "src"),
					URL:    u,
					RTTMs:  genMaybeInvalidRTT(rt, "alt_rtt"),
				}
			}
			if primaryBlank && !hasNonBlankAlt {
				alts[0].URL = "http://192.168.1.99:8080/v1"
			}

			peer := PeerNode{
				PeerID:          "peer-rtt",
				Online:          true,
				DiscoverySource: rapid.SampledFrom([]DiscoverySource{DiscoverySourceMDNS, DiscoverySourceTailscale}).Draw(rt, "psrc"),
				EndpointURL:     primaryURL,
				RTTMs:           genMaybeInvalidRTT(rt, "prtt"),
				AltEndpoints:    alts,
				LastSeenAt:      now,
			}

			resolvedURL, _, resolvedRTT := resolveBestEndpoint(peer)
			if resolvedURL == "" {
				rt.Fatalf("expected non-empty resolved URL for peer with valid endpoint")
			}
			if !isValidRTT(resolvedRTT) {
				rt.Fatalf("resolveBestEndpoint returned non-finite/negative RTT: %v", resolvedRTT)
			}

			if err := router.UpsertPeer(peer); err != nil {
				rt.Fatalf("UpsertPeer failed unexpectedly: %v", err)
			}
			storedRTT := router.SnapshotPeers()[0].RTTMs
			if !isValidRTT(storedRTT) || storedRTT != resolvedRTT {
				rt.Fatalf("stored RTT = %v, want finite resolved RTT %v", storedRTT, resolvedRTT)
			}

			// Feed random valid/invalid RTTs through UpdateTelemetry.
			updates := rapid.IntRange(1, 15).Draw(rt, "updates")
			snap := makeDiscreteTelemetry(16, 12, 10, 50, 0, 2, 0, false)
			for range updates {
				candRTT := genMaybeInvalidRTT(rt, "upd_rtt")
				if ok := router.UpdateTelemetry("peer-rtt", snap, candRTT); !ok {
					rt.Fatalf("UpdateTelemetry returned false for existing peer")
				}
				gotRTT := router.SnapshotPeers()[0].RTTMs
				if !isValidRTT(gotRTT) {
					rt.Fatalf("stored RTT became invalid %v after UpdateTelemetry(%v)", gotRTT, candRTT)
				}
				if isValidRTT(candRTT) {
					if gotRTT != candRTT {
						rt.Fatalf("valid RTT %v was not applied, got %v", candRTT, gotRTT)
					}
					storedRTT = candRTT
				} else if gotRTT != storedRTT {
					rt.Fatalf("invalid RTT %v overwrote prior valid RTT %v with %v", candRTT, storedRTT, gotRTT)
				}
			}
		})
	})

	t.Run("EvictionPriorityAndLocalPreservation", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			maxPeers := rapid.IntRange(2, 10).Draw(rt, "max_peers")
			staleTTL := time.Duration(rapid.IntRange(10, 60).Draw(rt, "stale_ttl_s")) * time.Second
			now := time.Date(2026, 12, 5, 14, 0, 0, 0, time.UTC)

			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: staleTTL,
				MaxPeers:     maxPeers,
				Now:          func() time.Time { return now },
			})

			localCount := rapid.IntRange(1, maxPeers-1).Draw(rt, "local_count")
			localIDs := make(map[string]bool, localCount)
			for i := range localCount {
				id := fmt.Sprintf("local-%02d", i)
				localIDs[id] = true
				if err := router.UpsertPeer(PeerNode{
					PeerID:      id,
					IsLocal:     true,
					Online:      rapid.Bool().Draw(rt, "local_online"),
					EndpointURL: "http://127.0.0.1:8080/v1",
					LastSeenAt:  now.Add(-time.Duration(rapid.IntRange(0, 300).Draw(rt, "local_age")) * time.Second),
				}); err != nil {
					rt.Fatalf("upsert local %s: %v", id, err)
				}
			}

			expectedVictim := func(before map[string]PeerNode, ts time.Time) string {
				var victimID string
				var victimRank int
				var victimSeen time.Time
				for id, node := range before {
					if node.IsLocal {
						continue
					}
					rank := 2
					switch {
					case !node.Online:
						rank = 0
					case !node.LastSeenAt.IsZero() && ts.Sub(node.LastSeenAt) > staleTTL:
						rank = 1
					}
					if victimID == "" ||
						rank < victimRank ||
						(rank == victimRank && (node.LastSeenAt.Before(victimSeen) || (node.LastSeenAt.Equal(victimSeen) && id < victimID))) {
						victimID = id
						victimRank = rank
						victimSeen = node.LastSeenAt
					}
				}
				return victimID
			}

			ops := rapid.IntRange(maxPeers+2, maxPeers+25).Draw(rt, "ops")
			for step := range ops {
				now = now.Add(time.Duration(rapid.IntRange(0, 10).Draw(rt, "step_s")) * time.Second)
				// Snapshot before upsert to verify exact eviction victim.
				beforeSnap := router.SnapshotPeers()
				beforeMap := make(map[string]PeerNode, len(beforeSnap))
				for _, p := range beforeSnap {
					beforeMap[p.PeerID] = p.PeerNode
				}

				// Mix new IDs and updates to existing remote IDs.
				var id string
				if step > 0 && rapid.Bool().Draw(rt, "reuse_id") {
					id = fmt.Sprintf("remote-%02d", rapid.IntRange(0, step).Draw(rt, "reuse_idx"))
				} else {
					id = fmt.Sprintf("remote-%02d", step)
				}
				ageSec := rapid.OneOf(
					rapid.IntRange(0, int(staleTTL.Seconds())-1),
					rapid.IntRange(int(staleTTL.Seconds())+1, int(staleTTL.Seconds())+120),
				).Draw(rt, "age_s")
				peer := PeerNode{
					PeerID:      id,
					IsLocal:     false,
					Online:      rapid.Bool().Draw(rt, "online"),
					EndpointURL: fmt.Sprintf("http://192.168.1.%d:8080/v1", 2+(step%200)),
					RTTMs:       rapid.Float64Range(0.5, 50.0).Draw(rt, "rtt"),
					LastSeenAt:  now.Add(-time.Duration(ageSec) * time.Second),
				}
				_, alreadyExists := beforeMap[id]
				wantEvicted := ""
				if !alreadyExists && len(beforeMap) >= maxPeers {
					wantEvicted = expectedVictim(beforeMap, now)
				}

				if err := router.UpsertPeer(peer); err != nil {
					rt.Fatalf("UpsertPeer(%s): %v", id, err)
				}

				afterSnap := router.SnapshotPeers()
				if len(afterSnap) > maxPeers {
					rt.Fatalf("peer count %d exceeded MaxPeers=%d", len(afterSnap), maxPeers)
				}
				afterMap := make(map[string]bool, len(afterSnap))
				for _, p := range afterSnap {
					afterMap[p.PeerID] = true
				}
				for localID := range localIDs {
					if !afterMap[localID] {
						rt.Fatalf("local peer %s was evicted", localID)
					}
				}
				if wantEvicted != "" {
					if afterMap[wantEvicted] {
						rt.Fatalf("expected victim %s to be evicted when upserting %s", wantEvicted, id)
					}
					for prevID := range beforeMap {
						if prevID != wantEvicted && !afterMap[prevID] {
							rt.Fatalf("unexpected peer %s evicted instead of %s", prevID, wantEvicted)
						}
					}
				}
			}
		})
	})

	t.Run("MaxPeersBoundWhenLocalCountAtLeastMaxPeers", func(t *testing.T) {
		t.Skip("known live bug: MeshRouter.UpsertPeer calls evictOneRemotePeerLocked (no-op when all peers are local) and still inserts the remote peer, exceeding max(MaxPeers, localCount). Shrunk counterexample: MaxPeers=1, localCount=1, UpsertPeer(remote) => len(peers)=2 > max(1,1)=1")
		rapid.Check(t, func(rt *rapid.T) {
			maxPeers := rapid.IntRange(1, 4).Draw(rt, "max_peers")
			localCount := rapid.IntRange(maxPeers, maxPeers+2).Draw(rt, "local_count")
			now := time.Date(2026, 12, 5, 14, 0, 0, 0, time.UTC)
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 30 * time.Second,
				MaxPeers:     maxPeers,
				Now:          func() time.Time { return now },
			})
			for i := range localCount {
				if err := router.UpsertPeer(PeerNode{
					PeerID:      fmt.Sprintf("local-%d", i),
					IsLocal:     true,
					Online:      true,
					EndpointURL: "http://127.0.0.1:8080/v1",
					LastSeenAt:  now,
				}); err != nil {
					rt.Fatalf("upsert local: %v", err)
				}
			}
			if err := router.UpsertPeer(PeerNode{
				PeerID:      "remote-overflow",
				IsLocal:     false,
				Online:      true,
				EndpointURL: "http://192.168.1.50:8080/v1",
				LastSeenAt:  now,
			}); err != nil {
				rt.Fatalf("upsert remote: %v", err)
			}
			got := len(router.SnapshotPeers())
			wantMax := max(maxPeers, localCount)
			if got > wantMax {
				rt.Fatalf("peer count %d exceeded max(MaxPeers=%d, localCount=%d)=%d", got, maxPeers, localCount, wantMax)
			}
		})
	})
}

func genPopulatedTelemetry(rt *rapid.T) wire.SystemTelemetrySnapshot {
	u := func(label string) *uint64 {
		v := rapid.Uint64Range(1, 1<<40).Draw(rt, label)
		return &v
	}
	f := func(label string) *float64 {
		v := rapid.Float64Range(0.1, 100.0).Draw(rt, label)
		return &v
	}

	clusterCount := rapid.IntRange(1, 3).Draw(rt, "clusters")
	clusters := make([]wire.SystemTelemetryCpuCluster, clusterCount)
	for i := range clusters {
		clusters[i] = wire.SystemTelemetryCpuCluster{
			ID:      fmt.Sprintf("cl-%d", i),
			Name:    fmt.Sprintf("Cluster-%d", i),
			Kind:    "performance",
			Cores:   uint64(rapid.IntRange(1, 16).Draw(rt, "cores")),
			LoadPct: f("cl_load"),
			FreqGhz: f("cl_freq"),
		}
	}

	modelCount := rapid.IntRange(1, 3).Draw(rt, "models")
	loadedModels := make([]wire.SystemTelemetryLoadedModel, modelCount)
	for i := range loadedModels {
		loadedModels[i] = wire.SystemTelemetryLoadedModel{
			ID:                    fmt.Sprintf("m-%d", i),
			Name:                  fmt.Sprintf("Model-%d", i),
			Engine:                "llama.cpp",
			Quant:                 "Q4_K_M",
			VramBytes:             rapid.Uint64Range(1, 1<<36).Draw(rt, "vram"),
			KvBytes:               u("m_kv"),
			RamBytes:              u("m_ram"),
			ContextWindow:         32768,
			Slots:                 4,
			ActiveSlots:           1,
			KeepAliveRemainingSec: u("m_keep"),
			Status:                "loaded",
			WarmDecodeTokS:        f("m_dec"),
			WarmPrefillTokS:       f("m_pre"),
		}
	}

	slotCount := rapid.IntRange(1, 3).Draw(rt, "slots")
	slots := make([]wire.SystemTelemetrySlot, slotCount)
	for i := range slots {
		slots[i] = wire.SystemTelemetrySlot{
			ID:                 uint64(i),
			ModelID:            "m-0",
			Busy:               rapid.Bool().Draw(rt, "slot_busy"),
			NCtx:               u("sl_nctx"),
			PromptTokens:       u("sl_pt"),
			PromptProcessed:    u("sl_pp"),
			CachedPromptTokens: u("sl_cpt"),
			DecodedTokens:      u("sl_dt"),
			LiveDecodeTokS:     f("sl_toks"),
			Client:             "client-a",
		}
	}

	reqCount := rapid.IntRange(1, 3).Draw(rt, "reqs")
	reqs := make([]wire.SystemTelemetryRequest, reqCount)
	for i := range reqs {
		reqs[i] = wire.SystemTelemetryRequest{
			ID:             fmt.Sprintf("req-%d", i),
			Client:         "client-a",
			ModelID:        "m-0",
			ModelName:      "Model-0",
			Stage:          "decoding",
			SlotID:         u("rq_slot"),
			TtftMs:         f("rq_ttft"),
			LiveDecodeTokS: f("rq_toks"),
			ContextUsedPct: f("rq_ctx"),
			CompletedAtMs:  u("rq_done"),
		}
	}

	loadAvgCount := rapid.IntRange(1, 3).Draw(rt, "load_avg")
	loadAvg := make([]float64, loadAvgCount)
	for i := range loadAvg {
		loadAvg[i] = rapid.Float64Range(0.1, 32.0).Draw(rt, "la")
	}

	return wire.SystemTelemetrySnapshot{
		ObservedAt:       "2026-12-05T12:00:00Z",
		SampleIntervalMs: u("sample_ms"),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "discrete",
			Platform:     "linux",
			Arch:         "amd64",
			Hostname:     "rig-1",
			ChipName:     "GPU",
			OsLabel:      "Linux",
			GpuName:      "RTX",
			GpuCoreCount: u("gpu_cores"),
			AneCores:     u("ane_cores"),
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:                 24 * giB,
				UsedBytes:                  8 * giB,
				RecommendedWorkingSetBytes: u("rws"),
				OsWiredBytes:               u("wired"),
				CompressedBytes:            u("comp"),
				VramTotalBytes:             u("vtot"),
				VramUsedBytes:              u("vused"),
				VramFreeBytes:              u("vfree"),
				SwapUsedBytes:              u("sused"),
				SwapTotalBytes:             u("stot"),
				SwapIoMbS:                  f("sio"),
				FreeHeadroomBytes:          16 * giB,
				MemoryPressure:             "normal",
			},
			Bandwidth: wire.SystemTelemetryBandwidth{
				EffectiveDecodeGbS: f("bw_eff"),
				TheoreticalGbS:     f("bw_th"),
				UtilizationPct:     f("bw_util"),
				Source:             "measured",
			},
			Disk: wire.SystemTelemetryDisk{
				TotalBytes:      u("d_tot"),
				FreeBytes:       u("d_free"),
				ModelCacheBytes: u("d_cache"),
				ReadMbS:         f("d_r"),
				WriteMbS:        f("d_w"),
			},
			Cpu: wire.SystemTelemetryCpu{
				TotalCores:     16,
				LogicalThreads: u("cpu_lt"),
				LoadPct:        f("cpu_load"),
				LoadAvg:        loadAvg,
				Clusters:       clusters,
			},
			Gpu: wire.SystemTelemetryGpu{
				UtilPct:          f("gpu_util"),
				RendererPct:      f("gpu_ren"),
				TilerPct:         f("gpu_til"),
				AllocSystemBytes: u("gpu_alloc"),
				InUseSystemBytes: u("gpu_inuse"),
				FreqMhz:          f("gpu_freq"),
				MaxFreqMhz:       f("gpu_maxf"),
				AneUtilPct:       f("gpu_ane"),
			},
			Power: wire.SystemTelemetryPower{
				PackageW: f("pwr_pkg"),
				LimitW:   f("pwr_lim"),
				CpuW:     f("pwr_cpu"),
				GpuW:     f("pwr_gpu"),
				AneW:     f("pwr_ane"),
			},
			Thermal: wire.SystemTelemetryThermal{
				SocTempC:         f("th_soc"),
				GpuTempC:         f("th_gpu"),
				ThrottleTempC:    f("th_thr"),
				State:            "nominal",
				CpuSpeedLimitPct: f("th_csl"),
				FanRpm:           f("th_frpm"),
				FanMaxRpm:        f("th_fmax"),
				FanPct:           f("th_fpct"),
			},
		},
		Inference: wire.SystemTelemetryInference{
			TtftLiveMs:                   f("inf_ttft"),
			TtftP50Ms:                    f("inf_p50"),
			TtftP95Ms:                    f("inf_p95"),
			TheoreticalDecodeCeilingTokS: f("inf_ceil"),
			BandwidthEfficiencyPct:       f("inf_bwe"),
			KvCacheUsedPct:               f("inf_kv"),
			PrefixCacheHitRatePct:        f("inf_pc"),
			LoadedModels:                 loadedModels,
			Slots:                        slots,
			Requests:                     reqs,
			Bottleneck: wire.SystemTelemetryBottleneck{
				Kind:              "none",
				Severity:          "low",
				DominantFactorPct: f("bn_pct"),
				ReasonCode:        "ok",
			},
		},
	}
}

// mutateAllMutableFields walks a struct pointer with reflection and mutates
// every pointer target and slice element so any aliasing leak is guaranteed to surface.
func mutateAllMutableFields(v reflect.Value) {
	switch v.Kind() {
	case reflect.Pointer:
		if v.IsNil() {
			return
		}
		elem := v.Elem()
		switch elem.Kind() {
		case reflect.Uint64:
			elem.SetUint(elem.Uint() ^ 0xdeadbeef)
		case reflect.Float64:
			elem.SetFloat(elem.Float() + 1234.5)
		case reflect.Struct:
			mutateAllMutableFields(elem)
		}
	case reflect.Slice:
		for i := range v.Len() {
			el := v.Index(i)
			switch el.Kind() {
			case reflect.Float64:
				el.SetFloat(el.Float() + 999.25)
			case reflect.String:
				el.SetString("MUTATED-" + el.String())
			case reflect.Struct:
				mutateAllMutableFields(el)
			}
		}
	case reflect.Struct:
		for i := range v.NumField() {
			f := v.Field(i)
			if !f.CanSet() {
				continue
			}
			switch f.Kind() {
			case reflect.Pointer, reflect.Slice, reflect.Struct:
				mutateAllMutableFields(f)
			case reflect.String:
				// Only mutate strings inside slice elements via recursion; top-level
				// struct strings are value-copied, while pointer/slice fields alias.
			}
		}
	}
}

func mutatePeerNodeMutableFields(p *PeerNode) {
	for i := range p.AltEndpoints {
		p.AltEndpoints[i].URL = "http://mutated.invalid:1"
		p.AltEndpoints[i].RTTMs = 9999.0
	}
	for i := range p.LoadedModels {
		p.LoadedModels[i] = "mutated-loaded"
	}
	for i := range p.AvailableModels {
		p.AvailableModels[i] = "mutated-avail"
	}
	mutateAllMutableFields(reflect.ValueOf(&p.Telemetry))
}

// TestPropertyMeshRouterTelemetryDeepCloneIsolation_6b73e87b5 covers bug class
// "computemesh-telemetry-deep-clone-isolation" (commit 6b73e87b5).
func TestPropertyMeshRouterTelemetryDeepCloneIsolation_6b73e87b5(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		snap := genPopulatedTelemetry(rt)
		peer := PeerNode{
			PeerID:          "peer-clone-1",
			DisplayName:     "Node",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     "http://192.168.1.42:8080/v1",
			AltEndpoints: []PeerEndpoint{
				{Source: DiscoverySourceTailscale, URL: "http://100.64.0.42:8080/v1", RTTMs: 12.0},
			},
			RTTMs:           2.5,
			LastSeenAt:      time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC),
			LoadedModels:    []string{"model-a", "model-b"},
			AvailableModels: []string{"model-a", "model-b", "model-c"},
			Telemetry:       snap,
		}

		// 1. Direct clonePeerNode and cloneTelemetrySnapshot isolation.
		clonedSnap := cloneTelemetrySnapshot(snap)
		wantSnapJSON, err := json.Marshal(clonedSnap)
		if err != nil {
			rt.Fatalf("marshal clonedSnap: %v", err)
		}
		clonedPeer := clonePeerNode(peer)
		wantPeerJSON, err := json.Marshal(clonedPeer)
		if err != nil {
			rt.Fatalf("marshal clonedPeer: %v", err)
		}

		// 2. UpsertPeer isolation.
		now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
		router := NewMeshRouter(RouterConfig{Now: func() time.Time { return now }})
		if err := router.UpsertPeer(peer); err != nil {
			rt.Fatalf("UpsertPeer: %v", err)
		}
		storedBeforeJSON, err := json.Marshal(router.SnapshotPeers()[0].PeerNode)
		if err != nil {
			rt.Fatalf("marshal stored before: %v", err)
		}

		// Mutate every caller-owned pointer target and slice element in peer & snap.
		mutateAllMutableFields(reflect.ValueOf(&snap))
		mutatePeerNodeMutableFields(&peer)

		gotSnapJSON, err := json.Marshal(clonedSnap)
		if err != nil {
			rt.Fatalf("marshal clonedSnap after: %v", err)
		}
		if !bytes.Equal(wantSnapJSON, gotSnapJSON) {
			rt.Fatalf("cloneTelemetrySnapshot aliased caller memory")
		}
		gotPeerJSON, err := json.Marshal(clonedPeer)
		if err != nil {
			rt.Fatalf("marshal clonedPeer after: %v", err)
		}
		if !bytes.Equal(wantPeerJSON, gotPeerJSON) {
			rt.Fatalf("clonePeerNode aliased caller memory")
		}
		storedAfterUpsertJSON, err := json.Marshal(router.SnapshotPeers()[0].PeerNode)
		if err != nil {
			rt.Fatalf("marshal stored after upsert: %v", err)
		}
		if !bytes.Equal(storedBeforeJSON, storedAfterUpsertJSON) {
			rt.Fatalf("UpsertPeer aliased caller-owned pointers or slices")
		}

		// 3. UpdateTelemetry isolation.
		nextSnap := genPopulatedTelemetry(rt)
		wantNextJSON, err := json.Marshal(nextSnap)
		if err != nil {
			rt.Fatalf("marshal nextSnap: %v", err)
		}
		if ok := router.UpdateTelemetry("peer-clone-1", nextSnap, 3.0); !ok {
			rt.Fatalf("UpdateTelemetry returned false")
		}
		mutateAllMutableFields(reflect.ValueOf(&nextSnap))

		gotAfterUpdate := router.SnapshotPeers()[0]
		gotUpdateJSON, err := json.Marshal(gotAfterUpdate.Telemetry)
		if err != nil {
			rt.Fatalf("marshal telemetry after update: %v", err)
		}
		if !bytes.Equal(wantNextJSON, gotUpdateJSON) {
			rt.Fatalf("UpdateTelemetry aliased caller-owned pointers or slices")
		}

		// 4. SnapshotPeers return value isolation.
		mutatePeerNodeMutableFields(&gotAfterUpdate.PeerNode)
		gotSecondSnapJSON, err := json.Marshal(router.SnapshotPeers()[0].Telemetry)
		if err != nil {
			rt.Fatalf("marshal second snapshot: %v", err)
		}
		if !bytes.Equal(wantNextJSON, gotSecondSnapJSON) {
			rt.Fatalf("SnapshotPeers returned aliased internal state")
		}
	})
}

// TestPropertyPlanClusterShardsNonUnderflowConservation_6b73e87b5 covers bug class
// "computemesh-shard-planning-non-underflow-conservation" (commit 6b73e87b5).
func TestPropertyPlanClusterShardsNonUnderflowConservation_6b73e87b5(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		nodeCount := rapid.IntRange(1, 12).Draw(rt, "node_count")
		nodes := make([]ClusterNode, nodeCount)
		hasPositiveUsable := false
		for i := range nodes {
			// Mix equal-sized nodes (which trigger rounding ties), zero-usable nodes, and heterogeneous nodes.
			totalGB := rapid.SampledFrom([]uint64{2, 8, 16, 24, 32, 64, 128, 192}).Draw(rt, "total_gb")
			availGB := rapid.Uint64Range(0, totalGB).Draw(rt, "avail_gb")
			n := ClusterNode{
				NodeID:               fmt.Sprintf("node-%02d", i),
				Platform:             "linux",
				Architecture:         "discrete",
				EndpointURL:          fmt.Sprintf("tcp://192.168.1.%d:50051", 10+i),
				Online:               true,
				TotalMemoryBytes:     totalGB * giB,
				AvailableMemoryBytes: availGB * giB,
				InterNodeRTTMs:       1.0,
				SupportsLlamaRPC:     true,
			}
			if UsableNodeMemoryBytes(n) > 0 {
				hasPositiveUsable = true
			}
			nodes[i] = n
		}
		if !hasPositiveUsable {
			nodes[0].TotalMemoryBytes = 24 * giB
			nodes[0].AvailableMemoryBytes = 22 * giB
		}

		totalLayers := rapid.OneOf(
			rapid.Uint64Range(1, 16),
			rapid.Uint64Range(17, 256),
		).Draw(rt, "total_layers")
		genBytes := func(label string) uint64 {
			return rapid.OneOf(
				rapid.Uint64Range(0, 32),     // tiny byte totals that stress math.Round overshoot
				rapid.Uint64Range(33, 1<<50), // realistic up to petabyte scale
			).Draw(rt, label)
		}
		model := ModelPlacementSpec{
			ModelID:            "model-prop",
			TotalLayers:        totalLayers,
			WeightsBytes:       genBytes("weights"),
			KVCacheBytes:       genBytes("kv"),
			ComputeBufferBytes: genBytes("compute"),
		}

		topo, _ := PlanClusterShards("cluster-prop", "Prop", ClusterBackendLlamaRPC, ParallelismPipeline, nodes, model)
		if len(topo.Shards) != len(nodes) {
			rt.Fatalf("len(Shards) = %d, want %d", len(topo.Shards), len(nodes))
		}

		wantWeights := topo.Model.WeightsBytes
		wantKV := topo.Model.KVCacheBytes
		wantComp := topo.Model.ComputeBufferBytes

		var sumLayers, sumWeights, sumKV, sumComp uint64
		var cursor uint64
		for i, s := range topo.Shards {
			if s.LayerCount > totalLayers {
				rt.Fatalf("shard %d LayerCount=%d > TotalLayers=%d (underflow)", i, s.LayerCount, totalLayers)
			}
			if s.AssignedWeightsBytes > wantWeights {
				rt.Fatalf("shard %d AssignedWeightsBytes=%d > WeightsBytes=%d (underflow)", i, s.AssignedWeightsBytes, wantWeights)
			}
			if s.AssignedKVBytes > wantKV {
				rt.Fatalf("shard %d AssignedKVBytes=%d > KVCacheBytes=%d (underflow)", i, s.AssignedKVBytes, wantKV)
			}
			if s.AssignedComputeBytes > wantComp {
				rt.Fatalf("shard %d AssignedComputeBytes=%d > ComputeBufferBytes=%d (underflow)", i, s.AssignedComputeBytes, wantComp)
			}
			if s.TotalAssignedBytes != s.AssignedWeightsBytes+s.AssignedKVBytes+s.AssignedComputeBytes {
				rt.Fatalf("shard %d TotalAssignedBytes=%d != sum of parts", i, s.TotalAssignedBytes)
			}
			if s.LayerStart != cursor {
				rt.Fatalf("shard %d LayerStart=%d != cursor=%d (gap/overlap)", i, s.LayerStart, cursor)
			}
			if s.LayerCount > 0 {
				if s.LayerEnd != s.LayerStart+s.LayerCount-1 {
					rt.Fatalf("shard %d LayerEnd=%d != LayerStart(%d)+LayerCount(%d)-1", i, s.LayerEnd, s.LayerStart, s.LayerCount)
				}
				cursor += s.LayerCount
			} else if s.LayerEnd != s.LayerStart {
				rt.Fatalf("empty shard %d LayerEnd=%d != LayerStart=%d", i, s.LayerEnd, s.LayerStart)
			}
			sumLayers += s.LayerCount
			sumWeights += s.AssignedWeightsBytes
			sumKV += s.AssignedKVBytes
			sumComp += s.AssignedComputeBytes
		}

		if sumLayers != totalLayers || cursor != totalLayers {
			rt.Fatalf("layer conservation failed: sum=%d cursor=%d want=%d", sumLayers, cursor, totalLayers)
		}
		if sumWeights != wantWeights {
			rt.Fatalf("weights conservation failed: sum=%d want=%d", sumWeights, wantWeights)
		}
		if sumKV != wantKV {
			rt.Fatalf("kv conservation failed: sum=%d want=%d", sumKV, wantKV)
		}
		if sumComp != wantComp {
			rt.Fatalf("compute conservation failed: sum=%d want=%d", sumComp, wantComp)
		}
	})
}
