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
	"slices"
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

type sqlFaultStateDB struct {
	cache.DB
	substr     string
	remaining  atomic.Int32
	persistent atomic.Bool
	faultErr   error
	failCount  atomic.Int32
	onExecute  func(sql string)
}

func (w *sqlFaultStateDB) Execute(ctx context.Context, sql string, args ...any) error {
	if w.onExecute != nil {
		w.onExecute(sql)
	}
	if w.substr != "" && strings.Contains(sql, w.substr) {
		if w.persistent.Load() {
			w.failCount.Add(1)
			return w.faultErr
		}
		for {
			cur := w.remaining.Load()
			if cur <= 0 {
				break
			}
			if w.remaining.CompareAndSwap(cur, cur-1) {
				w.failCount.Add(1)
				return w.faultErr
			}
		}
	}
	return w.DB.Execute(ctx, sql, args...)
}

func assertReopenedSQLiteScrubbedA(t *testing.T, ctx context.Context, dbPath, roomID, msgID, secret, expectDraft, expectOutboxKeep string) {
	t.Helper()
	reopened, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open(%s): %v", dbPath, err)
	}
	defer reopened.Close()

	rows, err := reopened.ListOutboxByKind(ctx, "message.create")
	if err != nil {
		t.Fatalf("ListOutboxByKind: %v", err)
	}
	if expectOutboxKeep != "" {
		if len(rows) != 1 {
			t.Fatalf("expected 1 surviving outbox row, got %+v", rows)
		}
		if strings.Contains(rows[0].PayloadJSON, msgID) || strings.Contains(rows[0].PayloadJSON, secret) {
			t.Fatalf("withdrawn %s survived in reopened SQLite outbox_queue: %s", msgID, rows[0].PayloadJSON)
		}
		if !strings.Contains(rows[0].PayloadJSON, expectOutboxKeep) {
			t.Fatalf("expected %q preserved in reopened SQLite outbox_queue, got: %s", expectOutboxKeep, rows[0].PayloadJSON)
		}
	}

	drafts, err := reopened.ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta: %v", err)
	}
	if strings.Contains(drafts[roomID], msgID) || strings.Contains(drafts[roomID], secret) {
		t.Fatalf("withdrawn %s survived in reopened SQLite room_draft_meta: %q", msgID, drafts[roomID])
	}
	if expectDraft != "" && !strings.Contains(drafts[roomID], expectDraft) {
		t.Fatalf("expected surviving draft %q in reopened SQLite room_draft_meta, got %q", expectDraft, drafts[roomID])
	}

	msgs, err := reopened.ListMessages(ctx, roomID, 50)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	for _, m := range msgs {
		if m.ID == msgID || strings.Contains(m.RawMessage, secret) {
			t.Fatalf("withdrawn %s survived in reopened SQLite messages: %+v", msgID, m)
		}
	}

	ftsHits, err := reopened.Search(ctx, secret, 20)
	if err != nil {
		t.Fatalf("Search(%s): %v", secret, err)
	}
	if len(ftsHits) != 0 {
		t.Fatalf("withdrawn %s survived in reopened SQLite search_fts: %+v", msgID, ftsHits)
	}

	rooms, err := reopened.ListRooms(ctx, "ten_1")
	if err != nil {
		t.Fatalf("ListRooms: %v", err)
	}
	for _, rm := range rooms {
		if rm.ID == roomID && rm.LatestMessage != nil && (rm.LatestMessage.ID == msgID || strings.Contains(rm.LatestMessage.RawMessage, secret)) {
			t.Fatalf("withdrawn %s survived in reopened SQLite rooms preview: %+v", msgID, rm.LatestMessage)
		}
	}
}

