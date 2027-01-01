package state

import (
	"context"
	"errors"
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

type v3r8FaultDB struct {
	cache.DB
	armDraftReadPause  atomic.Bool
	draftReadEntered   chan struct{}
	releaseDraftRead   chan struct{}
	draftReadPauseOnce sync.Once

	failDraftWriteRemaining atomic.Int32
	failAllScrubWrites      atomic.Bool
	scrubTxFailures         atomic.Int32
	draftWriteErr           error
	scrubWriteErr           error
}

func (d *v3r8FaultDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	rows, err := d.DB.Query(ctx, sql, args...)
	if err == nil && d.armDraftReadPause.Load() && strings.Contains(sql, "FROM room_draft_meta") {
		d.draftReadPauseOnce.Do(func() {
			if d.draftReadEntered != nil {
				close(d.draftReadEntered)
			}
		})
		if d.releaseDraftRead != nil {
			select {
			case <-d.releaseDraftRead:
			case <-ctx.Done():
			}
		}
	}
	return rows, err
}

func (d *v3r8FaultDB) Execute(ctx context.Context, sql string, args ...any) error {
	if d.failAllScrubWrites.Load() {
		upper := strings.ToUpper(sql)
		if strings.Contains(upper, "DELETE FROM MESSAGES") ||
			strings.Contains(upper, "UPDATE MESSAGES") ||
			strings.Contains(upper, "ROOM_DRAFT_META") ||
			strings.Contains(upper, "UPDATE ROOMS") ||
			strings.Contains(upper, "INSERT INTO ROOMS") {
			return d.scrubWriteErr
		}
	}
	if strings.Contains(sql, "room_draft_meta") {
		if n := d.failDraftWriteRemaining.Add(-1); n >= 0 {
			return d.draftWriteErr
		}
		d.failDraftWriteRemaining.Store(0)
	}
	return d.DB.Execute(ctx, sql, args...)
}

func (d *v3r8FaultDB) Transaction(ctx context.Context, stmts []cache.Statement) error {
	if d.failAllScrubWrites.Load() {
		for _, stmt := range stmts {
			upper := strings.ToUpper(stmt.SQL)
			if strings.Contains(upper, "DELETE FROM MESSAGES") ||
				strings.Contains(upper, "UPDATE MESSAGES") ||
				strings.Contains(upper, "ROOM_DRAFT_META") ||
				strings.Contains(upper, "UPDATE ROOMS") ||
				strings.Contains(upper, "INSERT INTO ROOMS") ||
				strings.Contains(upper, "DELETE FROM SEARCH_FTS") ||
				strings.Contains(upper, "DELETE FROM ENTITY_EMBEDDINGS") {
				d.scrubTxFailures.Add(1)
				return d.scrubWriteErr
			}
		}
	}
	return d.DB.Transaction(ctx, stmts)
}

func TestV3R7_1PendingSQLiteScrubDefersNotifierAndEmbeddingOutsideMessageDrainMu(t *testing.T) {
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
	// Seed SQLite retracted_messages directly so recovery scrubs msg_r7f1_survivor,
	// emits a notification, and refreshes its embedding strictly outside messageDrainMu.
	if err := st1.Cache().RecordRetractedMessages(ctx, "room_general", []string{"msg_r7f1_withdrawn"}); err != nil {
		t.Fatalf("RecordRetractedMessages st1: %v", err)
	}
	st1.Close()
	assertNoFlatJSONFilesInCacheDir(t, dataDir)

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
		t.Fatalf("DrainMessageOutbox SQLite retraction recovery failed: %v", err)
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
		t.Fatal("expected notifier to fire on SQLite pending scrub reconciliation")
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
	if rem, rErr := st2.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
		t.Fatalf("expected SQLite retracted_messages drained to 0 after recovery, got (%+v, %v)", rem, rErr)
	}
}

