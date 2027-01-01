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

type r12ProxyControls struct {
	origCookieMu   sync.Mutex
	origCookie     string
	acceptedMu     sync.Mutex
	accepted       map[string]bool
	failMe401      atomic.Bool
	failTenants403 atomic.Bool

	renewRoutines atomic.Bool
	routinesOnce  atomic.Bool
	routinesTok   string
	holdBody      bool
	headersDone   chan struct{}
	releaseBody   chan struct{}

	renewMeMu    sync.Mutex
	renewMeTok   string
	renewMeArmed bool
}

func newR12DirectProxy(t *testing.T, srv *testutil.FakeServer, ctrl *r12ProxyControls) *httptest.Server {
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
		case ctrl.renewRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && ctrl.routinesOnce.CompareAndSwap(true, false):
			http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: ctrl.routinesTok, Path: "/"})
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			if ctrl.holdBody {
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				if ctrl.headersDone != nil {
					close(ctrl.headersDone)
				}
				select {
				case <-ctrl.releaseBody:
				case <-r.Context().Done():
					return
				}
			}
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

func (c *r12ProxyControls) registerSynthetic(tokens ...string) {
	c.acceptedMu.Lock()
	defer c.acceptedMu.Unlock()
	if c.accepted == nil {
		c.accepted = map[string]bool{}
	}
	for _, tok := range tokens {
		if tok != "" {
			c.accepted[tok] = true
		}
	}
}

func (c *r12ProxyControls) armMeRenewal(tok string) {
	c.registerSynthetic(tok)
	c.renewMeMu.Lock()
	c.renewMeTok = tok
	c.renewMeArmed = true
	c.renewMeMu.Unlock()
}

func triggerR12Expiry(t *testing.T, ctx context.Context, st *AppStore, ctrl *r12ProxyControls, expireMode string) {
	t.Helper()
	switch expireMode {
	case "me_401":
		ctrl.failMe401.Store(true)
	case "tenants_403":
		ctrl.failTenants403.Store(true)
	default:
		t.Fatalf("unknown expireMode %q", expireMode)
	}
	if err := st.RefreshActiveHost(ctx); err == nil {
		t.Fatalf("expected %s RefreshActiveHost to fail", expireMode)
	}
	ctrl.failMe401.Store(false)
	ctrl.failTenants403.Store(false)
	if st.Snapshot().Phase != PhaseExpired {
		t.Fatalf("expected PhaseExpired after %s, got %v", expireMode, st.Snapshot().Phase)
	}
}

