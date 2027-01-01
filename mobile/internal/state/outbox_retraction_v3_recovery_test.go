package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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
	failRetractedRead       atomic.Bool
	failOutboxUpdate        atomic.Bool
	scrubTxFailures         atomic.Int32
	draftWriteErr           error
	scrubWriteErr           error
	retractedReadErr        error
	outboxUpdateErr         error
}

func (d *v3r8FaultDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if d.failRetractedRead.Load() && strings.Contains(sql, "FROM retracted_messages") {
		return cache.Rows{}, d.retractedReadErr
	}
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
	if d.failOutboxUpdate.Load() && strings.Contains(sql, "UPDATE outbox_queue SET payload_json") {
		return d.outboxUpdateErr
	}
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

func TestV4R2_1HydrateFromCacheFailsClosedOnTombstoneReadError(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		seedDraft      string
		wantCleanDraft string
	}{
		{
			name:           "mixed-draft-recovers-surviving-text-on-same-store",
			seedDraft:      "> Alice:\n> SECRET_V4R2_1\n\nkeep clean draft v4r2_1",
			wantCleanDraft: "keep clean draft v4r2_1",
		},
		{
			name:           "quote-only-draft-stays-empty-after-recovery",
			seedDraft:      "> Alice:\n> SECRET_V4R2_1",
			wantCleanDraft: "",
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

			q := InlineQuote{
				MessageID:  "msg_v4r2_1",
				Text:       "> Alice:\n> SECRET_V4R2_1",
				SourceText: "> Alice:\n> SECRET_V4R2_1",
			}
			st1.SetDraftWithMetaFor(ctx, "room_general", tc.seedDraft, "msg_v4r2_1", []InlineQuote{q})
			if err := st1.Cache().RecordRetractedMessages(ctx, "room_general", []string{"msg_v4r2_1"}); err != nil {
				t.Fatalf("RecordRetractedMessages st1: %v", err)
			}
			st1.Close()
			assertNoFlatJSONFilesInCacheDir(t, dataDir)

			// Cold store 2 injects a transient SELECT ... FROM retracted_messages error during hydrateFromCache.
			readErr := errors.New("sqlite transient retracted_messages read failure")
			var wrappedDB2 atomic.Pointer[v3r8FaultDB]
			opener2 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
				db, oErr := baseOpener(oCtx, path, busyTimeout)
				if oErr != nil {
					return nil, oErr
				}
				w := &v3r8FaultDB{DB: db, retractedReadErr: readErr}
				w.failRetractedRead.Store(true)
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

			// While retracted_messages read failed, hydrateFromCache MUST fail closed and NOT expose withdrawn draft text or metadata.
			if got := st2.GetDraft("room_general"); got != "" {
				t.Fatalf("V4-R2-F1 regression: hydrateFromCache leaked unscrubbed draft into RAM on tombstone read error: %q", got)
			}
			if got := st2.GetDraftMeta("room_general"); got.ReplyToID != "" || len(got.InlineQuotes) != 0 {
				t.Fatalf("V4-R2-F1 regression: hydrateFromCache leaked unscrubbed draftMeta into RAM on tombstone read error: %+v", got)
			}

			// Clear read error on the SAME store and trigger recovery via RefreshActiveHost.
			db2 := wrappedDB2.Load()
			if db2 == nil {
				t.Fatal("expected wrapped DB 2")
			}
			db2.failRetractedRead.Store(false)
			if err := st2.RefreshActiveHost(ctx); err != nil {
				t.Fatalf("RefreshActiveHost after tombstone readability restored: %v", err)
			}

			gotDraft := st2.GetDraft("room_general")
			if strings.Contains(gotDraft, "SECRET_V4R2_1") {
				t.Fatalf("V4-R2-F1 regression: recovered RAM draft still contains withdrawn quote: %q", gotDraft)
			}
			if gotDraft != tc.wantCleanDraft {
				t.Fatalf("recovered RAM draft = %q, want %q", gotDraft, tc.wantCleanDraft)
			}
			if gotMeta := st2.GetDraftMeta("room_general"); gotMeta.ReplyToID != "" || len(gotMeta.InlineQuotes) != 0 {
				t.Fatalf("expected clean recovered RAM draftMeta, got %+v", gotMeta)
			}
			draftsSQLite, err := st2.Cache().ListRoomDraftMeta(ctx)
			if err != nil {
				t.Fatalf("ListRoomDraftMeta after recovery: %v", err)
			}
			if strings.Contains(draftsSQLite["room_general"], "SECRET_V4R2_1") || strings.Contains(draftsSQLite["room_general"], "msg_v4r2_1") {
				t.Fatalf("SQLite room_draft_meta retained withdrawn reference after recovery: %s", draftsSQLite["room_general"])
			}
			if rem, rErr := st2.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
				t.Fatalf("expected SQLite retracted_messages drained to 0 after recovery, got (%+v, %v)", rem, rErr)
			}
			assertNoFlatJSONFilesInCacheDir(t, dataDir)
		})
	}
}

