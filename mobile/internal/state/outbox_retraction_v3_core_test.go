package state

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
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
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func assertNoFlatJSONFilesInCacheDir(t *testing.T, dataDir string) {
	t.Helper()
	dir := filepath.Join(dataDir, "cache", "workspaces-v1")
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return
		}
		t.Fatalf("ReadDir %s: %v", dir, err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".json") {
			t.Fatalf("unexpected external JSON file in cache dir %s: %s", dir, entry.Name())
		}
	}
}

type v3HookedPrefsBackend struct {
	base    config.PreferencesBackend
	onWrite func(op, key string)
}

func (b *v3HookedPrefsBackend) Get(key string, v any) bool {
	return b.base.Get(key, v)
}

func (b *v3HookedPrefsBackend) Set(key string, v any) error {
	if b.onWrite != nil {
		b.onWrite("set", key)
	}
	return b.base.Set(key, v)
}

func (b *v3HookedPrefsBackend) Delete(key string) error {
	if b.onWrite != nil {
		b.onWrite("delete", key)
	}
	return b.base.Delete(key)
}

type v3r2FaultDB struct {
	cache.DB
	armInsert     atomic.Bool
	insertEntered chan struct{}
	releaseInsert chan struct{}
	insertOnce    sync.Once

	failAckRemaining    atomic.Int32
	ackErr              error
	failUpdateRemaining atomic.Int32
	updateErr           error
	updateHits          atomic.Int32

	armStatsPause      atomic.Bool
	statsReturnEntered chan struct{}
	releaseStatsReturn chan struct{}
	statsOnce          sync.Once
}

func (d *v3r2FaultDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "INTO outbox_queue") && d.armInsert.Load() {
		d.insertOnce.Do(func() {
			if d.insertEntered != nil {
				close(d.insertEntered)
			}
		})
		if d.releaseInsert != nil {
			select {
			case <-d.releaseInsert:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
	if strings.Contains(sql, "DELETE FROM outbox_queue") {
		if n := d.failAckRemaining.Add(-1); n >= 0 {
			return d.ackErr
		}
	}
	if strings.Contains(sql, "UPDATE outbox_queue SET payload_json") {
		d.updateHits.Add(1)
		if n := d.failUpdateRemaining.Add(-1); n >= 0 {
			return d.updateErr
		}
	}
	return d.DB.Execute(ctx, sql, args...)
}

func (d *v3r2FaultDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	rows, err := d.DB.Query(ctx, sql, args...)
	if err == nil && d.armStatsPause.Load() && strings.Contains(sql, "SELECT COUNT(*) FROM wiki_nodes") {
		d.statsOnce.Do(func() {
			if d.statsReturnEntered != nil {
				close(d.statsReturnEntered)
			}
		})
		if d.releaseStatsReturn != nil {
			select {
			case <-d.releaseStatsReturn:
			case <-ctx.Done():
			}
		}
	}
	return rows, err
}

func TestV3_1PreflightWithdrawnThen401PersistsWithdrawalBeforeExpiry(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_v3_1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:          "msg_a_v3_1",
				TenantID:    "ten_1",
				RoomID:      "room_general",
				MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_v3_1":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
			return
		}
		origHandler.ServeHTTP(w, r)
	})

	dataDir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	session := st.OutboxSession()
	scope := session.Scope
	tenantID := session.TenantID
	if scope == "" || session.Cache == nil {
		t.Fatalf("expected active workspace scope and cache, got scope=%q cache=%v", scope, session.Cache)
	}

	seedMsg := api.Message{
		ID:         "msg_a_v3_1",
		TenantID:   tenantID,
		RoomID:     "room_general",
		RawMessage: "SECRET_A_V3_1_BODY",
		CreatedAt:  time.Now().UTC(),
	}
	st.mu.Lock()
	st.roomMessages["room_general"] = append(st.roomMessages["room_general"], seedMsg)
	st.mu.Unlock()
	if err := session.Cache.UpsertMessages(ctx, []api.Message{seedMsg}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}

	qA := InlineQuote{
		MessageID:  "msg_a_v3_1",
		Text:       "> Alice:\n> SECRET_A_V3_1_QUOTE",
		SourceText: "> Alice:\n> SECRET_A_V3_1_QUOTE",
	}
	qB := InlineQuote{
		MessageID:  "msg_b_v3_1",
		Text:       "> Bob:\n> KEEP_B_V3_1_QUOTE",
		SourceText: "> Bob:\n> KEEP_B_V3_1_QUOTE",
	}

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep outbox v3_1", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\ndraft survive v3_1", "", []InlineQuote{qA})

	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 0 || drainErr != nil {
		t.Fatalf("expected clean stop on 401 expiry, got sent=%d err=%v", sent, drainErr)
	}
	if snap := st.Snapshot(); snap.Phase != PhaseExpired {
		t.Fatalf("expected PhaseExpired after 401, got %v", snap.Phase)
	}

	st.mu.RLock()
	savedDraft := st.workspaceDrafts[scope]["room_general"]
	savedMeta := st.workspaceDraftMeta[scope]["room_general"]
	st.mu.RUnlock()
	if strings.Contains(savedDraft, "SECRET_A_V3_1") {
		t.Fatalf("R3-2 regression: RAM workspaceDrafts leaked withdrawn quote A after 401 expiry: %q", savedDraft)
	}
	if !strings.Contains(savedDraft, "draft survive v3_1") {
		t.Fatalf("expected surviving draft text preserved in RAM workspaceDrafts, got %q", savedDraft)
	}
	for _, iq := range savedMeta.InlineQuotes {
		if iq.MessageID == "msg_a_v3_1" {
			t.Fatalf("R3-2 regression: RAM workspaceDraftMeta retained withdrawn quote A: %+v", savedMeta)
		}
	}

	st.Close()
	assertNoFlatJSONFilesInCacheDir(t, dataDir)

	dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
	reopened, err := cache.OpenWorkspace(ctx, dbPath, tenantID, nil, func(context.Context) bool { return true })
	if err != nil {
		t.Fatalf("reopen SQLite workspace: %v", err)
	}
	defer reopened.Close()

	rows, err := reopened.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 surviving outbox row in reopened SQLite, got rows=%+v err=%v", rows, err)
	}
	if strings.Contains(rows[0].PayloadJSON, "msg_a_v3_1") || strings.Contains(rows[0].PayloadJSON, "SECRET_A_V3_1") {
		t.Fatalf("R3-2 regression: reopened SQLite outbox leaked withdrawn quote A: %s", rows[0].PayloadJSON)
	}
	if !strings.Contains(rows[0].PayloadJSON, "msg_b_v3_1") || !strings.Contains(rows[0].PayloadJSON, "keep outbox v3_1") {
		t.Fatalf("expected surviving quote B and text preserved in SQLite outbox, got: %s", rows[0].PayloadJSON)
	}

	draftMetaMap, err := reopened.ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta: %v", err)
	}
	if strings.Contains(draftMetaMap["room_general"], "msg_a_v3_1") || strings.Contains(draftMetaMap["room_general"], "SECRET_A_V3_1") {
		t.Fatalf("R3-2 regression: reopened SQLite room_draft_meta leaked withdrawn quote A: %s", draftMetaMap["room_general"])
	}
	if !strings.Contains(draftMetaMap["room_general"], "draft survive v3_1") {
		t.Fatalf("expected surviving draft text in reopened SQLite room_draft_meta, got: %s", draftMetaMap["room_general"])
	}

	msgs, err := reopened.ListMessages(ctx, "room_general", 50)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	for _, m := range msgs {
		if m.ID == "msg_a_v3_1" || strings.Contains(m.RawMessage, "SECRET_A_V3_1") {
			t.Fatalf("R3-2 regression: reopened SQLite messages still contains withdrawn message A: %+v", m)
		}
	}
}

