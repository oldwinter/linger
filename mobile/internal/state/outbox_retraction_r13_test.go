package state

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type r13SecretsBackend struct {
	inner       config.SecretsBackend
	mu          sync.Mutex
	onBeforeGet func(key string)
	onAfterGet  func(key string, val []byte, err error)
	onBeforeSet func(key string, val []byte) error
	onAfterSet  func(key string, val []byte)
}

func (b *r13SecretsBackend) Delete(key string) error { return b.inner.Delete(key) }

func (b *r13SecretsBackend) Get(key string) ([]byte, error) {
	b.mu.Lock()
	before := b.onBeforeGet
	after := b.onAfterGet
	b.mu.Unlock()
	if before != nil {
		before(key)
	}
	val, err := b.inner.Get(key)
	if after != nil {
		after(key, append([]byte(nil), val...), err)
	}
	return val, err
}

func (b *r13SecretsBackend) Set(key string, val []byte) error {
	b.mu.Lock()
	before := b.onBeforeSet
	after := b.onAfterSet
	b.mu.Unlock()
	if before != nil {
		if err := before(key, append([]byte(nil), val...)); err != nil {
			return err
		}
	}
	if err := b.inner.Set(key, val); err != nil {
		return err
	}
	if after != nil {
		after(key, append([]byte(nil), val...))
	}
	return nil
}

type r13HoldRoutinesProxy struct {
	*r12ProxyControls
	holdNoCookie     atomic.Bool
	holdNoCookieOnce atomic.Bool
	noCookieHeaders  chan struct{}
	noCookieRelease  chan struct{}
}

func newR13DirectProxy(t *testing.T, srv *testutil.FakeServer, ctrl *r13HoldRoutinesProxy) *httptest.Server {
	t.Helper()
	base := srv.Server.Config.Handler
	srv.Server.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
			ctrl.acceptedMu.Lock()
			isSynthetic := ctrl.accepted[c.Value]
			ctrl.acceptedMu.Unlock()
			if isSynthetic {
				ctrl.origCookieMu.Lock()
				valid := ctrl.origCookie
				ctrl.origCookieMu.Unlock()
				if valid != "" {
					r = r.Clone(r.Context())
					r.Header.Set("Cookie", api.SessionCookieName+"="+valid)
				}
			} else {
				ctrl.origCookieMu.Lock()
				ctrl.origCookie = c.Value
				ctrl.origCookieMu.Unlock()
			}
		}
		switch {
		case ctrl.failMe401.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
			return
		case ctrl.failTenants403.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"forbidden"}}`))
			return
		case ctrl.holdNoCookie.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && ctrl.holdNoCookieOnce.CompareAndSwap(true, false):
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			close(ctrl.noCookieHeaders)
			select {
			case <-ctrl.noCookieRelease:
			case <-r.Context().Done():
				return
			}
			_, _ = w.Write([]byte(`{"items":[]}`))
			return
		case ctrl.renewRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && ctrl.routinesOnce.CompareAndSwap(true, false):
			http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: ctrl.routinesTok, Path: "/"})
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"items":[]}`))
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			ctrl.renewMeMu.Lock()
			armed := ctrl.renewMeArmed
			tok := ctrl.renewMeTok
			if armed {
				ctrl.renewMeArmed = false
			}
			ctrl.renewMeMu.Unlock()
			if armed && tok != "" {
				http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: tok, Path: "/"})
			}
		}
		base.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)
	return proxy
}

