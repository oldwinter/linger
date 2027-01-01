package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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

type v3r4FaultDB struct {
	cache.DB
	armStatsPause      atomic.Bool
	statsReturnEntered chan struct{}
	releaseStatsReturn chan struct{}
	statsOnce          sync.Once

	armGetFailN atomic.Int32
	getHits     atomic.Int32
	getErr      error

	failDraftWriteRemaining atomic.Int32
	draftWriteErr           error
}

func (d *v3r4FaultDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue WHERE id = ?") {
		n := d.getHits.Add(1)
		if target := d.armGetFailN.Load(); target > 0 && n == target {
			return cache.Rows{}, d.getErr
		}
	}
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

func (d *v3r4FaultDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "room_draft_meta") {
		if n := d.failDraftWriteRemaining.Add(-1); n >= 0 {
			return d.draftWriteErr
		}
	}
	return d.DB.Execute(ctx, sql, args...)
}

type v3r5FaultDB struct {
	cache.DB
	armStatsPause      atomic.Bool
	statsReturnEntered chan struct{}
	releaseStatsReturn chan struct{}
	statsOnce          sync.Once

	failGetRemaining         atomic.Int32
	failMarkAttemptRemaining atomic.Int32
	failMarkAttemptAlways    atomic.Bool
	failAckRemaining         atomic.Int32
	failAckAlways            atomic.Bool
	failDraftWriteRemaining  atomic.Int32
	failOutboxUpdRemaining   atomic.Int32

	getErr         error
	markAttemptErr error
	ackErr         error
	draftWriteErr  error
	outboxUpdErr   error
}

func (d *v3r5FaultDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue WHERE id = ?") {
		if n := d.failGetRemaining.Add(-1); n >= 0 {
			return cache.Rows{}, d.getErr
		}
		d.failGetRemaining.Store(0)
	}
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

func (d *v3r5FaultDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "DELETE FROM outbox_queue WHERE id = ?") {
		if d.failAckAlways.Load() {
			return d.ackErr
		}
		if n := d.failAckRemaining.Add(-1); n >= 0 {
			return d.ackErr
		}
		d.failAckRemaining.Store(0)
	}
	if strings.Contains(sql, "UPDATE outbox_queue") && strings.Contains(sql, "attempts = attempts + 1") {
		if d.failMarkAttemptAlways.Load() {
			return d.markAttemptErr
		}
		if n := d.failMarkAttemptRemaining.Add(-1); n >= 0 {
			return d.markAttemptErr
		}
		d.failMarkAttemptRemaining.Store(0)
	}
	if strings.Contains(sql, "UPDATE outbox_queue") && strings.Contains(sql, "payload_json") {
		if n := d.failOutboxUpdRemaining.Add(-1); n >= 0 {
			return d.outboxUpdErr
		}
		d.failOutboxUpdRemaining.Store(0)
	}
	if strings.Contains(sql, "room_draft_meta") {
		if n := d.failDraftWriteRemaining.Add(-1); n >= 0 {
			return d.draftWriteErr
		}
		d.failDraftWriteRemaining.Store(0)
	}
	return d.DB.Execute(ctx, sql, args...)
}

func TestV3R3_1OuterDrainNeverPostsAfterNestedCallbackExhaustsRow(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		failAck int32
	}{
		{name: "ack-keeps-failing", failAck: 2},
		{name: "ack-recovers-on-outer-relock", failAck: 1},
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
				getBCount atomic.Int32
				postCount atomic.Int32
			)
			origHandler := srv.Server.Config.Handler
			srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r3f1":
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.Message{
						ID: "msg_a_r3f1", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
					})
					return
				case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r3f1":
					n := getBCount.Add(1)
					w.Header().Set("Content-Type", "application/json")
					if n == 1 {
						_ = json.NewEncoder(w).Encode(api.Message{
							ID: "msg_b_r3f1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "live B",
						})
						return
					}
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated nested 503 on 5th attempt"}}`))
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

			qA := InlineQuote{MessageID: "msg_a_r3f1", Text: "> Alice:\n> SECRET_A", SourceText: "> Alice:\n> SECRET_A"}
			qB := InlineQuote{MessageID: "msg_b_r3f1", Text: "> Bob:\n> QUOTE_B", SourceText: "> Bob:\n> QUOTE_B"}
			st.mu.Lock()
			st.online = false
			st.mu.Unlock()
			if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep r3f1", nil, nil, SendMessageOptions{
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
			dbWrapper.failAckRemaining.Store(tc.failAck)

			var (
				reenterOnce sync.Once
				innerRan    atomic.Bool
				innerSent   atomic.Int32
				innerErr    error
			)
			st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
				reenterOnce.Do(func() {
					innerRan.Store(true)
					var n int
					n, innerErr = st.DrainMessageOutbox(ctx)
					innerSent.Store(int32(n))
				})
			})

			outerSent, outerErr := st.DrainMessageOutbox(ctx)
			if !innerRan.Load() || innerSent.Load() != 0 || innerErr == nil {
				t.Fatalf("expected nested drain to fail 5th attempt without sending, got ran=%v sent=%d err=%v",
					innerRan.Load(), innerSent.Load(), innerErr)
			}
			if outerSent != 0 || outerErr == nil {
				t.Fatalf("V3-R3-F1 regression: outer drain resumed after nested exhaustion: outerSent=%d outerErr=%v", outerSent, outerErr)
			}
			if got := postCount.Load(); got != 0 {
				t.Fatalf("V3-R3-F1 regression: outer drain issued POST after nested exhaustion: postCount=%d", got)
			}
			if got := getBCount.Load(); got != 2 {
				t.Fatalf("expected exactly 2 GET B calls (1 outer + 1 nested), got %d", got)
			}

			dbWrapper.failAckRemaining.Store(0)
			followSent, _ := st.DrainMessageOutbox(ctx)
			if followSent != 0 || postCount.Load() != 0 || getBCount.Load() != 2 {
				t.Fatalf("unexpected follow-up replay after exhaustion: sent=%d getB=%d post=%d", followSent, getBCount.Load(), postCount.Load())
			}
			rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
			if err != nil || len(rowsAfter) != 0 {
				t.Fatalf("expected 0 queued rows after cleanup, got rows=%+v err=%v", rowsAfter, err)
			}
		})
	}
}

