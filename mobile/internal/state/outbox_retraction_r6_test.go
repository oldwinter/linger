package state

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type hookedSecretsBackend struct {
	inner config.SecretsBackend
	mu    sync.Mutex
	onSet func(key string)
}

func (b *hookedSecretsBackend) Get(key string) ([]byte, error) { return b.inner.Get(key) }
func (b *hookedSecretsBackend) Delete(key string) error        { return b.inner.Delete(key) }
func (b *hookedSecretsBackend) Set(key string, val []byte) error {
	b.mu.Lock()
	fn := b.onSet
	b.mu.Unlock()
	if fn != nil {
		fn(key)
	}
	return b.inner.Set(key, val)
}

type faultHookedPrefsBackend struct {
	inner    config.PreferencesBackend
	mu       sync.Mutex
	onGet    func(key string)
	onSet    func(key string) error
	onDelete func(key string) error
}

func (b *faultHookedPrefsBackend) Get(key string, v any) bool {
	b.mu.Lock()
	fn := b.onGet
	b.mu.Unlock()
	if fn != nil {
		fn(key)
	}
	return b.inner.Get(key, v)
}

func (b *faultHookedPrefsBackend) Set(key string, v any) error {
	b.mu.Lock()
	fn := b.onSet
	b.mu.Unlock()
	if fn != nil {
		if err := fn(key); err != nil {
			return err
		}
	}
	return b.inner.Set(key, v)
}

func (b *faultHookedPrefsBackend) Delete(key string) error {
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

func TestV2R6P1_1CollectReferencedQuoteIDsPreservesLiveMessageAndRaceFree(t *testing.T) {
	t.Parallel()

	t.Run("live_message_survives_verify_and_close_reopen", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		const liveSecret = "LIVE_SECRET_R6P1_1"
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		var getACount atomic.Int32
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_live_r6p1_1" {
				getACount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID:          "msg_live_r6p1_1",
					TenantID:    "ten_1",
					RoomID:      "room_general",
					RawMessage:  liveSecret,
					MessageKind: "text",
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dataDir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
		closed := false
		t.Cleanup(func() {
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

		scope := st.OutboxSession().Scope
		connGen := st.OutboxSession().connGen
		msgA := api.Message{
			ID:          "msg_live_r6p1_1",
			TenantID:    "ten_1",
			RoomID:      "room_general",
			RawMessage:  liveSecret,
			MessageKind: "text",
		}
		if err := st.Cache().UpsertMessages(ctx, []api.Message{msgA}); err != nil {
			t.Fatalf("UpsertMessages: %v", err)
		}
		st.mu.Lock()
		for i := range st.rooms {
			if st.rooms[i].ID == "room_general" {
				st.rooms[i].LatestMessage = latestMessageSummaryFrom(msgA)
			}
		}
		roomsSnap := append([]api.RoomListItem(nil), st.rooms...)
		st.mu.Unlock()
		if err := st.Cache().UpsertRooms(ctx, roomsSnap); err != nil {
			t.Fatalf("UpsertRooms: %v", err)
		}

		qA := InlineQuote{
			MessageID:  "msg_live_r6p1_1",
			Text:       "> Alice:\n> " + liveSecret,
			SourceText: "> Alice:\n> " + liveSecret,
		}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nlive outbox r6p1_1", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nlive draft r6p1_1", "msg_live_r6p1_1", []InlineQuote{qA})
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		// Verify live quote targets — GET A returns normal non-withdrawn text.
		st.verifyRoomQuoteTargetsAsync(ctx, connGen, "room_general")
		deadline := time.Now().Add(5 * time.Second)
		for getACount.Load() == 0 {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for verifyRoomQuoteTargetsAsync GET A")
			}
			time.Sleep(5 * time.Millisecond)
		}
		st.Close()
		closed = true

		dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
		reopened, err := cache.Open(ctx, dbPath)
		if err != nil {
			t.Fatalf("cache.Open reopened: %v", err)
		}
		defer reopened.Close()

		msgs, err := reopened.ListMessages(ctx, "room_general", 50)
		if err != nil {
			t.Fatalf("ListMessages: %v", err)
		}
		foundLive := false
		for _, m := range msgs {
			if m.ID == "msg_live_r6p1_1" && strings.Contains(m.RawMessage, liveSecret) {
				foundLive = true
			}
		}
		if !foundLive {
			t.Fatalf("R6 P1 #1 regression: live message A deleted from reopened SQLite messages: %+v", msgs)
		}
		hits, err := reopened.Search(ctx, liveSecret, 10)
		if err != nil || len(hits) == 0 {
			t.Fatalf("R6 P1 #1 regression: live message A missing from FTS index: hits=%+v err=%v", hits, err)
		}
		rooms, err := reopened.ListRooms(ctx, "ten_1")
		if err != nil {
			t.Fatalf("ListRooms: %v", err)
		}
		previewOK := false
		for _, rm := range rooms {
			if rm.ID == "room_general" && rm.LatestMessage != nil && strings.Contains(rm.LatestMessage.RawMessage, liveSecret) {
				previewOK = true
			}
		}
		if !previewOK {
			t.Fatalf("R6 P1 #1 regression: live room LatestMessage preview scrubbed: %+v", rooms)
		}
		drafts, err := reopened.ListRoomDraftMeta(ctx)
		if err != nil || !strings.Contains(drafts["room_general"], liveSecret) {
			t.Fatalf("R6 P1 #1 regression: live draft scrubbed: drafts=%+v err=%v", drafts, err)
		}
		items, err := reopened.ListOutboxByKind(ctx, "message.create")
		if err != nil || len(items) != 1 || !strings.Contains(items[0].PayloadJSON, liveSecret) {
			t.Fatalf("R6 P1 #1 regression: live queued outbox payload scrubbed: items=%+v err=%v", items, err)
		}
	})

	t.Run("concurrent_collect_referenced_quote_ids_race_free", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q := InlineQuote{MessageID: "msg_race_ref", Text: "> Alice:\n> hi", SourceText: "> Alice:\n> hi"}
		st.SetDraftWithMetaFor(ctx, "room_general", q.Text+"\n\nbody", "msg_race_ref", []InlineQuote{q})
		sess := st.OutboxSession()

		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for range 30 {
					ids := st.collectReferencedQuoteIDs(ctx, sess, "room_general")
					if len(ids) == 0 {
						t.Errorf("expected referenced quote ID")
						return
					}
				}
			}()
		}
		wg.Wait()
	})
}

