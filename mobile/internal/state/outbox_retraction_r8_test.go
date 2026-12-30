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
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type r8HookedSecretsBackend struct {
	inner    config.SecretsBackend
	mu       sync.Mutex
	onSet    func(key string) error
	onDelete func(key string) error
}

func (b *r8HookedSecretsBackend) Get(key string) ([]byte, error) { return b.inner.Get(key) }

func (b *r8HookedSecretsBackend) Set(key string, val []byte) error {
	b.mu.Lock()
	fn := b.onSet
	b.mu.Unlock()
	if fn != nil {
		if err := fn(key); err != nil {
			return err
		}
	}
	return b.inner.Set(key, val)
}

func (b *r8HookedSecretsBackend) Delete(key string) error {
	b.mu.Lock()
	fn := b.onDelete
	b.mu.Unlock()
	if fn != nil {
		if err := fn(key); err != nil {
			return err
		}
	}
	return b.inner.Delete(key)
}

func TestV2R8_3UnpairHostPausedAtCredentialDeleteDoesNotDisconnectNewerHostB(t *testing.T) {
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

	rawPrefs := config.NewMemoryPreferencesBackend()
	rawSecrets := config.NewMemorySecretsBackend()
	secrets := &r8HookedSecretsBackend{inner: rawSecrets}
	cfgStore := config.NewStore(rawPrefs, secrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()

	hostB, err := st.LoginDirect(ctx, srvB.URL, "alex@linger.dev", "linger-pass", true)
	if err != nil {
		t.Fatalf("LoginDirect B: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	hostA, err := st.LoginDirect(ctx, srvA.URL, "alex@linger.dev", "linger-pass", true)
	if err != nil {
		t.Fatalf("LoginDirect A: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)
	if hostA.ID == hostB.ID {
		t.Fatalf("precondition: expected distinct host IDs, got %q", hostA.ID)
	}

	delEntered := make(chan struct{})
	releaseDel := make(chan struct{})
	freeDel := sync.OnceFunc(func() { close(releaseDel) })
	t.Cleanup(freeDel)

	var blockOnce atomic.Bool
	blockOnce.Store(true)
	wantSecretKey := "host:" + hostA.ID + ":credential"
	secrets.mu.Lock()
	secrets.onDelete = func(key string) error {
		// Pause specifically at RemoveHostIfOpGen's credential Delete AFTER
		// host A's profile has already been removed (not earlier Logout cleanup).
		if key == wantSecretKey {
			if _, stillHasA := cfgStore.Host(hostA.ID); !stillHasA && blockOnce.CompareAndSwap(true, false) {
				close(delEntered)
				<-releaseDel
			}
		}
		return nil
	}
	secrets.mu.Unlock()

	unpairDone := make(chan error, 1)
	go func() {
		unpairDone <- st.UnpairHost(ctx, hostA.ID)
	}()

	select {
	case <-delEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for UnpairHost(A) to pause at credential Delete")
	}

	// While UnpairHost(A) is paused at credential Delete after A's profile was
	// removed, connect to different saved host B and wait for PhaseConnected.
	if err := st.ConnectHost(ctx, hostB.ID); err != nil {
		t.Fatalf("ConnectHost(B): %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)
	if snap := st.Snapshot(); snap.Phase != PhaseConnected || snap.ActiveHost == nil || snap.ActiveHost.ID != hostB.ID {
		t.Fatalf("precondition: expected host B PhaseConnected, got phase=%v active=%+v", snap.Phase, snap.ActiveHost)
	}

	freeDel()

	if uErr := <-unpairDone; uErr != nil {
		t.Fatalf("R8 #3 regression: UnpairHost(A) err = %v, want nil", uErr)
	}

	snap := st.Snapshot()
	if snap.Phase != PhaseConnected || snap.ActiveHost == nil || snap.ActiveHost.ID != hostB.ID {
		t.Fatalf("R8 #3 regression: UnpairHost(A) disconnected newly connected host B: phase=%v active=%+v", snap.Phase, snap.ActiveHost)
	}
	active, ok := cfgStore.ActiveHost()
	if !ok || active.ID != hostB.ID {
		t.Fatalf("R8 #3 regression: config ActiveHost mismatch: ok=%v active=%+v want=%q", ok, active, hostB.ID)
	}
	if _, stillHasA := cfgStore.Host(hostA.ID); stillHasA {
		t.Fatalf("expected host A %q removed from config", hostA.ID)
	}
}

func TestV2R8_6AlreadyDequeuedRenewedCookieFinishingAfterVerifiedClosePersistsProof(t *testing.T) {
	t.Parallel()

	for iter := range 3 {
		t.Run(fmt.Sprintf("iter_%d", iter+1), func(t *testing.T) {
			t.Parallel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			renewedCookie := fmt.Sprintf("renewed_cookie_r8_6_iter_%d", iter+1)
			upstreamURL, _ := url.Parse(srv.URL)
			rp := httputil.NewSingleHostReverseProxy(upstreamURL)
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r8_6":
					http.SetCookie(w, &http.Cookie{
						Name:  api.SessionCookieName,
						Value: renewedCookie,
						Path:  "/",
					})
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.Message{
						ID: "msg_a_r8_6", TenantID: "ten_1", RoomID: "room_general", RawMessage: "LIVE_A_R8_6", MessageKind: "text",
					})
					return
				case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r8_6":
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				rp.ServeHTTP(w, r)
			}))
			t.Cleanup(proxy.Close)

			dataDir := t.TempDir()
			rawPrefs := config.NewMemoryPreferencesBackend()
			rawSecrets := config.NewMemorySecretsBackend()
			secrets := &r8HookedSecretsBackend{inner: rawSecrets}
			cfgStore := config.NewStore(rawPrefs, secrets)
			st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
			closed := false
			secretSetEntered := make(chan struct{})
			releaseSecretSet := make(chan struct{})
			freeSecretSet := sync.OnceFunc(func() { close(releaseSecretSet) })
			t.Cleanup(func() {
				freeSecretSet()
				if !closed {
					st.Close()
				}
			})

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st)

			activeHost, ok := cfgStore.ActiveHost()
			if !ok {
				t.Fatal("expected active host")
			}

			qA := InlineQuote{MessageID: "msg_a_r8_6", Text: "> Alice:\n> LIVE_A_R8_6", SourceText: "> Alice:\n> LIVE_A_R8_6"}
			qB := InlineQuote{MessageID: "msg_b_r8_6", Text: "> Bob:\n> LIVE_B_R8_6", SourceText: "> Bob:\n> LIVE_B_R8_6"}
			st.mu.Lock()
			st.online = false
			st.mu.Unlock()
			if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r8_6", nil, nil, SendMessageOptions{
				InlineQuotes: []InlineQuote{qA, qB},
			}); err != nil {
				t.Fatalf("offline enqueue: %v", err)
			}
			st.mu.Lock()
			st.online = true
			st.mu.Unlock()

			var blockOnce atomic.Bool
			blockOnce.Store(true)
			secrets.mu.Lock()
			secrets.onSet = func(key string) error {
				if strings.HasSuffix(key, ":credential") && blockOnce.CompareAndSwap(true, false) {
					close(secretSetEntered)
					<-releaseSecretSet
				}
				return nil
			}
			secrets.mu.Unlock()

			drainDone := make(chan struct{})
			go func() {
				defer close(drainDone)
				_, _ = st.DrainMessageOutbox(ctx)
			}()

			select {
			case <-secretSetEntered:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for already-dequeued renewed-cookie secrets.Set")
			}

			// Precondition: queue is ALREADY empty and workspace is STILL verified.
			st.mu.RLock()
			queued := len(st.pendingPostDrainSecrets)
			verified := st.outboxSessionLocked().Verified
			st.mu.RUnlock()
			if queued != 0 || !verified {
				t.Fatalf("precondition mismatch: pendingPostDrainSecrets=%d verified=%v", queued, verified)
			}

			// Close while already-dequeued secrets.Set is paused and workspace is still verified.
			closeDone := make(chan struct{})
			go func() {
				st.Close()
				closed = true
				close(closeDone)
			}()
			select {
			case <-closeDone:
			case <-time.After(5 * time.Second):
				t.Fatal("R8 #6 regression: Close() blocked waiting on already-dequeued secrets.Set")
			}

			freeSecretSet()
			select {
			case <-drainDone:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out joining manual DrainMessageOutbox after releasing secrets.Set")
			}

			reopenedCfg := config.NewStore(rawPrefs, rawSecrets)
			savedTok, err := reopenedCfg.LoadSecret(activeHost.ID)
			if err != nil || savedTok != renewedCookie {
				t.Fatalf("R8 #6 regression: reopened secret = %q (err=%v), want %q", savedTok, err, renewedCookie)
			}
			reopenedHost, ok := reopenedCfg.Host(activeHost.ID)
			if !ok {
				t.Fatal("expected host in reopened config.Store")
			}
			renewedBinding := config.BindCredentials(renewedCookie, nil)
			if !reopenedCfg.CanResumeWorkspace(reopenedHost, renewedBinding) {
				t.Fatal("R8 #6 regression: CanResumeWorkspace rejected proof after already-dequeued renewed-cookie secrets.Set finished post-Close")
			}
		})
	}
}