// TestV2R13_1DeferredMeRenewalAcrossDisconnectAndReconnectUpdatesLiveWorkspaceKeyFor401
// verifies P1 #1: holding RoomRoutines across expiry, deferred /me renewal 1,
// Disconnect(), and same-host reconnect updates live vGen2's s.workspaceKey
// when op1 drains, so a subsequent 401 on vGen2 clears renew1's proof cleanly.
func TestV2R13_1DeferredMeRenewalAcrossDisconnectAndReconnectUpdatesLiveWorkspaceKeyFor401(t *testing.T) {
	t.Parallel()

	for _, expireMode := range []string{"me_401", "tenants_403"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", expireMode, iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				renew1 := fmt.Sprintf("renew1_r13_1_%s_%d", expireMode, iter)
				headersDone := make(chan struct{})
				releaseBody := make(chan struct{})
				freeBody := sync.OnceFunc(func() { close(releaseBody) })
				t.Cleanup(freeBody)

				ctrl := &r13HoldRoutinesProxy{
					r12ProxyControls: &r12ProxyControls{},
					noCookieHeaders:  headersDone,
					noCookieRelease:  releaseBody,
				}
				ctrl.holdNoCookieOnce.Store(true)
				ctrl.registerSynthetic(renew1)
				proxy := newR13DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				cfgStore := config.NewStore(rawPrefs, rawSecrets)
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				closed := false
				t.Cleanup(func() {
					freeBody()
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
				client1 := st.client
				st.mu.RUnlock()

				// 1. Hold RoomRoutines body to keep deferHostIODepth == 1.
				ctrl.holdNoCookie.Store(true)
				routinesDone := make(chan struct{})
				go func() {
					defer close(routinesDone)
					_, _, _ = st.RoomRoutines(ctx, client1, "room_general", true)
				}()
				select {
				case <-headersDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for held RoomRoutines headers")
				}

				// 2. Expire, then reverify with deferred /v0/me renewal 1.
				triggerR12Expiry(t, ctx, st, ctrl.r12ProxyControls, expireMode)
				ctrl.armMeRenewal(renew1)
				if err := st.RefreshActiveHost(ctx); err != nil {
					t.Fatalf("reverify RefreshActiveHost: %v", err)
				}
				if !st.OutboxSession().Verified {
					t.Fatal("expected Verified=true after reverify")
				}

				// 3. Benign Disconnect() and reconnect the SAME host while op1 is still pending!
				st.Disconnect()
				if err := st.ConnectHost(ctx, activeHost.ID); err != nil {
					t.Fatalf("reconnect ConnectHost: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)

				// 4. Release RoomRoutines body -> op1 saves renew1 and advances proof origKey -> renew1Key
				//    AND must update live vGen2's s.workspaceKey to renew1Key!
				freeBody()
				select {
				case <-routinesDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining held RoomRoutines")
				}

				if midTok, err := cfgStore.LoadSecret(activeHost.ID); err != nil || midTok != renew1 {
					t.Fatalf("precondition: expected renew1 persisted after body release, got %q (err=%v)", midTok, err)
				}

				// 5. Trigger 401 on the reconnected session -> must forget renew1's proof!
				triggerR12Expiry(t, ctx, st, ctrl.r12ProxyControls, "me_401")

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				reopenedHost, ok := reopened.Host(activeHost.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renew1, nil)) {
					t.Fatalf("R13 #1 P1 (%s iter %d) regression: CanResumeWorkspace still accepted renew1 after 401", expireMode, iter)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
					t.Fatalf("R13 #1 P1 (%s iter %d) regression: CanResumeWorkspace accepted origTok after 401", expireMode, iter)
				}
			})
		}
	}
}

