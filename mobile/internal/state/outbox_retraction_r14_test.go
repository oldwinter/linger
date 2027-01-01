package state

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

// TestV2R14_1ImmediateRenewalOnReconnectUpdatesOrForgetsOfflineProof verifies
// R14-F1: when GET /v0/me synchronously rotates the session cookie on reconnect,
// (a) accept (/tenants 200) updates offline proof from old -> new, and
// (b) deny_tenants (/tenants 403, both warm and cold start) forgets the stale
// old offline proof without publishing proof for new.
func TestV2R14_1ImmediateRenewalOnReconnectUpdatesOrForgetsOfflineProof(t *testing.T) {
	t.Parallel()

	modes := []string{"accept", "deny_tenants", "cold_start_deny_tenants"}
	for _, mode := range modes {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", mode, iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				newCookie := fmt.Sprintf("new_cookie_r14_1_%s_%d", mode, iter)
				ctrl := &r12ProxyControls{}
				ctrl.registerSynthetic(newCookie)
				proxy := newR12DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				cfgStore := config.NewStore(rawPrefs, rawSecrets)
				dataDir := t.TempDir()
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
				closed := false
				t.Cleanup(func() {
					if !closed {
						st.Close()
					}
				})

				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()

				activeHost, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true)
				if err != nil {
					t.Fatalf("LoginDirect: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				oldCookie, err := cfgStore.LoadSecret(activeHost.ID)
				if err != nil || oldCookie == "" {
					t.Fatalf("LoadSecret old: tok=%q err=%v", oldCookie, err)
				}

				if mode == "cold_start_deny_tenants" {
					st.Close()
					closed = true
					cfgStore = config.NewStore(rawPrefs, rawSecrets)
					st = NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
					closed = false
				} else {
					st.Disconnect()
				}

				ctrl.armMeRenewal(newCookie)
				if mode != "accept" {
					ctrl.failTenants403.Store(true)
				}
				connectErr := st.ConnectHost(ctx, activeHost.ID)
				if mode == "accept" {
					if connectErr != nil {
						t.Fatalf("ConnectHost reconnect: %v", connectErr)
					}
					waitInitialConnectSettled(t, ctx, st)
				} else {
					if connectErr == nil {
						t.Fatal("expected ConnectHost reconnect to return 403 error on deny_tenants")
					}
					if st.Snapshot().Phase != PhaseExpired {
						t.Fatalf("expected PhaseExpired after /tenants 403, got %v", st.Snapshot().Phase)
					}
					ctrl.failTenants403.Store(false)
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != newCookie {
					t.Fatalf("R14-F1 (%s iter %d): reopened secret = %q (err=%v), want %q",
						mode, iter, savedTok, err, newCookie)
				}
				reopenedHost, ok := reopened.Host(activeHost.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				oldOK := reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(oldCookie, nil))
				newOK := reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(newCookie, nil))
				if mode == "accept" {
					if oldOK || !newOK {
						t.Fatalf("R14-F1 (accept iter %d) regression: CanResumeWorkspace old=%v new=%v, want old=false new=true",
							iter, oldOK, newOK)
					}
				} else {
					if oldOK || newOK {
						t.Fatalf("R14-F1 (%s iter %d) regression: CanResumeWorkspace old=%v new=%v, want old=false new=false",
							mode, iter, oldOK, newOK)
					}
				}
			})
		}
	}
}