func TestV2R8_7RoomRoutinesRenewedCookieRunsSecretAndPrefsHooksOutsideRoutineSessionMu(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	const renewedCookie = "renewed_cookie_r8_7_routines"
	var renewOnRoutines atomic.Bool
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if renewOnRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" {
			http.SetCookie(w, &http.Cookie{
				Name:  api.SessionCookieName,
				Value: renewedCookie,
				Path:  "/",
			})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []api.Routine{{ID: "rt_r8_7", RoomID: "room_general", Name: "Daily Check"}},
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	rawPrefs := config.NewMemoryPreferencesBackend()
	rawSecrets := config.NewMemorySecretsBackend()
	prefs := &faultHookedPrefsBackend{inner: rawPrefs}
	secrets := &r8HookedSecretsBackend{inner: rawSecrets}
	cfgStore := config.NewStore(prefs, secrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	st.mu.RLock()
	rs := st.routineSession
	client := st.client
	st.mu.RUnlock()
	if rs == nil || client == nil {
		t.Fatalf("precondition: expected routineSession and client, got rs=%v client=%v", rs, client)
	}

	var (
		armed                 atomic.Bool
		secretHookHit         atomic.Bool
		prefsHookHit          atomic.Bool
		secretRoutineMuHeld   atomic.Bool
		prefsRoutineMuHeld    atomic.Bool
		secretStoreMuHeld     atomic.Bool
		prefsStoreMuHeld      atomic.Bool
		secretConfigMuBlocked atomic.Bool
		prefsConfigMuBlocked  atomic.Bool
		reenterArmed          atomic.Bool
		reenterSucceeded      atomic.Bool
		reenterErr            error
		reenterMu             sync.Mutex
	)
	reenterArmed.Store(true)

	checkLocks := func(routineHeld, storeHeld, cfgBlocked *atomic.Bool) {
		if rs.mu.TryLock() {
			rs.mu.Unlock()
		} else {
			routineHeld.Store(true)
		}
		// Prove s.mu is not held by the calling goroutine (non-reentrant Lock
		// cannot succeed if already held; use TryLock first, with brief bounded
		// fallback only for transient background RLock readers).
		locked := st.mu.TryLock()
		if locked {
			st.mu.Unlock()
		} else {
			done := make(chan struct{})
			go func() {
				st.mu.Lock()
				st.mu.Unlock()
				close(done)
			}()
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				storeHeld.Store(true)
			}
		}
		// Prove config.Store.mu is not held (BeginHostOp acquires exclusive config.Store.mu.Lock).
		cfgDone := make(chan struct{})
		go func() {
			_ = cfgStore.BeginHostOp("r8_7_mu_probe")
			close(cfgDone)
		}()
		select {
		case <-cfgDone:
		case <-time.After(2 * time.Second):
			cfgBlocked.Store(true)
		}
	}

	secrets.mu.Lock()
	secrets.onSet = func(key string) error {
		if !armed.Load() || !strings.HasSuffix(key, ":credential") {
			return nil
		}
		secretHookHit.Store(true)
		checkLocks(&secretRoutineMuHeld, &secretStoreMuHeld, &secretConfigMuBlocked)
		if reenterArmed.CompareAndSwap(true, false) {
			err := st.ClearCache(ctx)
			reenterMu.Lock()
			reenterErr = err
			reenterMu.Unlock()
			reenterSucceeded.Store(true)
		}
		return nil
	}
	secrets.mu.Unlock()

	prefs.mu.Lock()
	prefs.onSet = func(key string) error {
		if !armed.Load() || key != "linger.hosts.v1" {
			return nil
		}
		prefsHookHit.Store(true)
		checkLocks(&prefsRoutineMuHeld, &prefsStoreMuHeld, &prefsConfigMuBlocked)
		return nil
	}
	prefs.mu.Unlock()

	renewOnRoutines.Store(true)
	armed.Store(true)
	items, stale, err := st.RoomRoutines(ctx, client, "room_general", true)
	armed.Store(false)
	renewOnRoutines.Store(false)

	if err != nil || stale || len(items) != 1 || items[0].ID != "rt_r8_7" {
		t.Fatalf("RoomRoutines returned items=%+v stale=%v err=%v", items, stale, err)
	}
	if !secretHookHit.Load() || !prefsHookHit.Load() {
		t.Fatalf("expected both secrets.Set and prefs.Set hooks to fire: secret=%v prefs=%v",
			secretHookHit.Load(), prefsHookHit.Load())
	}
	if secretRoutineMuHeld.Load() || prefsRoutineMuHeld.Load() {
		t.Fatalf("R8 #7 regression: routineSession.mu held during hooks: secret=%v prefs=%v",
			secretRoutineMuHeld.Load(), prefsRoutineMuHeld.Load())
	}
	if secretStoreMuHeld.Load() || prefsStoreMuHeld.Load() {
		t.Fatalf("R8 #7 regression: AppStore.mu held during hooks: secret=%v prefs=%v",
			secretStoreMuHeld.Load(), prefsStoreMuHeld.Load())
	}
	if secretConfigMuBlocked.Load() || prefsConfigMuBlocked.Load() {
		t.Fatalf("R8 #7 regression: config.Store.mu held during hooks: secret=%v prefs=%v",
			secretConfigMuBlocked.Load(), prefsConfigMuBlocked.Load())
	}
	reenterMu.Lock()
	rErr := reenterErr
	reenterMu.Unlock()
	if !reenterSucceeded.Load() || rErr != nil {
		t.Fatalf("R8 #7 regression: synchronous ClearCache reentry from secrets.Set failed: ok=%v err=%v",
			reenterSucceeded.Load(), rErr)
	}

	activeHost, ok := cfgStore.ActiveHost()
	if !ok {
		t.Fatal("expected active host")
	}
	reopened := config.NewStore(rawPrefs, rawSecrets)
	if tok, err := reopened.LoadSecret(activeHost.ID); err != nil || tok != renewedCookie {
		t.Fatalf("R8 #7 regression: renewed cookie not persisted: tok=%q err=%v", tok, err)
	}
	reopenedHost, _ := reopened.Host(activeHost.ID)
	if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewedCookie, nil)) {
		t.Fatal("R8 #7 regression: workspace proof not updated for renewed cookie on RoomRoutines")
	}
}