func TestV3_2PreflightFifthFailureChargedBeforeReentrantRetractionCallback(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var (
		getBCount atomic.Int32
		postCount atomic.Int32
	)
	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_v3_2":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:          "msg_a_v3_2",
				TenantID:    "ten_1",
				RoomID:      "room_general",
				MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_v3_2":
			n := getBCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			if n == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503 on 5th attempt"}}`))
				return
			}
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:         "msg_b_v3_2",
				TenantID:   "ten_1",
				RoomID:     "room_general",
				RawMessage: "live message B",
			})
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
		}
		origHandler.ServeHTTP(w, r)
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_v3_2", Text: "> Alice:\n> SECRET_A_V3_2", SourceText: "> Alice:\n> SECRET_A_V3_2"}
	qB := InlineQuote{MessageID: "msg_b_v3_2", Text: "> Bob:\n> QUOTE_B_V3_2", SourceText: "> Bob:\n> QUOTE_B_V3_2"}

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep v3_2", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
	}
	for i := 0; i < cache.MaxOutboxAttempts-1; i++ {
		if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
			t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
		}
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	var (
		reenterOnce sync.Once
		innerRan    atomic.Bool
		innerSent   atomic.Int32
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		reenterOnce.Do(func() {
			innerRan.Store(true)
			n, _ := st.DrainMessageOutbox(ctx)
			innerSent.Store(int32(n))
		})
	})

	sent, outerErr := st.DrainMessageOutbox(ctx)
	if !innerRan.Load() {
		t.Fatal("expected re-entrant DrainMessageOutbox from onRetracted callback to run")
	}
	if innerSent.Load() != 0 || sent != 0 || outerErr == nil {
		t.Fatalf("expected 5th attempt failure without send, got innerSent=%d sent=%d err=%v", innerSent.Load(), sent, outerErr)
	}
	if got := getBCount.Load(); got != 1 {
		t.Fatalf("R3-4 regression: re-entrant drain issued duplicate GET B past 5-attempt cap: getBCount=%d", got)
	}
	if got := postCount.Load(); got != 0 {
		t.Fatalf("R3-4 regression: re-entrant drain issued POST past 5-attempt cap: postCount=%d", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("R3-4 regression: row was not ACK-deleted on 5th attempt before onRetracted: rows=%+v err=%v", rowsAfter, err)
	}
	sentNext, errNext := st.DrainMessageOutbox(ctx)
	if sentNext != 0 || errNext != nil || getBCount.Load() != 1 || postCount.Load() != 0 {
		t.Fatalf("unexpected follow-up drain activity: sent=%d err=%v getB=%d post=%d", sentNext, errNext, getBCount.Load(), postCount.Load())
	}
}

