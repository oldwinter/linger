package state

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type r9ValueSecretsBackend struct {
	inner config.SecretsBackend
	mu    sync.Mutex
	onSet func(key string, val []byte) error
}

func (b *r9ValueSecretsBackend) Get(key string) ([]byte, error) { return b.inner.Get(key) }
func (b *r9ValueSecretsBackend) Delete(key string) error        { return b.inner.Delete(key) }

func (b *r9ValueSecretsBackend) Set(key string, val []byte) error {
	b.mu.Lock()
	fn := b.onSet
	b.mu.Unlock()
	if fn != nil {
		if err := fn(key, append([]byte(nil), val...)); err != nil {
			return err
		}
	}
	return b.inner.Set(key, val)
}

func TestV2R9_1ManualDrainSecretsSetAwaitingCloseTransfersQueuedDrain2RenewalInFIFOOrder(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	const (
		renewed1 = "renewed_cookie_r9_1_first"
		renewed2 = "renewed_cookie_r9_1_second"
	)

	var (
		origCookieMu sync.Mutex
		origCookie   string
		getACount    atomic.Int32
		getBCount    atomic.Int32
	)
	drain2AtB := make(chan struct{})
	releaseDrain2B := make(chan struct{})
	freeDrain2B := sync.OnceFunc(func() { close(releaseDrain2B) })
	t.Cleanup(freeDrain2B)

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
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r9_1":
			n := getACount.Add(1)
			tok := renewed1
			if n >= 2 {
				tok = renewed2
			}
			http.SetCookie(w, &http.Cookie{
				Name:  api.SessionCookieName,
				Value: tok,
				Path:  "/",
			})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r9_1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "LIVE_A_R9_1", MessageKind: "text",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r9_1":
			if getBCount.Add(1) == 2 {
				close(drain2AtB)
				select {
				case <-releaseDrain2B:
				case <-r.Context().Done():
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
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
	var closed atomic.Bool
	t.Cleanup(func() {
		freeDrain2B()
		if !closed.Load() {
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

	qA := InlineQuote{MessageID: "msg_a_r9_1", Text: "> Alice:\n> LIVE_A_R9_1", SourceText: "> Alice:\n> LIVE_A_R9_1"}
	qB := InlineQuote{MessageID: "msg_b_r9_1", Text: "> Bob:\n> LIVE_B_R9_1", SourceText: "> Bob:\n> LIVE_B_R9_1"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r9_1", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	drain1InSecretsSet := make(chan struct{})
	drain2Queued := make(chan struct{})
	freeDrain2Queued := sync.OnceFunc(func() { close(drain2Queued) })
	t.Cleanup(freeDrain2Queued)

	var (
		armed         atomic.Bool
		hookOnce      atomic.Bool
		closeReturned atomic.Bool
		closeTimedOut atomic.Bool
		savedMu       sync.Mutex
		savedOrder    []string
	)
	hookOnce.Store(true)
	secrets.mu.Lock()
	secrets.onSet = func(key string, val []byte) error {
		if !armed.Load() || !strings.HasSuffix(key, ":credential") {
			return nil
		}
		savedMu.Lock()
		savedOrder = append(savedOrder, string(val))
		savedMu.Unlock()
		if string(val) == renewed1 && hookOnce.CompareAndSwap(true, false) {
			close(drain1InSecretsSet)
			select {
			case <-drain2Queued:
			case <-ctx.Done():
				return nil
			}
			done := make(chan struct{})
			go func() {
				st.Close()
				closed.Store(true)
				close(done)
			}()
			select {
			case <-done:
				closeReturned.Store(true)
			case <-time.After(4 * time.Second):
				closeTimedOut.Store(true)
			}
		}
		return nil
	}
	secrets.mu.Unlock()

	armed.Store(true)
	drain1Done := make(chan struct{})
	go func() {
		defer close(drain1Done)
		_, _ = st.DrainMessageOutbox(ctx)
	}()

	select {
	case <-drain1InSecretsSet:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for drain 1 to enter secrets.Set")
	}

	// Launch manual drain 2 while drain 1 is paused inside secrets.Set holding secretsIOMu.
	drain2Done := make(chan struct{})
	go func() {
		defer close(drain2Done)
		_, _ = st.DrainMessageOutbox(ctx)
	}()

	select {
	case <-drain2AtB:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for drain 2 to renew A and reach GET B")
	}

	// Confirm drain 2 queued renewed2 in pendingPostDrainSecrets while drain 1 owns secretFlushActive.
	st.mu.RLock()
	queuedLen := len(st.pendingPostDrainSecrets)
	flushActive := st.secretFlushActive
	st.mu.RUnlock()
	if queuedLen != 1 || !flushActive {
		t.Fatalf("precondition mismatch: queuedLen=%d secretFlushActive=%v", queuedLen, flushActive)
	}

	// Release drain 1's secrets.Set hook to invoke Close(), await it, and then drain both renewals FIFO.
	freeDrain2Queued()

	select {
	case <-drain1Done:
	case <-time.After(6 * time.Second):
		t.Fatal("timed out waiting for drain 1 to complete FIFO secret drain after Close()")
	}
	freeDrain2B()
	select {
	case <-drain2Done:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for drain 2 to exit")
	}
	armed.Store(false)

	if closeTimedOut.Load() || !closeReturned.Load() {
		t.Fatal("R9 #1 P1 regression: Close() deadlocked on secretsIOMu while manual drain 1 held it and drain 2 queued a 2nd renewal")
	}

	savedMu.Lock()
	gotOrder := slices.Clone(savedOrder)
	savedMu.Unlock()
	wantOrder := []string{renewed1, renewed2}
	if !slices.Equal(gotOrder, wantOrder) {
		t.Fatalf("R9 #1 P1 regression: secrets.Set FIFO order = %v, want %v", gotOrder, wantOrder)
	}

	reopened := config.NewStore(rawPrefs, rawSecrets)
	savedTok, err := reopened.LoadSecret(activeHost.ID)
	if err != nil || savedTok != renewed2 {
		t.Fatalf("R9 #1 P1 regression: reopened secret = %q (err=%v), want %q", savedTok, err, renewed2)
	}
	reopenedHost, ok := reopened.Host(activeHost.ID)
	if !ok {
		t.Fatal("expected host in reopened config.Store")
	}
	if !reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewed2, nil)) {
		t.Fatal("R9 #1 P1 regression: reopened store rejected proof for 2nd FIFO renewal")
	}
	if reopened.CanResumeWorkspace(reopenedHost, config.BindCredentials(renewed1, nil)) {
		t.Fatal("R9 #1 P1 regression: reopened store still accepted superseded 1st renewal proof")
	}
}

func TestV2R9_3RoomRoutinesDeferredCookieRenewalSurvivesBenignOfflineOrDisconnect(t *testing.T) {
	t.Parallel()

	runVariant := func(t *testing.T, mode string, renewedCookie string) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var (
			origCookieMu sync.Mutex
			origCookie   string
			holdRoutines atomic.Bool
			expireMe     atomic.Bool
		)
		headersFlushed := make(chan struct{})
		releaseBody := make(chan struct{})
		freeBody := sync.OnceFunc(func() { close(releaseBody) })
		t.Cleanup(freeBody)

		var holdOnce atomic.Bool
		holdOnce.Store(true)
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
			if expireMe.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/me" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
				return
			}
			if holdRoutines.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/routines" && holdOnce.CompareAndSwap(true, false) {
				http.SetCookie(w, &http.Cookie{
					Name:  api.SessionCookieName,
					Value: renewedCookie,
					Path:  "/",
				})
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusOK)
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				close(headersFlushed)
				select {
				case <-releaseBody:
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
			freeBody()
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

		holdRoutines.Store(true)
		routinesDone := make(chan struct{})
		go func() {
			defer close(routinesDone)
			_, _, _ = st.RoomRoutines(ctx, client, "room_general", true)
		}()

		select {
		case <-headersFlushed:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for RoomRoutines response headers flush")
		}

		// Wait until OnTokenChanged queued the deferred renewal via deferHostIODepth.
		queueDeadline := time.Now().Add(5 * time.Second)
		for {
			st.mu.RLock()
			queued := len(st.pendingPostDrainSecrets)
			st.mu.RUnlock()
			if queued >= 1 {
				break
			}
			if time.Now().After(queueDeadline) {
				t.Fatal("timed out waiting for RoomRoutines renewal to queue via deferHostIODepth")
			}
			time.Sleep(time.Millisecond)
		}

		switch mode {
		case "set_online_false":
			st.SetOnline(false)
		case "disconnect":
			st.Disconnect()
		case "expired_401":
			expireMe.Store(true)
			_ = st.RefreshActiveHost(ctx)
			if st.Snapshot().Phase != PhaseExpired {
				t.Fatalf("expected PhaseExpired after 401 refresh, got %v", st.Snapshot().Phase)
			}
		default:
			t.Fatalf("unknown mode %q", mode)
		}

		freeBody()
		select {
		case <-routinesDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out joining RoomRoutines")
		}

		st.Close()
		closed = true

		reopened := config.NewStore(rawPrefs, rawSecrets)
		reopenedHost, ok := reopened.Host(activeHost.ID)
		if !ok {
			t.Fatal("expected host in reopened config.Store")
		}
		origBinding := config.BindCredentials(origTok, nil)
		newBinding := config.BindCredentials(renewedCookie, nil)

		if mode == "expired_401" {
			if reopened.CanResumeWorkspace(reopenedHost, newBinding) {
				t.Fatal("R9 #3 control regression: expired 401 workspace accepted renewed cookie proof")
			}
			if reopened.CanResumeWorkspace(reopenedHost, origBinding) {
				t.Fatal("R9 #3 control regression: expired 401 workspace accepted old cookie proof")
			}
			return
		}

		savedTok, err := reopened.LoadSecret(activeHost.ID)
		if err != nil || savedTok != renewedCookie {
			t.Fatalf("R9 #3 (%s) regression: reopened secret = %q (err=%v), want %q", mode, savedTok, err, renewedCookie)
		}
		if !reopened.CanResumeWorkspace(reopenedHost, newBinding) {
			t.Fatalf("R9 #3 (%s) regression: CanResumeWorkspace rejected renewed cookie after benign %s", mode, mode)
		}
		if reopened.CanResumeWorkspace(reopenedHost, origBinding) {
			t.Fatalf("R9 #3 (%s) regression: CanResumeWorkspace still accepted stale old cookie binding", mode)
		}
	}

	t.Run("set_online_false", func(t *testing.T) {
		runVariant(t, "set_online_false", "renewed_cookie_r9_3_offline")
	})
	t.Run("disconnect", func(t *testing.T) {
		runVariant(t, "disconnect", "renewed_cookie_r9_3_disconnect")
	})
	t.Run("expired_401_control", func(t *testing.T) {
		runVariant(t, "expired_401", "renewed_cookie_r9_3_expired")
	})
}

type failRoomsCountStatsDB struct {
	cache.DB
	armed      atomic.Bool
	persistent atomic.Bool
	once       atomic.Bool
	failCount  atomic.Int32
}

func (w *failRoomsCountStatsDB) Query(ctx context.Context, query string, args ...any) (cache.Rows, error) {
	if w.armed.Load() && query == "SELECT COUNT(*) FROM rooms" {
		if w.persistent.Load() || w.once.CompareAndSwap(true, false) {
			w.failCount.Add(1)
			return cache.Rows{}, errors.New("simulated rooms count failure after ClearCache")
		}
	}
	return w.DB.Query(ctx, query, args...)
}

func TestV2R9_4ClearCachePreservesOutboxStatsOnStatsFailure(t *testing.T) {
	t.Parallel()

	runVariant := func(t *testing.T, persistent bool) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var wrappedDB atomic.Pointer[failRoomsCountStatsDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &failRoomsCountStatsDB{DB: db}
			w.persistent.Store(persistent)
			w.once.Store(true)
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
			t.Fatal("expected wrapped failRoomsCountStatsDB")
		}

		// Go offline and enqueue 2 offline messages into SQLite outbox.
		st.SetOnline(false)
		if _, err := st.SendMessage(ctx, "room_general", "offline msg 1 r9_4", nil, nil); err != nil {
			t.Fatalf("SendMessage 1: %v", err)
		}
		if _, err := st.SendMessage(ctx, "room_general", "offline msg 2 r9_4", nil, nil); err != nil {
			t.Fatalf("SendMessage 2: %v", err)
		}
		if got := st.Snapshot().CacheStats.Outbox; got != 2 {
			t.Fatalf("precondition: expected Snapshot().CacheStats.Outbox == 2, got %d", got)
		}

		// Arm fault on SELECT COUNT(*) FROM rooms inside cs.Stats() right after ClearCache commits.
		wdb.armed.Store(true)
		if err := st.ClearCache(ctx); err != nil {
			t.Fatalf("ClearCache returned unexpected error: %v", err)
		}
		wdb.armed.Store(false)

		wantMinFails := int32(1)
		if persistent {
			wantMinFails = 2
		}
		if gotFails := wdb.failCount.Load(); gotFails < wantMinFails {
			t.Fatalf("precondition: expected at least %d injected rooms count failures, got %d", wantMinFails, gotFails)
		}

		items, err := cs.ListOutbox(ctx)
		if err != nil || len(items) != 2 {
			t.Fatalf("expected SQLite outbox to retain 2 rows after ClearCache, got len=%d err=%v", len(items), err)
		}
		snapStats := st.Snapshot().CacheStats
		if snapStats.Outbox != 2 {
			t.Fatalf("R9 #4 regression (persistent=%v): Snapshot().CacheStats.Outbox = %d, want 2", persistent, snapStats.Outbox)
		}
		if snapStats.Rooms != 0 || snapStats.Messages != 0 {
			t.Fatalf("expected cleared table counts to be zero, got %+v", snapStats)
		}
	}

	t.Run("one_shot_fault", func(t *testing.T) {
		runVariant(t, false)
	})
	t.Run("persistent_fault", func(t *testing.T) {
		runVariant(t, true)
	})
}