// TestV2R13_2SecondDeferredMeRenewalAfterReconnectAndDisconnectAdvancesProofToSecret2
// verifies P2 #2: when op1 (vGen1) and op2 (vGen2) are both queued while
// RoomRoutines holds deferral and a 2nd Disconnect occurs before release,
// persistedProofKeyByHost chains origKey -> renew1Key -> renew2Key so disk
// holds secret2 AND proof2 in sync.
func TestV2R13_2SecondDeferredMeRenewalAfterReconnectAndDisconnectAdvancesProofToSecret2(t *testing.T) {
	t.Parallel()

	for _, expireMode := range []string{"me_401", "tenants_403"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", expireMode, iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				renew1 := fmt.Sprintf("renew1_r13_2_%s_%d", expireMode, iter)
				renew2 := fmt.Sprintf("renew2_r13_2_%s_%d", expireMode, iter)
				headersDone := make(chan struct{})
				releaseBody := make(chan struct{})
				freeBody := sync.OnceFunc(func() { close(releaseBody) })
				t.Cleanup(freeBody)

				ctrl := &r13HoldRoutinesProxy{
					r12ProxyControls: &r12ProxyControls{},
					noCookieHeaders:  headersDone,
					noCookieRelease:  releaseBody,
				}
				ctrl.holdNoCookieOnce.Store(true)
				ctrl.registerSynthetic(renew1, renew2)
				proxy := newR13DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				cfgStore := config.NewStore(rawPrefs, rawSecrets)
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				closed := false
				t.Cleanup(func() {
					freeBody()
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
				client1 := st.client
				st.mu.RUnlock()

				// 1. Hold RoomRoutines body (deferHostIODepth == 1).
				ctrl.holdNoCookie.Store(true)
				routinesDone := make(chan struct{})
				go func() {
					defer close(routinesDone)
					_, _, _ = st.RoomRoutines(ctx, client1, "room_general", true)
				}()
				select {
				case <-headersDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for held RoomRoutines headers")
				}

				// 2. Expire, reverify with deferred /me renewal 1, benign Disconnect.
				triggerR12Expiry(t, ctx, st, ctrl.r12ProxyControls, expireMode)
				ctrl.armMeRenewal(renew1)
				if err := st.RefreshActiveHost(ctx); err != nil {
					t.Fatalf("reverify RefreshActiveHost: %v", err)
				}
				st.Disconnect()

				// 3. Reconnect same host with a 2nd /me renewal (op2), then 2nd Disconnect before release!
				ctrl.armMeRenewal(renew2)
				if err := st.ConnectHost(ctx, activeHost.ID); err != nil {
					t.Fatalf("reconnect ConnectHost: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				st.Disconnect()

				st.mu.RLock()
				pendingCount := len(st.pendingPostDrainSecrets)
				st.mu.RUnlock()
				if pendingCount < 2 {
					t.Fatalf("precondition: expected >=2 queued renewals before release, got %d", pendingCount)
				}

				// 4. Release RoomRoutines body -> FIFO drains op1 (renew1) then op2 (renew2).
				freeBody()
				select {
				case <-routinesDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining held RoomRoutines")
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != renew2 {
					t.Fatalf("R13 #2 P2 (%s iter %d) regression: reopened secret = %q (err=%v), want %q",
						expireMode, iter, savedTok, err, renew2)
				}
				reopenedHost, ok := reopened.Host(activeHost.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renew2, nil)) {
					t.Fatalf("R13 #2 P2 (%s iter %d) regression: CanResumeWorkspace rejected renew2 %q", expireMode, iter, renew2)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renew1, nil)) {
					t.Fatalf("R13 #2 P2 (%s iter %d) regression: CanResumeWorkspace accepted stale renew1 %q", expireMode, iter, renew1)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
					t.Fatalf("R13 #2 P2 (%s iter %d) regression: CanResumeWorkspace accepted stale origTok %q", expireMode, iter, origTok)
				}
			})
		}
	}
}