func TestV3_3RetractedEmitQueueIsolatesSecondaryPanicAndPropagatesOriginal(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	var (
		mu        sync.Mutex
		delivered []string
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		delivered = append(delivered, ev.MessageIDs...)
		mu.Unlock()
		if len(ev.MessageIDs) != 1 {
			return
		}
		switch ev.MessageIDs[0] {
		case "msg_a_v3_3":
			st.RetractRoomMessage(ctx, "room_general", "msg_b_v3_3")
			st.RetractRoomMessage(ctx, "room_general", "msg_c_v3_3")
			panic("original-panic-a-v3_3")
		case "msg_b_v3_3":
			panic("secondary-panic-b-v3_3")
		}
	})

	var recovered any
	func() {
		defer func() {
			recovered = recover()
		}()
		st.RetractRoomMessage(ctx, "room_general", "msg_a_v3_3")
	}()

	if recovered != "original-panic-a-v3_3" {
		t.Fatalf("R3-6 regression: expected original panic A preserved, got %v", recovered)
	}
	mu.Lock()
	got := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(got, []string{"msg_a_v3_3", "msg_b_v3_3", "msg_c_v3_3"}) {
		t.Fatalf("R3-6 regression: secondary panic in B aborted delivery of C: delivered=%v", got)
	}
	st.retractedEmitMu.Lock()
	qLen := len(st.retractedEmitQueue)
	active := st.retractedEmitActive
	st.retractedEmitMu.Unlock()
	if qLen != 0 || active {
		t.Fatalf("R3-6 regression: emit queue not clean after secondary panic: len=%d active=%v", qLen, active)
	}

	st.RetractRoomMessage(ctx, "room_general", "msg_d_v3_3")
	mu.Lock()
	gotAfter := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(gotAfter, []string{"msg_a_v3_3", "msg_b_v3_3", "msg_c_v3_3", "msg_d_v3_3"}) {
		t.Fatalf("expected subsequent retraction D delivered cleanly, got %v", gotAfter)
	}
}

func TestV3_4RetractedEmitQueueDrainsOnSetNotifierPanicUnwind(t *testing.T) {
	t.Parallel()

	t.Run("single-notifier-panic-drains-enqueued-event", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		var (
			mu        sync.Mutex
			delivered []string
			armPanic  atomic.Bool
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			mu.Lock()
			delivered = append(delivered, ev.MessageIDs...)
			mu.Unlock()
		})
		st.SetNotifier(func() {
			if armPanic.CompareAndSwap(true, false) {
				panic("notifier-panic-v3_4")
			}
		})
		t.Cleanup(func() { st.SetNotifier(nil) })

		armPanic.Store(true)
		var recovered any
		func() {
			defer func() {
				recovered = recover()
			}()
			st.RetractRoomMessage(ctx, "room_general", "msg_a_v3_4")
		}()

		if recovered != "notifier-panic-v3_4" {
			t.Fatalf("expected SetNotifier panic preserved, got %v", recovered)
		}
		mu.Lock()
		got := append([]string(nil), delivered...)
		mu.Unlock()
		if !slices.Equal(got, []string{"msg_a_v3_4"}) {
			t.Fatalf("R3-7 regression: enqueued retraction event stranded after SetNotifier panic: delivered=%v", got)
		}
		st.retractedEmitMu.Lock()
		qLen := len(st.retractedEmitQueue)
		active := st.retractedEmitActive
		st.retractedEmitMu.Unlock()
		if qLen != 0 || active {
			t.Fatalf("R3-7 regression: emit queue not clean after SetNotifier panic: len=%d active=%v", qLen, active)
		}

		st.RetractRoomMessage(ctx, "room_general", "msg_b_v3_4")
		mu.Lock()
		gotAfter := append([]string(nil), delivered...)
		mu.Unlock()
		if !slices.Equal(gotAfter, []string{"msg_a_v3_4", "msg_b_v3_4"}) {
			t.Fatalf("expected subsequent retraction delivered cleanly, got %v", gotAfter)
		}
	})

	t.Run("nested-notifier-retraction-then-panic-preserves-fifo", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		var (
			mu        sync.Mutex
			delivered []string
			step      atomic.Int32
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			mu.Lock()
			delivered = append(delivered, ev.MessageIDs...)
			mu.Unlock()
		})
		st.SetNotifier(func() {
			switch step.Add(1) {
			case 1:
				st.RetractRoomMessage(ctx, "room_general", "msg_b_v3_4_nested")
			case 2:
				panic("nested-notifier-panic-v3_4")
			}
		})
		t.Cleanup(func() { st.SetNotifier(nil) })

		var recovered any
		func() {
			defer func() {
				recovered = recover()
			}()
			st.RetractRoomMessage(ctx, "room_general", "msg_a_v3_4_nested")
		}()

		if recovered != "nested-notifier-panic-v3_4" {
			t.Fatalf("expected nested SetNotifier panic preserved, got %v", recovered)
		}
		mu.Lock()
		got := append([]string(nil), delivered...)
		mu.Unlock()
		if !slices.Equal(got, []string{"msg_a_v3_4_nested", "msg_b_v3_4_nested"}) {
			t.Fatalf("R3-7 regression: nested SetNotifier panic broke FIFO delivery: delivered=%v", got)
		}
		st.retractedEmitMu.Lock()
		qLen := len(st.retractedEmitQueue)
		active := st.retractedEmitActive
		st.retractedEmitMu.Unlock()
		if qLen != 0 || active {
			t.Fatalf("R3-7 regression: emit queue not clean after nested SetNotifier panic: len=%d active=%v", qLen, active)
		}
	})
}