func TestV3R3_2ConcurrentStreamExpiryBetweenRetractionPhasesPreservesPendingScrubs(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name          string
		failUpdateCnt int32
	}{
		{name: "single-transient-update-failure", failUpdateCnt: 1},
		{name: "persistent-update-failure", failUpdateCnt: 2},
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
				armWithdrawn   atomic.Bool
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
				if armWithdrawn.Load() {
					switch {
					case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r3f2":
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(api.Message{
							ID: "msg_a_r3f2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
						})
						return
					case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r3f2":
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(api.Message{
							ID: "msg_b_r3f2", TenantID: "ten_1", RoomID: "room_general", RawMessage: "live B",
						})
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
				MessageID:  "msg_a_r3f2",
				Text:       "> Alice:\n> SECRET_A_R3F2",
				SourceText: "> Alice:\n> SECRET_A_R3F2",
			}
			qB := InlineQuote{
				MessageID:  "msg_b_r3f2",
				Text:       "> Bob:\n> KEEP_B_R3F2",
				SourceText: "> Bob:\n> KEEP_B_R3F2",
			}

			st.mu.Lock()
			st.online = false
			st.mu.Unlock()
			if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep body r3f2", nil, nil, SendMessageOptions{
				InlineQuotes: []InlineQuote{qA, qB},
			}); err != nil {
				t.Fatalf("offline enqueue: %v", err)
			}
			st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\ndraft survive r3f2", "", []InlineQuote{qA})

			dbWrapper := wrappedDB.Load()
			if dbWrapper == nil {
				t.Fatal("expected wrapped DB")
			}
			dbWrapper.failUpdateRemaining.Store(tc.failUpdateCnt)
			armWithdrawn.Store(true)

			var expiryOnce sync.Once
			st.mu.Lock()
			st.testAfterRetractionPhase1 = func(string) {
				expiryOnce.Do(func() {
					st.applyRealtimeState(ctx, session.connGen, realtime.StateExpired, api.ErrUnauthorized)
				})
			}
			st.online = true
			st.mu.Unlock()

			sent, drainErr := st.DrainMessageOutbox(ctx)
			if sent != 0 || drainErr != nil {
				t.Fatalf("expected clean stop on concurrent StateExpired, got sent=%d err=%v", sent, drainErr)
			}
			if snap := st.Snapshot(); snap.Phase != PhaseExpired {
				t.Fatalf("expected PhaseExpired after concurrent StateExpired, got %v", snap.Phase)
			}

			st.Close()
			armWithdrawn.Store(false)
			assertNoFlatJSONFilesInCacheDir(t, dataDir)

			// Verify confirmed tombstone is durable in SQLite retracted_messages immediately after concurrent StateExpired.
			dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
			reopened, err := cache.OpenWorkspace(ctx, dbPath, tenantID, baseOpener, func(context.Context) bool { return true })
			if err != nil {
				t.Fatalf("reopen SQLite to inspect retracted_messages: %v", err)
			}
			persistedRetracted, listErr := reopened.ListRetractedMessageIDs(ctx)
			_ = reopened.Close()
			if listErr != nil || !slices.Contains(persistedRetracted["room_general"], "msg_a_r3f2") {
				t.Fatalf("V3-R3-F2 regression: SQLite retracted_messages missing msg_a_r3f2 after concurrent StateExpired: map=%+v err=%v",
					persistedRetracted, listErr)
			}

			// Reopen brand-new AppStore with healthy SQLite opener: must scrub A before hydration/POST.
			cfgStore2 := config.NewStore(prefsBackend, secretsBackend)
			st2 := NewAppStore(Options{ConfigStore: cfgStore2, DataDir: dataDir, CacheOpener: baseOpener})
			t.Cleanup(st2.Close)
			if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("reopen LoginDirect: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st2)

			rows, err := st2.Cache().ListOutboxByKind(ctx, "message.create")
			if err != nil {
				t.Fatalf("ListOutboxByKind after reopen: %v", err)
			}
			for _, row := range rows {
				if strings.Contains(row.PayloadJSON, "msg_a_r3f2") || strings.Contains(row.PayloadJSON, "SECRET_A_R3F2") {
					t.Fatalf("V3-R3-F2 regression: reopened SQLite outbox leaked withdrawn quote A: %s", row.PayloadJSON)
				}
			}
			postedBodiesMu.Lock()
			for _, body := range postedBodies {
				if strings.Contains(body, "msg_a_r3f2") || strings.Contains(body, "SECRET_A_R3F2") {
					postedBodiesMu.Unlock()
					t.Fatalf("V3-R3-F2 regression: reopened store POSTed withdrawn quote A: %s", body)
				}
			}
			postedBodiesMu.Unlock()
			draftMetaMap, err := st2.Cache().ListRoomDraftMeta(ctx)
			if err != nil {
				t.Fatalf("ListRoomDraftMeta after reopen: %v", err)
			}
			if strings.Contains(draftMetaMap["room_general"], "msg_a_r3f2") || strings.Contains(draftMetaMap["room_general"], "SECRET_A_R3F2") {
				t.Fatalf("V3-R3-F2 regression: reopened SQLite room_draft_meta leaked withdrawn quote A: %s", draftMetaMap["room_general"])
			}
			if rem, rErr := st2.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
				t.Fatalf("expected SQLite retracted_messages drained to 0 after healthy reopen, got (%+v, %v)", rem, rErr)
			}
			assertNoFlatJSONFilesInCacheDir(t, dataDir)
		})
	}
}

