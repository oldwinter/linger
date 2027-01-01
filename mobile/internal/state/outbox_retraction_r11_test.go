package state

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestV2R11_1PreExpiryGetMessageHeldPastReverificationAndFreshRenewalIsDroppedByAuthEpoch(t *testing.T) {
	t.Parallel()

	runVariant := func(t *testing.T, expireMode string, iter int) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		staleCookie := fmt.Sprintf("stale_getmsg_r11_1_%s_%d", expireMode, iter)
		freshCookie := fmt.Sprintf("fresh_routines_r11_1_%s_%d", expireMode, iter)

		var (
			origCookieMu   sync.Mutex
			origCookie     string
			failMe401      atomic.Bool
			failTenants403 atomic.Bool
			renewRoutines  atomic.Bool
			getMsgOnce     atomic.Bool
			routinesOnce   atomic.Bool
			getMsgEntered  = make(chan struct{})
			releaseGetMsg  = make(chan struct{})
		)
		getMsgOnce.Store(true)
		routinesOnce.Store(true)
		freeGetMsg := sync.OnceFunc(func() { close(releaseGetMsg) })
		t.Cleanup(freeGetMsg)

		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
				if c.Value == staleCookie || c.Value == freshCookie {
					origCookieMu.Lock()
					valid := origCookie
					origCookieMu.Unlock()
					if valid != "" {
						r = r.Clone(r.Context())
						r.Header.Set("Cookie", api.SessionCookieName+"="+valid)
					}
				} else {
					origCookieMu.Lock()
					origCookie = c.Value
					origCookieMu.Unlock()
				}
			}
			switch {
			case failMe401.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
				return
			case failTenants403.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"forbidden"}}`))
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_r11_1_stale" && getMsgOnce.CompareAndSwap(true, false):
				close(getMsgEntered)
				select {
				case <-releaseGetMsg:
				case <-r.Context().Done():
					return
				}
				http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: staleCookie, Path: "/"})
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_r11_1_stale", TenantID: "ten_1", RoomID: "room_general", RawMessage: "STALE_R11_1", MessageKind: "text",
				})
				return
			case renewRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && routinesOnce.CompareAndSwap(true, false):
				http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: freshCookie, Path: "/"})
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"items":[]}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		rawPrefs := config.NewMemoryPreferencesBackend()
		rawSecrets := config.NewMemorySecretsBackend()
		cfgStore := config.NewStore(rawPrefs, rawSecrets)
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		closed := false
		t.Cleanup(func() {
			freeGetMsg()
			if !closed {
				st.Close()
			}
		})

		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		activeHost, ok := cfgStore.ActiveHost()
		if !ok {
			t.Fatal("expected active host")
		}
		origTok, err := cfgStore.LoadSecret(activeHost.ID)
		if err != nil || origTok == "" {
			t.Fatalf("LoadSecret orig: tok=%q err=%v", origTok, err)
		}
		st.mu.RLock()
		client := st.client
		origConnGen := st.connGen
		st.mu.RUnlock()

		// 1. Start GetMessage BEFORE expiry and hold its response headers.
		getMsgErrCh := make(chan error, 1)
		go func() {
			_, gErr := client.GetMessage(ctx, "room_general", "msg_r11_1_stale")
			getMsgErrCh <- gErr
		}()
		select {
		case <-getMsgEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for pre-expiry GetMessage to reach server")
		}

		// 2. Trigger expiry (401 or 403) -> PhaseExpired on same connGen.
		switch expireMode {
		case "me_401":
			failMe401.Store(true)
		case "tenants_403":
			failTenants403.Store(true)
		default:
			t.Fatalf("unknown expireMode %q", expireMode)
		}
		if err := st.RefreshActiveHost(ctx); err == nil {
			t.Fatalf("expected %s RefreshActiveHost to fail", expireMode)
		}
		failMe401.Store(false)
		failTenants403.Store(false)
		if st.Snapshot().Phase != PhaseExpired {
			t.Fatalf("expected PhaseExpired after %s, got %v", expireMode, st.Snapshot().Phase)
		}

		// 3. Re-verify on the SAME connGen via RefreshActiveHost.
		if err := st.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("re-verify RefreshActiveHost: %v", err)
		}
		if !st.OutboxSession().Verified {
			t.Fatal("expected Verified=true after RefreshActiveHost")
		}
		st.mu.RLock()
		afterConnGen := st.connGen
		st.mu.RUnlock()
		if afterConnGen != origConnGen {
			t.Fatalf("expected same connGen=%d, got %d", origConnGen, afterConnGen)
		}

		// 4. Confirm fresh RoomRoutines cookie renewal persists.
		renewRoutines.Store(true)
		if _, _, err := st.RoomRoutines(ctx, client, "room_general", true); err != nil {
			t.Fatalf("fresh RoomRoutines: %v", err)
		}
		if gotTok, err := cfgStore.LoadSecret(activeHost.ID); err != nil || gotTok != freshCookie {
			t.Fatalf("precondition: expected freshCookie persisted before releasing stale GetMessage, got %q (err=%v)", gotTok, err)
		}

		// 5. Release old pre-expiry GetMessage response carrying staleCookie.
		freeGetMsg()
		if gErr := <-getMsgErrCh; gErr != nil {
			t.Fatalf("stale GetMessage: %v", gErr)
		}

		// 6. Close and reopen: freshCookie + freshProof MUST survive; staleCookie MUST be rejected!
		st.Close()
		closed = true

		reopened := config.NewStore(rawPrefs, rawSecrets)
		savedTok, err := reopened.LoadSecret(activeHost.ID)
		if err != nil || savedTok != freshCookie {
			t.Fatalf("R11 #1 P1 (%s iter %d) regression: reopened secret = %q (err=%v), want %q",
				expireMode, iter, savedTok, err, freshCookie)
		}
		reopenedHost, ok := reopened.Host(activeHost.ID)
		if !ok {
			t.Fatal("expected host in reopened config.Store")
		}
		if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(freshCookie, nil)) {
			t.Fatalf("R11 #1 P1 (%s iter %d) regression: CanResumeWorkspace rejected freshCookie", expireMode, iter)
		}
		if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
			t.Fatalf("R11 #1 P1 (%s iter %d) regression: CanResumeWorkspace accepted staleCookie", expireMode, iter)
		}
		if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
			t.Fatalf("R11 #1 P1 (%s iter %d) regression: CanResumeWorkspace accepted origTok", expireMode, iter)
		}
	}

	for _, mode := range []string{"me_401", "tenants_403"} {
		for iter := 1; iter <= 3; iter++ {
			t.Run(fmt.Sprintf("%s_iter_%d", mode, iter), func(t *testing.T) {
				runVariant(t, mode, iter)
			})
		}
	}
}

func TestV2R11_2MinValidVerifiedGenFencesStaleOpAcross70ExpiryReverifyCycles(t *testing.T) {
	t.Parallel()

	runVariant := func(t *testing.T, expireMode string) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		staleCookie := "stale_cycle1_r11_2_" + expireMode
		var (
			origCookieMu     sync.Mutex
			origCookie       string
			failMe401        atomic.Bool
			failTenants403   atomic.Bool
			holdRoutines     atomic.Bool
			holdOnce         atomic.Bool
			staleHeadersDone = make(chan struct{})
			releaseStaleBody = make(chan struct{})
		)
		holdOnce.Store(true)
		freeStaleBody := sync.OnceFunc(func() { close(releaseStaleBody) })
		t.Cleanup(freeStaleBody)

		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
				if c.Value == staleCookie {
					origCookieMu.Lock()
					valid := origCookie
					origCookieMu.Unlock()
					if valid != "" {
						r = r.Clone(r.Context())
						r.Header.Set("Cookie", api.SessionCookieName+"="+valid)
					}
				} else {
					origCookieMu.Lock()
					origCookie = c.Value
					origCookieMu.Unlock()
				}
			}
			switch {
			case failMe401.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
				return
			case failTenants403.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"forbidden"}}`))
				return
			case holdRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && holdOnce.CompareAndSwap(true, false):
				http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: staleCookie, Path: "/"})
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusOK)
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				close(staleHeadersDone)
				select {
				case <-releaseStaleBody:
				case <-r.Context().Done():
					return
				}
				_, _ = w.Write([]byte(`{"items":[]}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		rawPrefs := config.NewMemoryPreferencesBackend()
		rawSecrets := config.NewMemorySecretsBackend()
		cfgStore := config.NewStore(rawPrefs, rawSecrets)
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		closed := false
		t.Cleanup(func() {
			freeStaleBody()
			if !closed {
				st.Close()
			}
		})

		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		activeHost, ok := cfgStore.ActiveHost()
		if !ok {
			t.Fatal("expected active host")
		}
		origTok, err := cfgStore.LoadSecret(activeHost.ID)
		if err != nil || origTok == "" {
			t.Fatalf("LoadSecret orig: tok=%q err=%v", origTok, err)
		}
		st.mu.RLock()
		client := st.client
		st.mu.RUnlock()

		// 1. Queue a cycle-1 renewal op and hold RoomRoutines body across 70 cycles.
		holdRoutines.Store(true)
		staleDone := make(chan struct{})
		go func() {
			defer close(staleDone)
			_, _, _ = st.RoomRoutines(ctx, client, "room_general", true)
		}()
		select {
		case <-staleHeadersDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for cycle-1 RoomRoutines headers")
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
				t.Fatal("timed out waiting for cycle-1 renewal op to queue")
			}
			time.Sleep(time.Millisecond)
		}

		// 2. Drive 70 expiry + re-verification cycles on the same connection (> 64 old map cap).
		// Trigger 1 real HTTP expiry + re-verify at cycle 1 and cycle 70, plus 68 lock-level
		// expiry + verified-lifetime bind transitions so all 70 cycles complete rapidly and deterministically.
		runRealCycle := func(cycle int) {
			if expireMode == "me_401" {
				failMe401.Store(true)
			} else {
				failTenants403.Store(true)
			}
			if err := st.RefreshActiveHost(ctx); err == nil {
				t.Fatalf("cycle %d: expected %s RefreshActiveHost to fail", cycle, expireMode)
			}
			failMe401.Store(false)
			failTenants403.Store(false)
			if err := st.RefreshActiveHost(ctx); err != nil {
				t.Fatalf("cycle %d: re-verify RefreshActiveHost: %v", cycle, err)
			}
		}

		runRealCycle(1)
		st.mu.Lock()
		hCur, _ := cfgStore.ActiveHost()
		for i := 2; i <= 69; i++ {
			st.revokeActiveVerifiedLifetimeLocked(st.connGen)
			st.beginVerifiedLifetimeLocked(st.connGen, hCur, st.workspaceKey, origTok, true)
		}
		st.mu.Unlock()
		runRealCycle(70)

		st.mu.RLock()
		minValid := st.minValidVerifiedGenForHostLocked(makeHostSecretKey(activeHost.ID, activeHost.AddedAt))
		mapLen := len(st.verifiedProofKey)
		st.mu.RUnlock()
		if minValid < 70 {
			t.Fatalf("precondition: expected minValidVerifiedGen >= 70 after 70 cycles, got %d", minValid)
		}
		if mapLen > 4 {
			t.Fatalf("expected pruned verifiedProofKey map to stay O(1), got %d entries", mapLen)
		}

		// 3. Release cycle-1 RoomRoutines body; stale cycle-1 op MUST still be fenced!
		freeStaleBody()
		select {
		case <-staleDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out joining cycle-1 RoomRoutines")
		}

		st.Close()
		closed = true

		reopened := config.NewStore(rawPrefs, rawSecrets)
		savedTok, err := reopened.LoadSecret(activeHost.ID)
		if err != nil || savedTok != origTok {
			t.Fatalf("R11 #2 (%s) regression: cycle-1 stale op overwrote secret after 70 cycles: got=%q want=%q (err=%v)",
				expireMode, savedTok, origTok, err)
		}
		reopenedHost, ok := reopened.Host(activeHost.ID)
		if !ok {
			t.Fatal("expected host in reopened config.Store")
		}
		if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
			t.Fatalf("R11 #2 (%s) regression: stale cycle-1 op resumed workspace after 70 cycles", expireMode)
		}
		if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
			t.Fatalf("R11 #2 (%s) regression: current verified session proof rejected", expireMode)
		}
	}

	t.Run("me_401", func(t *testing.T) { runVariant(t, "me_401") })
	t.Run("tenants_403", func(t *testing.T) { runVariant(t, "tenants_403") })
}

func TestV2R11_3SecretAndProofStaySynchronizedAcrossExpiryReverifyOverlaps(t *testing.T) {
	t.Parallel()

	t.Run("variant_a_old_op_drained_during_expiry", func(t *testing.T) {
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

					staleCookie := fmt.Sprintf("stale_varA_%s_%d", expireMode, iter)
					var (
						origCookieMu     sync.Mutex
						origCookie       string
						failMe401        atomic.Bool
						failTenants403   atomic.Bool
						holdRoutines     atomic.Bool
						holdOnce         atomic.Bool
						staleHeadersDone = make(chan struct{})
						releaseStaleBody = make(chan struct{})
					)
					holdOnce.Store(true)
					freeStaleBody := sync.OnceFunc(func() { close(releaseStaleBody) })
					t.Cleanup(freeStaleBody)

					upstreamURL, _ := url.Parse(srv.URL)
					rp := httputil.NewSingleHostReverseProxy(upstreamURL)
					proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
							if c.Value == staleCookie {
								origCookieMu.Lock()
								valid := origCookie
								origCookieMu.Unlock()
								if valid != "" {
									r = r.Clone(r.Context())
									r.Header.Set("Cookie", api.SessionCookieName+"="+valid)
								}
							} else {
								origCookieMu.Lock()
								origCookie = c.Value
								origCookieMu.Unlock()
							}
						}
						switch {
						case failMe401.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me":
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusUnauthorized)
							_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
							return
						case failTenants403.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusForbidden)
							_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"forbidden"}}`))
							return
						case holdRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && holdOnce.CompareAndSwap(true, false):
							http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: staleCookie, Path: "/"})
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusOK)
							if f, ok := w.(http.Flusher); ok {
								f.Flush()
							}
							close(staleHeadersDone)
							select {
							case <-releaseStaleBody:
							case <-r.Context().Done():
								return
							}
							_, _ = w.Write([]byte(`{"items":[]}`))
							return
						}
						rp.ServeHTTP(w, r)
					}))
					t.Cleanup(proxy.Close)

					rawPrefs := config.NewMemoryPreferencesBackend()
					rawSecrets := config.NewMemorySecretsBackend()
					cfgStore := config.NewStore(rawPrefs, rawSecrets)
					st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
					closed := false
					t.Cleanup(func() {
						freeStaleBody()
						if !closed {
							st.Close()
						}
					})

					ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
					defer cancel()
					if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
						t.Fatalf("LoginDirect: %v", err)
					}
					waitInitialConnectSettled(t, ctx, st)

					activeHost, _ := cfgStore.ActiveHost()
					origTok, _ := cfgStore.LoadSecret(activeHost.ID)
					st.mu.RLock()
					client := st.client
					st.mu.RUnlock()

					// Queue renewal while verified, hold body.
					holdRoutines.Store(true)
					done := make(chan struct{})
					go func() {
						defer close(done)
						_, _, _ = st.RoomRoutines(ctx, client, "room_general", true)
					}()
					<-staleHeadersDone
					deadline := time.Now().Add(5 * time.Second)
					for {
						st.mu.RLock()
						n := len(st.pendingPostDrainSecrets)
						st.mu.RUnlock()
						if n >= 1 {
							break
						}
						if time.Now().After(deadline) {
							t.Fatal("timed out waiting for stale op to queue")
						}
						time.Sleep(time.Millisecond)
					}

					// Expire workspace, THEN drain the stale op DURING expiry.
					if expireMode == "me_401" {
						failMe401.Store(true)
					} else {
						failTenants403.Store(true)
					}
					_ = st.RefreshActiveHost(ctx)
					failMe401.Store(false)
					failTenants403.Store(false)
					if st.Snapshot().Phase != PhaseExpired {
						t.Fatalf("expected PhaseExpired, got %v", st.Snapshot().Phase)
					}

					freeStaleBody()
					<-done

					// Expired op must NOT have written staleCookie to SecretsBackend.
					if midTok, err := cfgStore.LoadSecret(activeHost.ID); err != nil || midTok != origTok {
						t.Fatalf("R11 #3 Variant A (%s iter %d) regression: expired op wrote %q to SecretsBackend (want %q)",
							expireMode, iter, midTok, origTok)
					}

					// Re-verify, close, and reopen: secret and proof MUST match origTok!
					if err := st.RefreshActiveHost(ctx); err != nil {
						t.Fatalf("re-verify RefreshActiveHost: %v", err)
					}
					st.Close()
					closed = true

					reopened := config.NewStore(rawPrefs, rawSecrets)
					savedTok, err := reopened.LoadSecret(activeHost.ID)
					if err != nil || savedTok != origTok {
						t.Fatalf("R11 #3 Variant A (%s iter %d) regression: reopened secret = %q, want %q (err=%v)",
							expireMode, iter, savedTok, origTok, err)
					}
					reopenedHost, _ := reopened.Host(activeHost.ID)
					if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
						t.Fatalf("R11 #3 Variant A (%s iter %d) regression: CanResumeWorkspace rejected origTok", expireMode, iter)
					}
					if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
						t.Fatalf("R11 #3 Variant A (%s iter %d) regression: CanResumeWorkspace accepted staleCookie", expireMode, iter)
					}
				})
			}
		}
	})

	t.Run("variant_b_old_op_secrets_set_spans_expiry_and_reverify", func(t *testing.T) {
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

					staleCookie := fmt.Sprintf("stale_varB_%s_%d", expireMode, iter)
					var (
						origCookieMu   sync.Mutex
						origCookie     string
						failMe401      atomic.Bool
						failTenants403 atomic.Bool
						renewRoutines  atomic.Bool
						routinesOnce   atomic.Bool
					)
					routinesOnce.Store(true)

					upstreamURL, _ := url.Parse(srv.URL)
					rp := httputil.NewSingleHostReverseProxy(upstreamURL)
					proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
							if c.Value == staleCookie {
								origCookieMu.Lock()
								valid := origCookie
								origCookieMu.Unlock()
								if valid != "" {
									r = r.Clone(r.Context())
									r.Header.Set("Cookie", api.SessionCookieName+"="+valid)
								}
							} else {
								origCookieMu.Lock()
								origCookie = c.Value
								origCookieMu.Unlock()
							}
						}
						switch {
						case failMe401.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me":
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusUnauthorized)
							_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
							return
						case failTenants403.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusForbidden)
							_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"forbidden"}}`))
							return
						case renewRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && routinesOnce.CompareAndSwap(true, false):
							http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: staleCookie, Path: "/"})
							w.Header().Set("Content-Type", "application/json")
							_, _ = w.Write([]byte(`{"items":[]}`))
							return
						}
						rp.ServeHTTP(w, r)
					}))
					t.Cleanup(proxy.Close)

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

					ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
					defer cancel()
					if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
						t.Fatalf("LoginDirect: %v", err)
					}
					waitInitialConnectSettled(t, ctx, st)

					activeHost, _ := cfgStore.ActiveHost()
					origTok, _ := cfgStore.LoadSecret(activeHost.ID)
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
					renewRoutines.Store(true)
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

					// 2. While SecretsBackend.Set(staleCookie) is paused, expire AND re-verify!
					if expireMode == "me_401" {
						failMe401.Store(true)
					} else {
						failTenants403.Store(true)
					}
					_ = st.RefreshActiveHost(ctx)
					failMe401.Store(false)
					failTenants403.Store(false)
					if st.Snapshot().Phase != PhaseExpired {
						t.Fatalf("expected PhaseExpired, got %v", st.Snapshot().Phase)
					}
					if err := st.RefreshActiveHost(ctx); err != nil {
						t.Fatalf("re-verify RefreshActiveHost while old Set paused: %v", err)
					}

					// 3. Release paused stale SecretsBackend.Set; verify secret is repaired to match re-verified proof!
					freeSet()
					select {
					case <-routinesDone:
					case <-time.After(5 * time.Second):
						t.Fatal("timed out joining RoomRoutines")
					}

					st.Close()
					closed = true

					reopened := config.NewStore(rawPrefs, rawSecrets)
					savedTok, err := reopened.LoadSecret(activeHost.ID)
					if err != nil || savedTok != origTok {
						t.Fatalf("R11 #3 Variant B (%s iter %d) regression: reopened secret = %q, want %q (err=%v)",
							expireMode, iter, savedTok, origTok, err)
					}
					reopenedHost, _ := reopened.Host(activeHost.ID)
					if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
						t.Fatalf("R11 #3 Variant B (%s iter %d) regression: CanResumeWorkspace rejected origTok", expireMode, iter)
					}
					if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
						t.Fatalf("R11 #3 Variant B (%s iter %d) regression: CanResumeWorkspace accepted staleCookie", expireMode, iter)
					}
				})
			}
		}
	})

	t.Run("variant_c_reverifying_get_me_itself_renews_cookie", func(t *testing.T) {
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

					meRenewedCookie := fmt.Sprintf("me_renewed_varC_%s_%d", expireMode, iter)
					var (
						origCookieMu   sync.Mutex
						origCookie     string
						failMe401      atomic.Bool
						failTenants403 atomic.Bool
						renewOnMe      atomic.Bool
					)

					upstreamURL, _ := url.Parse(srv.URL)
					rp := httputil.NewSingleHostReverseProxy(upstreamURL)
					proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
							if c.Value == meRenewedCookie {
								origCookieMu.Lock()
								valid := origCookie
								origCookieMu.Unlock()
								if valid != "" {
									r = r.Clone(r.Context())
									r.Header.Set("Cookie", api.SessionCookieName+"="+valid)
								}
							} else {
								origCookieMu.Lock()
								origCookie = c.Value
								origCookieMu.Unlock()
							}
						}
						switch {
						case failMe401.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me":
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusUnauthorized)
							_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
							return
						case failTenants403.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusForbidden)
							_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"forbidden"}}`))
							return
						case r.Method == http.MethodGet && r.URL.Path == "/v0/me" && renewOnMe.CompareAndSwap(true, false):
							http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: meRenewedCookie, Path: "/"})
						}
						rp.ServeHTTP(w, r)
					}))
					t.Cleanup(proxy.Close)

					rawPrefs := config.NewMemoryPreferencesBackend()
					rawSecrets := config.NewMemorySecretsBackend()
					cfgStore := config.NewStore(rawPrefs, rawSecrets)
					st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
					closed := false
					t.Cleanup(func() {
						if !closed {
							st.Close()
						}
					})

					ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
					defer cancel()
					if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
						t.Fatalf("LoginDirect: %v", err)
					}
					waitInitialConnectSettled(t, ctx, st)

					activeHost, _ := cfgStore.ActiveHost()
					origTok, _ := cfgStore.LoadSecret(activeHost.ID)

					// 1. Expire workspace via 401 or 403.
					if expireMode == "me_401" {
						failMe401.Store(true)
					} else {
						failTenants403.Store(true)
					}
					_ = st.RefreshActiveHost(ctx)
					failMe401.Store(false)
					failTenants403.Store(false)
					if st.Snapshot().Phase != PhaseExpired {
						t.Fatalf("expected PhaseExpired, got %v", st.Snapshot().Phase)
					}

					// 2. Re-verifying GET /v0/me ITSELF returns a renewed Set-Cookie!
					renewOnMe.Store(true)
					if err := st.RefreshActiveHost(ctx); err != nil {
						t.Fatalf("re-verify RefreshActiveHost with renewed /v0/me cookie: %v", err)
					}
					if !st.OutboxSession().Verified {
						t.Fatal("expected Verified=true after re-verification")
					}

					// 3. Close and reopen: meRenewedCookie MUST persist and resume, while origTok MUST be rejected!
					st.Close()
					closed = true

					reopened := config.NewStore(rawPrefs, rawSecrets)
					savedTok, err := reopened.LoadSecret(activeHost.ID)
					if err != nil || savedTok != meRenewedCookie {
						t.Fatalf("R11 #3 Variant C (%s iter %d) regression: reopened secret = %q, want %q (err=%v)",
							expireMode, iter, savedTok, meRenewedCookie, err)
					}
					reopenedHost, _ := reopened.Host(activeHost.ID)
					if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(meRenewedCookie, nil)) {
						t.Fatalf("R11 #3 Variant C (%s iter %d) regression: CanResumeWorkspace rejected meRenewedCookie", expireMode, iter)
					}
					if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
						t.Fatalf("R11 #3 Variant C (%s iter %d) regression: CanResumeWorkspace accepted stale origTok", expireMode, iter)
					}
				})
			}
		}
	})
}