func TestV3_5Preflight401ReleasesMessageDrainMuBeforeExpireWorkspace(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		intercept func(r *http.Request, w http.ResponseWriter) bool
		setupCase func(t *testing.T, ctx context.Context, st *AppStore)
	}{
		{
			name: "preflight-quote-401-solo",
			intercept: func(r *http.Request, w http.ResponseWriter) bool {
				if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_v3_5" {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
					return true
				}
				return false
			},
			setupCase: func(t *testing.T, ctx context.Context, st *AppStore) {
				qA := InlineQuote{MessageID: "msg_a_v3_5", Text: "> Alice:\n> quote 401", SourceText: "> Alice:\n> quote 401"}
				st.mu.Lock()
				st.online = false
				st.mu.Unlock()
				if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep solo 401", nil, nil, SendMessageOptions{
					InlineQuotes: []InlineQuote{qA},
				}); err != nil {
					t.Fatalf("offline enqueue: %v", err)
				}
				st.mu.Lock()
				st.online = true
				st.mu.Unlock()
			},
		},
		{
			name: "preflight-withdrawn-then-401",
			intercept: func(r *http.Request, w http.ResponseWriter) bool {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_v3_5w":
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.Message{
						ID: "msg_a_v3_5w", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
					})
					return true
				case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_v3_5w":
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
					return true
				}
				return false
			},
			setupCase: func(t *testing.T, ctx context.Context, st *AppStore) {
				qA := InlineQuote{MessageID: "msg_a_v3_5w", Text: "> Alice:\n> withdrawn", SourceText: "> Alice:\n> withdrawn"}
				qB := InlineQuote{MessageID: "msg_b_v3_5w", Text: "> Bob:\n> 401", SourceText: "> Bob:\n> 401"}
				st.mu.Lock()
				st.online = false
				st.mu.Unlock()
				if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep two-quote 401", nil, nil, SendMessageOptions{
					InlineQuotes: []InlineQuote{qA, qB},
				}); err != nil {
					t.Fatalf("offline enqueue: %v", err)
				}
				st.mu.Lock()
				st.online = true
				st.mu.Unlock()
			},
		},
		{
			name: "post-message-401",
			intercept: func(r *http.Request, w http.ResponseWriter) bool {
				if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
					return true
				}
				return false
			},
			setupCase: func(t *testing.T, ctx context.Context, st *AppStore) {
				st.mu.Lock()
				st.online = false
				st.mu.Unlock()
				if _, err := st.SendMessage(ctx, "room_general", "plain post 401", nil, nil); err != nil {
					t.Fatalf("offline enqueue: %v", err)
				}
				st.mu.Lock()
				st.online = true
				st.mu.Unlock()
			},
		},
		{
			name: "target-computer-list-401",
			intercept: func(r *http.Request, w http.ResponseWriter) bool {
				if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-computers") {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
					return true
				}
				return false
			},
			setupCase: func(t *testing.T, ctx context.Context, st *AppStore) {
				st.mu.Lock()
				st.computers = []api.LocalComputer{{
					ComputerID:  "comp_v3_5",
					DisplayName: "Mac Studio",
					Status:      "online",
				}}
				st.computersLoaded = true
				st.online = false
				st.mu.Unlock()
				if _, err := st.SendMessageWithOptions(ctx, "room_general", "target computer 401", nil, nil, SendMessageOptions{
					TargetComputerID: "comp_v3_5",
				}); err != nil {
					t.Fatalf("offline enqueue: %v", err)
				}
				st.mu.Lock()
				st.online = true
				st.mu.Unlock()
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			var (
				armed           atomic.Bool
				prefsWriteCount atomic.Int32
				drainMuFree     atomic.Bool
				drainMuHeld     atomic.Bool
				st              *AppStore
			)
			origHandler := srv.Server.Config.Handler
			srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if armed.Load() && tc.intercept(r, w) {
					return
				}
				origHandler.ServeHTTP(w, r)
			})

			prefs := &v3HookedPrefsBackend{
				base: config.NewMemoryPreferencesBackend(),
				onWrite: func(_, _ string) {
					if !armed.Load() || st == nil {
						return
					}
					prefsWriteCount.Add(1)
					if st.messageDrainMu.TryLock() {
						drainMuFree.Store(true)
						st.messageDrainMu.Unlock()
					} else {
						drainMuHeld.Store(true)
					}
				},
			}
			cfgStore := config.NewStore(prefs, config.NewMemorySecretsBackend())
			st = NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
			t.Cleanup(st.Close)

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st)

			tc.setupCase(t, ctx, st)

			armed.Store(true)
			sent, drainErr := st.DrainMessageOutbox(ctx)
			armed.Store(false)

			if sent != 0 || drainErr != nil {
				t.Fatalf("expected clean stop on 401 expiry, got sent=%d err=%v", sent, drainErr)
			}
			if snap := st.Snapshot(); snap.Phase != PhaseExpired {
				t.Fatalf("expected PhaseExpired after 401, got %v", snap.Phase)
			}
			if prefsWriteCount.Load() == 0 {
				t.Fatal("expected ForgetWorkspaceProof to invoke PreferencesBackend write during expiry")
			}
			if drainMuHeld.Load() || !drainMuFree.Load() {
				t.Fatalf("lock-audit regression: messageDrainMu was held across expireWorkspace/ForgetWorkspaceProof (writes=%d free=%v held=%v)",
					prefsWriteCount.Load(), drainMuFree.Load(), drainMuHeld.Load())
			}
		})
	}
}

