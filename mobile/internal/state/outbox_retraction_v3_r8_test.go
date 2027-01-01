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

func TestV3R8_1HydrationAndRetryOrderingNeverPublishStaleInferredDraftAfterRecovery(t *testing.T) {
	t.Parallel()

	t.Run("concurrent-hydration-racing-recovery", func(t *testing.T) {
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

		scope := st1.OutboxSession().Scope
		qInf := InlineQuote{
			MessageID:  "msg_r8f1_inf",
			Text:       "> Alice:\n> SECRET_R8F1_INF",
			SourceText: "> Alice:\n> SECRET_R8F1_INF",
		}
		st1.SetDraftWithMetaFor(ctx, "room_general", qInf.Text+"\n\nkeep r8f1 body", "", []InlineQuote{qInf})

		db1 := wrappedDB1.Load()
		if db1 == nil {
			t.Fatal("expected wrapped DB 1")
		}
		db1.failDraftWriteRemaining.Store(1)
		if ev := st1.applyPageRetractionsForSession(ctx, st1.OutboxSession(), "room_general", nil, []string{"msg_r8f1_inf"}, 10, false); ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError from injected draft write failure")
		}
		st1.Close()

		metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
		if _, statErr := os.Stat(metaPath); statErr != nil {
			t.Fatalf("expected seeded pending-meta.json: %v", statErr)
		}

		// Store 2 fails initial sidecar read during mount, then pauses hydrateFromCache
		// right after reading the stale pre-scrub SQLite draft (under cacheWriteMu.RLock)
		// while a concurrent recovery drain runs!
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

		var failRead atomic.Bool
		failRead.Store(true)
		readFault := errors.New("simulated EACCES on initial mount")

		cfg2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: opener2})
		t.Cleanup(st2.Close)
		st2.mu.Lock()
		st2.testReadSidecarFile = func(p string) ([]byte, error) {
			if failRead.Load() {
				return nil, readFault
			}
			return os.ReadFile(p)
		}
		st2.mu.Unlock()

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

		// Restore sidecar readability and trigger concurrent recovery drain while
		// hydrateFromCache holds the stale pre-scrub SQLite draft snapshot!
		failRead.Store(false)
		drainDone := make(chan error, 1)
		go func() {
			_, dErr := st2.DrainMessageOutbox(ctx)
			drainDone <- dErr
		}()

		// Give recovery goroutine a moment to read the sidecar and contend on cacheWriteMu.
		time.Sleep(25 * time.Millisecond)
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
		case dErr := <-drainDone:
			if dErr != nil {
				t.Fatalf("st2 DrainMessageOutbox: %v", dErr)
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for st2 DrainMessageOutbox")
		}
		waitInitialConnectSettled(t, ctx, st2)

		if _, statErr := os.Stat(metaPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected pending-meta.json deleted after recovery, statErr=%v", statErr)
		}
		if got := st2.GetDraft("room_general"); strings.Contains(got, "SECRET_R8F1_INF") || !strings.Contains(got, "keep r8f1 body") {
			t.Fatalf("V3-R8-F1 regression: concurrent hydration published stale inferred draft after sidecar deletion: %q", got)
		}
		if got := st2.GetDraftMeta("room_general").InlineQuotes; len(got) != 0 {
			t.Fatalf("V3-R8-F1 regression: concurrent hydration published stale inline quote meta after sidecar deletion: %+v", got)
		}
		draftsSQLite, err := st2.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta st2: %v", err)
		}
		if strings.Contains(draftsSQLite["room_general"], "SECRET_R8F1_INF") {
			t.Fatalf("SQLite room_draft_meta retained inferred quote: %s", draftsSQLite["room_general"])
		}

		// Ensure inferred ID was NOT promoted into confirmed s.retractedMessages.
		st2.mu.Lock()
		filtered := st2.filterPageMessagesLocked("room_general", api.MessagePage{
			SnapshotRoomSeq: 20,
			Items:           []api.Message{{ID: "msg_r8f1_inf", RoomID: "room_general", RawMessage: "live on newer page"}},
		})
		st2.mu.Unlock()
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

		scope := st1.OutboxSession().Scope
		qInf := InlineQuote{
			MessageID:  "msg_r8f1_retry_inf",
			Text:       "> Alice:\n> SECRET_R8F1_RETRY",
			SourceText: "> Alice:\n> SECRET_R8F1_RETRY",
		}
		st1.SetDraftWithMetaFor(ctx, "room_general", qInf.Text+"\n\nkeep r8f1 retry", "", []InlineQuote{qInf})

		db1 := wrappedDB1.Load()
		if db1 == nil {
			t.Fatal("expected wrapped DB 1")
		}
		db1.failDraftWriteRemaining.Store(1)
		if ev := st1.applyPageRetractionsForSession(ctx, st1.OutboxSession(), "room_general", nil, []string{"msg_r8f1_retry_inf"}, 10, false); ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError from injected draft write failure")
		}
		st1.Close()

		// Store 2 fails SQLite room_draft_meta write during mount reconciliation so
		// sidecar stays loaded+pending while hydrateFromCache restores drafts, then
		// succeeds on clean retry!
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

		metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
		if _, statErr := os.Stat(metaPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected pending-meta.json deleted after clean retry, statErr=%v", statErr)
		}
		if got := st2.GetDraft("room_general"); strings.Contains(got, "SECRET_R8F1_RETRY") || !strings.Contains(got, "keep r8f1 retry") {
			t.Fatalf("V3-R8-F1 regression: RAM GetDraft retained inferred quote after clean retry: %q", got)
		}
		if got := st2.GetDraftMeta("room_general").InlineQuotes; len(got) != 0 {
			t.Fatalf("V3-R8-F1 regression: RAM GetDraftMeta retained inferred inline quote after clean retry: %+v", got)
		}
		draftsSQLite, err := st2.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta st2: %v", err)
		}
		if strings.Contains(draftsSQLite["room_general"], "SECRET_R8F1_RETRY") {
			t.Fatalf("SQLite room_draft_meta retained inferred quote after clean retry: %s", draftsSQLite["room_general"])
		}
	})
}