func TestV4R2_2LargeBatch513ConfirmedPendingIDsNeverLeakIntoOutboxPost(t *testing.T) {
	t.Parallel()

	t.Run("same-store-513-pending-ids-under-update-and-tx-faults", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var (
			postedMu   sync.Mutex
			postedReqs []api.CreateMessageRequest
		)
		origHandler := srv.Server.Config.Handler
		srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				if raw, rErr := io.ReadAll(r.Body); rErr == nil {
					var req api.CreateMessageRequest
					_ = json.Unmarshal(raw, &req)
					postedMu.Lock()
					postedReqs = append(postedReqs, req)
					postedMu.Unlock()
					r.Body = io.NopCloser(strings.NewReader(string(raw)))
				}
			}
			origHandler.ServeHTTP(w, r)
		})

		updateErr := errors.New("sqlite outbox payload update failed")
		scrubErr := errors.New("sqlite scrub transaction failed")
		var wrappedDB atomic.Pointer[v3r8FaultDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, outboxUpdateErr: updateErr, scrubWriteErr: scrubErr}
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

		const totalIDs = maxRetractedPerRoom + 1
		batch := make([]string, totalIDs)
		for i := range totalIDs {
			batch[i] = fmt.Sprintf("msg_v4r2_batch_%04d", i+1)
		}
		headID := batch[0] // Earliest ID that a naive 512 FIFO would evict!

		// Queue offline message referencing confirmed withdrawn context ID #1 (no inline quotes, so no preflight GET).
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", "reply referencing earliest batch context", &headID, nil, SendMessageOptions{}); err != nil {
			t.Fatalf("offline SendMessageWithOptions: %v", err)
		}

		db := wrappedDB.Load()
		if db == nil {
			t.Fatal("expected wrapped DB")
		}
		// Fail BOTH outbox payload UPDATE and scrub Transaction!
		db.failOutboxUpdate.Store(true)
		db.failAllScrubWrites.Store(true)

		ev := st.RetractRoomMessages(ctx, "room_general", batch)
		if ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError when both UPDATE and Transaction fail")
		}
		if got := st.PendingCacheScrubCount(); got != totalIDs {
			t.Fatalf("expected %d pending scrubs retained, got %d", totalIDs, got)
		}

		// Online drain while BOTH faults persist MUST fail closed with 0 POSTs (never leaking headID!).
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()
		sent1, err1 := st.DrainMessageOutbox(ctx)
		if sent1 != 0 || err1 == nil {
			t.Fatalf("V4-R2-F2 regression: drain under failed UPDATE+Transaction did not fail closed: sent=%d err=%v", sent1, err1)
		}
		postedMu.Lock()
		postCountWhileFaulted := len(postedReqs)
		postedMu.Unlock()
		if postCountWhileFaulted != 0 {
			t.Fatalf("V4-R2-F2 regression: 513-ID FIFO eviction allowed wire POST carrying confirmed withdrawn context ID %q: posts=%+v", headID, postedReqs)
		}

		// Clear ALL SQLite faults and drain: context ID #1 MUST be stripped before POST and all 513 tombstones drained cleanly.
		db.failOutboxUpdate.Store(false)
		db.failAllScrubWrites.Store(false)
		sent2, err2 := st.DrainMessageOutbox(ctx)
		if sent2 != 1 || err2 != nil {
			t.Fatalf("expected clean post-recovery drain (sent=1, err=nil), got sent=%d err=%v", sent2, err2)
		}
		postedMu.Lock()
		finalPosts := append([]api.CreateMessageRequest(nil), postedReqs...)
		postedMu.Unlock()
		if len(finalPosts) != 1 {
			t.Fatalf("expected 1 sanitized POST after recovery, got %d (%+v)", len(finalPosts), finalPosts)
		}
		if slices.Contains(finalPosts[0].ContextMessageIDs, headID) {
			t.Fatalf("V4-R2-F2 regression: post-recovery wire POST still contained withdrawn context ID %q: %+v", headID, finalPosts[0])
		}
		if got := st.PendingCacheScrubCount(); got != 0 {
			t.Fatalf("expected 0 pending scrubs after recovery, got %d", got)
		}
		if rem, rErr := st.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
			t.Fatalf("expected SQLite retracted_messages drained to 0 after recovery, got (%+v, %v)", rem, rErr)
		}
		assertNoFlatJSONFilesInCacheDir(t, dataDir)
	})

	t.Run("restart-513-sqlite-tombstones-under-tx-and-update-faults", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var (
			postedMu   sync.Mutex
			postedReqs []api.CreateMessageRequest
		)
		origHandler := srv.Server.Config.Handler
		srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				if raw, rErr := io.ReadAll(r.Body); rErr == nil {
					var req api.CreateMessageRequest
					_ = json.Unmarshal(raw, &req)
					postedMu.Lock()
					postedReqs = append(postedReqs, req)
					postedMu.Unlock()
					r.Body = io.NopCloser(strings.NewReader(string(raw)))
				}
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

		const totalIDs = maxRetractedPerRoom + 1
		batch := make([]string, totalIDs)
		for i := range totalIDs {
			batch[i] = fmt.Sprintf("msg_v4r2_restart_%04d", i+1)
		}
		headID := batch[0]

		st1.mu.Lock()
		st1.online = false
		st1.mu.Unlock()
		if _, err := st1.SendMessageWithOptions(ctx, "room_general", "restart reply referencing earliest context", &headID, nil, SendMessageOptions{}); err != nil {
			t.Fatalf("offline SendMessageWithOptions st1: %v", err)
		}
		if err := st1.Cache().RecordRetractedMessages(ctx, "room_general", batch); err != nil {
			t.Fatalf("RecordRetractedMessages 513 IDs: %v", err)
		}
		st1.Close()

		// Cold store 2 starts with BOTH Transaction and outbox UPDATE failing.
		updateErr := errors.New("sqlite outbox update failed on restart")
		scrubErr := errors.New("sqlite scrub transaction failed on restart")
		var wrappedDB2 atomic.Pointer[v3r8FaultDB]
		opener2 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, outboxUpdateErr: updateErr, scrubWriteErr: scrubErr}
			w.failOutboxUpdate.Store(true)
			w.failAllScrubWrites.Store(true)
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

		sent1, err1 := st2.DrainMessageOutbox(ctx)
		if sent1 != 0 || err1 == nil {
			t.Fatalf("V4-R2-F2 restart regression: drain did not fail closed under UPDATE+Transaction faults: sent=%d err=%v", sent1, err1)
		}
		postedMu.Lock()
		postsWhileFaulted := len(postedReqs)
		postedMu.Unlock()
		if postsWhileFaulted != 0 {
			t.Fatalf("V4-R2-F2 restart regression: wire POST leaked withdrawn context ID %q: %+v", headID, postedReqs)
		}

		// Clear faults: context ID #1 is stripped before POST and all 513 SQLite tombstones clean up.
		db2 := wrappedDB2.Load()
		if db2 == nil {
			t.Fatal("expected wrapped DB 2")
		}
		db2.failOutboxUpdate.Store(false)
		db2.failAllScrubWrites.Store(false)
		sent2, err2 := st2.DrainMessageOutbox(ctx)
		if sent2 != 1 || err2 != nil {
			t.Fatalf("expected clean post-recovery restart drain, got sent=%d err=%v", sent2, err2)
		}
		postedMu.Lock()
		finalPosts := append([]api.CreateMessageRequest(nil), postedReqs...)
		postedMu.Unlock()
		if len(finalPosts) != 1 || slices.Contains(finalPosts[0].ContextMessageIDs, headID) {
			t.Fatalf("V4-R2-F2 restart regression: unexpected POSTs after recovery: %+v", finalPosts)
		}
		if rem, rErr := st2.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
			t.Fatalf("expected SQLite retracted_messages drained to 0 after restart recovery, got (%+v, %v)", rem, rErr)
		}
		assertNoFlatJSONFilesInCacheDir(t, dataDir)
	})
}