func TestV2R5F1SSEExpiryDuringGetBOrBetweenPhase1And2StillScrubsAOnReopen(t *testing.T) {
	t.Parallel()

	t.Run("sse_expiry_during_get_b", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		getBEntered := make(chan struct{})
		releaseGetB := make(chan struct{})
		var getBOnce sync.Once
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r5f1a":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r5f1a", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r5f1a":
				getBOnce.Do(func() { close(getBEntered) })
				select {
				case <-releaseGetB:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_b_r5f1a", TenantID: "ten_1", RoomID: "room_general", RawMessage: "KEEP_B_R5F1A", MessageKind: "text",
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
		const secretA = "SECRET_A_R5F1A"
		msgA := api.Message{ID: "msg_a_r5f1a", TenantID: "ten_1", RoomID: "room_general", RawMessage: secretA, MessageKind: "text"}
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

		qA := InlineQuote{MessageID: "msg_a_r5f1a", Text: "> Alice:\n> " + secretA, SourceText: "> Alice:\n> " + secretA}
		qB := InlineQuote{MessageID: "msg_b_r5f1a", Text: "> Bob:\n> KEEP_B_R5F1A", SourceText: "> Bob:\n> KEEP_B_R5F1A"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep outbox r5f1a", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft r5f1a", "msg_a_r5f1a", []InlineQuote{qA})
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		drainDone := make(chan error, 1)
		go func() {
			_, dErr := st.DrainMessageOutbox(ctx)
			drainDone <- dErr
		}()

		select {
		case <-getBEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for GET B")
		}
		// Trigger SSE expiry while GET B is outstanding.
		st.applyRealtimeState(ctx, connGen, realtime.StateExpired, nil)
		close(releaseGetB)

		select {
		case <-drainDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for drain to stop after SSE expiry during GET B")
		}

		st.mu.RLock()
		savedDraft := st.workspaceDrafts[scope]["room_general"]
		savedMeta := st.workspaceDraftMeta[scope]["room_general"]
		st.mu.RUnlock()
		if savedDraft != "keep draft r5f1a" || savedMeta.ReplyToID != "" {
			t.Fatalf("R5 F1a regression: RAM draft retained A after SSE expiry during GET B: draft=%q meta=%+v", savedDraft, savedMeta)
		}

		st.Close()
		closed = true
		dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
		assertReopenedSQLiteScrubbedA(t, ctx, dbPath, "room_general", "msg_a_r5f1a", secretA, "keep draft r5f1a", "keep outbox r5f1a")
	})

	t.Run("sse_expiry_between_phase1_and_phase2", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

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
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		scope := st.OutboxSession().Scope
		connGen := st.OutboxSession().connGen
		const secretA = "SECRET_A_R5F1B"
		msgA := api.Message{ID: "msg_a_r5f1b", TenantID: "ten_1", RoomID: "room_general", RawMessage: secretA, MessageKind: "text"}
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

		qA := InlineQuote{MessageID: "msg_a_r5f1b", Text: "> Alice:\n> " + secretA, SourceText: "> Alice:\n> " + secretA}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep outbox r5f1b", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft r5f1b", "msg_a_r5f1b", []InlineQuote{qA})
		st.mu.Lock()
		st.online = true
		var hookOnce sync.Once
		st.testAfterRetractionPhase1 = func(string) {
			hookOnce.Do(func() {
				// Expire workspace RIGHT between Phase 1 and Phase 2.
				st.applyRealtimeState(ctx, connGen, realtime.StateExpired, nil)
			})
		}
		st.mu.Unlock()

		st.RetractRoomMessage(ctx, "room_general", "msg_a_r5f1b")

		st.mu.RLock()
		savedDraft := st.workspaceDrafts[scope]["room_general"]
		savedMeta := st.workspaceDraftMeta[scope]["room_general"]
		st.mu.RUnlock()
		if savedDraft != "keep draft r5f1b" || savedMeta.ReplyToID != "" {
			t.Fatalf("R5 F1b regression: RAM draft retained A after SSE expiry between Phase 1 & 2: draft=%q meta=%+v", savedDraft, savedMeta)
		}

		st.Close()
		closed = true
		dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
		assertReopenedSQLiteScrubbedA(t, ctx, dbPath, "room_general", "msg_a_r5f1b", secretA, "keep draft r5f1b", "keep outbox r5f1b")
	})
}

