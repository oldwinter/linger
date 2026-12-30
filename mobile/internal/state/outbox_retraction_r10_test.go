package state

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestV2R10_1VerifiedLifetimeRevocationAllowsSameConnGenReverificationAndFencesStaleOp(t *testing.T) {
	t.Parallel()

	runVariant := func(t *testing.T, expireMode string, iter int) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		staleCookie := fmt.Sprintf("stale_cookie_r10_1_%s_%d", expireMode, iter)
		renewedCookie := fmt.Sprintf("renewed_cookie_r10_1_%s_%d", expireMode, iter)

		var (
			origCookieMu     sync.Mutex
			origCookie       string
			failMe401        atomic.Bool
			failTenants403   atomic.Bool
			routinesPhase    atomic.Int32 // 1 = stale held, 2 = renewed immediate
			staleOnce        atomic.Bool
			renewOnce        atomic.Bool
			staleHeadersDone = make(chan struct{})
			releaseStaleBody = make(chan struct{})
		)
		staleOnce.Store(true)
		renewOnce.Store(true)
		freeStaleBody := sync.OnceFunc(func() { close(releaseStaleBody) })
		t.Cleanup(freeStaleBody)

		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
				if c.Value == staleCookie || c.Value == renewedCookie {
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
			if failMe401.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
				return
			}
			if failTenants403.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"forbidden"}}`))
				return
			}
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" {
				switch routinesPhase.Load() {
				case 1:
					if staleOnce.CompareAndSwap(true, false) {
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
				case 2:
					if renewOnce.CompareAndSwap(true, false) {
						http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: renewedCookie, Path: "/"})
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusOK)
						_, _ = w.Write([]byte(`{"items":[]}`))
						return
					}
				}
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

		activeHost, ok := cfgStore.ActiveHost()
		if !ok {
			t.Fatal("expected active host")
		}
		origTok, err := cfgStore.LoadSecret(activeHost.ID)
		if err != nil || origTok == "" {
			t.Fatalf("LoadSecret orig: tok=%q err=%v", origTok, err)
		}
		st.mu.RLock()
		origConnGen := st.connGen
		origVGen := st.verifiedLifetimeGen
		client := st.client
		st.mu.RUnlock()
		if origVGen == 0 || client == nil {
			t.Fatalf("precondition: expected verifiedLifetimeGen>0 and client, got vGen=%d client=%v", origVGen, client)
		}

		// 1. Queue a stale renewal op on origVGen and hold its RoomRoutines body.
		routinesPhase.Store(1)
		staleDone := make(chan struct{})
		go func() {
			defer close(staleDone)
			_, _, _ = st.RoomRoutines(ctx, client, "room_general", true)
		}()
		select {
		case <-staleHeadersDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for stale RoomRoutines headers")
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			st.mu.RLock()
			queued := len(st.pendingPostDrainSecrets)
			st.mu.RUnlock()
			if queued >= 1 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for stale op to enqueue")
			}
			time.Sleep(time.Millisecond)
		}

		// 2. Expire the workspace via GET /v0/me 401 or /v0/tenants 403 on the SAME connGen.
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

		// 3. Re-verify successfully on the SAME connGen via RefreshActiveHost.
		if err := st.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("re-verification RefreshActiveHost after %s: %v", expireMode, err)
		}
		st.mu.RLock()
		afterConnGen := st.connGen
		newVGen := st.verifiedLifetimeGen
		verified := st.outboxSessionLocked().Verified
		st.mu.RUnlock()
		if afterConnGen != origConnGen || !verified || newVGen <= origVGen {
			t.Fatalf("precondition: expected same connGen=%d verified=true newVGen>%d, got connGen=%d verified=%v newVGen=%d",
				origConnGen, origVGen, afterConnGen, verified, newVGen)
		}

		// 4. Release stale op from expired origVGen; verify it stays strictly fenced
		// (must NOT overwrite new verified lifetime's secret or proof).
		freeStaleBody()
		select {
		case <-staleDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out joining stale RoomRoutines")
		}
		if tokAfterStale, err := cfgStore.LoadSecret(activeHost.ID); err != nil || tokAfterStale == staleCookie {
			t.Fatalf("R10 #1 regression: stale op from expired vGen=%d overwrote re-verified lifetime vGen=%d secret: tok=%q err=%v",
				origVGen, newVGen, tokAfterStale, err)
		}

		// 5. Issue a fresh RoomRoutines cookie renewal on the SAME connGen's new verified lifetime.
		routinesPhase.Store(2)
		if _, _, err := st.RoomRoutines(ctx, client, "room_general", true); err != nil {
			t.Fatalf("fresh RoomRoutines on re-verified lifetime: %v", err)
		}

		// 6. Close and reopen: renewed cookie + matching proof MUST persist, while old/stale bindings MUST be rejected.
		st.Close()
		closed = true

		reopened := config.NewStore(rawPrefs, rawSecrets)
		savedTok, err := reopened.LoadSecret(activeHost.ID)
		if err != nil || savedTok != renewedCookie {
			t.Fatalf("R10 #1 (%s iter %d) regression: reopened secret = %q (err=%v), want %q",
				expireMode, iter, savedTok, err, renewedCookie)
		}
		reopenedHost, ok := reopened.Host(activeHost.ID)
		if !ok {
			t.Fatal("expected host in reopened config.Store")
		}
		if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewedCookie, nil)) {
			t.Fatalf("R10 #1 (%s iter %d) regression: reopened store rejected new verified lifetime cookie proof", expireMode, iter)
		}
		if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
			t.Fatalf("R10 #1 (%s iter %d) regression: reopened store accepted prior cookie binding", expireMode, iter)
		}
		if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(staleCookie, nil)) {
			t.Fatalf("R10 #1 (%s iter %d) regression: reopened store accepted stale expired-lifetime cookie binding", expireMode, iter)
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

func TestV2R10_2SecondInFlightRenewalAfterBenignSetOnlineFalsePreservesProofChain(t *testing.T) {
	t.Parallel()

	for iter := 1; iter <= 3; iter++ {
		t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
			t.Parallel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			renewed1 := fmt.Sprintf("renewed_cookie_r10_2_first_%d", iter)
			renewed2 := fmt.Sprintf("renewed_cookie_r10_2_second_%d", iter)

			var (
				origCookieMu         sync.Mutex
				origCookie           string
				holdRoutines         atomic.Bool
				routinesOnce         atomic.Bool
				getMsgOnce           atomic.Bool
				routinesHeadersDone  = make(chan struct{})
				releaseRoutinesBody  = make(chan struct{})
				getMsgEntered        = make(chan struct{})
				releaseGetMsgHeaders = make(chan struct{})
			)
			routinesOnce.Store(true)
			getMsgOnce.Store(true)
			freeRoutinesBody := sync.OnceFunc(func() { close(releaseRoutinesBody) })
			freeGetMsgHeaders := sync.OnceFunc(func() { close(releaseGetMsgHeaders) })
			t.Cleanup(func() {
				freeRoutinesBody()
				freeGetMsgHeaders()
			})

			upstreamURL, _ := url.Parse(srv.URL)
			rp := httputil.NewSingleHostReverseProxy(upstreamURL)
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
					if c.Value == renewed1 || c.Value == renewed2 {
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
				case holdRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && routinesOnce.CompareAndSwap(true, false):
					http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: renewed1, Path: "/"})
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusOK)
					if f, ok := w.(http.Flusher); ok {
						f.Flush()
					}
					close(routinesHeadersDone)
					select {
					case <-releaseRoutinesBody:
					case <-r.Context().Done():
						return
					}
					_, _ = w.Write([]byte(`{"items":[]}`))
					return
				case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_r10_2" && getMsgOnce.CompareAndSwap(true, false):
					close(getMsgEntered)
					select {
					case <-releaseGetMsgHeaders:
					case <-r.Context().Done():
						return
					}
					http.SetCookie(w, &http.Cookie{Name: api.SessionCookieName, Value: renewed2, Path: "/"})
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.Message{
						ID: "msg_r10_2", TenantID: "ten_1", RoomID: "room_general", RawMessage: "LIVE_R10_2", MessageKind: "text",
					})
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
			t.Cleanup(func() {
				freeRoutinesBody()
				freeGetMsgHeaders()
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
			st.mu.RUnlock()
			if client == nil {
				t.Fatal("expected active client")
			}

			var (
				armed      atomic.Bool
				savedMu    sync.Mutex
				savedOrder []string
			)
			secrets.mu.Lock()
			secrets.onSet = func(key string, val []byte) error {
				if armed.Load() && strings.HasSuffix(key, ":credential") {
					savedMu.Lock()
					savedOrder = append(savedOrder, string(val))
					savedMu.Unlock()
				}
				return nil
			}
			secrets.mu.Unlock()
			armed.Store(true)

			// 1. Start RoomRoutines, wait for renewal 1 to queue while body stays held.
			holdRoutines.Store(true)
			routinesDone := make(chan struct{})
			go func() {
				defer close(routinesDone)
				_, _, _ = st.RoomRoutines(ctx, client, "room_general", true)
			}()
			select {
			case <-routinesHeadersDone:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for RoomRoutines renewal 1 headers")
			}
			waitQueued := func(want int) {
				deadline := time.Now().Add(5 * time.Second)
				for {
					st.mu.RLock()
					n := len(st.pendingPostDrainSecrets)
					st.mu.RUnlock()
					if n >= want {
						return
					}
					if time.Now().After(deadline) {
						t.Fatalf("timed out waiting for %d queued renewals, got %d", want, n)
					}
					time.Sleep(time.Millisecond)
				}
			}
			waitQueued(1)

			// 2. Start GetMessage while still verified; wait until request reaches server.
			getMsgDone := make(chan error, 1)
			go func() {
				_, gErr := client.GetMessage(ctx, "room_general", "msg_r10_2")
				getMsgDone <- gErr
			}()
			select {
			case <-getMsgEntered:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for GetMessage to reach server")
			}

			// 3. Call benign SetOnline(false) BEFORE GetMessage response headers arrive.
			st.SetOnline(false)

			// 4. Release GetMessage response headers with renewal 2 and wait until both renewals are queued.
			freeGetMsgHeaders()
			if gErr := <-getMsgDone; gErr != nil {
				t.Fatalf("GetMessage: %v", gErr)
			}
			waitQueued(2)

			// 5. Release RoomRoutines body so both queued renewals drain in order, then close & reopen.
			freeRoutinesBody()
			select {
			case <-routinesDone:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out joining RoomRoutines")
			}

			st.Close()
			closed = true
			armed.Store(false)

			savedMu.Lock()
			gotOrder := slices.Clone(savedOrder)
			savedMu.Unlock()
			wantOrder := []string{renewed1, renewed2}
			if !slices.Equal(gotOrder, wantOrder) {
				t.Fatalf("R10 #2 (iter %d) regression: savedOrder = %v, want %v", iter, gotOrder, wantOrder)
			}

			reopened := config.NewStore(rawPrefs, rawSecrets)
			savedTok, err := reopened.LoadSecret(activeHost.ID)
			if err != nil || savedTok != renewed2 {
				t.Fatalf("R10 #2 (iter %d) regression: reopened secret = %q (err=%v), want %q", iter, savedTok, err, renewed2)
			}
			reopenedHost, ok := reopened.Host(activeHost.ID)
			if !ok {
				t.Fatal("expected host in reopened config.Store")
			}
			if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewed2, nil)) {
				t.Fatalf("R10 #2 (iter %d) regression: CanResumeWorkspace rejected 2nd chained cookie after SetOnline(false)", iter)
			}
			if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewed1, nil)) {
				t.Fatalf("R10 #2 (iter %d) regression: CanResumeWorkspace still accepted superseded 1st cookie", iter)
			}
			if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(origTok, nil)) {
				t.Fatalf("R10 #2 (iter %d) regression: CanResumeWorkspace still accepted original cookie", iter)
			}
		})
	}
}
