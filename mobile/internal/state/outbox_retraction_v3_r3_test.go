package state

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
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
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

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
						// Outer preflight sees B live so it releases messageDrainMu for onRetracted without pre-charging failure.
						_ = json.NewEncoder(w).Encode(api.Message{
							ID: "msg_b_r3f1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "live B",
						})
						return
					}
					// Nested callback drain hits 5th-attempt 503 on B.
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

			// Follow-up drain (after fault clears) must clean up any remaining fenced row with 0 extra GET/POST.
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

			// Inject concurrent SSE StateExpired right between Phase 1 and Phase 2!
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

			// Pending sidecar file MUST exist immediately after concurrent expiry with msg_a_r3f2.
			pendingPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
			rawPending, readErr := os.ReadFile(pendingPath)
			if readErr != nil {
				t.Fatalf("V3-R3-F2 regression: pending-scrubs file lost after concurrent StateExpired: %v", readErr)
			}
			var pendingMap map[string][]string
			if err := json.Unmarshal(rawPending, &pendingMap); err != nil {
				t.Fatalf("unmarshal pending-scrubs file: %v (raw=%s)", err, string(rawPending))
			}
			if !strings.Contains(string(rawPending), "msg_a_r3f2") {
				t.Fatalf("V3-R3-F2 regression: pending-scrubs file missing msg_a_r3f2: %+v", pendingMap)
			}

			st.Close()
			armWithdrawn.Store(false)

			// Reopen brand-new AppStore with healthy SQLite opener: must immediately scrub A before hydration/POST.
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
			if _, statErr := os.Stat(pendingPath); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("expected pending-scrubs sidecar cleaned up after healthy reopen flush, statErr=%v", statErr)
			}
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
	// Verify SQLite attempts persisted to >= MaxOutboxAttempts despite AckOutbox failure.
	rowsBeforeClose, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsBeforeClose) != 1 {
		t.Fatalf("expected 1 row still on disk after AckOutbox failure, got rows=%+v err=%v", rowsBeforeClose, err)
	}
	if rowsBeforeClose[0].Attempts < cache.MaxOutboxAttempts {
		t.Fatalf("V3-R3-F3 regression: SQLite attempts stayed at %d (< %d) after failed AckOutbox",
			rowsBeforeClose[0].Attempts, cache.MaxOutboxAttempts)
	}

	st.Close()

	// Reopen a brand-new AppStore on the same DataDir (RAM fence is gone; SQLite is healthy).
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