func TestV3R3_3FencedAckFailurePersistsExhaustionAcrossStoreRestart(t *testing.T) {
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
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r3f3":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r3f3", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r3f3":
			n := getBCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			if n == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503 on 5th attempt"}}`))
				return
			}
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_b_r3f3", TenantID: "ten_1", RoomID: "room_general", RawMessage: "live B",
			})
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
		}
		origHandler.ServeHTTP(w, r)
	})

	injectedAckErr := errors.New("sqlite delete failed")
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

	qA := InlineQuote{MessageID: "msg_a_r3f3", Text: "> Alice:\n> SECRET_A", SourceText: "> Alice:\n> SECRET_A"}
	qB := InlineQuote{MessageID: "msg_b_r3f3", Text: "> Bob:\n> QUOTE_B", SourceText: "> Bob:\n> QUOTE_B"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n"+qB.Text+"\n\nkeep r3f3", nil, nil, SendMessageOptions{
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

	var reenterOnce sync.Once
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		reenterOnce.Do(func() {
			_, _ = st.DrainMessageOutbox(ctx)
		})
	})

	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 0 || drainErr == nil {
		t.Fatalf("expected 5th attempt failure without send, got sent=%d err=%v", sent, drainErr)
	}
	if getBCount.Load() != 1 || postCount.Load() != 0 {
		t.Fatalf("expected 1 GET B and 0 POST before restart, got getB=%d post=%d", getBCount.Load(), postCount.Load())
	}
	rowsBeforeClose, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsBeforeClose) != 1 {
		t.Fatalf("expected 1 row still on disk after AckOutbox failure, got rows=%+v err=%v", rowsBeforeClose, err)
	}
	if rowsBeforeClose[0].Attempts < cache.MaxOutboxAttempts {
		t.Fatalf("V3-R3-F3 regression: SQLite attempts stayed at %d (< %d) after failed AckOutbox",
			rowsBeforeClose[0].Attempts, cache.MaxOutboxAttempts)
	}

	st.Close()
	assertNoFlatJSONFilesInCacheDir(t, dataDir)

	cfgStore2 := config.NewStore(prefsBackend, secretsBackend)
	st2 := NewAppStore(Options{ConfigStore: cfgStore2, DataDir: dataDir, CacheOpener: baseOpener})
	t.Cleanup(st2.Close)
	if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("reopen LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st2)

	remountSent, remountErr := st2.DrainMessageOutbox(ctx)
	if remountSent != 0 || remountErr != nil {
		t.Fatalf("expected clean ACK-drop on remount, got sent=%d err=%v", remountSent, remountErr)
	}
	if got := getBCount.Load(); got != 1 {
		t.Fatalf("V3-R3-F3 regression: remount replayed GET B past attempt 5: getB=%d", got)
	}
	if got := postCount.Load(); got != 0 {
		t.Fatalf("V3-R3-F3 regression: remount replayed POST past attempt 5: post=%d", got)
	}
	rowsAfterRemount, err := st2.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfterRemount) != 0 {
		t.Fatalf("V3-R3-F3 regression: exhausted row was not ACK-deleted on remount: rows=%+v err=%v", rowsAfterRemount, err)
	}
}