// TestV2R14_2InterruptedTokenRotationAfterSaveSecretReconnectsWithRotatedToken
// verifies R14-F2: when RotateActiveToken succeeds writing the rotated token to
// SecretsBackend and is then interrupted by Disconnect() or ctx cancel,
// persistedSecretByHost and workspace proof advance so subsequent ConnectHost
// authenticates with the rotated token (never 401 with the obsolete token).
func TestV2R14_2InterruptedTokenRotationAfterSaveSecretReconnectsWithRotatedToken(t *testing.T) {
	t.Parallel()

	for _, interruptMode := range []string{"disconnect", "cancel"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", interruptMode, iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(true)
				if err != nil {
					t.Fatalf("NewFakeServer(tls): %v", err)
				}
				t.Cleanup(srv.Close)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				secrets := &r13SecretsBackend{inner: rawSecrets}
				cfgStore := config.NewStore(rawPrefs, secrets)
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				closed := false
				t.Cleanup(func() {
					if !closed {
						st.Close()
					}
				})

				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()

				prof, err := st.PairWithPIN(ctx, srv.URL, srv.PairPIN, srv.Fingerprint, false)
				if err != nil {
					t.Fatalf("PairWithPIN: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				sseDeadline := time.Now().Add(5 * time.Second)
				for st.Snapshot().SSEState != realtime.StateConnected && time.Now().Before(sseDeadline) {
					time.Sleep(5 * time.Millisecond)
				}
				if got := st.Snapshot().SSEState; got != realtime.StateConnected {
					t.Fatalf("SSE did not connect before RotateActiveToken: %s", got)
				}
				oldTok, err := cfgStore.LoadSecret(prof.ID)
				if err != nil || oldTok == "" {
					t.Fatalf("LoadSecret old: tok=%q err=%v", oldTok, err)
				}

				rotCtx, rotCancel := context.WithCancel(ctx)
				defer rotCancel()

				var (
					interrupted atomic.Bool
					rotatedTok  atomic.Value
				)
				secrets.mu.Lock()
				secrets.onAfterSet = func(key string, val []byte) {
					tok := string(val)
					if strings.HasSuffix(key, ":credential") && strings.HasSuffix(tok, "_rot") && interrupted.CompareAndSwap(false, true) {
						rotatedTok.Store(tok)
						if interruptMode == "disconnect" {
							st.Disconnect()
						} else {
							rotCancel()
						}
					}
				}
				secrets.mu.Unlock()

				rotErr := st.RotateActiveToken(rotCtx)
				if !errors.Is(rotErr, context.Canceled) {
					t.Fatalf("expected interrupted RotateActiveToken to return context.Canceled, got %v", rotErr)
				}
				if !interrupted.Load() {
					t.Fatal("precondition: expected onAfterSet interrupt hook to fire")
				}
				wantRotTok, _ := rotatedTok.Load().(string)
				if wantRotTok == "" || wantRotTok == oldTok {
					t.Fatalf("expected distinct rotated token, got %q (old=%q)", wantRotTok, oldTok)
				}

				// Reconnect MUST send wantRotTok and succeed without 401!
				if err := st.ConnectHost(ctx, prof.ID); err != nil {
					t.Fatalf("R14-F2 (%s iter %d) regression: ConnectHost failed after interrupted rotation: %v",
						interruptMode, iter, err)
				}
				waitInitialConnectSettled(t, ctx, st)
				if st.Snapshot().Phase == PhaseExpired || !st.OutboxSession().Verified {
					t.Fatalf("R14-F2 (%s iter %d) regression: reconnect did not verify with rotated token (phase=%s verified=%v)",
						interruptMode, iter, st.Snapshot().Phase, st.OutboxSession().Verified)
				}
				st.mu.RLock()
				liveTok := ""
				if st.client != nil {
					liveTok = st.client.Token()
				}
				st.mu.RUnlock()
				if liveTok != wantRotTok {
					t.Fatalf("R14-F2 (%s iter %d) regression: reconnect client token = %q, want %q (old=%q)",
						interruptMode, iter, liveTok, wantRotTok, oldTok)
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(prof.ID)
				if err != nil || savedTok != wantRotTok {
					t.Fatalf("R14-F2 (%s iter %d): reopened secret = %q (err=%v), want %q",
						interruptMode, iter, savedTok, err, wantRotTok)
				}
				reopenedHost, ok := reopened.Host(prof.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(wantRotTok, nil)) {
					t.Fatalf("R14-F2 (%s iter %d): CanResumeWorkspace rejected rotated token", interruptMode, iter)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(oldTok, nil)) {
					t.Fatalf("R14-F2 (%s iter %d): CanResumeWorkspace accepted obsolete token", interruptMode, iter)
				}
			})
		}
	}
}