func TestV2R5F2AllowExpiredDoesNotLeakAccount1EventAfterAccount2ExpiresOnSameConnGen(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var useAccount2 atomic.Bool
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me" && useAccount2.Load():
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"account":{"id":"acct_2_r5f2","email":"bob@linger.dev"},"actors":[{"id":"act_2","tenant_id":"ten_2","kind":"human","display_name":"Bob"}]}`))
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants" && useAccount2.Load():
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[{"id":"ten_2","name":"Team 2"}]}`))
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_2/rooms" && useAccount2.Load():
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[],"page":{"has_more":false}}`))
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r5f2":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r5f2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r5f2":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"acct 1 expired"}}`))
			return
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

	origConnGen := st.OutboxSession().connGen
	qA := InlineQuote{MessageID: "msg_a_r5f2", Text: "> Alice:\n> SECRET_A_R5F2", SourceText: "> Alice:\n> SECRET_A_R5F2"}
	qB := InlineQuote{MessageID: "msg_b_r5f2", Text: "> Bob:\n> KEEP_B_R5F2", SourceText: "> Bob:\n> KEEP_B_R5F2"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r5f2", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	var (
		mu              sync.Mutex
		delivered       []string
		holdOnce        sync.Once
		acct2RefreshOk  bool
		acct2RefreshErr error
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		delivered = append(delivered, ev.MessageIDs...)
		mu.Unlock()
		if len(ev.MessageIDs) == 1 && ev.MessageIDs[0] == "msg_hold_r5f2" {
			holdOnce.Do(func() {
				// 1. While retractedEmitActive==true, drain Account 1 -> GET A withdrawn,
				// GET B 401 -> Account 1's allowExpired event queues behind msg_hold_r5f2.
				_, _ = st.DrainMessageOutbox(ctx)
				// 2. Refresh to Account 2 on the EXACT SAME connection (connGen unchanged!).
				useAccount2.Store(true)
				if err := st.RefreshActiveHost(ctx); err == nil {
					acct2RefreshOk = true
				} else {
					acct2RefreshErr = err
				}
				// 3. Expire Account 2 on the same connection BEFORE returning so queue
				// sees PhaseExpired, workspaceScope=="", and same connGen!
				st.applyRealtimeState(ctx, origConnGen, realtime.StateExpired, nil)
			})
		}
	})

	st.RetractRoomMessage(ctx, "room_general", "msg_hold_r5f2")

	if !acct2RefreshOk {
		t.Fatalf("precondition failed: expected RefreshActiveHost to bind Account 2 on same connection (err=%v)", acct2RefreshErr)
	}
	st.mu.RLock()
	curConnGen := st.connGen
	curPhase := st.phase
	st.mu.RUnlock()
	if curConnGen != origConnGen || curPhase != PhaseExpired {
		t.Fatalf("expected same connGen=%d and PhaseExpired, got connGen=%d phase=%v", origConnGen, curConnGen, curPhase)
	}
	mu.Lock()
	got := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(got, []string{"msg_hold_r5f2"}) {
		t.Fatalf("R5 F2 regression: Account 1 allowExpired event leaked after Account 2 expired on same connGen: delivered=%v", got)
	}
}

func TestV2R5F3PreCloseCacheScrubFlushRetriesFailedDeleteRoomDraftMetaOnA401(t *testing.T) {
	t.Parallel()

	runCase := func(t *testing.T, persistent bool) {
		t.Helper()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r5f3":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r5f3", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r5f3":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token revoked"}}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		injectedErr := errors.New("injected DELETE FROM room_draft_meta failure")
		var faultDB atomic.Pointer[sqlFaultStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &sqlFaultStateDB{DB: db, substr: "DELETE FROM room_draft_meta", faultErr: injectedErr}
			faultDB.Store(w)
			return w, nil
		}

		dataDir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir, CacheOpener: opener})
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
		qA := InlineQuote{MessageID: "msg_a_r5f3", Text: "> Alice:\n> SECRET_A_R5F3", SourceText: "> Alice:\n> SECRET_A_R5F3"}
		qB := InlineQuote{MessageID: "msg_b_r5f3", Text: "> Bob:\n> KEEP_B_R5F3", SourceText: "> Bob:\n> KEEP_B_R5F3"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep outbox r5f3", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		// Pure-quote draft quoting A so scrubbing issues DELETE FROM room_draft_meta.
		st.SetDraftWithMetaFor(ctx, "room_general", qA.Text, "msg_a_r5f3", []InlineQuote{qA})
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		w := faultDB.Load()
		if w == nil {
			t.Fatal("expected wrapped SQLite DB")
		}
		if persistent {
			w.persistent.Store(true)
		} else {
			w.remaining.Store(1)
		}

		var (
			evMu   sync.Mutex
			events []RetractedMessageEvent
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		})

		if sent, err := st.DrainMessageOutbox(ctx); sent != 0 || err != nil {
			t.Fatalf("DrainMessageOutbox: sent=%d err=%v", sent, err)
		}
		if w.failCount.Load() == 0 {
			t.Fatal("expected DELETE FROM room_draft_meta fault to trigger")
		}
		evMu.Lock()
		gotEvents := append([]RetractedMessageEvent(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 1 {
			t.Fatalf("expected 1 retracted event, got %+v", gotEvents)
		}

		st.Close()
		closed = true

		dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
		reopened, err := cache.Open(ctx, dbPath)
		if err != nil {
			t.Fatalf("cache.Open: %v", err)
		}
		defer reopened.Close()
		drafts, err := reopened.ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta: %v", err)
		}
		if !persistent {
			if gotEvents[0].CacheScrubError != "" {
				t.Fatalf("expected pre-close retry to clear CacheScrubError, got %q", gotEvents[0].CacheScrubError)
			}
			if drafts["room_general"] != "" {
				t.Fatalf("R5 F3 regression: failed DELETE FROM room_draft_meta was not retried before cache close: %q", drafts["room_general"])
			}
		} else {
			if gotEvents[0].CacheScrubError == "" {
				t.Fatal("R5 F3 regression: persistent pre-close DELETE failure silently cleared CacheScrubError")
			}
		}
	}

	t.Run("one_shot_delete_failure_healed_before_close", func(t *testing.T) {
		t.Parallel()
		runCase(t, false)
	})
	t.Run("persistent_delete_failure_surfaces_error", func(t *testing.T) {
		t.Parallel()
		runCase(t, true)
	})
}