// TestV2R13_3ConnectHostLoadSecretFencedAgainstRevokedInFlightWriteAndCompletedRenewal
// verifies P1 #3:
//
//	(a) ConnectHost's LoadSecret never reseeds persistedSecretByHost with an
//	    un-repaired revoked in-flight write during a 2nd 401 + denied reconnect;
//	(b) a paused ConnectHost LoadSecret never overwrites a newer completed
//	    renewal in persistedSecretByHost with its older disk read.
func TestV2R13_3ConnectHostLoadSecretFencedAgainstRevokedInFlightWriteAndCompletedRenewal(t *testing.T) {
	t.Parallel()

	t.Run("revoked_inflight_write_denied_reconnect", func(t *testing.T) {
		t.Parallel()
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				revokedCookie := fmt.Sprintf("revoked_inflight_r13_3a_%d", iter)
				ctrl := &r12ProxyControls{}
				ctrl.registerSynthetic(revokedCookie)
				proxy := newR12DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				secrets := &r13SecretsBackend{inner: rawSecrets}
				cfgStore := config.NewStore(rawPrefs, secrets)
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				closed := false
				afterSetEntered := make(chan struct{})
				releaseAfterSet := make(chan struct{})
				freeAfterSet := sync.OnceFunc(func() { close(releaseAfterSet) })
				t.Cleanup(func() {
					freeAfterSet()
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

				// 1. Trigger 1st 401 -> PhaseExpired.
				triggerR12Expiry(t, ctx, st, ctrl, "me_401")

				// 2. Let inner.Set(revokedCookie) write to disk FIRST, then pause in onAfterSet
				//    so disk holds revokedCookie while op1 is still in flight!
				var pauseOnce atomic.Bool
				pauseOnce.Store(true)
				secrets.mu.Lock()
				secrets.onAfterSet = func(key string, val []byte) {
					if strings.HasSuffix(key, ":credential") && string(val) == revokedCookie && pauseOnce.CompareAndSwap(true, false) {
						close(afterSetEntered)
						<-releaseAfterSet
					}
				}
				secrets.mu.Unlock()

				ctrl.armMeRenewal(revokedCookie)
				firstReverifyDone := make(chan error, 1)
				go func() {
					firstReverifyDone <- st.RefreshActiveHost(ctx)
				}()
				select {
				case <-afterSetEntered:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for onAfterSet(revokedCookie)")
				}

				// 3. Trigger 2nd 401 (revoking op1), keep /v0/me returning 401, and run ConnectHost(A)
				//    which calls LoadSecret (reading revokedCookie from disk!) and gets denied!
				var sawRevokedOnDisk atomic.Bool
				secrets.mu.Lock()
				secrets.onAfterGet = func(key string, val []byte, err error) {
					if err == nil && strings.HasSuffix(key, ":credential") && string(val) == revokedCookie {
						sawRevokedOnDisk.Store(true)
					}
				}
				secrets.mu.Unlock()
				ctrl.failMe401.Store(true)
				_ = st.RefreshActiveHost(ctx)
				_ = st.ConnectHost(ctx, activeHost.ID)
				ctrl.failMe401.Store(false)
				if !sawRevokedOnDisk.Load() {
					t.Fatalf("precondition: expected ConnectHost LoadSecret to observe %q on disk", revokedCookie)
				}

				// persistedSecretByHost MUST still hold origTok, NEVER revokedCookie!
				st.mu.RLock()
				fallback := st.persistedSecretForHostLocked(activeHost.ID, activeHost.AddedAt)
				st.mu.RUnlock()
				if fallback != origTok {
					t.Fatalf("R13 #3a P1 (iter %d) regression: ConnectHost LoadSecret reseeded persistedSecretByHost=%q, want %q",
						iter, fallback, origTok)
				}

				// 4. Release paused op1 -> Variant B repair must restore origTok onto disk!
				freeAfterSet()
				select {
				case <-firstReverifyDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining 1st RefreshActiveHost")
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != origTok {
					t.Fatalf("R13 #3a P1 (iter %d) regression: reopened secret = %q (err=%v), want %q (revoked=%q)",
						iter, savedTok, err, origTok, revokedCookie)
				}
			})
		}
	})

	t.Run("completed_renewal_during_paused_connect_load_secret", func(t *testing.T) {
		t.Parallel()
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				renewedCookie := fmt.Sprintf("renewed_during_load_r13_3b_%d", iter)
				ctrl := &r12ProxyControls{routinesTok: renewedCookie}
				ctrl.routinesOnce.Store(true)
				ctrl.registerSynthetic(renewedCookie)
				proxy := newR12DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				secrets := &r13SecretsBackend{inner: rawSecrets}
				cfgStore := config.NewStore(rawPrefs, secrets)
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				closed := false
				getEntered := make(chan struct{})
				releaseGet := make(chan struct{})
				freeGet := sync.OnceFunc(func() { close(releaseGet) })
				t.Cleanup(func() {
					freeGet()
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
				client1 := st.client
				st.mu.RUnlock()

				// 1. Pause the next ConnectHost's LoadSecret AFTER it reads origTok from disk.
				var pauseGetOnce atomic.Bool
				pauseGetOnce.Store(true)
				secrets.mu.Lock()
				secrets.onAfterGet = func(key string, val []byte, err error) {
					if err == nil && strings.HasSuffix(key, ":credential") && string(val) == origTok && pauseGetOnce.CompareAndSwap(true, false) {
						close(getEntered)
						<-releaseGet
					}
				}
				secrets.mu.Unlock()

				connectErrCh := make(chan error, 1)
				go func() {
					connectErrCh <- st.ConnectHost(ctx, activeHost.ID)
				}()
				select {
				case <-getEntered:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for ConnectHost LoadSecret pause")
				}

				// 2. Complete a renewal (origTok -> renewedCookie) while ConnectHost is paused with old origTok!
				ctrl.renewRoutines.Store(true)
				if _, _, err := st.RoomRoutines(ctx, client1, "room_general", true); err != nil {
					t.Fatalf("RoomRoutines renewal: %v", err)
				}
				if got, err := config.NewStore(rawPrefs, rawSecrets).LoadSecret(activeHost.ID); err != nil || got != renewedCookie {
					t.Fatalf("precondition: expected renewedCookie saved, got %q (err=%v)", got, err)
				}

				// 3. Release paused ConnectHost LoadSecret (carrying stale origTok) and wait for settle.
				freeGet()
				if err := <-connectErrCh; err != nil {
					t.Fatalf("ConnectHost: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)

				st.mu.RLock()
				gotFallback := st.persistedSecretForHostLocked(activeHost.ID, activeHost.AddedAt)
				gotLiveTok := ""
				if st.client != nil {
					gotLiveTok = st.client.Token()
				}
				st.mu.RUnlock()
				if gotFallback != renewedCookie {
					t.Fatalf("R13 #3b P1 (iter %d) regression: persistedSecretByHost regressed to %q, want %q",
						iter, gotFallback, renewedCookie)
				}
				if gotLiveTok != renewedCookie {
					t.Fatalf("R13 #3b P1 (iter %d) regression: ConnectHost client token regressed to %q, want %q",
						iter, gotLiveTok, renewedCookie)
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != renewedCookie {
					t.Fatalf("R13 #3b P1 (iter %d) regression: reopened secret = %q (err=%v), want %q",
						iter, savedTok, err, renewedCookie)
				}
				reopenedHost, _ := reopened.Host(activeHost.ID)
				if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewedCookie, nil)) {
					t.Fatalf("R13 #3b P1 (iter %d) regression: CanResumeWorkspace rejected renewedCookie", iter)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
					t.Fatalf("R13 #3b P1 (iter %d) regression: CanResumeWorkspace accepted stale origTok", iter)
				}
			})
		}
	})
}