func TestV3R2_1LateQuickAskAndEmergencyHandoffEnqueuesDrainAfterReconnect(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		kind string
	}{
		{name: "quick-ask", kind: OutboxKindQuickAsk},
		{name: "emergency-handoff", kind: OutboxKindEdgeHandoff},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			srv.SeedAllFixtures()
			t.Cleanup(srv.Close)

			var (
				gateMe        atomic.Bool
				meEntered     = make(chan struct{})
				releaseMe     = make(chan struct{})
				freeMe        = sync.OnceFunc(func() { close(releaseMe) })
				meOnce        sync.Once
				releaseSSE    = make(chan struct{})
				freeSSE       = sync.OnceFunc(func() { close(releaseSSE) })
				handoffPosts  atomic.Int32
				handoffMarker = "V3R2_1_LATE_HANDOFF_BODY"
			)
			t.Cleanup(freeMe)
			t.Cleanup(freeSSE)

			origHandler := srv.Server.Config.Handler
			srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/v0/events":
					select {
					case <-releaseSSE:
					case <-r.Context().Done():
						return
					}
				case r.Method == http.MethodGet && r.URL.Path == "/v0/me" && gateMe.Load():
					meOnce.Do(func() { close(meEntered) })
					select {
					case <-releaseMe:
					case <-r.Context().Done():
						return
					}
				case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
					handoffPosts.Add(1)
				}
				origHandler.ServeHTTP(w, r)
			})

			insertEntered := make(chan struct{})
			releaseInsert := make(chan struct{})
			freeInsert := sync.OnceFunc(func() { close(releaseInsert) })
			t.Cleanup(freeInsert)

			var wrappedDB atomic.Pointer[v3r2FaultDB]
			baseOpener := cache.NewFastTestOpener()
			opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
				db, oErr := baseOpener(oCtx, path, busyTimeout)
				if oErr != nil {
					return nil, oErr
				}
				w := &v3r2FaultDB{
					DB:            db,
					insertEntered: insertEntered,
					releaseInsert: releaseInsert,
				}
				wrappedDB.Store(w)
				return w, nil
			}

			notifyCh := make(chan struct{}, 1)
			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			st := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     t.TempDir(),
				CacheOpener: opener,
				OnNotify: func() {
					select {
					case notifyCh <- struct{}{}:
					default:
					}
				},
			})
			t.Cleanup(st.Close)

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			if err := st.WaitBackgroundDrains(ctx); err != nil {
				t.Fatalf("WaitBackgroundDrains initial: %v", err)
			}

			waitSSEState := func(want realtime.StreamState) {
				t.Helper()
				for st.Snapshot().SSEState != want {
					select {
					case <-notifyCh:
					case <-ctx.Done():
						t.Fatalf("timed out waiting for SSEState=%q (got %q)", want, st.Snapshot().SSEState)
					}
				}
			}

			st.SetOnline(false)
			waitSSEState(realtime.StatePaused)

			dbWrapper := wrappedDB.Load()
			if dbWrapper == nil {
				t.Fatal("expected wrapped DB")
			}
			gateMe.Store(true)
			dbWrapper.armInsert.Store(true)

			st.SetOnline(true)
			select {
			case <-meEntered:
			case <-ctx.Done():
				t.Fatal("timed out waiting for reconnect verification /v0/me")
			}

			enqueueErrCh := make(chan error, 1)
			go func() {
				if tc.kind == OutboxKindQuickAsk {
					_, qErr := st.QueueQuickAsk(ctx, "late quick ask v3r2_1", api.QuickAskSourceMobile)
					enqueueErrCh <- qErr
					return
				}
				_, qErr := st.QueueEmergencyHandoff(ctx, "late handoff question", handoffMarker)
				enqueueErrCh <- qErr
			}()

			select {
			case <-insertEntered:
			case qErr := <-enqueueErrCh:
				t.Fatalf("enqueue finished before gated INSERT: err=%v", qErr)
			case <-ctx.Done():
				t.Fatal("timed out waiting for gated outbox INSERT")
			}

			gateMe.Store(false)
			freeMe()
			if err := st.WaitBackgroundDrains(ctx); err != nil {
				t.Fatalf("WaitBackgroundDrains after verification: %v", err)
			}

			dbWrapper.armInsert.Store(false)
			freeInsert()
			if qErr := <-enqueueErrCh; qErr != nil {
				t.Fatalf("enqueue returned error after late INSERT commit: %v", qErr)
			}

			freeSSE()
			waitSSEState(realtime.StateConnected)
			if err := st.WaitBackgroundDrains(ctx); err != nil {
				t.Fatalf("WaitBackgroundDrains after late enqueue drain: %v", err)
			}

			if tc.kind == OutboxKindQuickAsk {
				reqs := srv.SnapshotQuickAskRequests()
				if len(reqs) != 1 || reqs[0].Utterance != "late quick ask v3r2_1" {
					t.Fatalf("V3-R2-F1 regression: late Quick Ask remained stranded: reqs=%+v", reqs)
				}
				if pending := st.PendingQuickAskItems(ctx); len(pending) != 0 {
					t.Fatalf("expected 0 pending quick asks after late drain, got %+v", pending)
				}
			} else {
				if got := handoffPosts.Load(); got != 1 {
					t.Fatalf("V3-R2-F1 regression: late emergency handoff remained stranded: posts=%d want 1", got)
				}
				rows, rErr := st.Cache().ListOutboxByKind(ctx, OutboxKindEdgeHandoff)
				if rErr != nil || len(rows) != 0 {
					t.Fatalf("expected 0 pending edge handoffs after late drain, got rows=%+v err=%v", rows, rErr)
				}
			}
		})
	}
}