// TestV2R14_3RepeatedRelayAndPinPairingsRetireReplacedHostMetadata verifies
// R14-F3: repeating PairWithRelayURI 4x or PairWithPIN 4x for the same host
// retains strictly 1 live metadata entry across all per-host maps and
// UnpairHost purges all entries to 0.
func TestV2R14_3RepeatedRelayAndPinPairingsRetireReplacedHostMetadata(t *testing.T) {
	t.Parallel()

	assertCleanUnpair := func(t *testing.T, label string, st *AppStore) {
		t.Helper()
		st.mu.RLock()
		nSecrets := len(st.persistedSecretByHost)
		nProofs := len(st.persistedProofKeyByHost)
		nMinVGen := len(st.minValidVerifiedGenByHost)
		nMinEpoch := len(st.minValidAuthEpochByHost)
		nLastVGen := len(st.lastVerifiedGenByHost)
		nWriteSeq := len(st.secretWriteSeqByHost)
		nRepairs := len(st.pendingSecretRepairs)
		nVHosts := len(st.verifiedProofHost)
		nVKeys := len(st.verifiedProofKey)
		nVToks := len(st.verifiedProofToken)
		st.mu.RUnlock()
		if nSecrets != 0 || nProofs != 0 || nMinVGen != 0 || nMinEpoch != 0 || nLastVGen != 0 ||
			nWriteSeq != 0 || nRepairs != 0 || nVHosts != 0 || nVKeys != 0 || nVToks != 0 {
			t.Fatalf("R14-F3 (%s) regression: lingering host state after UnpairHost: secrets=%d proofs=%d minVGen=%d minEpoch=%d lastVGen=%d writeSeq=%d repairs=%d vHosts=%d vKeys=%d vToks=%d",
				label, nSecrets, nProofs, nMinVGen, nMinEpoch, nLastVGen, nWriteSeq, nRepairs, nVHosts, nVKeys, nVToks)
		}
	}

	t.Run("relay_4x_and_unpair", func(t *testing.T) {
		t.Parallel()
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
				t.Parallel()

				hostKey, err := relaytransport.GenerateKeyPair()
				if err != nil {
					t.Fatalf("GenerateKeyPair: %v", err)
				}
				gw := &pendingTestGateway{
					key:        hostKey,
					approved:   true,
					apiHandler: testTeamHubMux(0),
				}
				srv := gw.start(t)
				wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

				pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
					Name:    "Studio Mac",
					HostKey: relaytransport.EncodeKey(hostKey.Public),
					Invite:  fmt.Sprintf("inv_r14_3_%d", iter),
					LAN:     []string{wsURL},
				})
				if err != nil {
					t.Fatalf("FormatRelayPairingURI: %v", err)
				}

				cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				t.Cleanup(st.Close)

				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()

				var (
					hostID   string
					addedAts = map[int64]bool{}
				)
				for pairIdx := 1; pairIdx <= 4; pairIdx++ {
					time.Sleep(time.Millisecond)
					prof, err := st.PairWithRelayURI(ctx, pairURI)
					if err != nil {
						t.Fatalf("PairWithRelayURI #%d: %v", pairIdx, err)
					}
					verifyDeadline := time.Now().Add(5 * time.Second)
					for !st.OutboxSession().Verified && time.Now().Before(verifyDeadline) {
						time.Sleep(5 * time.Millisecond)
					}
					if !st.OutboxSession().Verified {
						t.Fatalf("PairWithRelayURI #%d did not reach Verified=true (phase=%s)", pairIdx, st.Snapshot().Phase)
					}
					if hostID == "" {
						hostID = prof.ID
					} else if prof.ID != hostID {
						t.Fatalf("expected same relay hostID %q, got %q", hostID, prof.ID)
					}
					addedAts[prof.AddedAt.UTC().UnixNano()] = true

					st.mu.RLock()
					nProofs := len(st.persistedProofKeyByHost)
					nLastVGen := len(st.lastVerifiedGenByHost)
					nVHosts := len(st.verifiedProofHost)
					nVKeys := len(st.verifiedProofKey)
					st.mu.RUnlock()
					if nProofs != 1 || nLastVGen != 1 || nVHosts != 1 || nVKeys != 1 {
						t.Fatalf("R14-F3 (relay iter %d pair %d) regression: retained stale metadata proofs=%d lastVerified=%d vHosts=%d vKeys=%d, want all 1",
							iter, pairIdx, nProofs, nLastVGen, nVHosts, nVKeys)
					}
				}
				if len(addedAts) != 4 {
					t.Fatalf("precondition: expected 4 distinct relay AddedAt values, got %d", len(addedAts))
				}

				if err := st.UnpairHost(ctx, hostID); err != nil {
					t.Fatalf("UnpairHost relay: %v", err)
				}
				assertCleanUnpair(t, fmt.Sprintf("relay iter %d", iter), st)
			})
		}
	})

	t.Run("pin_4x_and_unpair", func(t *testing.T) {
		t.Parallel()
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(true)
				if err != nil {
					t.Fatalf("NewFakeServer(tls): %v", err)
				}
				t.Cleanup(srv.Close)

				cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				t.Cleanup(st.Close)

				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()

				var (
					hostID   string
					addedAts = map[int64]bool{}
				)
				for pairIdx := 1; pairIdx <= 4; pairIdx++ {
					time.Sleep(time.Millisecond)
					prof, err := st.PairWithPIN(ctx, srv.URL, srv.PairPIN, srv.Fingerprint, false)
					if err != nil {
						t.Fatalf("PairWithPIN #%d: %v", pairIdx, err)
					}
					waitInitialConnectSettled(t, ctx, st)
					if hostID == "" {
						hostID = prof.ID
					} else if prof.ID != hostID {
						t.Fatalf("expected same PIN hostID %q, got %q", hostID, prof.ID)
					}
					addedAts[prof.AddedAt.UTC().UnixNano()] = true

					st.mu.RLock()
					nSecrets := len(st.persistedSecretByHost)
					nProofs := len(st.persistedProofKeyByHost)
					nLastVGen := len(st.lastVerifiedGenByHost)
					nVHosts := len(st.verifiedProofHost)
					st.mu.RUnlock()
					if nSecrets != 1 || nProofs != 1 || nLastVGen != 1 || nVHosts != 1 {
						t.Fatalf("R14-F3 (pin iter %d pair %d) regression: retained stale metadata secrets=%d proofs=%d lastVerified=%d vHosts=%d, want all 1",
							iter, pairIdx, nSecrets, nProofs, nLastVGen, nVHosts)
					}
				}
				if len(addedAts) != 4 {
					t.Fatalf("precondition: expected 4 distinct PIN AddedAt values, got %d", len(addedAts))
				}

				if err := st.UnpairHost(ctx, hostID); err != nil {
					t.Fatalf("UnpairHost PIN: %v", err)
				}
				assertCleanUnpair(t, fmt.Sprintf("pin iter %d", iter), st)
			})
		}
	})
}