// TestV2R12_1SuspendedHostASaveAcrossExpiryAndConnectHostBNeverWritesBSecretIntoA
// verifies P1 #1: Variant B repair looks up persistedSecretByHost keyed by
// (hostID, addedAt), so suspending A's SaveSecret across A's expiry and
// ConnectHost(B) restores A's own last-good secret and never writes B's secret
// into A's record.
func TestV2R12_1SuspendedHostASaveAcrossExpiryAndConnectHostBNeverWritesBSecretIntoA(t *testing.T) {
	t.Parallel()

	for _, expireMode := range []string{"me_401", "tenants_403"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", expireMode, iter), func(t *testing.T) {
				t.Parallel()

				srvA, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer A: %v", err)
				}
				t.Cleanup(srvA.Close)
				srvB, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer B: %v", err)
				}
				t.Cleanup(srvB.Close)
				srvB.ValidCookie = fmt.Sprintf("session_cookie_hostB_%s_%d", expireMode, iter)

				staleCookieA := fmt.Sprintf("stale_A_r12_1_%s_%d", expireMode, iter)
				ctrlA := &r12ProxyControls{routinesTok: staleCookieA}
				ctrlA.routinesOnce.Store(true)
				ctrlA.registerSynthetic(staleCookieA)
				proxyA := newR12DirectProxy(t, srvA, ctrlA)

				ctrlB := &r12ProxyControls{}
				proxyB := newR12DirectProxy(t, srvB, ctrlB)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				secrets := &r9ValueSecretsBackend{inner: rawSecrets}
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

				hostA, err := st.LoginDirect(ctx, proxyA.URL, "alex@linger.dev", "linger-pass", true)
				if err != nil {
					t.Fatalf("LoginDirect A: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				origTokA, err := cfgStore.LoadSecret(hostA.ID)
				if err != nil || origTokA == "" {
					t.Fatalf("LoadSecret A: tok=%q err=%v", origTokA, err)
				}

				hostB, err := st.LoginDirect(ctx, proxyB.URL, "alex@linger.dev", "linger-pass", true)
				if err != nil {
					t.Fatalf("LoginDirect B: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				origTokB, err := cfgStore.LoadSecret(hostB.ID)
				if err != nil || origTokB == "" {
					t.Fatalf("LoadSecret B: tok=%q err=%v", origTokB, err)
				}
				if origTokA == origTokB {
					// Make sure A and B secrets are distinct so cross-host corruption is unmistakable.
					origTokB = origTokB + "_hostB"
					if err := cfgStore.SaveSecret(hostB.ID, origTokB); err != nil {
						t.Fatalf("SaveSecret B distinct: %v", err)
					}
					ctrlB.registerSynthetic(origTokB)
					if err := st.ConnectHost(ctx, hostB.ID); err != nil {
						t.Fatalf("ConnectHost B distinct: %v", err)
					}
					waitInitialConnectSettled(t, ctx, st)
				}

				// Switch back to host A and verify it is active.
				if err := st.ConnectHost(ctx, hostA.ID); err != nil {
					t.Fatalf("ConnectHost A: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)

				st.mu.RLock()
				clientA := st.client
				st.mu.RUnlock()

				// Pause A's SecretsBackend.Set(staleCookieA).
				var blockOnce atomic.Bool
				blockOnce.Store(true)
				secrets.mu.Lock()
				secrets.onSet = func(key string, val []byte) error {
					if strings.HasSuffix(key, ":credential") && string(val) == staleCookieA && blockOnce.CompareAndSwap(true, false) {
						close(setEntered)
						<-releaseSet
					}
					return nil
				}
				secrets.mu.Unlock()

				ctrlA.renewRoutines.Store(true)
				routinesDone := make(chan struct{})
				go func() {
					defer close(routinesDone)
					_, _, _ = st.RoomRoutines(ctx, clientA, "room_general", true)
				}()
				select {
				case <-setEntered:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for A's SecretsBackend.Set(staleCookieA)")
				}

				// Expire A, then connect to B while A's save is still suspended.
				triggerR12Expiry(t, ctx, st, ctrlA, expireMode)
				if err := st.ConnectHost(ctx, hostB.ID); err != nil {
					t.Fatalf("ConnectHost B during suspended A save: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)

				// Release A's suspended save -> Variant B repair must restore origTokA, NEVER origTokB!
				freeSet()
				select {
				case <-routinesDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining A's RoomRoutines")
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				gotTokA, err := reopened.LoadSecret(hostA.ID)
				if err != nil || gotTokA != origTokA {
					t.Fatalf("R12 #1 P1 (%s iter %d) regression: host A secret = %q (err=%v), want %q (host B secret=%q, stale=%q)",
						expireMode, iter, gotTokA, err, origTokA, origTokB, staleCookieA)
				}
				gotTokB, err := reopened.LoadSecret(hostB.ID)
				if err != nil || gotTokB != origTokB {
					t.Fatalf("R12 #1 P1 (%s iter %d) regression: host B secret = %q (err=%v), want %q",
						expireMode, iter, gotTokB, err, origTokB)
				}
				reopenedB, ok := reopened.Host(hostB.ID)
				if !ok || !reopened.CanResumeWorkspace(reopenedB, config.BindCredentials(origTokB, nil)) {
					t.Fatalf("R12 #1 P1 (%s iter %d) regression: host B workspace proof not intact", expireMode, iter)
				}
				reopenedA, ok := reopened.Host(hostA.ID)
				if !ok {
					t.Fatal("expected host A in reopened store")
				}
				if reopened.CanResumeWorkspace(reopenedA, config.BindCredentials(staleCookieA, nil)) {
					t.Fatalf("R12 #1 P1 (%s iter %d) regression: host A accepted staleCookieA", expireMode, iter)
				}
				if reopened.CanResumeWorkspace(reopenedA, config.BindCredentials(origTokB, nil)) {
					t.Fatalf("R12 #1 P1 (%s iter %d) regression: host A accepted host B's secret", expireMode, iter)
				}
			})
		}
	}
}

// TestV2R12_2PreBindMeRenewalInFlightSurvivingSecond401AndRebindIsFenced
// verifies P1 #2: a re-verifying GET /v0/me renewal already in flight with
// verifiedGen == 0 is fenced by monotonic per-host authEpoch if a 2nd 401 and
// successful rebind happen before the in-flight save completes.
func TestV2R12_2PreBindMeRenewalInFlightSurvivingSecond401AndRebindIsFenced(t *testing.T) {
	t.Parallel()

	for _, rebindMode := range []string{"rebind_keeps_orig", "rebind_renews_fresh"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", rebindMode, iter), func(t *testing.T) {
				t.Parallel()

				srv, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer: %v", err)
				}
				t.Cleanup(srv.Close)

				staleMeCookie := fmt.Sprintf("stale_prebind_me1_r12_2_%s_%d", rebindMode, iter)
				freshMeCookie := fmt.Sprintf("fresh_rebind_me2_r12_2_%s_%d", rebindMode, iter)
				ctrl := &r12ProxyControls{}
				ctrl.registerSynthetic(staleMeCookie, freshMeCookie)
				proxy := newR12DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				secrets := &r9ValueSecretsBackend{inner: rawSecrets}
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

				// 1. Trigger 1st 401 -> PhaseExpired.
				triggerR12Expiry(t, ctx, st, ctrl, "me_401")

				// 2. Arm 1st re-verifying GET /v0/me to return staleMeCookie and pause its SaveSecret in flight.
				var blockOnce atomic.Bool
				blockOnce.Store(true)
				secrets.mu.Lock()
				secrets.onSet = func(key string, val []byte) error {
					if strings.HasSuffix(key, ":credential") && string(val) == staleMeCookie && blockOnce.CompareAndSwap(true, false) {
						close(setEntered)
						<-releaseSet
					}
					return nil
				}
				secrets.mu.Unlock()

				ctrl.armMeRenewal(staleMeCookie)
				firstReverifyDone := make(chan error, 1)
				go func() {
					firstReverifyDone <- st.RefreshActiveHost(ctx)
				}()
				select {
				case <-setEntered:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for pre-bind /me SaveSecret(staleMeCookie)")
				}

				// Confirm the in-flight op is indeed pre-bind (verifiedGen == 0) with non-zero authEpoch.
				st.mu.RLock()
				inFlight := st.inFlightSecretOp
				inFlightVGen := uint64(999)
				inFlightEpoch := uint64(0)
				if inFlight != nil {
					inFlightVGen = inFlight.verifiedGen
					inFlightEpoch = inFlight.authEpoch
				}
				st.mu.RUnlock()
				if inFlight == nil || inFlightVGen != 0 || inFlightEpoch == 0 {
					t.Fatalf("precondition mismatch: inFlight=%v vGen=%d authEpoch=%d", inFlight != nil, inFlightVGen, inFlightEpoch)
				}

				// 3. While staleMeCookie save is in flight, trigger 2nd 401 and then 2nd re-verify + rebind!
				triggerR12Expiry(t, ctx, st, ctrl, "me_401")
				wantTok := origTok
				if rebindMode == "rebind_renews_fresh" {
					ctrl.armMeRenewal(freshMeCookie)
					wantTok = freshMeCookie
				}
				if err := st.RefreshActiveHost(ctx); err != nil {
					t.Fatalf("2nd re-verify RefreshActiveHost: %v", err)
				}
				if !st.OutboxSession().Verified {
					t.Fatal("expected Verified=true after 2nd rebind")
				}

				// 4. Release stale pre-bind SaveSecret; it must be fenced & repaired without overwriting secret or proof!
				freeSet()
				select {
				case <-firstReverifyDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining 1st RefreshActiveHost")
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != wantTok {
					t.Fatalf("R12 #2 P1 (%s iter %d) regression: reopened secret = %q (err=%v), want %q (stale=%q)",
						rebindMode, iter, savedTok, err, wantTok, staleMeCookie)
				}
				reopenedHost, ok := reopened.Host(activeHost.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(wantTok, nil)) {
					t.Fatalf("R12 #2 P1 (%s iter %d) regression: CanResumeWorkspace rejected %q", rebindMode, iter, wantTok)
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleMeCookie, nil)) {
					t.Fatalf("R12 #2 P1 (%s iter %d) regression: CanResumeWorkspace accepted stale pre-bind %q", rebindMode, iter, staleMeCookie)
				}
			})
		}
	}
}