func TestV3R4_1QuickAskAndHandoffStatsNeverOverwriteNewerGenerationOfflineQueueCount(t *testing.T) {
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
			t.Cleanup(srv.Close)

			statsEntered := make(chan struct{})
			releaseStats := make(chan struct{})
			freeStats := sync.OnceFunc(func() { close(releaseStats) })
			t.Cleanup(freeStats)

			var wrappedDB atomic.Pointer[v3r4FaultDB]
			baseOpener := cache.NewFastTestOpener()
			opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
				db, oErr := baseOpener(oCtx, path, busyTimeout)
				if oErr != nil {
					return nil, oErr
				}
				w := &v3r4FaultDB{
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

			st.SetOnline(false)

			dbWrapper := wrappedDB.Load()
			if dbWrapper == nil {
				t.Fatal("expected wrapped DB")
			}
			dbWrapper.armStatsPause.Store(true)

			firstDone := make(chan error, 1)
			go func() {
				if tc.kind == OutboxKindQuickAsk {
					_, qErr := st.QueueQuickAsk(ctx, "offline quick ask g1", api.QuickAskSourceMobile)
					firstDone <- qErr
					return
				}
				_, qErr := st.QueueEmergencyHandoff(ctx, "offline handoff q", "offline handoff body g1")
				firstDone <- qErr
			}()

			select {
			case <-statsEntered:
			case <-ctx.Done():
				t.Fatal("timed out waiting for QuickAsk/Handoff cs.Stats pause")
			}
			dbWrapper.armStatsPause.Store(false)

			st.mu.Lock()
			st.advanceWorkspaceLocked()
			st.mu.Unlock()
			if _, err := st.SendMessage(ctx, "room_general", "second offline message in newer gen", nil, nil); err != nil {
				t.Fatalf("second offline SendMessage: %v", err)
			}
			if got := st.Snapshot().CacheStats.Outbox; got != 2 {
				t.Fatalf("expected Outbox=2 after second offline enqueue, got %d", got)
			}

			freeStats()
			select {
			case qErr := <-firstDone:
				if qErr != nil {
					t.Fatalf("first enqueue returned error: %v", qErr)
				}
			case <-ctx.Done():
				t.Fatal("timed out waiting for first enqueue completion")
			}

			if got := st.Snapshot().CacheStats.Outbox; got != 2 {
				t.Fatalf("V3-R4-F1 regression: stale %s stats clobbered newer generation offline queue count to %d, want 2", tc.name, got)
			}
		})
	}
}

func TestV3R4_2LookupFailureDuringFifthAttemptAccountingStillChargesAndPreventsSixthAttempt(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var (
		getACount atomic.Int32
		postCount atomic.Int32
	)
	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r4f2":
			getACount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r4f2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			n := postCount.Add(1)
			if n <= 2 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503"}}`))
				return
			}
		}
		origHandler.ServeHTTP(w, r)
	})

	injectedLookupErr := errors.New("sqlite transient select failure")
	var wrappedDB atomic.Pointer[v3r4FaultDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r4FaultDB{DB: db, getErr: injectedLookupErr}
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

	qA := InlineQuote{MessageID: "msg_a_r4f2", Text: "> Alice:\n> SECRET_A", SourceText: "> Alice:\n> SECRET_A"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep r4f2", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
	}
	for i := 0; i < 3; i++ {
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

	var (
		reenterOnce sync.Once
		innerRan    atomic.Bool
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		reenterOnce.Do(func() {
			innerRan.Store(true)
			_, _ = st.DrainMessageOutbox(ctx)
			dbWrapper.getHits.Store(0)
			dbWrapper.armGetFailN.Store(4)
		})
	})

	sent, outerErr := st.DrainMessageOutbox(ctx)
	if !innerRan.Load() {
		t.Fatal("expected nested DrainMessageOutbox to run")
	}
	if sent != 0 || !errors.Is(outerErr, injectedLookupErr) {
		t.Fatalf("expected outer drain to surface transient lookup error without sending, got sent=%d err=%v", sent, outerErr)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("expected 2 POST attempts (4th nested + 5th outer), got %d", got)
	}

	dbWrapper.armGetFailN.Store(0)
	rowsMid, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsMid) != 1 {
		t.Fatalf("expected 1 exhausted row awaiting ACK, got rows=%+v err=%v", rowsMid, err)
	}
	if rowsMid[0].Attempts < cache.MaxOutboxAttempts {
		t.Fatalf("V3-R4-F2 regression: lookup failure left SQLite attempts=%d (< %d)", rowsMid[0].Attempts, cache.MaxOutboxAttempts)
	}

	sentFollow, errFollow := st.DrainMessageOutbox(ctx)
	if sentFollow != 0 || errFollow != nil {
		t.Fatalf("expected follow-up drain to ACK-drop exhausted row cleanly, got sent=%d err=%v", sentFollow, errFollow)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("V3-R4-F2 regression: follow-up drain issued 6th POST past attempt 5: postCount=%d", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("expected exhausted row ACK-deleted on follow-up drain, got rows=%+v err=%v", rowsAfter, err)
	}
}