func TestV2R5F4CallerCancelOrAckDeleteFailureAfterPhase1BlocksReentrantReplayPost(t *testing.T) {
	t.Parallel()

	runScenario := func(t *testing.T, statusCode int, cancelCaller bool, failAckOnce bool) {
		t.Helper()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var (
			getBCount atomic.Int32
			postCount atomic.Int32
		)
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r5f4":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r5f4", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r5f4":
				n := getBCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if n == 1 {
					w.WriteHeader(statusCode)
					if statusCode == http.StatusBadRequest {
						_, _ = w.Write([]byte(`{"error":{"code":"BAD_REQUEST","message":"simulated 400 on B"}}`))
					} else {
						_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503 on B"}}`))
					}
					return
				}
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_b_r5f4", TenantID: "ten_1", RoomID: "room_general", RawMessage: "KEEP_B_R5F4", MessageKind: "text",
				})
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
				postCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_sent_r5f4", TenantID: "ten_1", RoomID: "room_general", RawMessage: "keep r5f4", MessageKind: "text",
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		injectedAckErr := errors.New("injected 1-shot DELETE FROM outbox_queue error")
		var faultDB atomic.Pointer[sqlFaultStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &sqlFaultStateDB{DB: db, substr: "DELETE FROM outbox_queue", faultErr: injectedAckErr}
			faultDB.Store(w)
			return w, nil
		}

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir(), CacheOpener: opener})
		t.Cleanup(st.Close)

		bgCtx, bgCancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer bgCancel()
		if _, err := st.LoginDirect(bgCtx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, bgCtx, st)

		qA := InlineQuote{MessageID: "msg_a_r5f4", Text: "> Alice:\n> SECRET_A_R5F4", SourceText: "> Alice:\n> SECRET_A_R5F4"}
		qB := InlineQuote{MessageID: "msg_b_r5f4", Text: "> Bob:\n> KEEP_B_R5F4", SourceText: "> Bob:\n> KEEP_B_R5F4"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(bgCtx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r5f4", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		rows, err := st.Cache().ListOutboxByKind(bgCtx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
		}
		for i := 0; i < cache.MaxOutboxAttempts-1; i++ {
			if err := st.Cache().MarkOutboxAttempt(bgCtx, rows[0].ID, "prior 503"); err != nil {
				t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
			}
		}

		drainCtx, cancelDrain := context.WithCancel(bgCtx)
		defer cancelDrain()

		st.mu.Lock()
		st.online = true
		if cancelCaller {
			var cancelOnce sync.Once
			st.testAfterRetractionPhase1 = func(string) {
				cancelOnce.Do(func() {
					// Cancel outer caller context right after Phase 1 while GET B
					// hasn't even returned yet? Wait: GET A runs Phase 1 before GET B,
					// so wait until after GET B fails? Cancel AFTER Phase 1 + GET B
					// by canceling inside GET B? No: Phase 1 already runs before
					// accounting; if we cancel drainCtx right before accounting runs,
					// GET B still needs to return its 503/400!
				})
			}
		}
		st.mu.Unlock()

		// For cancelCaller: cancel drainCtx right after GET B returns its 503/400
		// by hooking the proxy response? Even cleaner: cancel drainCtx in a hook
		// after GET B writes its response, OR test via 1-shot cancel inside
		// testAfterRetractionPhase1 when A is the 2nd target (B then A)? No, A is
		// 1st target and B is 2nd target, so if we cancel drainCtx as soon as GET B
		// finishes writing its 503/400 response, drainCtx is already canceled when
		// accounting executes!
		_ = cancelDrain
		if failAckOnce {
			w := faultDB.Load()
			if w == nil {
				t.Fatal("expected wrapped SQLite DB")
			}
			w.remaining.Store(1)
		}

		var (
			reenterOnce sync.Once
			innerRan    atomic.Bool
			innerSent   int
			innerErr    error
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			reenterOnce.Do(func() {
				innerRan.Store(true)
				innerSent, innerErr = st.DrainMessageOutbox(bgCtx)
			})
		})

		if cancelCaller {
			// Run a second proxy wrapper that cancels drainCtx right as GET B finishes
			// writing the 503/400 response, so dCtx is canceled before preflight accounting.
			st.mu.RLock()
			oldClient := st.client
			st.mu.RUnlock()
			_ = oldClient
			// Cancel drainCtx directly via a tiny helper server is even cleaner; see below.
		}

		sent, outerErr := st.DrainMessageOutbox(drainCtx)
		if !innerRan.Load() {
			t.Fatal("expected onRetracted reentry to execute")
		}
		if getBCount.Load() != 1 || postCount.Load() != 0 {
			t.Fatalf("R5 F4 regression: reentrant drain replayed GET B or POSTed: getB=%d post=%d (want getB=1 post=0) innerSent=%d innerErr=%v outerErr=%v",
				getBCount.Load(), postCount.Load(), innerSent, innerErr, outerErr)
		}
		if sent != 0 || outerErr == nil {
			t.Fatalf("expected outer drain to surface error without sending, got sent=%d err=%v", sent, outerErr)
		}
		if failAckOnce && faultDB.Load().failCount.Load() != 1 {
			t.Fatalf("expected 1-shot ACK DELETE failure to fire exactly once, got %d", faultDB.Load().failCount.Load())
		}
		rowsAfter, err := st.Cache().ListOutboxByKind(bgCtx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("expected exhausted row deleted from SQLite outbox, got rows=%+v err=%v", rowsAfter, err)
		}
	}

	// Clean helper for caller-cancel right as GET B responds with 503 or 400.
	runCancelScenario := func(t *testing.T, statusCode int) {
		t.Helper()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		bgCtx, bgCancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer bgCancel()
		drainCtx, cancelDrain := context.WithCancel(bgCtx)
		defer cancelDrain()

		var (
			getBCount atomic.Int32
			postCount atomic.Int32
		)
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r5f4c":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r5f4c", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r5f4c":
				n := getBCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if n == 1 {
					w.WriteHeader(statusCode)
					if statusCode == http.StatusBadRequest {
						_, _ = w.Write([]byte(`{"error":{"code":"BAD_REQUEST","message":"simulated 400"}}`))
					} else {
						_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503"}}`))
					}
					return
				}
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_b_r5f4c", TenantID: "ten_1", RoomID: "room_general", RawMessage: "KEEP_B_R5F4C", MessageKind: "text",
				})
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
				postCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_sent_r5f4c", TenantID: "ten_1", RoomID: "room_general", RawMessage: "keep r5f4c", MessageKind: "text",
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)
		var cancelOnce sync.Once
		baseOpener := cache.NewFastTestOpener()
		st.cacheOpener = func(c context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			raw, oErr := baseOpener(c, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			return &sqlFaultStateDB{
				DB: raw,
				onExecute: func(query string) {
					if getBCount.Load() >= 1 && strings.Contains(query, "outbox_queue") {
						// Cancel outer caller context deterministically after GET B's
						// 503/400 response is parsed and right as preflight accounting
						// runs so accounting must rely on s.closeContext().
						cancelOnce.Do(cancelDrain)
					}
				},
			}, nil
		}

		if _, err := st.LoginDirect(bgCtx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, bgCtx, st)

		qA := InlineQuote{MessageID: "msg_a_r5f4c", Text: "> Alice:\n> SECRET_A_R5F4C", SourceText: "> Alice:\n> SECRET_A_R5F4C"}
		qB := InlineQuote{MessageID: "msg_b_r5f4c", Text: "> Bob:\n> KEEP_B_R5F4C", SourceText: "> Bob:\n> KEEP_B_R5F4C"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(bgCtx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r5f4c", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		rows, err := st.Cache().ListOutboxByKind(bgCtx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
		}
		for i := 0; i < cache.MaxOutboxAttempts-1; i++ {
			if err := st.Cache().MarkOutboxAttempt(bgCtx, rows[0].ID, "prior 503"); err != nil {
				t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
			}
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		var (
			reenterOnce sync.Once
			innerRan    atomic.Bool
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			reenterOnce.Do(func() {
				innerRan.Store(true)
				_, _ = st.DrainMessageOutbox(bgCtx)
			})
		})

		sent, outerErr := st.DrainMessageOutbox(drainCtx)
		if !innerRan.Load() {
			t.Fatal("expected onRetracted reentry to execute")
		}
		if getBCount.Load() != 1 || postCount.Load() != 0 {
			t.Fatalf("R5 F4 cancel regression: reentrant drain replayed GET B or POSTed: getB=%d post=%d (want getB=1 post=0) outerErr=%v",
				getBCount.Load(), postCount.Load(), outerErr)
		}
		if sent != 0 || outerErr == nil {
			t.Fatalf("expected outer drain to surface accounting error even after caller cancel, got sent=%d err=%v", sent, outerErr)
		}
		rowsAfter, err := st.Cache().ListOutboxByKind(bgCtx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("expected exhausted row deleted via closeContext despite caller cancel, got rows=%+v err=%v", rowsAfter, err)
		}
	}

	t.Run("caller_cancel_after_phase1_503", func(t *testing.T) {
		t.Parallel()
		runCancelScenario(t, http.StatusServiceUnavailable)
	})
	t.Run("caller_cancel_after_phase1_400", func(t *testing.T) {
		t.Parallel()
		runCancelScenario(t, http.StatusBadRequest)
	})
	t.Run("one_shot_ack_delete_failure_503", func(t *testing.T) {
		t.Parallel()
		runScenario(t, http.StatusServiceUnavailable, false, true)
	})
	t.Run("one_shot_ack_delete_failure_400", func(t *testing.T) {
		t.Parallel()
		runScenario(t, http.StatusBadRequest, false, true)
	})
}