// TestV2R12_3HostBExpiryNeverInvalidatesHostAQueuedRenewalAcrossBenignDisconnect
// verifies P2 #3: minValidVerifiedGenByHost is strictly per-(hostID, addedAt),
// so expiring host B never invalidates host A's queued renewal across a benign
// Disconnect().
func TestV2R12_3HostBExpiryNeverInvalidatesHostAQueuedRenewalAcrossBenignDisconnect(t *testing.T) {
	t.Parallel()

	for _, expireMode := range []string{"me_401", "tenants_403"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", expireMode, iter), func(t *testing.T) {
				t.Parallel()

				srvA, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer A: %v", err)
				}
				t.Cleanup(srvA.Close)
				srvB, err := testutil.NewFakeServer(false)
				if err != nil {
					t.Fatalf("NewFakeServer B: %v", err)
				}
				t.Cleanup(srvB.Close)
				srvB.ValidCookie = fmt.Sprintf("session_cookie_hostB_%s_%d", expireMode, iter)

				renewedA := fmt.Sprintf("renewed_A_r12_3_%s_%d", expireMode, iter)
				headersDoneA := make(chan struct{})
				releaseBodyA := make(chan struct{})
				freeBodyA := sync.OnceFunc(func() { close(releaseBodyA) })
				t.Cleanup(freeBodyA)

				ctrlA := &r12ProxyControls{
					routinesTok: renewedA,
					holdBody:    true,
					headersDone: headersDoneA,
					releaseBody: releaseBodyA,
				}
				ctrlA.routinesOnce.Store(true)
				ctrlA.registerSynthetic(renewedA)
				proxyA := newR12DirectProxy(t, srvA, ctrlA)

				ctrlB := &r12ProxyControls{}
				proxyB := newR12DirectProxy(t, srvB, ctrlB)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				cfgStore := config.NewStore(rawPrefs, rawSecrets)
				st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
				closed := false
				t.Cleanup(func() {
					freeBodyA()
					if !closed {
						st.Close()
					}
				})

				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()

				hostA, err := st.LoginDirect(ctx, proxyA.URL, "alex@linger.dev", "linger-pass", true)
				if err != nil {
					t.Fatalf("LoginDirect A: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				origTokA, _ := cfgStore.LoadSecret(hostA.ID)

				hostB, err := st.LoginDirect(ctx, proxyB.URL, "alex@linger.dev", "linger-pass", true)
				if err != nil {
					t.Fatalf("LoginDirect B: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				origTokB, _ := cfgStore.LoadSecret(hostB.ID)

				// Switch to A and settle.
				if err := st.ConnectHost(ctx, hostA.ID); err != nil {
					t.Fatalf("ConnectHost A: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)

				st.mu.RLock()
				clientA := st.client
				st.mu.RUnlock()

				// 1. Queue renewal on verified A by holding RoomRoutines body (deferHostIODepth == 1).
				ctrlA.renewRoutines.Store(true)
				routinesDone := make(chan struct{})
				go func() {
					defer close(routinesDone)
					_, _, _ = st.RoomRoutines(ctx, clientA, "room_general", true)
				}()
				select {
				case <-headersDoneA:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for A's RoomRoutines headers")
				}
				deadline := time.Now().Add(5 * time.Second)
				for {
					st.mu.RLock()
					n := len(st.pendingPostDrainSecrets)
					st.mu.RUnlock()
					if n >= 1 {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("timed out waiting for A's renewal to queue")
					}
					time.Sleep(time.Millisecond)
				}

				// 2. Benign Disconnect() from A, connect B, and expire B!
				st.Disconnect()
				if err := st.ConnectHost(ctx, hostB.ID); err != nil {
					t.Fatalf("ConnectHost B: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st)
				triggerR12Expiry(t, ctx, st, ctrlB, expireMode)

				// 3. Release A's RoomRoutines body to flush queued renewal, then close & reopen.
				freeBodyA()
				select {
				case <-routinesDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining A's RoomRoutines")
				}

				st.Close()
				closed = true

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTokA, err := reopened.LoadSecret(hostA.ID)
				if err != nil || savedTokA != renewedA {
					t.Fatalf("R12 #3 P2 (%s iter %d) regression: host A secret = %q (err=%v), want %q",
						expireMode, iter, savedTokA, err, renewedA)
				}
				reopenedA, ok := reopened.Host(hostA.ID)
				if !ok {
					t.Fatal("expected host A in reopened store")
				}
				if !reopened.CanResumeWorkspace(reopenedA, config.BindCredentials(renewedA, nil)) {
					t.Fatalf("R12 #3 P2 (%s iter %d) regression: CanResumeWorkspace(A) rejected renewed cookie %q", expireMode, iter, renewedA)
				}
				if reopened.CanResumeWorkspace(reopenedA, config.BindCredentials(origTokA, nil)) {
					t.Fatalf("R12 #3 P2 (%s iter %d) regression: CanResumeWorkspace(A) accepted old cookie %q", expireMode, iter, origTokA)
				}
				reopenedB, ok := reopened.Host(hostB.ID)
				if !ok {
					t.Fatal("expected host B in reopened store")
				}
				if reopened.CanResumeWorkspace(reopenedB, config.BindCredentials(origTokB, nil)) {
					t.Fatalf("R12 #3 P2 (%s iter %d) regression: expired host B should stay revoked", expireMode, iter)
				}
			})
		}
	}
}

// TestV2R12_4ReverifyingMeRenewalNeverPublishesProofWhenSaveSecretFails
// verifies P2 #4: when re-verifying GET /v0/me returns a renewed cookie and
// SecretsBackend.Set fails (either synchronously or after deferred bind),
// config.Store stays bound to the last-persisted secret and never publishes
// proof for the unsaved renewal, while succeeding SaveSecret advances both
// secret and proof atomically (Variant C).
func TestV2R12_4ReverifyingMeRenewalNeverPublishesProofWhenSaveSecretFails(t *testing.T) {
	t.Parallel()

	variants := []string{
		"sync_save_fails",
		"deferred_save_fails_after_bind",
		"deferred_save_succeeds_after_bind",
	}

	for _, variant := range variants {
		for _, expireMode := range []string{"me_401", "tenants_403"} {
			for iter := 1; iter <= 3; iter++ {
				t.Run(fmt.Sprintf("%s_%s_iter_%d", variant, expireMode, iter), func(t *testing.T) {
					t.Parallel()

					srv, err := testutil.NewFakeServer(false)
					if err != nil {
						t.Fatalf("NewFakeServer: %v", err)
					}
					t.Cleanup(srv.Close)

					meRenewed := fmt.Sprintf("me_renewed_r12_4_%s_%s_%d", variant, expireMode, iter)
					ctrl := &r12ProxyControls{}
					ctrl.registerSynthetic(meRenewed)
					proxy := newR12DirectProxy(t, srv, ctrl)

					rawPrefs := config.NewMemoryPreferencesBackend()
					rawSecrets := config.NewMemorySecretsBackend()
					secrets := &r9ValueSecretsBackend{inner: rawSecrets}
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

					activeHost, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true)
					if err != nil {
						t.Fatalf("LoginDirect: %v", err)
					}
					waitInitialConnectSettled(t, ctx, st)
					origTok, err := cfgStore.LoadSecret(activeHost.ID)
					if err != nil || origTok == "" {
						t.Fatalf("LoadSecret orig: tok=%q err=%v", origTok, err)
					}

					// 1. Expire workspace.
					triggerR12Expiry(t, ctx, st, ctrl, expireMode)

					// 2. Configure secret write behavior and arm /v0/me renewal.
					failSave := variant == "sync_save_fails" || variant == "deferred_save_fails_after_bind"
					if failSave {
						secrets.mu.Lock()
						secrets.onSet = func(key string, val []byte) error {
							if strings.HasSuffix(key, ":credential") && string(val) == meRenewed {
								return errors.New("simulated keychain write failure")
							}
							return nil
						}
						secrets.mu.Unlock()
					}

					var leaveDefer func()
					if variant != "sync_save_fails" {
						leaveDefer = st.enterDeferHostIO()
					}

					ctrl.armMeRenewal(meRenewed)
					if err := st.RefreshActiveHost(ctx); err != nil {
						if leaveDefer != nil {
							leaveDefer()
						}
						t.Fatalf("re-verify RefreshActiveHost: %v", err)
					}
					if !st.OutboxSession().Verified {
						if leaveDefer != nil {
							leaveDefer()
						}
						t.Fatal("expected Verified=true after re-verification")
					}

					if leaveDefer != nil {
						// Before SaveSecret executes, config.Store must NOT hold proof for unsaved meRenewed.
						curHost, _ := cfgStore.Host(activeHost.ID)
						if cfgStore.CanResumeWorkspace(curHost, config.BindCredentials(meRenewed, nil)) {
							leaveDefer()
							t.Fatalf("R12 #4 P2 (%s %s iter %d) regression: published proof for unsaved %q before SaveSecret ran",
								variant, expireMode, iter, meRenewed)
						}
						leaveDefer()
					}

					st.Close()
					closed = true

					reopened := config.NewStore(rawPrefs, rawSecrets)
					savedTok, err := reopened.LoadSecret(activeHost.ID)
					reopenedHost, ok := reopened.Host(activeHost.ID)
					if !ok {
						t.Fatal("expected host in reopened store")
					}

					if failSave {
						if err != nil || savedTok != origTok {
							t.Fatalf("R12 #4 P2 (%s %s iter %d) regression: reopened secret = %q (err=%v), want %q",
								variant, expireMode, iter, savedTok, err, origTok)
						}
						if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
							t.Fatalf("R12 #4 P2 (%s %s iter %d) regression: CanResumeWorkspace rejected origTok after SaveSecret failure",
								variant, expireMode, iter)
						}
						if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(meRenewed, nil)) {
							t.Fatalf("R12 #4 P2 (%s %s iter %d) regression: CanResumeWorkspace accepted unsaved meRenewed after SaveSecret failure",
								variant, expireMode, iter)
						}
					} else {
						if err != nil || savedTok != meRenewed {
							t.Fatalf("R12 #4 P2 (%s %s iter %d) regression: reopened secret = %q (err=%v), want %q",
								variant, expireMode, iter, savedTok, err, meRenewed)
						}
						if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(meRenewed, nil)) {
							t.Fatalf("R12 #4 P2 (%s %s iter %d) regression: CanResumeWorkspace rejected saved meRenewed",
								variant, expireMode, iter)
						}
						if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
							t.Fatalf("R12 #4 P2 (%s %s iter %d) regression: CanResumeWorkspace accepted stale origTok after meRenewed saved",
								variant, expireMode, iter)
						}
					}
				})
			}
		}
	}
}

