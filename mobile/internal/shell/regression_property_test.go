package shell

import (
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/deeplink"
	"github.com/oldwinter/linger/mobile/internal/state"
	"pgregory.net/rapid"
)

// Covers commit: 5ccb4a28c
// Bug class:
// - shell-cross-host-deferred-deeplink-routing

func TestProperty_ShellCrossHostDeferredDeeplinkRouting_5ccb4a28c(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		store := state.NewAppStore(state.Options{ConfigStore: cfg})
		defer store.Disconnect()

		sh := New(store, nil)
		defer sh.Close()

		// Build a valid lingerx:// URI across deep-link kinds.
		kind := rapid.IntRange(0, 3).Draw(t, "kind")
		targetHostID := rapid.SampledFrom([]string{"host_a", "host_b"}).Draw(t, "target_host")
		var uri string
		switch kind {
		case 0:
			uri = deeplink.BuildApprovalURI("dec_1", "room_1", targetHostID, "")
		case 1:
			uri = deeplink.BuildTalkURI(targetHostID, "check status", "widget")
		case 2:
			uri = deeplink.BuildRoomURI("room_1", targetHostID, "")
		case 3:
			uri = deeplink.BuildBriefingSessionURI("brief_1", targetHostID)
		}
		if _, err := deeplink.Parse(uri); err != nil {
			t.Fatalf("generated invalid uri %q: %v", uri, err)
		}

		// Arm deferred state directly to test all consumeReadyDeferredDeepLink gating predicates.
		// Avoid the exact 20.000s wall-clock boundary where 1us of execution flips > 20s.
		expired := rapid.Bool().Draw(t, "expired")
		var ageSec int
		if expired {
			ageSec = rapid.IntRange(21, 60).Draw(t, "age_sec_expired")
		} else {
			ageSec = rapid.IntRange(0, 18).Draw(t, "age_sec_fresh")
		}
		hasActiveHost := rapid.Bool().Draw(t, "has_active_host")
		activeHostID := rapid.SampledFrom([]string{"host_a", "host_b", "host_other"}).Draw(t, "active_host")
		phase := rapid.SampledFrom([]state.ConnectionPhase{
			state.PhaseDisconnected,
			state.PhaseConnecting,
			state.PhaseConnected,
			state.PhaseReconnecting,
			state.PhaseExpired,
		}).Draw(t, "phase")
		tenantID := rapid.SampledFrom([]string{"", "ten_1"}).Draw(t, "tenant_id")

		sh.mu.Lock()
		sh.deferredDeepLink = uri
		sh.deferredHostID = targetHostID
		sh.deferredAt = time.Now().Add(-time.Duration(ageSec) * time.Second)
		sh.mu.Unlock()

		snap := state.Snapshot{
			Phase:    phase,
			TenantID: tenantID,
		}
		if hasActiveHost {
			h := config.HostProfile{ID: activeHostID}
			snap.ActiveHost = &h
		}

		got := sh.consumeReadyDeferredDeepLink(snap)

		ready := !expired &&
			hasActiveHost &&
			activeHostID == targetHostID &&
			phase != state.PhaseConnecting &&
			!(phase == state.PhaseConnected && tenantID == "")

		if expired {
			if got != "" {
				t.Fatalf("expired deferred link (age=%ds) should not dispatch, got %q", ageSec, got)
			}
			// Expired link must also be cleared so subsequent ready snapshots don't revive it.
			sh.mu.Lock()
			rem := sh.deferredDeepLink
			sh.mu.Unlock()
			if rem != "" {
				t.Fatalf("expired deferred link was not cleared: %q", rem)
			}
		} else if ready {
			if got != uri {
				t.Fatalf("ready snapshot (host=%s phase=%s tenant=%q age=%ds) returned %q, want %q",
					activeHostID, phase, tenantID, ageSec, got, uri)
			}
			// Consume-at-most-once invariant: calling again must return "".
			if again := sh.consumeReadyDeferredDeepLink(snap); again != "" {
				t.Fatalf("deferred link consumed twice: second call returned %q", again)
			}
		} else {
			if got != "" {
				t.Fatalf("unready snapshot (hasHost=%v host=%s target=%s phase=%s tenant=%q age=%ds) dispatched %q",
					hasActiveHost, activeHostID, targetHostID, phase, tenantID, ageSec, got)
			}
			// Unready (non-expired) link must remain queued until ready!
			if ageSec < 19 {
				sh.mu.Lock()
				rem := sh.deferredDeepLink
				sh.mu.Unlock()
				if rem != uri {
					t.Fatalf("unready non-expired deferred link was prematurely cleared")
				}
			}
		}

		// Unknown host in HandleDeepLink must clear any prior deferred link and return false.
		sh.mu.Lock()
		sh.deferredDeepLink = uri
		sh.deferredHostID = targetHostID
		sh.deferredAt = time.Now()
		sh.mu.Unlock()
		unknownURI := deeplink.BuildRoomURI("room_1", "unknown_host_xyz", "")
		if sh.HandleDeepLink(unknownURI) {
			t.Fatalf("HandleDeepLink with unknown host returned true")
		}
		sh.mu.Lock()
		remAfterUnknown := sh.deferredDeepLink
		sh.mu.Unlock()
		if remAfterUnknown != "" {
			t.Fatalf("HandleDeepLink with unknown host left stale deferred link %q", remAfterUnknown)
		}
	})
}