func TestV3R4_3PendingScrubsSurviveLargeBatchAndBiometricLockUnlock(t *testing.T) {
	t.Parallel()

	t.Run("batch-513-ids", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		draftFailErr := errors.New("sqlite transient room_draft_meta write failure")
		var wrappedDB atomic.Pointer[v3r4FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r4FaultDB{DB: db, draftWriteErr: draftFailErr}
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

		const totalIDs = maxRetractedPerRoom + 1
		batch := make([]string, totalIDs)
		for i := range totalIDs {
			batch[i] = fmt.Sprintf("msg_batch_%04d", i+1)
		}
		tailID := batch[totalIDs-1]
		qTail := InlineQuote{
			MessageID:  tailID,
			Text:       "> Alice:\n> SECRET_TAIL_513",
			SourceText: "> Alice:\n> SECRET_TAIL_513",
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qTail.Text+"\n\nkeep 513 draft", "", []InlineQuote{qTail})

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.failDraftWriteRemaining.Store(1)

		ev := st.RetractRoomMessages(ctx, "room_general", batch)
		if ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError from injected room_draft_meta failure")
		}
		if got := st.PendingCacheScrubCount(); got != totalIDs {
			t.Fatalf("V3-R4-F3 regression: pendingCacheScrubs truncated large batch: got %d want %d", got, totalIDs)
		}
		retractedSQLite, err := st.Cache().ListRetractedMessageIDs(ctx)
		if err != nil || len(retractedSQLite["room_general"]) != totalIDs {
			t.Fatalf("expected all %d IDs durable in SQLite retracted_messages, got count=%d err=%v",
				totalIDs, len(retractedSQLite["room_general"]), err)
		}

		st.Close()
		assertNoFlatJSONFilesInCacheDir(t, dataDir)

		cfgStore2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfgStore2, DataDir: dataDir, CacheOpener: baseOpener})
		t.Cleanup(st2.Close)
		if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("reopen LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st2)

		drafts, err := st2.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta after reopen: %v", err)
		}
		if strings.Contains(drafts["room_general"], tailID) || strings.Contains(drafts["room_general"], "SECRET_TAIL_513") {
			t.Fatalf("V3-R4-F3 regression: 513th withdrawn ID survived restart in room_draft_meta: %s", drafts["room_general"])
		}
		if !strings.Contains(drafts["room_general"], "keep 513 draft") {
			t.Fatalf("expected surviving draft body preserved after reopen scrub, got: %s", drafts["room_general"])
		}
		if got := st2.PendingCacheScrubCount(); got != 0 {
			t.Fatalf("expected 0 pending scrubs after healthy reopen, got %d", got)
		}
		if rem, rErr := st2.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
			t.Fatalf("expected SQLite retracted_messages drained to 0 after healthy reopen, got (%+v, %v)", rem, rErr)
		}
		assertNoFlatJSONFilesInCacheDir(t, dataDir)
	})

	t.Run("biometric-lock-unlock", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		draftFailErr := errors.New("sqlite transient room_draft_meta write failure")
		var wrappedDB atomic.Pointer[v3r4FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r4FaultDB{DB: db, draftWriteErr: draftFailErr}
			wrappedDB.Store(w)
			return w, nil
		}

		dataDir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		scope := st.OutboxSession().Scope
		tenantID := st.OutboxSession().TenantID
		qBio := InlineQuote{
			MessageID:  "msg_bio_r4f3",
			Text:       "> Alice:\n> SECRET_BIO_R4F3",
			SourceText: "> Alice:\n> SECRET_BIO_R4F3",
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qBio.Text+"\n\nkeep bio draft", "", []InlineQuote{qBio})

		st.SetOnline(false)
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qBio.Text+"\n\nkeep bio outbox", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qBio},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.failDraftWriteRemaining.Store(1)

		var lockOnce sync.Once
		st.mu.Lock()
		st.testAfterRetractionPhase1 = func(string) {
			lockOnce.Do(func() {
				st.SetBiometricLocked(true)
			})
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.mu.Unlock()
		})

		_ = st.RetractRoomMessage(ctx, "room_general", "msg_bio_r4f3")
		if !st.IsBiometricLocked() {
			t.Fatal("expected store biometric-locked")
		}

		// Both in-RAM workspacePendingCacheScrubs AND SQLite retracted_messages MUST preserve msg_bio_r4f3 while locked, with zero flat files.
		st.mu.RLock()
		preservedInRAM := st.workspacePendingCacheScrubs[scope]["room_general"]["msg_bio_r4f3"]
		st.mu.RUnlock()
		if !preservedInRAM {
			t.Fatal("V3-R4-F3 regression: SetBiometricLocked(true) did not preserve pending scrubs in RAM")
		}
		dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
		inspectCS, oErr := cache.OpenWorkspace(ctx, dbPath, tenantID, baseOpener, func(context.Context) bool { return true })
		if oErr != nil {
			t.Fatalf("open SQLite to inspect retracted_messages while locked: %v", oErr)
		}
		retractedSQLite, err := inspectCS.ListRetractedMessageIDs(ctx)
		_ = inspectCS.Close()
		if err != nil || !slices.Contains(retractedSQLite["room_general"], "msg_bio_r4f3") {
			t.Fatalf("V3-R4-F3 regression: SQLite retracted_messages missing msg_bio_r4f3 while locked: map=%+v err=%v",
				retractedSQLite, err)
		}
		assertNoFlatJSONFilesInCacheDir(t, dataDir)

		dbWrapper.failDraftWriteRemaining.Store(0)
		st.SetBiometricLocked(false)

		drafts, err := st.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta after biometric unlock: %v", err)
		}
		if strings.Contains(drafts["room_general"], "msg_bio_r4f3") || strings.Contains(drafts["room_general"], "SECRET_BIO_R4F3") {
			t.Fatalf("V3-R4-F3 regression: SQLite room_draft_meta retained withdrawn quote after biometric unlock: %s", drafts["room_general"])
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 sanitized outbox row after biometric unlock, got rows=%+v err=%v", rows, err)
		}
		if strings.Contains(rows[0].PayloadJSON, "msg_bio_r4f3") || strings.Contains(rows[0].PayloadJSON, "SECRET_BIO_R4F3") {
			t.Fatalf("V3-R4-F3 regression: SQLite outbox retained withdrawn quote after biometric unlock: %s", rows[0].PayloadJSON)
		}
		if got := st.PendingCacheScrubCount(); got != 0 {
			t.Fatalf("expected 0 pending scrubs after biometric unlock reconcile, got %d", got)
		}
		if rem, rErr := st.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
			t.Fatalf("expected SQLite retracted_messages drained to 0 after unlock, got (%+v, %v)", rem, rErr)
		}
	})
}