// TestV2R12_5CloseDuringExpiryPreservesPersistedSecretByHostForVariantBRepair
// verifies P2 #5: Disconnect()/Close() do not clear persistedSecretByHost, so
// when an in-flight SaveSecret spans expiry + Close(), releasing it repairs
// disk back to the host's last-good secret instead of leaving the stale write.
func TestV2R12_5CloseDuringExpiryPreservesPersistedSecretByHostForVariantBRepair(t *testing.T) {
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

				staleCookie := fmt.Sprintf("stale_close_expiry_r12_5_%s_%d", expireMode, iter)
				ctrl := &r12ProxyControls{routinesTok: staleCookie}
				ctrl.routinesOnce.Store(true)
				ctrl.registerSynthetic(staleCookie)
				proxy := newR12DirectProxy(t, srv, ctrl)

				rawPrefs := config.NewMemoryPreferencesBackend()
				rawSecrets := config.NewMemorySecretsBackend()
				secrets := &r9ValueSecretsBackend{inner: rawSecrets}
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

				var blockOnce atomic.Bool
				blockOnce.Store(true)
				secrets.mu.Lock()
				secrets.onSet = func(key string, val []byte) error {
					if strings.HasSuffix(key, ":credential") && string(val) == staleCookie && blockOnce.CompareAndSwap(true, false) {
						close(setEntered)
						<-releaseSet
					}
					return nil
				}
				secrets.mu.Unlock()

				// 1. Trigger RoomRoutines renewal and pause inside SecretsBackend.Set(staleCookie).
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

				// 2. Expire AND Close() AppStore while stale SaveSecret is still in flight!
				triggerR12Expiry(t, ctx, st, ctrl, expireMode)
				st.Close()
				closed = true

				// 3. Release paused SaveSecret -> Variant B repair must restore origTok on disk!
				freeSet()
				select {
				case <-routinesDone:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out joining RoomRoutines after Close()")
				}

				reopened := config.NewStore(rawPrefs, rawSecrets)
				savedTok, err := reopened.LoadSecret(activeHost.ID)
				if err != nil || savedTok != origTok {
					t.Fatalf("R12 #5 P2 (%s iter %d) regression: reopened secret = %q (err=%v), want %q (stale=%q)",
						expireMode, iter, savedTok, err, origTok, staleCookie)
				}
				reopenedHost, ok := reopened.Host(activeHost.ID)
				if !ok {
					t.Fatal("expected host in reopened store")
				}
				if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
					t.Fatalf("R12 #5 P2 (%s iter %d) regression: CanResumeWorkspace accepted staleCookie", expireMode, iter)
				}
			})
		}
	}
}