func TestV3R8_1HydrationAndRetryOrderingNeverPublishStaleDraftAfterRecovery(t *testing.T) {
	t.Parallel()

	t.Run("concurrent-hydration-racing-recovery", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		draftErr := errors.New("sqlite transient room_draft_meta failure")
		draftReadEntered := make(chan struct{})
		releaseDraftRead := make(chan struct{})
		freeDraftRead := sync.OnceFunc(func() { close(releaseDraftRead) })
		t.Cleanup(freeDraftRead)

		var (
			openCount atomic.Int32
			wrappedDB atomic.Pointer[v3r8FaultDB]
		)
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{
				DB:               db,
				draftWriteErr:    draftErr,
				draftReadEntered: draftReadEntered,
				releaseDraftRead: releaseDraftRead,
			}
			if openCount.Add(1) == 2 {
				// Second mount (same-store reconnect): fail room_draft_meta write during
				// mount reconcile, then pause hydrateFromCache right inside ListRoomDraftMeta
				// under cacheWriteMu.RLock() so concurrent DrainMessageOutbox races it!
				w.failDraftWriteRemaining.Store(1)
				w.armDraftReadPause.Store(true)
			}
			wrappedDB.Store(w)
			return w, nil
		}

		dataDir := t.TempDir()
		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfg, DataDir: dataDir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect initial: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		host, ok := cfg.ActiveHost()
		if !ok {
			t.Fatal("expected active host")
		}

		qInf := InlineQuote{
			MessageID:  "msg_r8f1_inf",
			Text:       "> Alice:\n> SECRET_R8F1_INF",
			SourceText: "> Alice:\n> SECRET_R8F1_INF",
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qInf.Text+"\n\nkeep r8f1 body", "", []InlineQuote{qInf})

		db1 := wrappedDB.Load()
		if db1 == nil {
			t.Fatal("expected wrapped DB 1")
		}
		db1.failDraftWriteRemaining.Store(1)
		if ev := st.applyPageRetractionsForSession(ctx, st.OutboxSession(), "room_general", nil, []string{"msg_r8f1_inf"}, 10, false); ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError from injected draft write failure")
		}

		// Disconnect same store: preserves in-RAM pending inferred scrub while leaving
		// unscrubbed room_draft_meta in SQLite. Clear in-RAM draft cache so hydration
		// must read from SQLite room_draft_meta.
		st.Disconnect()
		st.mu.Lock()
		st.workspaceDrafts = nil
		st.workspaceDraftMeta = nil
		st.mu.Unlock()
		assertNoFlatJSONFilesInCacheDir(t, dataDir)

		reconnectDone := make(chan error, 1)
		go func() {
			reconnectDone <- st.ConnectHost(ctx, host.ID)
		}()

		select {
		case <-draftReadEntered:
		case <-ctx.Done():
			t.Fatal("timed out waiting for hydrateFromCache ListRoomDraftMeta pause")
		}

		// Clear write fault and trigger concurrent recovery drain while hydrateFromCache
		// holds the pre-scrub SQLite draft snapshot under cacheWriteMu.RLock()!
		if db2 := wrappedDB.Load(); db2 != nil {
			db2.failDraftWriteRemaining.Store(0)
			db2.armDraftReadPause.Store(false)
		}
		drainDone := make(chan error, 1)
		go func() {
			_, dErr := st.DrainMessageOutbox(ctx)
			drainDone <- dErr
		}()

		time.Sleep(25 * time.Millisecond)
		freeDraftRead()

		select {
		case rErr := <-reconnectDone:
			if rErr != nil {
				t.Fatalf("same-store ConnectHost: %v", rErr)
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for same-store ConnectHost")
		}
		select {
		case dErr := <-drainDone:
			if dErr != nil {
				t.Fatalf("same-store DrainMessageOutbox: %v", dErr)
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for DrainMessageOutbox")
		}
		waitInitialConnectSettled(t, ctx, st)

		if got := st.GetDraft("room_general"); strings.Contains(got, "SECRET_R8F1_INF") || !strings.Contains(got, "keep r8f1 body") {
			t.Fatalf("V3-R8-F1 regression: concurrent hydration published stale inferred draft after recovery: %q", got)
		}
		if got := st.GetDraftMeta("room_general").InlineQuotes; len(got) != 0 {
			t.Fatalf("V3-R8-F1 regression: concurrent hydration published stale inline quote meta after recovery: %+v", got)
		}
		draftsSQLite, err := st.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta: %v", err)
		}
		if strings.Contains(draftsSQLite["room_general"], "SECRET_R8F1_INF") {
			t.Fatalf("SQLite room_draft_meta retained inferred quote: %s", draftsSQLite["room_general"])
		}

		// Ensure inferred ID was NOT promoted into confirmed s.retractedMessages.
		st.mu.Lock()
		filtered := st.filterPageMessagesLocked("room_general", api.MessagePage{
			SnapshotRoomSeq: 20,
			Items:           []api.Message{{ID: "msg_r8f1_inf", RoomID: "room_general", RawMessage: "live on newer page"}},
		})
		st.mu.Unlock()
		if len(filtered) != 1 || filtered[0].ID != "msg_r8f1_inf" {
			t.Fatalf("expected inferred ID to remain unpromoted on newer page, got %+v", filtered)
		}
	})

	t.Run("mount-draft-write-failure-then-clean-retry", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		draftErr := errors.New("sqlite transient room_draft_meta failure")
		var wrappedDB1 atomic.Pointer[v3r8FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener1 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, draftWriteErr: draftErr}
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

		qConf := InlineQuote{
			MessageID:  "msg_r8f1_retry_conf",
			Text:       "> Alice:\n> SECRET_R8F1_RETRY",
			SourceText: "> Alice:\n> SECRET_R8F1_RETRY",
		}
		st1.SetDraftWithMetaFor(ctx, "room_general", qConf.Text+"\n\nkeep r8f1 retry", "", []InlineQuote{qConf})

		db1 := wrappedDB1.Load()
		if db1 == nil {
			t.Fatal("expected wrapped DB 1")
		}
		db1.failDraftWriteRemaining.Store(1)
		if ev := st1.RetractRoomMessage(ctx, "room_general", "msg_r8f1_retry_conf"); ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError from injected draft write failure")
		}
		st1.Close()
		assertNoFlatJSONFilesInCacheDir(t, dataDir)

		// Store 2 fails SQLite room_draft_meta write during mount reconciliation so
		// retracted_messages remains durable while hydrateFromCache restores drafts,
		// then succeeds on clean retry!
		var wrappedDB2 atomic.Pointer[v3r8FaultDB]
		opener2 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, draftWriteErr: draftErr}
			w.failDraftWriteRemaining.Store(1)
			wrappedDB2.Store(w)
			return w, nil
		}

		cfg2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: opener2})
		t.Cleanup(st2.Close)
		if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect st2: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st2)

		if db2 := wrappedDB2.Load(); db2 != nil {
			db2.failDraftWriteRemaining.Store(0)
		}
		if _, err := st2.DrainMessageOutbox(ctx); err != nil {
			t.Fatalf("clean retry DrainMessageOutbox: %v", err)
		}

		if rem, rErr := st2.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
			t.Fatalf("expected SQLite retracted_messages drained to 0 after clean retry, got (%+v, %v)", rem, rErr)
		}
		if got := st2.GetDraft("room_general"); strings.Contains(got, "SECRET_R8F1_RETRY") || !strings.Contains(got, "keep r8f1 retry") {
			t.Fatalf("V3-R8-F1 regression: RAM GetDraft retained withdrawn quote after clean retry: %q", got)
		}
		if got := st2.GetDraftMeta("room_general").InlineQuotes; len(got) != 0 {
			t.Fatalf("V3-R8-F1 regression: RAM GetDraftMeta retained withdrawn inline quote after clean retry: %+v", got)
		}
		draftsSQLite, err := st2.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta st2: %v", err)
		}
		if strings.Contains(draftsSQLite["room_general"], "SECRET_R8F1_RETRY") {
			t.Fatalf("SQLite room_draft_meta retained withdrawn quote after clean retry: %s", draftsSQLite["room_general"])
		}
	})
}