func TestV3R2_2FifthAttemptAccountingFailureOrCallerCancelNeverAllowsExtraPost(t *testing.T) {
	t.Parallel()

	t.Run("ack-failure-fences-reentrant-drain", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var (
			getBCount atomic.Int32
			postCount atomic.Int32
		)
		origHandler := srv.Server.Config.Handler
		srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r2f2":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r2f2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r2f2":
				n := getBCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if n == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503 on 5th attempt"}}`))
					return
				}
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_b_r2f2", TenantID: "ten_1", RoomID: "room_general", RawMessage: "live B",
				})
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
				postCount.Add(1)
			}
			origHandler.ServeHTTP(w, r)
		})

		injectedAckErr := errors.New("sqlite ack failure")
		var wrappedDB atomic.Pointer[v3r2FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r2FaultDB{DB: db, ackErr: injectedAckErr}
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

		qA := InlineQuote{MessageID: "msg_a_r2f2", Text: "> Alice:\n> SECRET_A", SourceText: "> Alice:\n> SECRET_A"}
		qB := InlineQuote{MessageID: "msg_b_r2f2", Text: "> Bob:\n> QUOTE_B", SourceText: "> Bob:\n> QUOTE_B"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep r2f2", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
		}
		for i := 0; i < cache.MaxOutboxAttempts-1; i++ {
			if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
				t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
			}
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.failAckRemaining.Store(2)

		var (
			reenterOnce sync.Once
			innerRan    atomic.Bool
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			reenterOnce.Do(func() {
				innerRan.Store(true)
				_, _ = st.DrainMessageOutbox(ctx)
			})
		})

		sent, outerErr := st.DrainMessageOutbox(ctx)
		if !innerRan.Load() {
			t.Fatal("expected re-entrant DrainMessageOutbox from onRetracted")
		}
		if sent != 0 || outerErr == nil {
			t.Fatalf("expected 5th attempt failure without send, got sent=%d err=%v", sent, outerErr)
		}
		if got := getBCount.Load(); got != 1 {
			t.Fatalf("V3-R2-F2 regression: failed AckOutbox allowed duplicate GET B: getBCount=%d", got)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("V3-R2-F2 regression: failed AckOutbox allowed POST past attempt 5: postCount=%d", got)
		}

		sentNext, errNext := st.DrainMessageOutbox(ctx)
		if sentNext != 0 || errNext == nil {
			t.Fatalf("expected follow-up drain to drop fenced item and report original failure, got sent=%d err=%v", sentNext, errNext)
		}
		if getBCount.Load() != 1 || postCount.Load() != 0 {
			t.Fatalf("V3-R2-F2 regression: follow-up drain replayed fenced item: getB=%d post=%d", getBCount.Load(), postCount.Load())
		}
		rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("expected fenced row deleted after AckOutbox recovered, got rows=%+v err=%v", rowsAfter, err)
		}
	})

	t.Run("caller-ctx-cancel-still-acks-fifth-attempt", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var (
			getBCount atomic.Int32
			postCount atomic.Int32
		)
		origHandler := srv.Server.Config.Handler
		srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r2f2c":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r2f2c", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r2f2c":
				n := getBCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if n == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503 on 5th attempt"}}`))
					return
				}
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_b_r2f2c", TenantID: "ten_1", RoomID: "room_general", RawMessage: "live B",
				})
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
				postCount.Add(1)
			}
			origHandler.ServeHTTP(w, r)
		})

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		qA := InlineQuote{MessageID: "msg_a_r2f2c", Text: "> Alice:\n> SECRET_A", SourceText: "> Alice:\n> SECRET_A"}
		qB := InlineQuote{MessageID: "msg_b_r2f2c", Text: "> Bob:\n> QUOTE_B", SourceText: "> Bob:\n> QUOTE_B"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep r2f2c", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
		}
		for i := 0; i < cache.MaxOutboxAttempts-1; i++ {
			if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
				t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
			}
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		drainCtx, cancelDrain := context.WithCancel(ctx)
		defer cancelDrain()
		st.mu.Lock()
		st.testAfterRetractionPhase1 = func(string) {
			cancelDrain()
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.mu.Unlock()
		})

		var (
			reenterOnce sync.Once
			innerRan    atomic.Bool
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			reenterOnce.Do(func() {
				innerRan.Store(true)
				_, _ = st.DrainMessageOutbox(ctx)
			})
		})

		sent, outerErr := st.DrainMessageOutbox(drainCtx)
		if !innerRan.Load() {
			t.Fatal("expected re-entrant DrainMessageOutbox from onRetracted")
		}
		if sent != 0 || outerErr == nil {
			t.Fatalf("expected 5th attempt failure without send, got sent=%d err=%v", sent, outerErr)
		}
		if got := getBCount.Load(); got != 1 {
			t.Fatalf("V3-R2-F2 regression: caller cancel aborted 5th-attempt ACK and allowed duplicate GET B: getBCount=%d", got)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("V3-R2-F2 regression: caller cancel aborted 5th-attempt ACK and allowed POST past attempt 5: postCount=%d", got)
		}
		rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("V3-R2-F2 regression: 5th attempt row survived caller ctx cancel: rows=%+v err=%v", rowsAfter, err)
		}
	})
}

