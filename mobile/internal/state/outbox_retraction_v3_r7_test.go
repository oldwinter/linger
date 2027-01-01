package state

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestV3R7_1SidecarReadinessDefersNotifierAndEmbeddingOutsideMessageDrainMu(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	baseOpener := cache.NewFastTestOpener()
	dataDir := t.TempDir()
	prefsBackend := config.NewMemoryPreferencesBackend()
	secretsBackend := config.NewMemorySecretsBackend()

	cfg1 := config.NewStore(prefsBackend, secretsBackend)
	st1 := NewAppStore(Options{ConfigStore: cfg1, DataDir: dataDir, CacheOpener: baseOpener})
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st1.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect st1: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st1)

	scope := st1.OutboxSession().Scope
	if err := st1.Cache().UpsertMessages(ctx, []api.Message{
		{
			ID:         "msg_r7f1_withdrawn",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RawMessage: "SECRET_R7F1_WITHDRAWN",
		},
		{
			ID:         "msg_r7f1_survivor",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RawMessage: "> Alice:\n> SECRET_R7F1_WITHDRAWN\n\nsurvivor body r7f1",
			ContextMessages: []api.MessageContextPreview{
				{MessageID: "msg_r7f1_withdrawn", RawMessage: "SECRET_R7F1_WITHDRAWN"},
			},
		},
	}); err != nil {
		t.Fatalf("UpsertMessages st1: %v", err)
	}
	st1.Close()

	// Seed unread <scope>.pending-scrubs.json referencing msg_r7f1_withdrawn so
	// recovery scrubs msg_r7f1_survivor, emits a notification, and refreshes its embedding.
	sidecarPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
	rawScrub, _ := json.Marshal(map[string][]string{"room_general": {"msg_r7f1_withdrawn"}})
	if err := os.WriteFile(sidecarPath, rawScrub, 0o600); err != nil {
		t.Fatalf("WriteFile sidecar: %v", err)
	}

	hydrateEntered := make(chan struct{})
	releaseHydrate := make(chan struct{})
	freeHydrate := sync.OnceFunc(func() { close(releaseHydrate) })
	t.Cleanup(freeHydrate)

	cfg2 := config.NewStore(prefsBackend, secretsBackend)
	st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: baseOpener})
	t.Cleanup(st2.Close)

	var hookOnce sync.Once
	st2.mu.Lock()
	st2.testBeforeHydrateReconcile = func() {
		hookOnce.Do(func() { close(hydrateEntered) })
		select {
		case <-releaseHydrate:
		case <-ctx.Done():
		}
	}
	st2.mu.Unlock()

	loginDone := make(chan error, 1)
	go func() {
		_, lErr := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
		loginDone <- lErr
	}()

	select {
	case <-hydrateEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for st2 hydrateFromCache entry")
	}

	var (
		armed                 atomic.Bool
		notifierCalled        atomic.Bool
		notifierLockFree      atomic.Bool
		notifierReentrantRan  atomic.Bool
		embedCalled           atomic.Bool
		embedLockFree         atomic.Bool
		notifierReentrantOnce sync.Once
	)
	st2.Cache().SetEmbedder("r7f1-embed-check", func(text string) []float32 {
		if armed.Load() && strings.Contains(text, "survivor body r7f1") {
			embedCalled.Store(true)
			if st2.messageDrainMu.TryLock() {
				st2.messageDrainMu.Unlock()
				embedLockFree.Store(true)
			}
		}
		return []float32{1, 0, 0, 0}
	})
	st2.SetNotifier(func() {
		if !armed.Load() {
			return
		}
		notifierCalled.Store(true)
		if st2.messageDrainMu.TryLock() {
			st2.messageDrainMu.Unlock()
			notifierLockFree.Store(true)
		}
		notifierReentrantOnce.Do(func() {
			_, _ = st2.DrainMessageOutbox(ctx)
			notifierReentrantRan.Store(true)
		})
	})

	armed.Store(true)
	if _, err := st2.DrainMessageOutbox(ctx); err != nil {
		t.Fatalf("DrainMessageOutbox sidecar readiness failed: %v", err)
	}
	armed.Store(false)

	freeHydrate()
	select {
	case lErr := <-loginDone:
		if lErr != nil {
			t.Fatalf("st2 LoginDirect: %v", lErr)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for st2 LoginDirect")
	}
	waitInitialConnectSettled(t, ctx, st2)

	if !notifierCalled.Load() {
		t.Fatal("expected notifier to fire on sidecar readiness reconciliation")
	}
	if !notifierLockFree.Load() || !notifierReentrantRan.Load() {
		t.Fatalf("V3-R7-F1 regression: messageDrainMu held during notifier (lockFree=%v reentrant=%v)", notifierLockFree.Load(), notifierReentrantRan.Load())
	}
	if !embedCalled.Load() {
		t.Fatal("expected scrubbed survivor embedding refresh to run")
	}
	if !embedLockFree.Load() {
		t.Fatal("V3-R7-F1 regression: messageDrainMu held during refreshScrubbedMessageEmbeddings")
	}
	if got := st2.PendingCacheScrubCount(); got != 0 {
		t.Fatalf("expected 0 pending scrubs after recovery, got %d", got)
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
				// Outer drain's 5th attempt: fail BOTH GetOutboxItem (SELECT) and
				// MarkOutboxAttempt (UPDATE) inside recordOutboxItemFailure!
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
			// Nested drain sends POST #1 (attempt 4, 503) and SUCCEEDS bumping
			// SQLite 3 -> 4 (SQLite caught up cleanly!).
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

	// Clear faults and run follow-up drain: row MUST be exhausted and ACK-deleted with ZERO 6th POST!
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

func TestV3R7_3SameStoreSidecarRecoveryScrubsLiveRamDraftAndDraftMeta(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	draftErr := errors.New("sqlite transient room_draft_meta write failure")
	var wrappedDB1 atomic.Pointer[v3r5FaultDB]
	baseOpener := cache.NewFastTestOpener()
	opener1 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r5FaultDB{DB: db, draftWriteErr: draftErr}
		wrappedDB1.Store(w)
		return w, nil
	}

	dataDir := t.TempDir()
	prefsBackend := config.NewMemoryPreferencesBackend()
	secretsBackend := config.NewMemorySecretsBackend()
	cfg1 := config.NewStore(prefsBackend, secretsBackend)
	st1 := NewAppStore(Options{ConfigStore: cfg1, DataDir: dataDir, CacheOpener: opener1})

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st1.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect st1: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st1)

	scope := st1.OutboxSession().Scope
	qConf := InlineQuote{MessageID: "msg_r7f3_conf", Text: "> Alice:\n> SECRET_R7F3_CONF", SourceText: "> Alice:\n> SECRET_R7F3_CONF"}
	qInf := InlineQuote{MessageID: "msg_r7f3_inf", Text: "> Bob:\n> SECRET_R7F3_INF", SourceText: "> Bob:\n> SECRET_R7F3_INF"}
	st1.SetDraftWithMetaFor(ctx, "room_general", qConf.Text+"\n"+qInf.Text+"\n\nkeep r7f3 live ram", "", []InlineQuote{qConf, qInf})

	db1 := wrappedDB1.Load()
	if db1 == nil {
		t.Fatal("expected wrapped DB 1")
	}
	db1.failDraftWriteRemaining.Store(3)

	session1 := st1.OutboxSession()
	if ev := st1.applyPageRetractionsForSession(ctx, session1, "room_general", []string{"msg_r7f3_conf"}, nil, 10, false); ev.CacheScrubError == "" {
		t.Fatal("expected CacheScrubError for confirmed retraction")
	}
	if ev := st1.applyPageRetractionsForSession(ctx, session1, "room_general", nil, []string{"msg_r7f3_inf"}, 10, false); ev.CacheScrubError == "" {
		t.Fatal("expected CacheScrubError for inferred retraction")
	}
	st1.Close()

	// Store 2 mounts while BOTH sidecars fail initial read -> hydrateFromCache
	// loads the unscrubbed draft from SQLite into live RAM!
	var failRead atomic.Bool
	failRead.Store(true)
	readFault := errors.New("simulated EACCES reading sidecar")

	cfg2 := config.NewStore(prefsBackend, secretsBackend)
	st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: baseOpener})
	t.Cleanup(st2.Close)
	st2.mu.Lock()
	st2.testReadSidecarFile = func(p string) ([]byte, error) {
		if failRead.Load() {
			return nil, readFault
		}
		return os.ReadFile(p)
	}
	st2.mu.Unlock()

	if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect st2: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st2)

	// Confirm live RAM currently holds the stale unscrubbed draft before sidecar recovery.
	if got := st2.GetDraft("room_general"); !strings.Contains(got, "SECRET_R7F3_CONF") || !strings.Contains(got, "SECRET_R7F3_INF") {
		t.Fatalf("expected stale hydrated RAM draft before sidecar recovery, got: %q", got)
	}
	if got := len(st2.GetDraftMeta("room_general").InlineQuotes); got != 2 {
		t.Fatalf("expected 2 stale inline quotes in RAM before recovery, got %d", got)
	}

	// Restore sidecar readability on the SAME AppStore instance and trigger recovery!
	failRead.Store(false)
	if _, err := st2.DrainMessageOutbox(ctx); err != nil {
		t.Fatalf("DrainMessageOutbox same-store recovery: %v", err)
	}

	gotDraft := st2.GetDraft("room_general")
	if strings.Contains(gotDraft, "SECRET_R7F3_CONF") || strings.Contains(gotDraft, "SECRET_R7F3_INF") {
		t.Fatalf("V3-R7-F3 regression: live RAM GetDraft retained withdrawn quote after same-store recovery: %q", gotDraft)
	}
	if !strings.Contains(gotDraft, "keep r7f3 live ram") {
		t.Fatalf("expected surviving RAM draft body preserved, got: %q", gotDraft)
	}
	gotMeta := st2.GetDraftMeta("room_general")
	if len(gotMeta.InlineQuotes) != 0 {
		t.Fatalf("V3-R7-F3 regression: live RAM GetDraftMeta retained withdrawn quotes after same-store recovery: %+v", gotMeta.InlineQuotes)
	}

	draftsSQLite, err := st2.Cache().ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta st2: %v", err)
	}
	if strings.Contains(draftsSQLite["room_general"], "SECRET_R7F3_CONF") || strings.Contains(draftsSQLite["room_general"], "SECRET_R7F3_INF") {
		t.Fatalf("SQLite room_draft_meta retained withdrawn quotes after same-store recovery: %s", draftsSQLite["room_general"])
	}

	scrubPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
	metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
	if _, statErr := os.Stat(scrubPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected pending-scrubs.json removed after clean recovery, statErr=%v", statErr)
	}
	if _, statErr := os.Stat(metaPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected pending-meta.json removed after clean recovery, statErr=%v", statErr)
	}

	// Verify inferred ID was NOT promoted into confirmed s.retractedMessages on recovery.
	st2.mu.Lock()
	filtered := st2.filterPageMessagesLocked("room_general", api.MessagePage{
		SnapshotRoomSeq: 20,
		Items: []api.Message{
			{ID: "msg_r7f3_inf", RoomID: "room_general", RawMessage: "live on newer page"},
			{ID: "msg_r7f3_conf", RoomID: "room_general", RawMessage: "confirmed withdrawn"},
		},
	})
	st2.mu.Unlock()
	foundInf, foundConf := false, false
	for _, m := range filtered {
		if m.ID == "msg_r7f3_inf" {
			foundInf = true
		}
		if m.ID == "msg_r7f3_conf" {
			foundConf = true
		}
	}
	if !foundInf || foundConf {
		t.Fatalf("expected inferred ID visible (%v) and confirmed ID hidden (%v)", foundInf, foundConf)
	}
}