func TestV3R8_3ReferenceOnlyRamMutationsNotifyEvenWhenSqliteScrubFails(t *testing.T) {
	t.Parallel()

	t.Run("message-reply-reference-only", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		scrubErr := errors.New("sqlite persistent transaction scrub failure")
		var wrappedDB atomic.Pointer[v3r8FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, scrubWriteErr: scrubErr}
			wrappedDB.Store(w)
			return w, nil
		}

		dataDir := t.TempDir()
		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfg, DataDir: dataDir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		// Seed durable SQLite tombstone awaiting scrub.
		if err := st.Cache().RecordRetractedMessages(ctx, "room_general", []string{"msg_r8f3_msg_target"}); err != nil {
			t.Fatalf("RecordRetractedMessages: %v", err)
		}

		// Strictly isolate message-only ReplyToMessageID mutation: ZERO draft, ZERO draftMeta, ZERO pins.
		replyID := "msg_r8f3_msg_target"
		st.mu.Lock()
		delete(st.roomDrafts, "room_general")
		delete(st.roomDraftMeta, "room_general")
		delete(st.roomPins, "room_general")
		st.roomMessages["room_general"] = []api.Message{
			{ID: "msg_r8f3_holder", RoomID: "room_general", RawMessage: "plain survivor", ReplyToMessageID: &replyID},
		}
		st.mu.Unlock()

		db := wrappedDB.Load()
		if db == nil {
			t.Fatal("expected wrapped DB")
		}
		db.failAllScrubWrites.Store(true)

		var (
			notifyCount      atomic.Int32
			notifierLockFree atomic.Bool
		)
		st.SetNotifier(func() {
			notifyCount.Add(1)
			if st.messageDrainMu.TryLock() {
				st.messageDrainMu.Unlock()
				notifierLockFree.Store(true)
			}
		})

		if _, err := st.DrainMessageOutbox(ctx); err != nil {
			t.Fatalf("DrainMessageOutbox message-reply recovery: %v", err)
		}

		if got := db.scrubTxFailures.Load(); got < 1 {
			t.Fatalf("expected SQLite Transaction scrub failure to be injected, got %d tx failures", got)
		}
		if got := st.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("expected pending scrub retained after failed SQLite Transaction, got %d", got)
		}
		if rem, rErr := st.Cache().ListRetractedMessageIDs(ctx); rErr != nil || !slices.Contains(rem["room_general"], "msg_r8f3_msg_target") {
			t.Fatalf("expected SQLite retracted_messages retained while Transaction failed: (%+v, %v)", rem, rErr)
		}
		st.mu.RLock()
		gotMsgs := append([]api.Message(nil), st.roomMessages["room_general"]...)
		st.mu.RUnlock()
		if len(gotMsgs) != 1 || gotMsgs[0].ReplyToMessageID != nil {
			t.Fatalf("expected live RAM message ReplyToMessageID cleared, got %+v", gotMsgs)
		}
		if got := notifyCount.Load(); got < 1 {
			t.Fatal("V3-R8-F3/R9-F3 regression: message-only ReplyTo RAM mutation emitted 0 notifications when SQLite Transaction failed")
		}
		if !notifierLockFree.Load() {
			t.Fatal("V3-R7-F1/R8-F3 regression: notifier ran while holding messageDrainMu")
		}
		assertNoFlatJSONFilesInCacheDir(t, dataDir)
	})

	t.Run("pin-reference-only", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		scrubErr := errors.New("sqlite persistent transaction scrub failure")
		var wrappedDB atomic.Pointer[v3r8FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, scrubWriteErr: scrubErr}
			wrappedDB.Store(w)
			return w, nil
		}

		dataDir := t.TempDir()
		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfg, DataDir: dataDir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		if err := st.Cache().RecordRetractedMessages(ctx, "room_general", []string{"msg_r8f3_pin_target"}); err != nil {
			t.Fatalf("RecordRetractedMessages: %v", err)
		}

		// Strictly isolate pin-only ReplyToMessageID mutation: ZERO draft, ZERO draftMeta, ZERO roomMessages.
		pinRef := "msg_r8f3_pin_target"
		st.mu.Lock()
		delete(st.roomDrafts, "room_general")
		delete(st.roomDraftMeta, "room_general")
		delete(st.roomMessages, "room_general")
		st.roomPins["room_general"] = []api.Message{
			{
				ID:               "msg_r8f3_pin_holder",
				RoomID:           "room_general",
				RawMessage:       "pinned survivor",
				ReplyToMessageID: &pinRef,
			},
		}
		st.mu.Unlock()

		db := wrappedDB.Load()
		if db == nil {
			t.Fatal("expected wrapped DB")
		}
		db.failAllScrubWrites.Store(true)

		var (
			notifyCount      atomic.Int32
			notifierLockFree atomic.Bool
		)
		st.SetNotifier(func() {
			notifyCount.Add(1)
			if st.messageDrainMu.TryLock() {
				st.messageDrainMu.Unlock()
				notifierLockFree.Store(true)
			}
		})

		if _, err := st.DrainMessageOutbox(ctx); err != nil {
			t.Fatalf("DrainMessageOutbox pin recovery: %v", err)
		}

		if got := db.scrubTxFailures.Load(); got < 1 {
			t.Fatalf("expected SQLite Transaction scrub failure to be injected, got %d tx failures", got)
		}
		if got := st.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("expected pending scrub retained after failed SQLite Transaction, got %d", got)
		}
		if rem, rErr := st.Cache().ListRetractedMessageIDs(ctx); rErr != nil || !slices.Contains(rem["room_general"], "msg_r8f3_pin_target") {
			t.Fatalf("expected SQLite retracted_messages retained while Transaction failed: (%+v, %v)", rem, rErr)
		}
		st.mu.RLock()
		gotPins := append([]api.Message(nil), st.roomPins["room_general"]...)
		st.mu.RUnlock()
		if len(gotPins) != 1 || gotPins[0].ReplyToMessageID != nil {
			t.Fatalf("expected live RAM pin ReplyToMessageID cleared, got %+v", gotPins)
		}
		if got := notifyCount.Load(); got < 1 {
			t.Fatal("V3-R8-F3/R9-F3 regression: pin-only ReplyTo RAM mutation emitted 0 notifications when SQLite Transaction failed")
		}
		if !notifierLockFree.Load() {
			t.Fatal("V3-R7-F1/R8-F3 regression: notifier ran while holding messageDrainMu")
		}
		assertNoFlatJSONFilesInCacheDir(t, dataDir)
	})

	t.Run("draft-reply-reference-only", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		scrubErr := errors.New("sqlite persistent transaction scrub failure")
		var wrappedDB atomic.Pointer[v3r8FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, scrubWriteErr: scrubErr}
			wrappedDB.Store(w)
			return w, nil
		}

		dataDir := t.TempDir()
		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfg, DataDir: dataDir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		st.SetDraftWithMetaFor(ctx, "room_general", "plain reply-only draft body", "msg_r8f3_draft_target", nil)
		if err := st.Cache().RecordRetractedMessages(ctx, "room_general", []string{"msg_r8f3_draft_target"}); err != nil {
			t.Fatalf("RecordRetractedMessages: %v", err)
		}

		// Strictly isolate draft-reply-only mutation: ZERO roomMessages, ZERO roomPins.
		st.mu.Lock()
		delete(st.roomMessages, "room_general")
		delete(st.roomPins, "room_general")
		st.mu.Unlock()

		if got := st.GetDraftMeta("room_general").ReplyToID; got != "msg_r8f3_draft_target" {
			t.Fatalf("expected hydrated draft ReplyToID before recovery, got %q", got)
		}

		db := wrappedDB.Load()
		if db == nil {
			t.Fatal("expected wrapped DB")
		}
		db.failAllScrubWrites.Store(true)

		var (
			notifyCount      atomic.Int32
			notifierLockFree atomic.Bool
		)
		st.SetNotifier(func() {
			notifyCount.Add(1)
			if st.messageDrainMu.TryLock() {
				st.messageDrainMu.Unlock()
				notifierLockFree.Store(true)
			}
		})

		if _, err := st.DrainMessageOutbox(ctx); err != nil {
			t.Fatalf("DrainMessageOutbox draft-reply recovery: %v", err)
		}

		if got := db.scrubTxFailures.Load(); got < 1 {
			t.Fatalf("expected SQLite Transaction scrub failure to be injected, got %d tx failures", got)
		}
		if got := st.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("expected pending scrub retained after failed SQLite Transaction, got %d", got)
		}
		if rem, rErr := st.Cache().ListRetractedMessageIDs(ctx); rErr != nil || !slices.Contains(rem["room_general"], "msg_r8f3_draft_target") {
			t.Fatalf("expected SQLite retracted_messages retained while Transaction failed: (%+v, %v)", rem, rErr)
		}
		if got := st.GetDraftMeta("room_general").ReplyToID; got != "" {
			t.Fatalf("expected live RAM draft ReplyToID cleared, got %q", got)
		}
		if got := st.GetDraft("room_general"); got != "plain reply-only draft body" {
			t.Fatalf("expected plain reply-only draft body preserved, got %q", got)
		}
		if got := notifyCount.Load(); got < 1 {
			t.Fatal("V3-R8-F3/R9-F3 regression: draft-reply-only RAM mutation emitted 0 notifications when SQLite Transaction failed")
		}
		if !notifierLockFree.Load() {
			t.Fatal("V3-R7-F1/R8-F3 regression: notifier ran while holding messageDrainMu")
		}
		assertNoFlatJSONFilesInCacheDir(t, dataDir)
	})
}