func TestV3R2_3RetractionSyncNeverOverwritesNewerGenerationOfflineQueueCount(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	statsEntered := make(chan struct{})
	releaseStats := make(chan struct{})
	freeStats := sync.OnceFunc(func() { close(releaseStats) })
	t.Cleanup(freeStats)

	var wrappedDB atomic.Pointer[v3r2FaultDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r2FaultDB{
			DB:                 db,
			statsReturnEntered: statsEntered,
			releaseStatsReturn: releaseStats,
		}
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

	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	dbWrapper.armStatsPause.Store(true)

	retractDone := make(chan struct{})
	go func() {
		defer close(retractDone)
		st.RetractRoomMessage(ctx, "room_general", "msg_stale_stats_r2f3")
	}()

	select {
	case <-statsEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for retraction cs.Stats read")
	}
	dbWrapper.armStatsPause.Store(false)

	st.SetOnline(false)
	if _, err := st.SendMessage(ctx, "room_general", "offline queued in newer generation", nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 1 {
		t.Fatalf("expected Outbox=1 after offline enqueue, got %d", got)
	}

	freeStats()
	select {
	case <-retractDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for RetractRoomMessage completion")
	}

	if got := st.Snapshot().CacheStats.Outbox; got != 1 {
		t.Fatalf("V3-R2-F3 regression: stale retraction sync clobbered newer generation offline queue count to %d, want 1", got)
	}
}

func TestV3R2_4FailedOutboxPayloadUpdateBefore401NeverLeavesWithdrawnQuoteOnDisk(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		failUpdateCnt  int32
		reopenViaStore bool
	}{
		{name: "single-transient-update-failure", failUpdateCnt: 1, reopenViaStore: false},
		{name: "persistent-update-failure-scrubs-on-reopen", failUpdateCnt: 2, reopenViaStore: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			var (
				arm401         atomic.Bool
				postedBodiesMu sync.Mutex
				postedBodies   []string
			)
			origHandler := srv.Server.Config.Handler
			srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
					if raw, rErr := io.ReadAll(r.Body); rErr == nil {
						postedBodiesMu.Lock()
						postedBodies = append(postedBodies, string(raw))
						postedBodiesMu.Unlock()
						r.Body = io.NopCloser(strings.NewReader(string(raw)))
					}
				}
				if arm401.Load() {
					switch {
					case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r2f4":
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(api.Message{
							ID: "msg_a_r2f4", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
						})
						return
					case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r2f4":
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusUnauthorized)
						_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
						return
					}
				}
				origHandler.ServeHTTP(w, r)
			})

			injectedUpdateErr := errors.New("sqlite transient outbox update failure")
			var wrappedDB atomic.Pointer[v3r2FaultDB]
			baseOpener := cache.NewFastTestOpener()
			opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
				db, oErr := baseOpener(oCtx, path, busyTimeout)
				if oErr != nil {
					return nil, oErr
				}
				w := &v3r2FaultDB{DB: db, updateErr: injectedUpdateErr}
				wrappedDB.Store(w)
				return w, nil
			}

			dataDir := t.TempDir()
			prefsBackend := config.NewMemoryPreferencesBackend()
			secretsBackend := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(prefsBackend, secretsBackend)
			st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir, CacheOpener: opener})

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st)

			session := st.OutboxSession()
			scope := session.Scope
			tenantID := session.TenantID

			qA := InlineQuote{
				MessageID:  "msg_a_r2f4",
				Text:       "> Alice:\n> SECRET_A_R2F4",
				SourceText: "> Alice:\n> SECRET_A_R2F4",
			}
			qB := InlineQuote{
				MessageID:  "msg_b_r2f4",
				Text:       "> Bob:\n> KEEP_B_R2F4",
				SourceText: "> Bob:\n> KEEP_B_R2F4",
			}

			st.mu.Lock()
			st.online = false
			st.mu.Unlock()
			if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep body r2f4", nil, nil, SendMessageOptions{
				InlineQuotes: []InlineQuote{qA, qB},
			}); err != nil {
				t.Fatalf("offline enqueue: %v", err)
			}
			st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\ndraft survive r2f4", "", []InlineQuote{qA})

			dbWrapper := wrappedDB.Load()
			if dbWrapper == nil {
				t.Fatal("expected wrapped DB")
			}
			dbWrapper.failUpdateRemaining.Store(tc.failUpdateCnt)
			arm401.Store(true)

			st.mu.Lock()
			st.online = true
			st.mu.Unlock()

			sent, drainErr := st.DrainMessageOutbox(ctx)
			if sent != 0 || drainErr != nil {
				t.Fatalf("expected clean stop on 401 expiry, got sent=%d err=%v", sent, drainErr)
			}
			if snap := st.Snapshot(); snap.Phase != PhaseExpired {
				t.Fatalf("expected PhaseExpired after 401, got %v", snap.Phase)
			}
			if dbWrapper.updateHits.Load() < tc.failUpdateCnt {
				t.Fatalf("expected at least %d UPDATE attempts, got %d", tc.failUpdateCnt, dbWrapper.updateHits.Load())
			}

			st.Close()
			arm401.Store(false)
			assertNoFlatJSONFilesInCacheDir(t, dataDir)

			if tc.reopenViaStore {
				cfgStore2 := config.NewStore(prefsBackend, secretsBackend)
				st2 := NewAppStore(Options{ConfigStore: cfgStore2, DataDir: dataDir, CacheOpener: baseOpener})
				t.Cleanup(st2.Close)
				if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
					t.Fatalf("reopen LoginDirect: %v", err)
				}
				waitInitialConnectSettled(t, ctx, st2)
				if gotScope := st2.OutboxSession().Scope; gotScope != scope {
					t.Fatalf("expected reopened scope %q to match original %q", gotScope, scope)
				}

				rows, err := st2.Cache().ListOutboxByKind(ctx, "message.create")
				if err != nil {
					t.Fatalf("ListOutboxByKind after reopen: %v", err)
				}
				for _, row := range rows {
					if strings.Contains(row.PayloadJSON, "msg_a_r2f4") || strings.Contains(row.PayloadJSON, "SECRET_A_R2F4") {
						t.Fatalf("V3-R2-F4 regression: reopened store outbox still leaked withdrawn quote A: %s", row.PayloadJSON)
					}
				}
				postedBodiesMu.Lock()
				for _, body := range postedBodies {
					if strings.Contains(body, "msg_a_r2f4") || strings.Contains(body, "SECRET_A_R2F4") {
						postedBodiesMu.Unlock()
						t.Fatalf("V3-R2-F4 regression: reopened store POSTed withdrawn quote A: %s", body)
					}
				}
				postedBodiesMu.Unlock()
				draftMetaMap, err := st2.Cache().ListRoomDraftMeta(ctx)
				if err != nil {
					t.Fatalf("ListRoomDraftMeta after reopen: %v", err)
				}
				if strings.Contains(draftMetaMap["room_general"], "msg_a_r2f4") || strings.Contains(draftMetaMap["room_general"], "SECRET_A_R2F4") {
					t.Fatalf("V3-R2-F4 regression: reopened store room_draft_meta leaked withdrawn quote A: %s", draftMetaMap["room_general"])
				}
				if rem, rErr := st2.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
					t.Fatalf("expected SQLite retracted_messages drained to 0 after healthy reopen, got (%+v, %v)", rem, rErr)
				}
				assertNoFlatJSONFilesInCacheDir(t, dataDir)
				return
			}

			dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
			reopened, err := cache.OpenWorkspace(ctx, dbPath, tenantID, baseOpener, func(context.Context) bool { return true })
			if err != nil {
				t.Fatalf("reopen SQLite workspace: %v", err)
			}
			defer reopened.Close()

			rows, err := reopened.ListOutboxByKind(ctx, "message.create")
			if err != nil || len(rows) != 1 {
				t.Fatalf("expected 1 surviving outbox row in reopened SQLite, got rows=%+v err=%v", rows, err)
			}
			if strings.Contains(rows[0].PayloadJSON, "msg_a_r2f4") || strings.Contains(rows[0].PayloadJSON, "SECRET_A_R2F4") {
				t.Fatalf("V3-R2-F4 regression: single failed UPDATE left withdrawn quote A on disk after 401: %s", rows[0].PayloadJSON)
			}
			if !strings.Contains(rows[0].PayloadJSON, "msg_b_r2f4") || !strings.Contains(rows[0].PayloadJSON, "keep body r2f4") {
				t.Fatalf("expected surviving quote B and text preserved in SQLite outbox, got: %s", rows[0].PayloadJSON)
			}
			draftMetaMap, err := reopened.ListRoomDraftMeta(ctx)
			if err != nil {
				t.Fatalf("ListRoomDraftMeta: %v", err)
			}
			if strings.Contains(draftMetaMap["room_general"], "msg_a_r2f4") || strings.Contains(draftMetaMap["room_general"], "SECRET_A_R2F4") {
				t.Fatalf("V3-R2-F4 regression: reopened SQLite room_draft_meta leaked withdrawn quote A: %s", draftMetaMap["room_general"])
			}
			if rem, rErr := reopened.ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
				t.Fatalf("expected SQLite retracted_messages drained to 0 after pre-expiry retry, got (%+v, %v)", rem, rErr)
			}
		})
	}
}