func TestV3R8_2BiometricUnlockFailedRereadInvalidatesReadinessAndRetainsCorruptSidecar(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		suffix  string
		content []byte
	}{
		{name: "zero-byte-meta-after-biometric-lock", suffix: ".pending-meta.json", content: []byte{}},
		{name: "whitespace-scrubs-after-biometric-lock", suffix: ".pending-scrubs.json", content: []byte("  \n\t ")},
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

			// Scope is now ALREADY loaded (both loaded flags == true).
			scope := st.OutboxSession().Scope
			st.SetOnline(false)
			if _, err := st.SendMessage(ctx, "room_general", "biometric unlock corrupt sidecar payload", nil, nil); err != nil {
				t.Fatalf("offline SendMessage: %v", err)
			}

			// Lock biometrically, corrupt/truncate sidecar on disk while locked, then unlock.
			st.SetBiometricLocked(true)
			corruptPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+tc.suffix)
			if err := os.MkdirAll(filepath.Dir(corruptPath), 0o700); err != nil {
				t.Fatalf("MkdirAll: %v", err)
			}
			if err := os.WriteFile(corruptPath, tc.content, 0o600); err != nil {
				t.Fatalf("WriteFile corrupt sidecar: %v", err)
			}

			st.SetBiometricLocked(false)
			if _, statErr := os.Stat(corruptPath); statErr != nil {
				t.Fatalf("V3-R8-F2 regression: biometric unlock deleted corrupted %s: %v", tc.suffix, statErr)
			}

			// Bring online and trigger drain: MUST fail closed with 0 POSTs and retain corrupt sidecar!
			st.SetOnline(true)
			sent, drainErr := st.DrainMessageOutbox(ctx)
			if sent != 0 || drainErr == nil {
				t.Fatalf("V3-R8-F2 regression: drain after failed biometric reread did not fail closed (sent=%d err=%v)", sent, drainErr)
			}
			if got := postCount.Load(); got != 0 {
				t.Fatalf("V3-R8-F2 regression: reconnect/drain issued POST despite corrupted %s: postCount=%d", tc.suffix, got)
			}
			if _, statErr := os.Stat(corruptPath); statErr != nil {
				t.Fatalf("V3-R8-F2 regression: corrupted %s was deleted after drain: %v", tc.suffix, statErr)
			}
		})
	}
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
		st1.Close()

		sidecarPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
		rawScrub, _ := json.Marshal(map[string][]string{"room_general": {"msg_r8f3_msg_target"}})
		if err := os.WriteFile(sidecarPath, rawScrub, 0o600); err != nil {
			t.Fatalf("WriteFile sidecar: %v", err)
		}

		scrubErr := errors.New("sqlite persistent transaction scrub failure")
		var wrappedDB2 atomic.Pointer[v3r8FaultDB]
		opener2 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, scrubWriteErr: scrubErr}
			wrappedDB2.Store(w)
			return w, nil
		}

		var failRead atomic.Bool
		failRead.Store(true)
		cfg2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: opener2})
		t.Cleanup(st2.Close)
		st2.mu.Lock()
		st2.testReadSidecarFile = func(p string) ([]byte, error) {
			if failRead.Load() {
				return nil, errors.New("initial EACCES")
			}
			return os.ReadFile(p)
		}
		st2.mu.Unlock()

		if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect st2: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st2)

		// Strictly isolate message-only ReplyToMessageID mutation: ZERO draft, ZERO draftMeta, ZERO pins.
		replyID := "msg_r8f3_msg_target"
		st2.mu.Lock()
		delete(st2.roomDrafts, "room_general")
		delete(st2.roomDraftMeta, "room_general")
		delete(st2.roomPins, "room_general")
		st2.roomMessages["room_general"] = []api.Message{
			{ID: "msg_r8f3_holder", RoomID: "room_general", RawMessage: "plain survivor", ReplyToMessageID: &replyID},
		}
		st2.mu.Unlock()

		db2 := wrappedDB2.Load()
		if db2 == nil {
			t.Fatal("expected wrapped DB 2")
		}
		db2.failAllScrubWrites.Store(true)

		var (
			notifyCount      atomic.Int32
			notifierLockFree atomic.Bool
		)
		st2.SetNotifier(func() {
			notifyCount.Add(1)
			if st2.messageDrainMu.TryLock() {
				st2.messageDrainMu.Unlock()
				notifierLockFree.Store(true)
			}
		})

		failRead.Store(false)
		if _, err := st2.DrainMessageOutbox(ctx); err != nil {
			t.Fatalf("DrainMessageOutbox message-reply recovery: %v", err)
		}

		if got := db2.scrubTxFailures.Load(); got < 1 {
			t.Fatalf("expected SQLite Transaction scrub failure to be injected, got %d tx failures", got)
		}
		if got := st2.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("expected pending scrub retained after failed SQLite Transaction, got %d", got)
		}
		if _, statErr := os.Stat(sidecarPath); statErr != nil {
			t.Fatalf("expected sidecar retained while SQLite Transaction failed: %v", statErr)
		}
		st2.mu.RLock()
		gotMsgs := append([]api.Message(nil), st2.roomMessages["room_general"]...)
		st2.mu.RUnlock()
		if len(gotMsgs) != 1 || gotMsgs[0].ReplyToMessageID != nil {
			t.Fatalf("expected live RAM message ReplyToMessageID cleared, got %+v", gotMsgs)
		}
		if got := notifyCount.Load(); got < 1 {
			t.Fatal("V3-R8-F3/R9-F3 regression: message-only ReplyTo RAM mutation emitted 0 notifications when SQLite Transaction failed")
		}
		if !notifierLockFree.Load() {
			t.Fatal("V3-R7-F1/R8-F3 regression: notifier ran while holding messageDrainMu")
		}
	})

	t.Run("pin-reference-only", func(t *testing.T) {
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
		st1.Close()

		sidecarPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
		rawScrub, _ := json.Marshal(map[string][]string{"room_general": {"msg_r8f3_pin_target"}})
		if err := os.WriteFile(sidecarPath, rawScrub, 0o600); err != nil {
			t.Fatalf("WriteFile sidecar: %v", err)
		}

		scrubErr := errors.New("sqlite persistent transaction scrub failure")
		var wrappedDB2 atomic.Pointer[v3r8FaultDB]
		opener2 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, scrubWriteErr: scrubErr}
			wrappedDB2.Store(w)
			return w, nil
		}

		var failRead atomic.Bool
		failRead.Store(true)
		cfg2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: opener2})
		t.Cleanup(st2.Close)
		st2.mu.Lock()
		st2.testReadSidecarFile = func(p string) ([]byte, error) {
			if failRead.Load() {
				return nil, errors.New("initial EACCES")
			}
			return os.ReadFile(p)
		}
		st2.mu.Unlock()

		if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect st2: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st2)

		// Strictly isolate pin-only ReplyToMessageID mutation: ZERO draft, ZERO draftMeta, ZERO roomMessages.
		pinRef := "msg_r8f3_pin_target"
		st2.mu.Lock()
		delete(st2.roomDrafts, "room_general")
		delete(st2.roomDraftMeta, "room_general")
		delete(st2.roomMessages, "room_general")
		st2.roomPins["room_general"] = []api.Message{
			{
				ID:               "msg_r8f3_pin_holder",
				RoomID:           "room_general",
				RawMessage:       "pinned survivor",
				ReplyToMessageID: &pinRef,
			},
		}
		st2.mu.Unlock()

		db2 := wrappedDB2.Load()
		if db2 == nil {
			t.Fatal("expected wrapped DB 2")
		}
		db2.failAllScrubWrites.Store(true)

		var (
			notifyCount      atomic.Int32
			notifierLockFree atomic.Bool
		)
		st2.SetNotifier(func() {
			notifyCount.Add(1)
			if st2.messageDrainMu.TryLock() {
				st2.messageDrainMu.Unlock()
				notifierLockFree.Store(true)
			}
		})

		failRead.Store(false)
		if _, err := st2.DrainMessageOutbox(ctx); err != nil {
			t.Fatalf("DrainMessageOutbox pin recovery: %v", err)
		}

		if got := db2.scrubTxFailures.Load(); got < 1 {
			t.Fatalf("expected SQLite Transaction scrub failure to be injected, got %d tx failures", got)
		}
		if got := st2.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("expected pending scrub retained after failed SQLite Transaction, got %d", got)
		}
		if _, statErr := os.Stat(sidecarPath); statErr != nil {
			t.Fatalf("expected sidecar retained while SQLite Transaction failed: %v", statErr)
		}
		st2.mu.RLock()
		gotPins := append([]api.Message(nil), st2.roomPins["room_general"]...)
		st2.mu.RUnlock()
		if len(gotPins) != 1 || gotPins[0].ReplyToMessageID != nil {
			t.Fatalf("expected live RAM pin ReplyToMessageID cleared, got %+v", gotPins)
		}
		if got := notifyCount.Load(); got < 1 {
			t.Fatal("V3-R8-F3/R9-F3 regression: pin-only ReplyTo RAM mutation emitted 0 notifications when SQLite Transaction failed")
		}
		if !notifierLockFree.Load() {
			t.Fatal("V3-R7-F1/R8-F3 regression: notifier ran while holding messageDrainMu")
		}
	})

	t.Run("draft-reply-reference-only", func(t *testing.T) {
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
		// Draft references msg_r8f3_draft_target ONLY via ReplyToID (plain body unchanged).
		st1.SetDraftWithMetaFor(ctx, "room_general", "plain reply-only draft body", "msg_r8f3_draft_target", nil)
		st1.Close()

		sidecarPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
		rawScrub, _ := json.Marshal(map[string][]string{"room_general": {"msg_r8f3_draft_target"}})
		if err := os.WriteFile(sidecarPath, rawScrub, 0o600); err != nil {
			t.Fatalf("WriteFile sidecar: %v", err)
		}

		scrubErr := errors.New("sqlite persistent transaction scrub failure")
		var wrappedDB2 atomic.Pointer[v3r8FaultDB]
		opener2 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r8FaultDB{DB: db, scrubWriteErr: scrubErr}
			wrappedDB2.Store(w)
			return w, nil
		}

		var failRead atomic.Bool
		failRead.Store(true)
		cfg2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: opener2})
		t.Cleanup(st2.Close)
		st2.mu.Lock()
		st2.testReadSidecarFile = func(p string) ([]byte, error) {
			if failRead.Load() {
				return nil, errors.New("initial EACCES")
			}
			return os.ReadFile(p)
		}
		st2.mu.Unlock()

		if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect st2: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st2)

		// Strictly isolate draft-reply-only mutation: ZERO roomMessages, ZERO roomPins.
		st2.mu.Lock()
		delete(st2.roomMessages, "room_general")
		delete(st2.roomPins, "room_general")
		st2.mu.Unlock()

		if got := st2.GetDraftMeta("room_general").ReplyToID; got != "msg_r8f3_draft_target" {
			t.Fatalf("expected hydrated draft ReplyToID before recovery, got %q", got)
		}

		db2 := wrappedDB2.Load()
		if db2 == nil {
			t.Fatal("expected wrapped DB 2")
		}
		db2.failAllScrubWrites.Store(true)

		var (
			notifyCount      atomic.Int32
			notifierLockFree atomic.Bool
		)
		st2.SetNotifier(func() {
			notifyCount.Add(1)
			if st2.messageDrainMu.TryLock() {
				st2.messageDrainMu.Unlock()
				notifierLockFree.Store(true)
			}
		})

		failRead.Store(false)
		if _, err := st2.DrainMessageOutbox(ctx); err != nil {
			t.Fatalf("DrainMessageOutbox draft-reply recovery: %v", err)
		}

		if got := db2.scrubTxFailures.Load(); got < 1 {
			t.Fatalf("expected SQLite Transaction scrub failure to be injected, got %d tx failures", got)
		}
		if got := st2.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("expected pending scrub retained after failed SQLite Transaction, got %d", got)
		}
		if _, statErr := os.Stat(sidecarPath); statErr != nil {
			t.Fatalf("expected sidecar retained while SQLite Transaction failed: %v", statErr)
		}
		if got := st2.GetDraft("room_general"); got != "plain reply-only draft body" {
			t.Fatalf("expected plain draft body preserved, got %q", got)
		}
		if got := st2.GetDraftMeta("room_general").ReplyToID; got != "" {
			t.Fatalf("expected draft ReplyToID cleared in live RAM, got %q", got)
		}
		if got := notifyCount.Load(); got < 1 {
			t.Fatal("V3-R8-F3/R9-F3 regression: draft-reply-only RAM mutation emitted 0 notifications when SQLite Transaction failed")
		}
		if !notifierLockFree.Load() {
			t.Fatal("V3-R7-F1/R8-F3 regression: notifier ran while holding messageDrainMu")
		}
	})
}