func TestV2R5F5DrainRetractedEmitQueueSafeConcurrentStressNoStrandedEvents(t *testing.T) {
	t.Parallel()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	var delivered atomic.Int64
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		delivered.Add(1)
	})

	st.mu.RLock()
	scope := st.workspaceScope
	tenant := st.tenantID
	cs := st.cacheStore
	gen := st.workspaceGen
	st.mu.RUnlock()

	const rounds = 1000
	for i := 0; i < rounds; i++ {
		delivered.Store(0)
		item1 := pendingRetractedEmit{
			scope: scope, tenantID: tenant, cache: cs, gen: gen, roomID: "room_general",
			ev: RetractedMessageEvent{RoomID: "room_general", MessageIDs: []string{"m1"}},
		}
		item2 := pendingRetractedEmit{
			scope: scope, tenantID: tenant, cache: cs, gen: gen, roomID: "room_general",
			ev: RetractedMessageEvent{RoomID: "room_general", MessageIDs: []string{"m2"}},
		}
		st.enqueueRetractedEmit(item1)

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			st.drainRetractedEmitQueueSafe()
		}()
		go func() {
			defer wg.Done()
			st.enqueueRetractedEmit(item2)
			st.drainRetractedEmitQueue()
		}()
		wg.Wait()

		st.retractedEmitMu.Lock()
		qLen := len(st.retractedEmitQueue)
		active := st.retractedEmitActive
		st.retractedEmitMu.Unlock()
		if qLen != 0 || active || delivered.Load() != 2 {
			t.Fatalf("R5 F5 regression on round %d: stranded event or dirty active flag: qLen=%d active=%v delivered=%d (want 0, false, 2)",
				i, qLen, active, delivered.Load())
		}
	}
}