// TestV2R13_4CompensatingSecretRepairRecoversFromOneShotAndPersistentFaults
// verifies P2 #4:
//   - A 1-shot compensating Set failure after expiry + rebind immediately retries
//     once with the latest authoritative token and succeeds;
//   - A persistent compensating Set fault records pendingSecretRepairs without
//     spinning and flushes cleanly once the fault clears (before Close or ConnectHost).
func TestV2R13_4CompensatingSecretRepairRecoversFromOneShotAndPersistentFaults(t *testing.T) {
	t.Parallel()

	modes := []string{
		"oneshot_immediate_retry",
		"persistent_recover_on_close",
		"persistent_recover_on_connect",
	}

	for _, mode := range modes {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", mode, iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				staleCookie := fmt.Sprintf("stale_varB_r13_4_%s_%d", mode, iter)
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
				t.Cleanup(func() {
					freeSet()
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
					blockOnce      atomic.Bool
					failAllRepairs atomic.Bool
					failOneRepair  atomic.Bool
					repairAttempts atomic.Int32
				)
				blockOnce.Store(true)
				if mode == "oneshot_immediate_retry" {
					failOneRepair.Store(true)
				} else {
					failAllRepairs.Store(true)
				}

				secrets.mu.Lock()
				secrets.onBeforeSet = func(key string, val []byte) error {
					if !strings.HasSuffix(key, ":credential") {
						return nil
					}
					tok := string(val)
					if tok == staleCookie && blockOnce.CompareAndSwap(true, false) {
						close(setEntered)
						<-releaseSet
						return nil
					}
					if tok == origTok {
						repairAttempts.Add(1)
						if failOneRepair.CompareAndSwap(true, false) {
							return errors.New("simulated one-shot compensating Set failure")
						}
						if failAllRepairs.Load() {
							return errors.New("simulated persistent compensating Set failure")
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

				// 2. Expire AND rebind while staleCookie write is paused!
				triggerR12Expiry(t, ctx, st, ctrl, "me_401")
				if err := st.RefreshActiveHost(ctx); err != nil {
					t.Fatalf("rebind RefreshActiveHost: %v", err)
				}
				if !st.OutboxSession().Verified {
					t.Fatal("expected Verified=true after rebind")
				}

				// 3. Release paused staleCookie write -> Variant B compensating repair runs.
				freeSet()
				select {
				case <-routinesDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining RoomRoutines")
				}

				switch mode {
				case "oneshot_immediate_retry":
					if got := repairAttempts.Load(); got != 2 {
						t.Fatalf("R13 #4 P2 (oneshot iter %d): expected 2 repair attempts (1 fail + 1 retry), got %d", iter, got)
					}
					if midTok, err := cfgStore.LoadSecret(activeHost.ID); err != nil || midTok != origTok {
						t.Fatalf("R13 #4 P2 (oneshot iter %d) regression: secret after retry = %q (err=%v), want %q", iter, midTok, err, origTok)
					}
					st.mu.RLock()
					pendingRepairs := len(st.pendingSecretRepairs)
					st.mu.RUnlock()
					if pendingRepairs != 0 {
						t.Fatalf("expected 0 pendingSecretRepairs after immediate retry succeeded, got %d", pendingRepairs)
					}
				case "persistent_recover_on_close":
					if got := repairAttempts.Load(); got != 2 {
						t.Fatalf("R13 #4 P2 (close iter %d): expected 2 non-spinning attempts before deferring, got %d", iter, got)
					}
					st.mu.RLock()
					pendingRepairs := len(st.pendingSecretRepairs)
					st.mu.RUnlock()
					if pendingRepairs != 1 {
						t.Fatalf("expected 1 deferred pendingSecretRepair under persistent fault, got %d", pendingRepairs)
					}
					// Clear fault before Close(); Close() must flush pendingSecretRepairs!
					failAllRepairs.Store(false)
				case "persistent_recover_on_connect":
					if got := repairAttempts.Load(); got != 2 {
						t.Fatalf("R13 #4 P2 (connect iter %d): expected 2 non-spinning attempts before deferring, got %d", iter, got)
					}
					st.mu.RLock()
					pendingRepairs := len(st.pendingSecretRepairs)
					st.mu.RUnlock()
					if pendingRepairs != 1 {
						t.Fatalf("expected 1 deferred pendingSecretRepair under persistent fault, got %d", pendingRepairs)
					}
					// Clear fault before ConnectHost(); ConnectHost() must flush pendingSecretRepairs!
					failAllRepairs.Store(false)
					if err := st.ConnectHost(ctx, activeHost.ID); err != nil {
						t.Fatalf("ConnectHost flush repair: %v", err)
					}
					waitInitialConnectSettled(t, ctx, st)
					st.mu.RLock()
					pendingAfter := len(st.pendingSecretRepairs)
					st.mu.RUnlock()
					if pendingAfter != 0 {
						t.Fatalf("expected 0 pendingSecretRepairs after ConnectHost flush, got %d", pendingAfter)
					}
					if midTok, err := cfgStore.LoadSecret(activeHost.ID); err != nil || midTok != origTok {
						t.Fatalf("R13 #4 P2 (connect iter %d) regression: secret after ConnectHost flush = %q (err=%v), want %q", iter, midTok, err, origTok)
					}
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != origTok {
					t.Fatalf("R13 #4 P2 (%s iter %d) regression: reopened secret = %q (err=%v), want %q (stale=%q)",
						mode, iter, savedTok, err, origTok, staleCookie)
				}
				reopenedHost, ok := reopened.Host(activeHost.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
					t.Fatalf("R13 #4 P2 (%s iter %d) regression: CanResumeWorkspace rejected origTok", mode, iter)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
					t.Fatalf("R13 #4 P2 (%s iter %d) regression: CanResumeWorkspace accepted staleCookie", mode, iter)
				}
			})
		}
	}
}

// TestV2R13_5RepeatedLoginsRetireReplacedAddedAtAndUnpairPurgesAllHostSecrets
// verifies P3 #5: 4 logins for the same host ID retire replaced AddedAt entries
// immediately on re-login and UnpairHost leaves zero lingering secrets or
// per-host metadata in memory across all AddedAt incarnations.
func TestV2R13_5RepeatedLoginsRetireReplacedAddedAtAndUnpairPurgesAllHostSecrets(t *testing.T) {
	t.Parallel()

	for iter := 1; iter <= 3; iter++ {
		t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
			t.Parallel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			var loginSeq atomic.Int32
			origValidCookie := srv.ValidCookie
			base := srv.Server.Config.Handler
			srv.Server.Close()
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && strings.HasPrefix(c.Value, "login_cookie_r13_5_") {
					r = r.Clone(r.Context())
					r.Header.Set("Cookie", api.SessionCookieName+"="+origValidCookie)
				}
				if r.Method == http.MethodPost && r.URL.Path == "/v0/auth/login" {
					n := loginSeq.Add(1)
					http.SetCookie(w, &http.Cookie{
						Name:  api.SessionCookieName,
						Value: fmt.Sprintf("login_cookie_r13_5_%d_%d", iter, n),
						Path:  "/",
					})
				}
				base.ServeHTTP(w, r)
			}))
			t.Cleanup(proxy.Close)

			rawPrefs := config.NewMemoryPreferencesBackend()
			rawSecrets := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(rawPrefs, rawSecrets)
			st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
			t.Cleanup(st.Close)

			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()

			var (
				hostID   string
				addedAts = map[int64]bool{}
			)
			for loginIdx := 1; loginIdx <= 4; loginIdx++ {
				// Ensure distinct AddedAt nanosecond timestamps across fast logins.
				time.Sleep(time.Millisecond)
				prof, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true)
				if err != nil {
					t.Fatalf("LoginDirect #%d: %v", loginIdx, err)
				}
				waitInitialConnectSettled(t, ctx, st)
				if hostID == "" {
					hostID = prof.ID
				} else if prof.ID != hostID {
					t.Fatalf("expected deterministic hostID %q, got %q", hostID, prof.ID)
				}
				addedAts[prof.AddedAt.UTC().UnixNano()] = true

				st.mu.RLock()
				secretEntries := len(st.persistedSecretByHost)
				proofEntries := len(st.persistedProofKeyByHost)
				st.mu.RUnlock()
				if secretEntries != 1 || proofEntries != 1 {
					t.Fatalf("R13 #5 P3 (iter %d login %d) regression: expected 1 active entry in persisted maps after retiring replaced AddedAt, got secrets=%d proofs=%d",
						iter, loginIdx, secretEntries, proofEntries)
				}
			}
			if len(addedAts) != 4 {
				t.Fatalf("precondition: expected 4 distinct AddedAt values, got %d", len(addedAts))
			}

			if err := st.UnpairHost(ctx, hostID); err != nil {
				t.Fatalf("UnpairHost: %v", err)
			}

			st.mu.RLock()
			nSecrets := len(st.persistedSecretByHost)
			nProofs := len(st.persistedProofKeyByHost)
			nMinVGen := len(st.minValidVerifiedGenByHost)
			nMinEpoch := len(st.minValidAuthEpochByHost)
			nLastVGen := len(st.lastVerifiedGenByHost)
			nWriteSeq := len(st.secretWriteSeqByHost)
			nRepairs := len(st.pendingSecretRepairs)
			st.mu.RUnlock()

			if nSecrets != 0 || nProofs != 0 || nMinVGen != 0 || nMinEpoch != 0 || nLastVGen != 0 || nWriteSeq != 0 || nRepairs != 0 {
				t.Fatalf("R13 #5 P3 (iter %d) regression: lingering host state after UnpairHost: secrets=%d proofs=%d minVGen=%d minEpoch=%d lastVGen=%d writeSeq=%d repairs=%d",
					iter, nSecrets, nProofs, nMinVGen, nMinEpoch, nLastVGen, nWriteSeq, nRepairs)
			}
		})
	}
}