func TestV3R5_2First503WithSelectAndUpdateFaultsNeverPrematurelyDeletesMessage(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	selectErr := errors.New("sqlite transient select fault")
	updateErr := errors.New("sqlite transient update fault")
	var wrappedDB atomic.Pointer[v3r5FaultDB]
	var postCount atomic.Int32

	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
			n := postCount.Add(1)
			if n == 1 {
				if db := wrappedDB.Load(); db != nil {
					db.failGetRemaining.Store(1)
					db.failMarkAttemptRemaining.Store(1)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated first 503"}}`))
				return
			}
		}
		origHandler.ServeHTTP(w, r)
	})

	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r5FaultDB{DB: db, getErr: selectErr, markAttemptErr: updateErr}
		wrappedDB.Store(w)
		return w, nil
	}

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir(), CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_general", "first attempt transient fault payload", nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	sent1, err1 := st.DrainMessageOutbox(ctx)
	if sent1 != 0 || !errors.Is(err1, selectErr) {
		t.Fatalf("expected 1st drain to fail with selectErr without sending, got sent=%d err=%v", sent1, err1)
	}
	if got := postCount.Load(); got != 1 {
		t.Fatalf("expected 1 POST on 1st drain, got %d", got)
	}
	rowsMid, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsMid) != 1 {
		t.Fatalf("V3-R5-F2 regression: row prematurely deleted after 1st 503: rows=%+v err=%v", rowsMid, err)
	}
	if _, exhausted := st.exhaustedOutboxItemError(st.Cache(), rowsMid[0].ID); exhausted {
		t.Fatal("V3-R5-F2 regression: row falsely fenced in exhaustedOutboxItems after 1st 503")
	}
	if got := st.outboxMinAttemptsFor(st.Cache(), rowsMid[0].ID); got != 1 {
		t.Fatalf("expected in-memory outboxMinAttempts=1 after failed 1st accounting, got %d", got)
	}

	sent2, err2 := st.DrainMessageOutbox(ctx)
	if sent2 != 1 || err2 != nil {
		t.Fatalf("V3-R5-F2 regression: healthy 2nd drain failed to deliver message: sent=%d err=%v", sent2, err2)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("expected 2 total POSTs (1st 503 + 2nd 201), got %d", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("expected 0 outbox rows after delivery, got rows=%+v err=%v", rowsAfter, err)
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 0 {
		t.Fatalf("expected CacheStats.Outbox=0 after delivery, got %d", got)
	}
}

func TestV3R5_3FailedFourthUpdateCapsAtFivePosts(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	updateErr := errors.New("sqlite transient 4th attempt update failure")
	var wrappedDB atomic.Pointer[v3r5FaultDB]
	var postCount atomic.Int32

	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
			n := postCount.Add(1)
			if n == 1 {
				if db := wrappedDB.Load(); db != nil {
					db.failMarkAttemptRemaining.Store(1)
				}
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503"}}`))
			return
		}
		origHandler.ServeHTTP(w, r)
	})

	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r5FaultDB{DB: db, markAttemptErr: updateErr}
		wrappedDB.Store(w)
		return w, nil
	}

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir(), CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_general", "fourth update fail cap payload", nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 outbox row, got rows=%+v err=%v", rows, err)
	}
	for i := range 3 {
		if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
			t.Fatalf("seed MarkOutboxAttempt %d: %v", i, err)
		}
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	sent4, err4 := st.DrainMessageOutbox(ctx)
	if sent4 != 0 || !errors.Is(err4, updateErr) {
		t.Fatalf("expected 4th attempt drain to surface updateErr, got sent=%d err=%v", sent4, err4)
	}
	if got := postCount.Load(); got != 1 {
		t.Fatalf("expected 1 POST on 4th attempt, got %d", got)
	}

	sent5, err5 := st.DrainMessageOutbox(ctx)
	if sent5 != 0 || err5 == nil {
		t.Fatalf("expected 5th attempt failure & drop, got sent=%d err=%v", sent5, err5)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("expected 2 total POSTs (4th + 5th), got %d", got)
	}
	rowsAfter5, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter5) != 0 {
		t.Fatalf("V3-R5-F3 regression: row survived past 5th attempt after 4th UPDATE fault: rows=%+v err=%v", rowsAfter5, err)
	}

	sent6, err6 := st.DrainMessageOutbox(ctx)
	if sent6 != 0 || err6 != nil || postCount.Load() != 2 {
		t.Fatalf("V3-R5-F3 regression: follow-up drain sent >5 attempts: sent=%d err=%v postCount=%d", sent6, err6, postCount.Load())
	}
}