// TestV2R14_4CloseAndConnectRetryPendingRepairAfterJoinedActiveOwnerFails
// verifies R14-F4: when Close() or ConnectHost() joins an active compensating
// repair owner whose attempt fails and leaves pendingSecretRepairs non-empty,
// the joined caller claims ownership and executes a fresh synchronous repair
// pass before returning so disk secret and proof stay strictly in sync.
func TestV2R14_4CloseAndConnectRetryPendingRepairAfterJoinedActiveOwnerFails(t *testing.T) {
	t.Parallel()

	for _, joinMode := range []string{"close_joins_failing_owner", "connect_joins_failing_owner"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", joinMode, iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				staleCookie := fmt.Sprintf("stale_varB_r14_4_%s_%d", joinMode, iter)
				ctrl := &r12ProxyControls{routinesTok: staleCookie}
				ctrl.routinesOnce.Store(true)
				ctrl.registerSynthetic(staleCookie)
				proxy := newR12DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				secrets := &r13SecretsBackend{inner: rawSecrets}
				cfgStore := config.NewStore(rawPrefs, secrets)
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				closed := false

				setEntered := make(chan struct{})
				releaseSet := make(chan struct{})
				freeSet := sync.OnceFunc(func() { close(releaseSet) })

				attempt2Entered := make(chan struct{})
				releaseAttempt2 := make(chan struct{})
				freeAttempt2 := sync.OnceFunc(func() { close(releaseAttempt2) })

				t.Cleanup(func() {
					freeSet()
					freeAttempt2()
					if !closed {
						st.Close()
					}
				})

				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()

				activeHost, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true)
				if err != nil {
					t.Fatalf("LoginDirect: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				origTok, err := cfgStore.LoadSecret(activeHost.ID)
				if err != nil || origTok == "" {
					t.Fatalf("LoadSecret orig: tok=%q err=%v", origTok, err)
				}

				st.mu.RLock()
				client := st.client
				st.mu.RUnlock()

				var (
					blockStaleOnce atomic.Bool
					repairAttempts atomic.Int32
				)
				blockStaleOnce.Store(true)

				secrets.mu.Lock()
				secrets.onBeforeSet = func(key string, val []byte) error {
					if !strings.HasSuffix(key, ":credential") {
						return nil
					}
					tok := string(val)
					if tok == staleCookie && blockStaleOnce.CompareAndSwap(true, false) {
						close(setEntered)
						<-releaseSet
						return nil
					}
					if tok == origTok {
						n := repairAttempts.Add(1)
						switch n {
						case 1:
							return errors.New("simulated transient repair failure #1")
						case 2:
							close(attempt2Entered)
							<-releaseAttempt2
							return errors.New("simulated transient repair failure #2")
						default:
							return nil
						}
					}
					return nil
				}
				secrets.mu.Unlock()

				// 1. Trigger renewal and pause inside SecretsBackend.Set(staleCookie).
				ctrl.renewRoutines.Store(true)
				routinesDone := make(chan struct{})
				go func() {
					defer close(routinesDone)
					_, _, _ = st.RoomRoutines(ctx, client, "room_general", true)
				}()
				select {
				case <-setEntered:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for SecretsBackend.Set(staleCookie)")
				}

				// 2. Expire and rebind while staleCookie write is paused.
				triggerR12Expiry(t, ctx, st, ctrl, "me_401")
				if err := st.RefreshActiveHost(ctx); err != nil {
					t.Fatalf("rebind RefreshActiveHost: %v", err)
				}
				if !st.OutboxSession().Verified {
					t.Fatal("expected Verified=true after rebind")
				}

				// 3. Release staleCookie write -> active owner fails attempt #1 and blocks in attempt #2!
				freeSet()
				select {
				case <-attempt2Entered:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for active repair owner to enter attempt #2")
				}

				// 4. Launch Close() or ConnectHost() while active owner holds repair ownership in attempt #2.
				joinDone := make(chan error, 1)
				if joinMode == "close_joins_failing_owner" {
					go func() {
						st.Close()
						joinDone <- nil
					}()
					// Wait until Close() has marked closed & disconnected and is joining the active owner.
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						st.mu.RLock()
						ready := st.closed && st.phase == PhaseDisconnected
						st.mu.RUnlock()
						if ready {
							break
						}
						time.Sleep(time.Millisecond)
					}
					// Confirm Close() has NOT returned early while active repair owner is still running.
					select {
					case <-joinDone:
						t.Fatalf("R14-F4 (%s iter %d) regression: Close() returned before active repair owner exited", joinMode, iter)
					case <-time.After(15 * time.Millisecond):
					}
				} else {
					go func() {
						joinDone <- st.ConnectHost(ctx, activeHost.ID)
					}()
					// Confirm ConnectHost() is waiting on active repair owner before proceeding.
					select {
					case err := <-joinDone:
						t.Fatalf("R14-F4 (%s iter %d) regression: ConnectHost() returned early (err=%v) while active repair owner held repair", joinMode, iter, err)
					case <-time.After(15 * time.Millisecond):
					}
				}

				// 5. Release attempt #2 so active owner fails and leaves pending=1, exiting.
				//    Joined Close()/ConnectHost() MUST wake, claim ownership, and succeed on attempt #3!
				freeAttempt2()

				select {
				case err := <-joinDone:
					if err != nil {
						t.Fatalf("%s returned error: %v", joinMode, err)
					}
				case <-time.After(5 * time.Second):
					t.Fatalf("timed out waiting for %s to finish", joinMode)
				}
				if joinMode == "close_joins_failing_owner" {
					closed = true
				}
				select {
				case <-routinesDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining RoomRoutines")
				}

				if got := repairAttempts.Load(); got < 3 {
					t.Fatalf("R14-F4 (%s iter %d) regression: repairAttempts=%d, want >=3 (joined caller did not retry after failing active owner)",
						joinMode, iter, got)
				}
				st.mu.RLock()
				pendingLeft := len(st.pendingSecretRepairs)
				flushActive := st.secretFlushActive
				st.mu.RUnlock()
				if pendingLeft != 0 || flushActive {
					t.Fatalf("R14-F4 (%s iter %d) regression: pending=%d active=%v, want pending=0 active=false",
						joinMode, iter, pendingLeft, flushActive)
				}

				if !closed {
					waitInitialConnectSettled(t, ctx, st)
					st.Close()
					closed = true
				}

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != origTok {
					t.Fatalf("R14-F4 (%s iter %d) regression: reopened secret = %q (err=%v), want %q (stale=%q)",
						joinMode, iter, savedTok, err, origTok, staleCookie)
				}
				reopenedHost, ok := reopened.Host(activeHost.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
					t.Fatalf("R14-F4 (%s iter %d) regression: CanResumeWorkspace rejected origTok", joinMode, iter)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
					t.Fatalf("R14-F4 (%s iter %d) regression: CanResumeWorkspace accepted staleCookie", joinMode, iter)
				}
			})
		}
	}
}