func TestV2R8_8SetOnlineRecoveryRenewedCookieCallsSecretsSetAfterSessionReadyCloses(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	const renewedCookie = "renewed_cookie_r8_8_set_online"
	var (
		renewOnMe    atomic.Bool
		origCookieMu sync.Mutex
		origCookie   string
	)
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, cErr := r.Cookie(api.SessionCookieName); cErr == nil && c.Value != "" {
			if c.Value == renewedCookie {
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
		if r.Method == http.MethodGet && r.URL.Path == "/v0/me" && renewOnMe.CompareAndSwap(true, false) {
			http.SetCookie(w, &http.Cookie{
				Name:  api.SessionCookieName,
				Value: renewedCookie,
				Path:  "/",
			})
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	rawPrefs := config.NewMemoryPreferencesBackend()
	rawSecrets := config.NewMemorySecretsBackend()
	secrets := &r8HookedSecretsBackend{inner: rawSecrets}
	cfgStore := config.NewStore(rawPrefs, secrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	activeHost, ok := cfgStore.ActiveHost()
	if !ok {
		t.Fatal("expected active host")
	}

	// Go offline and let SSE settle into StatePaused so a delayed StatePaused
	// callback cannot re-pause the workspace after SetOnline(true) verifies it.
	st.SetOnline(false)
	pauseDeadline := time.Now().Add(5 * time.Second)
	for st.Snapshot().SSEState != realtime.StatePaused {
		if time.Now().After(pauseDeadline) {
			t.Fatalf("timed out waiting for SSE StatePaused, got %q", st.Snapshot().SSEState)
		}
		time.Sleep(time.Millisecond)
	}

	var (
		armed             atomic.Bool
		secretHookHit     atomic.Bool
		recheckingWasOpen atomic.Bool
		replayTimedOut    atomic.Bool
		replayVerified    atomic.Bool
		replayHasClient   atomic.Bool
	)
	secretHookDone := make(chan struct{})
	signalHookDone := sync.OnceFunc(func() { close(secretHookDone) })

	secrets.mu.Lock()
	secrets.onSet = func(key string) error {
		if !armed.Load() || !strings.HasSuffix(key, ":credential") {
			return nil
		}
		defer signalHookDone()
		secretHookHit.Store(true)
		st.mu.RLock()
		ready := st.rechecking
		st.mu.RUnlock()
		if ready != nil {
			select {
			case <-ready:
			default:
				recheckingWasOpen.Store(true)
			}
		}
		replayCtx, replayCancel := context.WithTimeout(ctx, 2*time.Second)
		defer replayCancel()
		sess := st.ReplaySession(replayCtx)
		if replayCtx.Err() != nil {
			replayTimedOut.Store(true)
		}
		replayVerified.Store(sess.Verified)
		replayHasClient.Store(sess.Client != nil)
		return nil
	}
	secrets.mu.Unlock()

	renewOnMe.Store(true)
	armed.Store(true)
	st.SetOnline(true)

	select {
	case <-secretHookDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for SetOnline recovery renewed-cookie secrets.Set hook")
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains: %v", err)
	}
	armed.Store(false)

	if !secretHookHit.Load() {
		t.Fatal("expected secrets.Set hook to fire on SetOnline recovery")
	}
	if recheckingWasOpen.Load() {
		t.Fatal("R8 #8 regression: secrets.Set ran before SetOnline session.ready closed")
	}
	if replayTimedOut.Load() || !replayVerified.Load() || !replayHasClient.Load() {
		t.Fatalf("R8 #8 regression: synchronous ReplaySession inside secrets.Set failed: timedOut=%v verified=%v hasClient=%v",
			replayTimedOut.Load(), replayVerified.Load(), replayHasClient.Load())
	}

	reopened := config.NewStore(rawPrefs, rawSecrets)
	if tok, err := reopened.LoadSecret(activeHost.ID); err != nil || tok != renewedCookie {
		t.Fatalf("R8 #8 regression: reopened secret = %q (err=%v), want %q", tok, err, renewedCookie)
	}
	reopenedHost, _ := reopened.Host(activeHost.ID)
	if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewedCookie, nil)) {
		t.Fatal("R8 #8 regression: reopened store rejected workspace proof for renewed cookie after SetOnline recovery")
	}
}

type pauseEmbeddingsStatsDB struct {
	cache.DB
	armed        atomic.Bool
	blockOnce    atomic.Bool
	queryEntered chan struct{}
	releaseQuery chan struct{}
}

func (w *pauseEmbeddingsStatsDB) Query(ctx context.Context, query string, args ...any) (cache.Rows, error) {
	if w.armed.Load() && query == "SELECT COUNT(*) FROM entity_embeddings" && w.blockOnce.CompareAndSwap(true, false) {
		close(w.queryEntered)
		select {
		case <-w.releaseQuery:
		case <-ctx.Done():
			return cache.Rows{}, ctx.Err()
		}
	}
	return w.DB.Query(ctx, query, args...)
}

func TestV2R8_9QueueQuickAskStatsSerializedWithOfflineSendNeverRegressesOutboxCount(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	queryEntered := make(chan struct{})
	releaseQuery := make(chan struct{})
	freeQuery := sync.OnceFunc(func() { close(releaseQuery) })
	t.Cleanup(freeQuery)

	var wrappedDB atomic.Pointer[pauseEmbeddingsStatsDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &pauseEmbeddingsStatsDB{
			DB:           db,
			queryEntered: queryEntered,
			releaseQuery: releaseQuery,
		}
		w.blockOnce.Store(true)
		wrappedDB.Store(w)
		return w, nil
	}

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir(), CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	cs := st.Cache()
	if cs == nil {
		t.Fatal("expected SQLite cache store open")
	}
	wdb := wrappedDB.Load()
	if wdb == nil {
		t.Fatal("expected wrapped pauseEmbeddingsStatsDB")
	}

	// Go offline so both QueueQuickAsk and SendMessage enqueue into SQLite outbox.
	st.SetOnline(false)

	wdb.armed.Store(true)
	qaErrCh := make(chan error, 1)
	go func() {
		_, qErr := st.QueueQuickAsk(ctx, "offline quick ask r8_9", "mobile")
		qaErrCh <- qErr
	}()

	select {
	case <-queryEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for QueueQuickAsk cs.Stats() to pause at entity_embeddings")
	}

	// While QueueQuickAsk's cs.Stats() is paused after counting 1 outbox row,
	// enqueue an offline room message (total 2 outbox rows in SQLite).
	sendErrCh := make(chan error, 1)
	go func() {
		_, sErr := st.SendMessage(ctx, "room_general", "offline room msg r8_9", nil, nil)
		sendErrCh <- sErr
	}()

	// Wait until SQLite actually holds both outbox rows before releasing the
	// paused QueueQuickAsk cs.Stats() query.
	deadline := time.Now().Add(5 * time.Second)
	for {
		items, lErr := cs.ListOutbox(ctx)
		if lErr == nil && len(items) == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for 2 SQLite outbox rows, got len=%d err=%v", len(items), lErr)
		}
		time.Sleep(time.Millisecond)
	}

	freeQuery()

	if qErr := <-qaErrCh; qErr != nil {
		t.Fatalf("QueueQuickAsk: %v", qErr)
	}
	if sErr := <-sendErrCh; sErr != nil {
		t.Fatalf("offline SendMessage: %v", sErr)
	}

	if items, err := cs.ListOutbox(ctx); err != nil || len(items) != 2 {
		t.Fatalf("precondition: expected 2 SQLite outbox rows, got %d (err=%v)", len(items), err)
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 2 {
		t.Fatalf("R8 #9 regression: Snapshot().CacheStats.Outbox = %d, want 2 (stale QueueQuickAsk Stats overwrote fresher count)", got)
	}
}