func TestV3R5_4AggregateStatsTicketNeverSuppressesQuickAskOrHandoffKindCounts(t *testing.T) {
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
			t.Cleanup(srv.Close)

			statsEntered := make(chan struct{})
			releaseStats := make(chan struct{})
			freeStats := sync.OnceFunc(func() { close(releaseStats) })
			t.Cleanup(freeStats)

			var wrappedDB atomic.Pointer[v3r5FaultDB]
			baseOpener := cache.NewFastTestOpener()
			opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
				db, oErr := baseOpener(oCtx, path, busyTimeout)
				if oErr != nil {
					return nil, oErr
				}
				w := &v3r5FaultDB{
					DB:                 db,
					statsReturnEntered: statsEntered,
					releaseStatsReturn: releaseStats,
				}
				wrappedDB.Store(w)
				return w, nil
			}

			cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			st := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir(), CacheOpener: opener})
			t.Cleanup(st.Close)

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st)

			st.SetOnline(false)

			db := wrappedDB.Load()
			if db == nil {
				t.Fatal("expected wrapped DB")
			}
			db.armStatsPause.Store(true)

			firstDone := make(chan error, 1)
			go func() {
				if tc.kind == OutboxKindQuickAsk {
					_, qErr := st.QueueQuickAsk(ctx, "same-gen quick ask", api.QuickAskSourceMobile)
					firstDone <- qErr
					return
				}
				_, qErr := st.QueueEmergencyHandoff(ctx, "same-gen handoff q", "same-gen handoff body")
				firstDone <- qErr
			}()

			select {
			case <-statsEntered:
			case <-ctx.Done():
				t.Fatal("timed out waiting for kind refresh cs.Stats pause")
			}
			db.armStatsPause.Store(false)

			if _, err := st.SendMessage(ctx, "room_general", "same-gen regular message", nil, nil); err != nil {
				t.Fatalf("same-gen offline SendMessage: %v", err)
			}
			if got := st.Snapshot().CacheStats.Outbox; got != 2 {
				t.Fatalf("expected aggregate CacheStats.Outbox=2, got %d", got)
			}

			freeStats()
			select {
			case qErr := <-firstDone:
				if qErr != nil {
					t.Fatalf("kind enqueue returned error: %v", qErr)
				}
			case <-ctx.Done():
				t.Fatal("timed out waiting for kind enqueue completion")
			}

			snap := st.Snapshot()
			if snap.CacheStats.Outbox != 2 {
				t.Fatalf("V3-R5-F4 regression: stale aggregate overwrote Outbox to %d, want 2", snap.CacheStats.Outbox)
			}
			if tc.kind == OutboxKindQuickAsk {
				if snap.PendingQuickAsks != 1 {
					t.Fatalf("V3-R5-F4 regression: newer aggregate ticket suppressed PendingQuickAsks=%d, want 1", snap.PendingQuickAsks)
				}
			} else {
				if snap.PendingHandoffs != 1 {
					t.Fatalf("V3-R5-F4 regression: newer aggregate ticket suppressed PendingHandoffs=%d, want 1", snap.PendingHandoffs)
				}
			}
		})
	}
}