func TestV3R7_4ZeroByteTruncatedSidecarFailsClosedLikeMalformedJson(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		suffix  string
		content []byte
	}{
		{name: "zero-byte-pending-scrubs", suffix: ".pending-scrubs.json", content: []byte{}},
		{name: "zero-byte-pending-meta", suffix: ".pending-meta.json", content: []byte{}},
		{name: "whitespace-only-pending-meta", suffix: ".pending-meta.json", content: []byte("   \n\t ")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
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

			baseOpener := cache.NewFastTestOpener()
			dataDir := t.TempDir()
			prefsBackend := config.NewMemoryPreferencesBackend()
			secretsBackend := config.NewMemorySecretsBackend()
			cfg1 := config.NewStore(prefsBackend, secretsBackend)
			st1 := NewAppStore(Options{ConfigStore: cfg1, DataDir: dataDir, CacheOpener: baseOpener})

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st1.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect st1: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st1)

			scope := st1.OutboxSession().Scope
			st1.mu.Lock()
			st1.online = false
			st1.mu.Unlock()
			if _, err := st1.SendMessage(ctx, "room_general", "truncated sidecar fail-closed payload", nil, nil); err != nil {
				t.Fatalf("offline SendMessage: %v", err)
			}
			st1.Close()

			// Write an existing truncated (0-byte or whitespace-only) sidecar file on disk.
			sidecarPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+tc.suffix)
			if err := os.WriteFile(sidecarPath, tc.content, 0o600); err != nil {
				t.Fatalf("WriteFile truncated sidecar: %v", err)
			}

			cfg2 := config.NewStore(prefsBackend, secretsBackend)
			st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: baseOpener})
			t.Cleanup(st2.Close)
			if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect st2: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st2)

			sent, drainErr := st2.DrainMessageOutbox(ctx)
			if sent != 0 || drainErr == nil {
				t.Fatalf("V3-R7-F4 regression: truncated %s did not fail closed (sent=%d err=%v)", tc.suffix, sent, drainErr)
			}
			if got := postCount.Load(); got != 0 {
				t.Fatalf("V3-R7-F4 regression: truncated %s allowed POST (postCount=%d)", tc.suffix, got)
			}
			if _, statErr := os.Stat(sidecarPath); statErr != nil {
				t.Fatalf("V3-R7-F4 regression: truncated %s was deleted instead of retained: %v", tc.suffix, statErr)
			}
		})
	}
}