func TestV4R2_3RecoveryOnlyTombstoneAckUpdatesCacheStatsOutboxToZero(t *testing.T) {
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

	dataDir := t.TempDir()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfg, DataDir: dataDir, CacheOpener: cache.NewFastTestOpener()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	// Enqueue a quote-only offline message referencing msg_v4r2_3 -> CacheStats.Outbox == 1.
	q := InlineQuote{
		MessageID:  "msg_v4r2_3",
		Text:       "> Alice:\n> SECRET_V4R2_3",
		SourceText: "> Alice:\n> SECRET_V4R2_3",
	}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", q.Text, nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{q},
	}); err != nil {
		t.Fatalf("offline SendMessageWithOptions: %v", err)
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 1 {
		t.Fatalf("expected pre-recovery CacheStats.Outbox=1, got %d", got)
	}

	// Seed durable tombstone directly in SQLite retracted_messages so recovery inside
	// DrainMessageOutbox ACK-deletes the quote-only outbox row BEFORE the send loop!
	if err := st.Cache().RecordRetractedMessages(ctx, "room_general", []string{"msg_v4r2_3"}); err != nil {
		t.Fatalf("RecordRetractedMessages: %v", err)
	}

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

	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 0 || drainErr != nil {
		t.Fatalf("expected recovery-only drain (sent=0, err=nil), got sent=%d err=%v", sent, drainErr)
	}
	if got := postCount.Load(); got != 0 {
		t.Fatalf("expected 0 wire POSTs for quote-only withdrawn row, got %d", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("expected 0 SQLite outbox rows after recovery-only drop, got rows=%+v err=%v", rowsAfter, err)
	}
	if rem, rErr := st.Cache().ListRetractedMessageIDs(ctx); rErr != nil || len(rem) != 0 {
		t.Fatalf("expected SQLite retracted_messages drained to 0, got (%+v, %v)", rem, rErr)
	}
	if got := st.Snapshot().CacheStats.Outbox; got != 0 {
		t.Fatalf("V4-R2-F3 regression: recovery-only tombstone ACK left CacheStats.Outbox=%d with 0 SQLite rows, want 0", got)
	}
	if notifyCount.Load() < 1 || !notifierLockFree.Load() {
		t.Fatalf("expected unlocked notification after recovery-only ACK (count=%d lockFree=%v)", notifyCount.Load(), notifierLockFree.Load())
	}
	assertNoFlatJSONFilesInCacheDir(t, dataDir)
}