func TestV2R6P1_2CloseStealsDeferredTeardownsWhileManualDrainPaused(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	getBEntered := make(chan struct{})
	releaseGetB := make(chan struct{})
	freeGetB := sync.OnceFunc(func() { close(releaseGetB) })
	t.Cleanup(freeGetB)

	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	var getBOnce sync.Once
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r6p1_2":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r6p1_2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r6p1_2":
			getBOnce.Do(func() { close(getBEntered) })
			select {
			case <-releaseGetB:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	dataDir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
	var (
		faultMu sync.Mutex
		faultDB *sqlFaultStateDB
	)
	baseOpener := cache.NewFastTestOpener()
	st.cacheOpener = func(c context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		raw, oErr := baseOpener(c, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		wrapped := &sqlFaultStateDB{
			DB:       raw,
			substr:   "room_draft_meta",
			faultErr: errors.New("simulated 1-shot draft scrub failure"),
		}
		faultMu.Lock()
		faultDB = wrapped
		faultMu.Unlock()
		return wrapped, nil
	}
	closed := false
	t.Cleanup(func() {
		freeGetB()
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

	scope := st.OutboxSession().Scope
	connGen := st.OutboxSession().connGen
	const secretA = "SECRET_A_R6P1_2"
	msgA := api.Message{ID: "msg_a_r6p1_2", TenantID: "ten_1", RoomID: "room_general", RawMessage: secretA, MessageKind: "text"}
	if err := st.Cache().UpsertMessages(ctx, []api.Message{msgA}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	qA := InlineQuote{MessageID: "msg_a_r6p1_2", Text: "> Alice:\n> " + secretA, SourceText: "> Alice:\n> " + secretA}
	qB := InlineQuote{MessageID: "msg_b_r6p1_2", Text: "> Bob:\n> KEEP_B", SourceText: "> Bob:\n> KEEP_B"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep outbox r6p1_2", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft r6p1_2", "msg_a_r6p1_2", []InlineQuote{qA})
	// Inject a 1-shot SQLite fault on A's Phase 2 draft write so A stays in
	// pendingCacheScrubs and relies on pre-close teardown scrub during Close().
	faultMu.Lock()
	if faultDB != nil {
		faultDB.remaining.Store(1)
	}
	faultMu.Unlock()
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		_, _ = st.DrainMessageOutbox(ctx)
	}()

	select {
	case <-getBEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for manual drain to pause at GET B")
	}

	// Clear any remaining fault, then trigger SSE expiry while drainDepth == 1
	// so workspace teardown is deferred into pendingPostDrainTeardowns.
	faultMu.Lock()
	if faultDB != nil {
		faultDB.remaining.Store(0)
	}
	faultMu.Unlock()
	st.applyRealtimeState(ctx, connGen, realtime.StateExpired, nil)

	st.mu.RLock()
	deferredBeforeClose := len(st.pendingPostDrainTeardowns)
	st.mu.RUnlock()
	if deferredBeforeClose == 0 {
		t.Fatal("precondition failed: expected SSE expiry during paused drain to defer teardown into pendingPostDrainTeardowns")
	}

	// Call Close() WHILE manual drain is STILL paused at GET B!
	closeDone := make(chan struct{})
	go func() {
		st.Close()
		closed = true
		close(closeDone)
	}()
	select {
	case <-closeDone:
	case <-time.After(5 * time.Second):
		t.Fatal("R6 P1 #2 regression: Close() deadlocked while manual drain paused")
	}

	st.mu.RLock()
	remTeardowns := len(st.pendingPostDrainTeardowns)
	remClosing := len(st.closingWorkspaceScopes)
	st.mu.RUnlock()
	if remTeardowns != 0 || remClosing != 0 {
		t.Fatalf("R6 P1 #2 regression: Close() left pendingPostDrainTeardowns=%d closingWorkspaceScopes=%d", remTeardowns, remClosing)
	}

	// Immediately reopen SQLite BEFORE releasing the paused drain!
	dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
	assertReopenedSQLiteScrubbedA(t, ctx, dbPath, "room_general", "msg_a_r6p1_2", secretA, "keep draft r6p1_2", "keep outbox r6p1_2")

	freeGetB()
	<-drainDone
}

func TestV2R6P1_4Tenants403FailedHostsSetRetriedOnClose(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var forbidTenants atomic.Bool
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants" && forbidTenants.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"tenant access revoked"}}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	prefs := &faultHookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	closed := false
	t.Cleanup(func() {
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

	origHost, ok := cfgStore.ActiveHost()
	if !ok {
		t.Fatal("expected active host")
	}
	st.mu.RLock()
	origBinding := st.workspaceKey
	st.mu.RUnlock()
	if !cfgStore.CanResumeWorkspace(origHost, origBinding) {
		t.Fatal("precondition: expected verified workspace proof")
	}

	var failOnce atomic.Bool
	failOnce.Store(true)
	prefs.mu.Lock()
	prefs.onSet = func(key string) error {
		if key == "linger.hosts.v1" && failOnce.CompareAndSwap(true, false) {
			return errors.New("simulated 1-shot hosts Set failure on 403")
		}
		return nil
	}
	prefs.mu.Unlock()

	forbidTenants.Store(true)
	if err := st.RefreshActiveHost(ctx); err == nil {
		t.Fatal("expected RefreshActiveHost to return 403 error")
	}
	if failOnce.Load() {
		t.Fatal("precondition failed: expected 1-shot linger.hosts.v1 Set failure during /v0/tenants 403")
	}

	// Close() MUST flush the preserved dirty hosts revocation to disk.
	st.Close()
	closed = true

	reopened := config.NewStore(prefs.inner, secrets)
	if reopened.CanResumeWorkspace(origHost, origBinding) {
		t.Fatal("R6 P1 #4 regression: reopened config.Store still accepted revoked proof after 403 1-shot Set failure + Close()")
	}
}

func TestV2R6P2_1StaleOnStateBlockedAtMuDoesNotPauseReboundWorkspace(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	st.mu.Lock()
	origConnGen := st.connGen
	origStreamGen := st.sseStreamGen
	origCancel := st.streamCancel
	staleCtx, staleCancel := context.WithCancel(context.Background())
	// Spawn stale OnState transition while s.mu is held so it blocks on s.mu.Lock().
	entered := make(chan struct{})
	resCh := make(chan bool, 1)
	go func() {
		close(entered)
		resCh <- st.applyRealtimeStateForStream(staleCtx, origConnGen, origStreamGen, realtime.StateDisconnected, nil)
	}()
	<-entered
	time.Sleep(15 * time.Millisecond)

	// Cancel old stream and model a connected rebound workspace on the SAME connGen.
	staleCancel()
	if origCancel != nil {
		origCancel()
	}
	st.streamCancel = nil
	st.stream = nil
	st.sseStreamGen++
	st.phase = PhaseConnected
	st.sseState = realtime.StateConnected
	st.recheckIdentity = false
	reboundGen := st.workspaceGen
	st.mu.Unlock()

	if changed := <-resCh; changed {
		t.Fatal("R6 P2 #1 regression: stale OnState callback reported changed=true after stream cancel")
	}

	st.mu.RLock()
	gotGen := st.workspaceGen
	gotRecheck := st.recheckIdentity
	gotSSE := st.sseState
	gotPhase := st.phase
	st.mu.RUnlock()
	if gotGen != reboundGen || gotRecheck || gotSSE != realtime.StateConnected || gotPhase != PhaseConnected {
		t.Fatalf("R6 P2 #1 regression: stale OnState corrupted rebound workspace: gen=%d (want %d) recheck=%v sse=%v phase=%v",
			gotGen, reboundGen, gotRecheck, gotSSE, gotPhase)
	}
}

func TestV2R6P2_2CallerCancelInPreflightDoesNotConsumeAttemptOrDeleteSurvivingRow(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var getBCount, postCount atomic.Int32
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r6p2_2":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r6p2_2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r6p2_2":
			getBCount.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r6p2_2", Text: "> Alice:\n> SECRET_A_R6P2_2", SourceText: "> Alice:\n> SECRET_A_R6P2_2"}
	qB := InlineQuote{MessageID: "msg_b_r6p2_2", Text: "> Bob:\n> KEEP_B_R6P2_2", SourceText: "> Bob:\n> KEEP_B_R6P2_2"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep surviving r6p2_2", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 outbox row, got %+v err=%v", items, err)
	}
	for range cache.MaxOutboxAttempts - 1 {
		if err := st.Cache().MarkOutboxAttempt(ctx, items[0].ID, "prior failure"); err != nil {
			t.Fatalf("MarkOutboxAttempt: %v", err)
		}
	}

	drainCtx, drainCancel := context.WithCancel(ctx)
	var cancelOnce sync.Once
	st.mu.Lock()
	st.online = true
	st.testAfterRetractionPhase1 = func(string) {
		cancelOnce.Do(drainCancel)
	}
	st.mu.Unlock()

	_, drainErr := st.DrainMessageOutbox(drainCtx)
	if !errors.Is(drainErr, context.Canceled) {
		t.Fatalf("expected DrainMessageOutbox to return context.Canceled, got %v", drainErr)
	}
	if getBCount.Load() != 0 || postCount.Load() != 0 {
		t.Fatalf("R6 P2 #2 regression: unexpected GET B=%d or POST=%d after caller cancel", getBCount.Load(), postCount.Load())
	}
	after, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(after) != 1 {
		t.Fatalf("R6 P2 #2 regression: surviving row deleted on caller cancel: rows=%+v err=%v", after, err)
	}
	if after[0].Attempts != cache.MaxOutboxAttempts-1 {
		t.Fatalf("R6 P2 #2 regression: caller cancel consumed attempt: got %d, want %d", after[0].Attempts, cache.MaxOutboxAttempts-1)
	}
	if strings.Contains(after[0].PayloadJSON, "SECRET_A_R6P2_2") || !strings.Contains(after[0].PayloadJSON, "keep surviving r6p2_2") {
		t.Fatalf("R6 P2 #2 regression: expected A scrubbed and surviving text preserved, got %s", after[0].PayloadJSON)
	}
}

func TestV2R6P2_3PendingOutboxAccountingSurvivesDisconnectAndRelogin(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var getBCount, postCount atomic.Int32
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r6p2_3":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r6p2_3", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r6p2_3":
			getBCount.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	var (
		faultMu sync.Mutex
		faultDB *sqlFaultStateDB
	)
	baseOpener := cache.NewFastTestOpener()
	st.cacheOpener = func(c context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		raw, oErr := baseOpener(c, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		wrapped := &sqlFaultStateDB{
			DB:       raw,
			substr:   "DELETE FROM outbox_queue",
			faultErr: errors.New("simulated 1-shot ACK DELETE fault"),
		}
		faultMu.Lock()
		faultDB = wrapped
		faultMu.Unlock()
		return wrapped, nil
	}
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect 1: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r6p2_3", Text: "> Alice:\n> SECRET_A_R6P2_3", SourceText: "> Alice:\n> SECRET_A_R6P2_3"}
	qB := InlineQuote{MessageID: "msg_b_r6p2_3", Text: "> Bob:\n> KEEP_B_R6P2_3", SourceText: "> Bob:\n> KEEP_B_R6P2_3"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r6p2_3", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 outbox row, got %+v err=%v", items, err)
	}
	for range cache.MaxOutboxAttempts - 1 {
		if err := st.Cache().MarkOutboxAttempt(ctx, items[0].ID, "prior failure"); err != nil {
			t.Fatalf("MarkOutboxAttempt: %v", err)
		}
	}

	faultMu.Lock()
	if faultDB != nil {
		faultDB.remaining.Store(1)
	}
	faultMu.Unlock()

	var reloginOnce sync.Once
	reloginErr := make(chan error, 1)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		for _, id := range ev.MessageIDs {
			if id == "msg_a_r6p2_3" {
				reloginOnce.Do(func() {
					st.Disconnect()
					if _, lErr := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); lErr != nil {
						reloginErr <- lErr
						return
					}
					waitInitialConnectSettled(t, ctx, st)
					_, _ = st.DrainMessageOutbox(ctx)
					reloginErr <- nil
				})
			}
		}
	})

	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	_, _ = st.DrainMessageOutbox(ctx)

	select {
	case rErr := <-reloginErr:
		if rErr != nil {
			t.Fatalf("relogin failed: %v", rErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("expected onRetracted relogin callback to run")
	}

	if getBCount.Load() != 1 {
		t.Fatalf("R6 P2 #3 regression: expected exactly 1 GET B across disconnect+relogin, got %d", getBCount.Load())
	}
	if postCount.Load() != 0 {
		t.Fatalf("R6 P2 #3 regression: expected 0 POSTs, got %d", postCount.Load())
	}
	after, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(after) != 0 {
		t.Fatalf("R6 P2 #3 regression: expected exhausted row deleted after relogin drain, got %+v err=%v", after, err)
	}
}

func TestV2R6P2_5ConnectHostPreferencesSetFailureCleansUpPreviousSessionAndPhase(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	prefs := &faultHookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
	cfgStore := config.NewStore(prefs, config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	activeHost, ok := cfgStore.ActiveHost()
	if !ok {
		t.Fatal("expected active host")
	}
	st.mu.RLock()
	prevSessCtx := st.connSessionCtx
	st.mu.RUnlock()
	if prevSessCtx == nil || prevSessCtx.Err() != nil {
		t.Fatalf("precondition: expected live connSessionCtx, got %v (err=%v)", prevSessCtx, prevSessCtx.Err())
	}

	prefErr := errors.New("simulated 1-shot linger.preferences.v1 Set failure")
	var failOnce atomic.Bool
	failOnce.Store(true)
	prefs.mu.Lock()
	prefs.onSet = func(key string) error {
		if key == "linger.preferences.v1" && failOnce.CompareAndSwap(true, false) {
			return prefErr
		}
		return nil
	}
	prefs.mu.Unlock()

	if err := st.ConnectHost(ctx, activeHost.ID); !errors.Is(err, prefErr) {
		t.Fatalf("ConnectHost err = %v, want %v", err, prefErr)
	}
	if prevSessCtx.Err() == nil {
		t.Fatal("R6 P2 #5 regression: previous session context was leaked (not canceled) on ConnectHost prefs Set failure")
	}
	snap := st.Snapshot()
	if snap.Phase == PhaseConnecting {
		t.Fatalf("R6 P2 #5 regression: AppStore stuck in PhaseConnecting with nil client after prefs Set failure")
	}
	if snap.Phase != PhaseDisconnected {
		t.Fatalf("expected PhaseDisconnected after ConnectHost prefs Set failure, got %v", snap.Phase)
	}
}

func TestV2R6P2_6ApprovedRelayRedialDuringDrainDefersNotifyAndPrefsPastLocks(t *testing.T) {
	t.Parallel()

	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	gw := &pendingTestGateway{
		key:        hostKey,
		approved:   true,
		apiHandler: testTeamHubMux(0),
	}
	srv := gw.start(t)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	prefs := &hookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)
	profile := config.HostProfile{
		ID:            "relay_r6p2_6",
		Name:          "Studio Mac",
		Mode:          config.HostModeRelay,
		LANNoiseURLs:  []string{wsURL},
		HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
		RelayHostID:   relaytransport.HostIDOf(hostKey.Public),
		AddedAt:       time.Now().UTC(),
	}
	if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.UpsertHost(profile); err != nil {
		t.Fatal(err)
	}
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	st.SetSuspended(true)
	if err := st.ConnectHost(ctx, profile.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	drainIdleDeadline := time.Now().Add(5 * time.Second)
	for {
		st.mu.RLock()
		active := st.drainActive
		st.mu.RUnlock()
		if active == 0 {
			break
		}
		if time.Now().After(drainIdleDeadline) {
			t.Fatal("timed out waiting for initial background drain to settle")
		}
		time.Sleep(5 * time.Millisecond)
	}
	st.orgSyncWG.Wait()

	// Enqueue an offline message, go online, drop the relay socket while gateway
	// remains APPROVED so drain triggers a live redial + Welcome persist + route notify.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_1", "queued approved redial msg r6p2_6", nil, nil); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	liveClient := st.client
	st.mu.Unlock()
	oldSess := liveClient.RelayTransport().Session()
	if oldSess == nil {
		t.Fatal("expected active relay session")
	}

	if dropped := gw.dropAllSockets(); dropped == 0 {
		t.Fatal("expected active gateway socket to drop")
	}
	select {
	case <-oldSess.Closed():
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for dropped relay session to close")
	}

	var (
		armed       atomic.Bool
		setSeen     atomic.Bool
		notifySeen  atomic.Bool
		drainHeld   atomic.Bool
		welcomeHeld atomic.Bool
		storeHeld   atomic.Bool
		reenterOnce sync.Once
		reenterDone atomic.Bool
	)
	checkLockFree := func() {
		if st.messageDrainMu.TryLock() {
			st.messageDrainMu.Unlock()
		} else {
			drainHeld.Store(true)
		}
		if st.welcomePersistMu.TryLock() {
			st.welcomePersistMu.Unlock()
		} else {
			welcomeHeld.Store(true)
		}
		if st.mu.TryLock() {
			st.mu.Unlock()
		} else {
			storeHeld.Store(true)
		}
		_, _ = cfgStore.ActiveHost()
		reenterOnce.Do(func() {
			_, _ = st.DrainMessageOutbox(ctx)
			reenterDone.Store(true)
		})
	}
	prefs.mu.Lock()
	prefs.onSet = func(key string) {
		if armed.Load() && key == "linger.hosts.v1" {
			setSeen.Store(true)
			checkLockFree()
		}
	}
	prefs.mu.Unlock()
	st.SetNotifier(func() {
		if armed.Load() {
			notifySeen.Store(true)
			checkLockFree()
		}
	})
	t.Cleanup(func() {
		st.SetNotifier(nil)
		prefs.mu.Lock()
		prefs.onSet = nil
		prefs.mu.Unlock()
	})

	armed.Store(true)
	done := make(chan error, 1)
	go func() {
		_, dErr := st.DrainMessageOutbox(ctx)
		done <- dErr
	}()
	select {
	case dErr := <-done:
		if dErr != nil {
			t.Fatalf("approved relay redial drain failed: %v", dErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("R6 P2 #6 regression: approved relay redial during drain deadlocked under locks")
	}
	armed.Store(false)

	if !setSeen.Load() || !notifySeen.Load() {
		t.Fatalf("expected prefs.Set and SetNotifier to run after unlockDrain, got set=%v notify=%v", setSeen.Load(), notifySeen.Load())
	}
	if drainHeld.Load() || welcomeHeld.Load() || storeHeld.Load() || !reenterDone.Load() {
		t.Fatalf("R6 P2 #6 regression: hooks observed held locks: drainHeld=%v welcomeHeld=%v storeHeld=%v reenterDone=%v",
			drainHeld.Load(), welcomeHeld.Load(), storeHeld.Load(), reenterDone.Load())
	}
}

func TestV2R6P2_7RenewedCookieDuringQuotePreflightDefersSecretsSetPastMessageDrainMu(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r6p2_7":
			http.SetCookie(w, &http.Cookie{
				Name:  api.SessionCookieName,
				Value: "renewed_cookie_r6p2_7",
				Path:  "/",
			})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r6p2_7", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r6p2_7":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	secrets := &hookedSecretsBackend{inner: config.NewMemorySecretsBackend()}
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), secrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r6p2_7", Text: "> Alice:\n> SECRET_A", SourceText: "> Alice:\n> SECRET_A"}
	qB := InlineQuote{MessageID: "msg_b_r6p2_7", Text: "> Bob:\n> KEEP_B", SourceText: "> Bob:\n> KEEP_B"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r6p2_7", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	var (
		armed          atomic.Bool
		secretSetSeen  atomic.Bool
		drainHeld      atomic.Bool
		storeHeld      atomic.Bool
		reenterOnce    sync.Once
		reenterSuccess atomic.Bool
	)
	secrets.mu.Lock()
	secrets.onSet = func(key string) {
		if !armed.Load() || !strings.HasSuffix(key, ":credential") {
			return
		}
		secretSetSeen.Store(true)
		if st.messageDrainMu.TryLock() {
			st.messageDrainMu.Unlock()
		} else {
			drainHeld.Store(true)
		}
		if st.mu.TryLock() {
			st.mu.Unlock()
		} else {
			storeHeld.Store(true)
		}
		_, _ = cfgStore.ActiveHost()
		_ = st.Snapshot()
		reenterOnce.Do(func() {
			_, _ = st.DrainMessageOutbox(ctx)
			reenterSuccess.Store(true)
		})
	}
	secrets.mu.Unlock()
	t.Cleanup(func() {
		secrets.mu.Lock()
		secrets.onSet = nil
		secrets.mu.Unlock()
	})

	armed.Store(true)
	_, _ = st.DrainMessageOutbox(ctx)
	armed.Store(false)

	if !secretSetSeen.Load() {
		t.Fatal("expected deferred SecretsBackend.Set hook to fire after unlockDrain")
	}
	if drainHeld.Load() || storeHeld.Load() || !reenterSuccess.Load() {
		t.Fatalf("R6 P2 #7 regression: SecretsBackend.Set ran under held locks: drainHeld=%v storeHeld=%v reenter=%v",
			drainHeld.Load(), storeHeld.Load(), reenterSuccess.Load())
	}
}

func TestV2R6P2_8LoginDirectNeverHoldsPairingMuOrWorkspaceMuAcrossPrefsIO(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	prefs := &faultHookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
	cfgStore := config.NewStore(prefs, config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	var (
		armed         atomic.Bool
		setCount      atomic.Int32
		deleteCount   atomic.Int32
		pairingHeld   atomic.Bool
		workspaceHeld atomic.Bool
		storeHeld     atomic.Bool
	)
	checkAllLocksFree := func() {
		if st.pairingMu.TryLock() {
			st.pairingMu.Unlock()
		} else {
			pairingHeld.Store(true)
		}
		if st.workspaceMu.TryLock() {
			st.workspaceMu.Unlock()
		} else {
			workspaceHeld.Store(true)
		}
		if st.mu.TryLock() {
			st.mu.Unlock()
		} else {
			storeHeld.Store(true)
		}
		_, _ = cfgStore.ActiveHost()
		_ = st.Snapshot()
	}
	prefs.mu.Lock()
	prefs.onSet = func(string) error {
		if armed.Load() {
			setCount.Add(1)
			checkAllLocksFree()
		}
		return nil
	}
	prefs.onDelete = func(string) error {
		if armed.Load() {
			deleteCount.Add(1)
			checkAllLocksFree()
		}
		return nil
	}
	prefs.mu.Unlock()
	t.Cleanup(func() {
		prefs.mu.Lock()
		prefs.onSet = nil
		prefs.onDelete = nil
		prefs.mu.Unlock()
	})

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	armed.Store(true)
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)
	armed.Store(false)

	if setCount.Load() == 0 || deleteCount.Load() == 0 {
		t.Fatalf("expected LoginDirect to invoke prefs.Set and prefs.Delete, got set=%d del=%d", setCount.Load(), deleteCount.Load())
	}
	if pairingHeld.Load() || workspaceHeld.Load() || storeHeld.Load() {
		t.Fatalf("R6 P2 #8 regression: prefs I/O during LoginDirect held locks: pairingHeld=%v workspaceHeld=%v storeHeld=%v",
			pairingHeld.Load(), workspaceHeld.Load(), storeHeld.Load())
	}
}

func TestV2R6P2_9LegacyOfflineWorkspaceBindSnapshotAndCreateRoomSectionZeroPrefsGetUnderLocks(t *testing.T) {
	t.Parallel()

	rawPrefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	host := config.HostProfile{
		ID:         "legacy_r6p2_9",
		Name:       "Legacy Direct",
		Mode:       config.HostModeDirect,
		PrimaryURL: "https://legacy-r6p2-9.invalid",
		AccountID:  "acct_legacy_r6p2_9",
		TenantID:   "ten_legacy_r6p2_9",
		AddedAt:    time.Unix(1700002000, 0).UTC(),
	}
	const token = "legacy-token-r6p2-9"
	binding := config.BindCredentials(token, nil)
	// Seed pre-upgrade unmigrated host + separate legacy workspace proof key.
	seedStore := config.NewStore(rawPrefs, secrets)
	if err := seedStore.RememberWorkspace(host, binding); err != nil {
		t.Fatalf("seed legacy proof: %v", err)
	}
	if err := rawPrefs.Set("linger.hosts.v1", []config.HostProfile{host}); err != nil {
		t.Fatalf("seed legacy hosts: %v", err)
	}
	if err := rawPrefs.Set("linger.preferences.v1", struct {
		config.AppPreferences
		SelectedHostID string `json:"selected_host_id,omitempty"`
	}{
		AppPreferences: config.AppPreferences{ActiveHostID: host.ID, Theme: config.ThemeSystem, Language: config.LanguageSystem},
		SelectedHostID: host.ID,
	}); err != nil {
		t.Fatalf("seed app prefs: %v", err)
	}
	if err := secrets.Set("host:"+host.ID+":credential", []byte(token)); err != nil {
		t.Fatalf("seed secret: %v", err)
	}

	prefs := &faultHookedPrefsBackend{inner: rawPrefs}
	cfgStore := config.NewStore(prefs, secrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	// Arm prefs.Get lock detector BEFORE offline legacy bind, Snapshot, and CreateRoomCustomSection.
	var (
		armed          atomic.Bool
		prefsGetCount  atomic.Int32
		storeHeldOnGet atomic.Bool
		wsHeldOnGet    atomic.Bool
	)
	prefs.mu.Lock()
	prefs.onGet = func(string) {
		if !armed.Load() {
			return
		}
		prefsGetCount.Add(1)
		if st.mu.TryLock() {
			st.mu.Unlock()
		} else {
			storeHeldOnGet.Store(true)
		}
		if st.workspaceMu.TryLock() {
			st.workspaceMu.Unlock()
		} else {
			wsHeldOnGet.Store(true)
		}
		_, _ = cfgStore.ActiveHost()
	}
	prefs.mu.Unlock()
	t.Cleanup(func() {
		prefs.mu.Lock()
		prefs.onGet = nil
		prefs.mu.Unlock()
	})

	client, err := api.NewClient(api.ClientConfig{
		BaseURL: host.PrimaryURL,
		Mode:    api.AuthModeDirect,
		Token:   token,
	})
	if err != nil {
		t.Fatalf("api.NewClient: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	selCtx := st.beginSelection(ctx)
	st.mu.Lock()
	st.connGen++
	gen := st.connGen
	st.client = client
	st.identityHostID = host.ID
	st.profileAddedAt = host.AddedAt
	st.workspaceKey = binding
	st.phase = PhaseConnecting
	st.mu.Unlock()

	armed.Store(true)
	if err := st.bindWorkspace(selCtx, client, gen, 0, nil, host.TenantID); err != nil {
		t.Fatalf("offline legacy bindWorkspace failed: %v", err)
	}
	snap := st.Snapshot()
	if snap.WorkspaceScope == "" {
		t.Fatal("expected offline legacy workspace scope bound")
	}
	if _, err := st.CreateRoomCustomSection("Focus R6", ""); err != nil {
		t.Fatalf("CreateRoomCustomSection on offline legacy workspace: %v", err)
	}
	armed.Store(false)

	if storeHeldOnGet.Load() || wsHeldOnGet.Load() || prefsGetCount.Load() != 0 {
		t.Fatalf("R6 P2 #9 regression: prefs.Get called under locks during offline legacy bind/Snapshot/CreateRoomCustomSection: count=%d storeHeld=%v wsHeld=%v",
			prefsGetCount.Load(), storeHeldOnGet.Load(), wsHeldOnGet.Load())
	}
}