func TestV3R9_2HydrateFromCacheHonorsConcurrentClearDraftIfSeq(t *testing.T) {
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

	st1.SetDraftWithMetaFor(ctx, "room_general", "persisted draft to clear concurrently", "msg_reply_r9f2", nil)
	draftsSeeded, err := st1.Cache().ListRoomDraftMeta(ctx)
	if err != nil || draftsSeeded["room_general"] == "" {
		t.Fatalf("expected seeded draft in SQLite, got drafts=%+v err=%v", draftsSeeded, err)
	}
	st1.Close()

	draftReadEntered := make(chan struct{})
	releaseDraftRead := make(chan struct{})
	freeDraftRead := sync.OnceFunc(func() { close(releaseDraftRead) })
	t.Cleanup(freeDraftRead)

	opener2 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r8FaultDB{
			DB:               db,
			draftReadEntered: draftReadEntered,
			releaseDraftRead: releaseDraftRead,
		}
		w.armDraftReadPause.Store(true)
		return w, nil
	}

	cfg2 := config.NewStore(prefsBackend, secretsBackend)
	st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: opener2})
	t.Cleanup(st2.Close)

	loginDone := make(chan error, 1)
	go func() {
		_, lErr := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
		loginDone <- lErr
	}()

	select {
	case <-draftReadEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for hydrateFromCache ListRoomDraftMeta pause")
	}

	clearDone := make(chan struct{})
	go func() {
		defer close(clearDone)
		st2.ClearDraftIfSeq("room_general", 0)
	}()

	deadline := time.Now().Add(3 * time.Second)
	for st2.DraftSeq("room_general") == 0 {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for ClearDraftIfSeq to bump roomDraftSeq")
		}
		time.Sleep(time.Millisecond)
	}

	freeDraftRead()

	select {
	case lErr := <-loginDone:
		if lErr != nil {
			t.Fatalf("st2 LoginDirect: %v", lErr)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for st2 LoginDirect")
	}
	select {
	case <-clearDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for ClearDraftIfSeq completion")
	}
	waitInitialConnectSettled(t, ctx, st2)

	if got := st2.GetDraft("room_general"); got != "" {
		t.Fatalf("V3-R9-F2 regression: hydrateFromCache resurrected cleared RAM draft: %q", got)
	}
	if got := st2.GetDraftMeta("room_general"); got.ReplyToID != "" || len(got.InlineQuotes) != 0 {
		t.Fatalf("V3-R9-F2 regression: hydrateFromCache resurrected cleared RAM draftMeta: %+v", got)
	}
	draftsAfter, err := st2.Cache().ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta after clear: %v", err)
	}
	if raw := draftsAfter["room_general"]; raw != "" {
		t.Fatalf("V3-R9-F2 regression: hydrateFromCache caused cleared draft to be re-persisted to SQLite: %s", raw)
	}
}