func TestV2R5F8Tenants403RevokesOldVerifiedProfileProofWithoutLocksAndAcrossReopen(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var denyTenants atomic.Bool
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants" && denyTenants.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"TENANT_ACCESS_DENIED","message":"tenant access revoked"}}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	prefs := &hookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	origHost, ok := cfgStore.ActiveHost()
	if !ok || origHost.TenantID == "" {
		t.Fatalf("expected verified active host with TenantID, got ok=%v host=%+v", ok, origHost)
	}
	st.mu.RLock()
	origBinding := st.workspaceKey
	st.mu.RUnlock()
	if !cfgStore.CanResumeWorkspace(origHost, origBinding) {
		t.Fatal("expected workspace proof valid before /v0/tenants 403")
	}

	var (
		armed       atomic.Bool
		prefsCalls  atomic.Int32
		heldStoreMu atomic.Bool
		reenterOK   atomic.Bool
	)
	reenterOK.Store(true)
	checkNoLocks := func() {
		if !armed.Load() {
			return
		}
		prefsCalls.Add(1)
		if st.mu.TryLock() {
			st.mu.Unlock()
		} else {
			heldStoreMu.Store(true)
		}
		if _, ok := cfgStore.ActiveHost(); !ok {
			reenterOK.Store(false)
		}
		_ = st.ReplaySession(ctx)
	}
	prefs.mu.Lock()
	prefs.onSet = func(string) { checkNoLocks() }
	prefs.onDelete = func(string) { checkNoLocks() }
	prefs.mu.Unlock()
	t.Cleanup(func() {
		prefs.mu.Lock()
		prefs.onSet = nil
		prefs.onDelete = nil
		prefs.mu.Unlock()
	})

	denyTenants.Store(true)
	armed.Store(true)
	if err := st.RefreshActiveHost(ctx); err == nil {
		t.Fatal("expected RefreshActiveHost to return 403 error")
	}
	armed.Store(false)

	if prefsCalls.Load() == 0 {
		t.Fatal("expected prefs flush on /v0/tenants 403")
	}
	if heldStoreMu.Load() || !reenterOK.Load() {
		t.Fatalf("R5 F8 regression: prefs I/O ran while holding locks: heldStoreMu=%v reenterOK=%v", heldStoreMu.Load(), reenterOK.Load())
	}
	tenantlessHost := origHost
	tenantlessHost.TenantID = ""
	if cfgStore.CanResumeWorkspace(origHost, origBinding) || cfgStore.CanResumeWorkspace(tenantlessHost, origBinding) {
		t.Fatal("R5 F8 regression: live cfgStore still allowed workspace resume after /v0/tenants 403")
	}
	reloaded := config.NewStore(prefs.inner, secrets)
	if reloaded.CanResumeWorkspace(origHost, origBinding) || reloaded.CanResumeWorkspace(tenantlessHost, origBinding) {
		t.Fatal("R5 F8 regression: reopened config.Store still allowed original verified or tenantless profile to resume after /v0/tenants 403")
	}
}