func TestV3R5_5CleanAckOnlyFollowUpDrainUpdatesCacheStatsOutboxToZero(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var postCount atomic.Int32
	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
			postCount.Add(1)
		}
		origHandler.ServeHTTP(w, r)
	})

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir(), CacheOpener: cache.NewFastTestOpener()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_general", "exhausted ack-only follow-up payload", nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
	}
	for i := range cache.MaxOutboxAttempts {
		if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
			t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
		}
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 1 {
		t.Fatalf("expected pre-drain CacheStats.Outbox=1, got %d", got)
	}

	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 0 || drainErr != nil {
		t.Fatalf("expected clean ACK-only follow-up drain (sent=0, err=nil), got sent=%d err=%v", sent, drainErr)
	}
	if got := postCount.Load(); got != 0 {
		t.Fatalf("expected 0 POSTs for already-exhausted row, got %d", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("expected 0 SQLite outbox rows after clean ACK-only drain, got rows=%+v err=%v", rowsAfter, err)
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 0 {
		t.Fatalf("V3-R5-F5 regression: clean ACK-only follow-up drain left CacheStats.Outbox=%d with 0 SQLite rows, want 0", got)
	}
}

func TestV3R5_6BiometricRestoreNeverPromotesInferredRetractionToConfirmed(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	draftErr := errors.New("sqlite transient room_draft_meta write failure")
	var wrappedDB atomic.Pointer[v3r5FaultDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r5FaultDB{DB: db, draftWriteErr: draftErr}
		wrappedDB.Store(w)
		return w, nil
	}

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir(), CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qInf := InlineQuote{MessageID: "msg_inf_r5f6", Text: "> Alice:\n> INFERRED_QUOTE", SourceText: "> Alice:\n> INFERRED_QUOTE"}
	qConf := InlineQuote{MessageID: "msg_conf_r5f6", Text: "> Bob:\n> CONFIRMED_QUOTE", SourceText: "> Bob:\n> CONFIRMED_QUOTE"}
	st.SetDraftWithMetaFor(ctx, "room_general", qInf.Text+"\n"+qConf.Text+"\n\nkeep body r5f6", "", []InlineQuote{qInf, qConf})

	db := wrappedDB.Load()
	if db == nil {
		t.Fatal("expected wrapped DB")
	}
	db.failDraftWriteRemaining.Store(3)

	session := st.OutboxSession()
	evConf := st.applyPageRetractionsForSession(ctx, session, "room_general", []string{"msg_conf_r5f6"}, nil, 10, false)
	if evConf.CacheScrubError == "" {
		t.Fatal("expected CacheScrubError for confirmed retraction")
	}
	evInf := st.applyPageRetractionsForSession(ctx, session, "room_general", nil, []string{"msg_inf_r5f6"}, 10, false)
	if evInf.CacheScrubError == "" {
		t.Fatal("expected CacheScrubError for inferred retraction")
	}
	if got := st.PendingCacheScrubCount(); got != 2 {
		t.Fatalf("expected 2 pending scrubs before biometric lock, got %d", got)
	}

	st.SetBiometricLocked(true)
	db.failDraftWriteRemaining.Store(0)
	st.SetBiometricLocked(false)

	if got := st.PendingCacheScrubCount(); got != 0 {
		t.Fatalf("expected 0 pending scrubs after biometric unlock reconcile, got %d", got)
	}
	drafts, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta after unlock: %v", err)
	}
	if strings.Contains(drafts["room_general"], "msg_inf_r5f6") || strings.Contains(drafts["room_general"], "msg_conf_r5f6") {
		t.Fatalf("expected both quotes scrubbed from SQLite draft after unlock, got: %s", drafts["room_general"])
	}

	st.mu.Lock()
	filtered := st.filterPageMessagesLocked("room_general", api.MessagePage{
		SnapshotRoomSeq: 20,
		Items: []api.Message{
			{ID: "msg_inf_r5f6", RoomID: "room_general", RawMessage: "still live on newer page"},
			{ID: "msg_conf_r5f6", RoomID: "room_general", RawMessage: "truly withdrawn"},
		},
	})
	st.mu.Unlock()

	foundInf, foundConf := false, false
	for _, m := range filtered {
		if m.ID == "msg_inf_r5f6" {
			foundInf = true
		}
		if m.ID == "msg_conf_r5f6" {
			foundConf = true
		}
	}
	if !foundInf {
		t.Fatal("V3-R5-F6 regression: biometric unlock promoted inferred retraction into confirmed s.retractedMessages, hiding live message on newer page")
	}
	if foundConf {
		t.Fatal("V3-R5-F6 regression: confirmed retraction failed to remain hidden after biometric unlock")
	}
}

func TestV3R7_2StaleOuterSnapshotAfterNestedFourthAttemptNeverAllowsSixthPost(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	selectErr := errors.New("sqlite transient 5th SELECT failure")
	updateErr := errors.New("sqlite transient 5th UPDATE failure")
	var (
		wrappedDB atomic.Pointer[v3r5FaultDB]
		postCount atomic.Int32
	)

	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r7f2":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r7f2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			n := postCount.Add(1)
			if n == 2 {
				if db := wrappedDB.Load(); db != nil {
					db.failGetRemaining.Store(1)
					db.failMarkAttemptRemaining.Store(1)
				}
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503"}}`))
			return
		}
		origHandler.ServeHTTP(w, r)
	})

	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r5FaultDB{DB: db, getErr: selectErr, markAttemptErr: updateErr}
		wrappedDB.Store(w)
		return w, nil
	}

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir(), CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r7f2", Text: "> Alice:\n> SECRET_A_R7F2", SourceText: "> Alice:\n> SECRET_A_R7F2"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep r7f2", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA},
	}); err != nil {
		t.Fatalf("offline SendMessageWithOptions: %v", err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 outbox row, got rows=%+v err=%v", rows, err)
	}
	rowID := rows[0].ID
	for i := range 3 {
		if err := st.Cache().MarkOutboxAttempt(ctx, rowID, "prior 503"); err != nil {
			t.Fatalf("seed MarkOutboxAttempt %d: %v", i, err)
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
			_, _ = st.DrainMessageOutbox(ctx)
		})
	})

	sentOuter, outerErr := st.DrainMessageOutbox(ctx)
	if !innerRan.Load() {
		t.Fatal("expected nested DrainMessageOutbox to run")
	}
	if sentOuter != 0 || !errors.Is(outerErr, selectErr) {
		t.Fatalf("expected outer drain to surface 5th-attempt selectErr without sending, got sent=%d err=%v", sentOuter, outerErr)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("expected 2 POSTs (4th nested + 5th outer), got %d", got)
	}

	if db := wrappedDB.Load(); db != nil {
		db.failGetRemaining.Store(0)
		db.failMarkAttemptRemaining.Store(0)
	}
	sentFollow, _ := st.DrainMessageOutbox(ctx)
	if sentFollow != 0 {
		t.Fatalf("expected 0 sent on follow-up drain, got %d", sentFollow)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("V3-R7-F2 regression: follow-up drain issued 6th POST after nested 4th attempt cleared RAM floor: postCount=%d", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("expected exhausted row ACK-deleted on follow-up drain, got rows=%+v err=%v", rowsAfter, err)
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 0 {
		t.Fatalf("expected CacheStats.Outbox=0 after exhausted drop, got %d", got)
	}
}