func TestV2R5F9RelayPhoneRemovedDuringDrainDefersPrefsAndNotifyPastMessageDrainMu(t *testing.T) {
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
		ID:            "relay_r5f9",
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

	// Queue an offline message, then go back online and drop relay socket with PHONE_REMOVED.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_1", "queued relay msg r5f9", nil, nil); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	liveClient := st.client
	st.mu.Unlock()
	if liveClient == nil || liveClient.RelayTransport() == nil {
		t.Fatal("expected live relay client")
	}
	oldSess := liveClient.RelayTransport().Session()
	if oldSess == nil {
		t.Fatal("expected active relay session")
	}

	gw.mu.Lock()
	gw.refusedCode = "PHONE_REMOVED"
	gw.mu.Unlock()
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
		deleteSeen  atomic.Bool
		setSeen     atomic.Bool
		notifySeen  atomic.Bool
		drainHeld   atomic.Bool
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
		if st.mu.TryLock() {
			st.mu.Unlock()
		} else {
			storeHeld.Store(true)
		}
		_, _ = cfgStore.ActiveHost()
		_ = st.ReplaySession(ctx)
		reenterOnce.Do(func() {
			_, _ = st.DrainMessageOutbox(ctx)
			reenterDone.Store(true)
		})
	}
	prefs.mu.Lock()
	prefs.onDelete = func(key string) {
		if armed.Load() && strings.HasPrefix(key, "linger.workspace.v1.") {
			deleteSeen.Store(true)
			checkLockFree()
		}
	}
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
		prefs.onDelete = nil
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
			t.Fatalf("expected clean stop on PHONE_REMOVED during drain, got %v", dErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("R5 F9 regression: Relay PHONE_REMOVED during drain deadlocked under messageDrainMu")
	}
	armed.Store(false)

	if !deleteSeen.Load() || !setSeen.Load() || !notifySeen.Load() {
		t.Fatalf("expected prefs.Delete, prefs.Set, and SetNotifier to run after unlockDrain, got del=%v set=%v notify=%v",
			deleteSeen.Load(), setSeen.Load(), notifySeen.Load())
	}
	if drainHeld.Load() || storeHeld.Load() || !reenterDone.Load() {
		t.Fatalf("R5 F9 regression: hooks ran under locks: drainHeld=%v storeHeld=%v reenterDone=%v",
			drainHeld.Load(), storeHeld.Load(), reenterDone.Load())
	}
	if st.Snapshot().Phase != PhaseExpired {
		t.Fatalf("expected PhaseExpired, got %v", st.Snapshot().Phase)
	}
}

func TestV2R5F10RenewedSessionCookieAndLoginDirectNeverHoldLocksAcrossPrefsIO(t *testing.T) {
	t.Parallel()

	t.Run("renewed_cookie_on_quote_get_a_then_get_b_401", func(t *testing.T) {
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
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r5f10":
				http.SetCookie(w, &http.Cookie{
					Name:  api.SessionCookieName,
					Value: "renewed-session-cookie-r5f10",
					Path:  "/",
				})
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r5f10", TenantID: "ten_1", RoomID: "room_general", RawMessage: "LIVE_A_R5F10", MessageKind: "text",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r5f10":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		prefs := &hookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
		cfgStore := config.NewStore(prefs, config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		qA := InlineQuote{MessageID: "msg_a_r5f10", Text: "> Alice:\n> LIVE_A_R5F10", SourceText: "> Alice:\n> LIVE_A_R5F10"}
		qB := InlineQuote{MessageID: "msg_b_r5f10", Text: "> Bob:\n> LIVE_B_R5F10", SourceText: "> Bob:\n> LIVE_B_R5F10"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r5f10", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		var (
			armed       atomic.Bool
			setSeen     atomic.Bool
			delSeen     atomic.Bool
			drainHeld   atomic.Bool
			storeHeld   atomic.Bool
			reenterDone atomic.Bool
		)
		checkLockFree := func() {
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
			_ = st.ReplaySession(ctx)
			reenterDone.Store(true)
		}
		prefs.mu.Lock()
		prefs.onSet = func(key string) {
			if armed.Load() && key == "linger.hosts.v1" {
				setSeen.Store(true)
				checkLockFree()
			}
		}
		prefs.onDelete = func(key string) {
			if armed.Load() && strings.HasPrefix(key, "linger.workspace.v1.") {
				delSeen.Store(true)
				checkLockFree()
			}
		}
		prefs.mu.Unlock()
		t.Cleanup(func() {
			prefs.mu.Lock()
			prefs.onSet = nil
			prefs.onDelete = nil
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
				t.Fatalf("DrainMessageOutbox: %v", dErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("R5 F10a regression: renewed cookie + 401 deadlocked under locks during prefs I/O")
		}
		armed.Store(false)

		if !setSeen.Load() || !delSeen.Load() || !reenterDone.Load() {
			t.Fatalf("expected prefs.Set and prefs.Delete hooks with clean reentry, got set=%v del=%v reenter=%v",
				setSeen.Load(), delSeen.Load(), reenterDone.Load())
		}
		if drainHeld.Load() || storeHeld.Load() {
			t.Fatalf("R5 F10a regression: prefs I/O ran under locks: drainHeld=%v storeHeld=%v", drainHeld.Load(), storeHeld.Load())
		}
	})

	t.Run("login_direct_pairing_and_binding_lock_free", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		prefs := &hookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
		cfgStore := config.NewStore(prefs, config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()

		var (
			setCount    atomic.Int32
			delCount    atomic.Int32
			storeHeld   atomic.Bool
			reenterDone atomic.Bool
		)
		checkLockFree := func() {
			if st.mu.TryLock() {
				st.mu.Unlock()
			} else {
				storeHeld.Store(true)
			}
			_, _ = cfgStore.ActiveHost()
			_ = st.Snapshot()
			_ = st.ReplaySession(ctx)
			reenterDone.Store(true)
		}
		prefs.mu.Lock()
		prefs.onSet = func(string) {
			setCount.Add(1)
			checkLockFree()
		}
		prefs.onDelete = func(string) {
			delCount.Add(1)
			checkLockFree()
		}
		prefs.mu.Unlock()
		t.Cleanup(func() {
			prefs.mu.Lock()
			prefs.onSet = nil
			prefs.onDelete = nil
			prefs.mu.Unlock()
		})

		done := make(chan error, 1)
		go func() {
			_, lErr := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
			done <- lErr
		}()
		select {
		case lErr := <-done:
			if lErr != nil {
				t.Fatalf("LoginDirect: %v", lErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("R5 F10b regression: LoginDirect deadlocked on synchronous reentry during prefs I/O")
		}
		waitInitialConnectSettled(t, ctx, st)

		if setCount.Load() == 0 || delCount.Load() == 0 || !reenterDone.Load() {
			t.Fatalf("expected both prefs.Set and prefs.Delete during LoginDirect pairing/binding, got set=%d del=%d reenter=%v",
				setCount.Load(), delCount.Load(), reenterDone.Load())
		}
		if storeHeld.Load() {
			t.Fatal("R5 F10b regression: LoginDirect performed prefs.Set or prefs.Delete while holding AppStore.mu")
		}
	})
}
