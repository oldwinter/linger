package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

			// Go offline in generation G1.
			st.SetOnline(false)

			dbWrapper := wrappedDB.Load()
			if dbWrapper == nil {
				t.Fatal("expected wrapped DB")
			}
			dbWrapper.armStatsPause.Store(true)

			// Enqueue first offline item (Quick Ask or Emergency Handoff); its refresh*Count
			// reads cs.Stats == 1 and pauses right before acquiring s.mu.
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

			// Advance generation / enqueue a 2nd offline message -> Outbox count becomes 2.
			st.mu.Lock()
			st.advanceWorkspaceLocked()
			st.mu.Unlock()
			if _, err := st.SendMessage(ctx, "room_general", "second offline message in newer gen", nil, nil); err != nil {
				t.Fatalf("second offline SendMessage: %v", err)
			}
			if got := st.Snapshot().CacheStats.Outbox; got != 2 {
				t.Fatalf("expected Outbox=2 after second offline enqueue, got %d", got)
			}

			// Release stale G1 refreshQuickAskCount/refreshEdgeHandoffCount (which read Outbox=1).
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
				// 1st POST (nested, attempt 4) and 2nd POST (outer, attempt 5) return 503.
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
	// Seed 3 prior attempts so outer drain loads item.Attempts==3, nested bumps 3->4,
	// and outer POST is the 5th attempt!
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
			// Nested drain runs POST #1 (503) and bumps SQLite attempts 3 -> 4.
			_, _ = st.DrainMessageOutbox(ctx)
			// Arm a single transient GetOutboxItem failure for outer recordOutboxItemFailure
			// right after outer POST #2 (503) fails!
			// Next GetOutboxItem calls in outer drain:
			//   1: checkAndDropExhaustedOutboxItem
			//   2: scrubOutboxPayloadBeforeSend (next preflight round)
			//   3: prepareOutboxWALBeforePost
			//   4: recordOutboxItemFailure (5th attempt accounting!)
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

	// Disarm lookup fault; SQLite attempts MUST already be >= 5 so follow-up drain
	// drops the exhausted row with ZERO 6th POST!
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

		// Build a 513-ID batch (> maxRetractedPerRoom == 512) where the 513th ID is quoted in room_draft_meta.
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
		// Fail room_draft_meta write during Phase 2 so all 513 IDs enter pendingCacheScrubs + sidecar.
		dbWrapper.failDraftWriteRemaining.Store(1)

		ev := st.RetractRoomMessages(ctx, "room_general", batch)
		if ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError from injected room_draft_meta failure")
		}
		if got := st.PendingCacheScrubCount(); got != totalIDs {
			t.Fatalf("V3-R4-F3 regression: pendingCacheScrubs truncated large batch: got %d want %d", got, totalIDs)
		}

		// Close store (leaving SQLite room_draft_meta unscrubbed) and reopen brand-new AppStore with healthy SQLite.
		st.Close()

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
		qBio := InlineQuote{
			MessageID:  "msg_bio_r4f3",
			Text:       "> Alice:\n> SECRET_BIO_R4F3",
			SourceText: "> Alice:\n> SECRET_BIO_R4F3",
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qBio.Text+"\n\nkeep bio draft", "", []InlineQuote{qBio})

		// Also enqueue an offline message quoting msg_bio_r4f3, then fail room_draft_meta write during retraction.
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

		// Lock biometrically right between Phase 1 and Phase 2 so Phase 2 aborts!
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

		// Sidecar file MUST already exist on disk while locked!
		pendingPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
		rawPending, readErr := os.ReadFile(pendingPath)
		if readErr != nil || !strings.Contains(string(rawPending), "msg_bio_r4f3") {
			t.Fatalf("V3-R4-F3 regression: SetBiometricLocked(true) did not preserve pending scrubs on disk: err=%v raw=%s", readErr, string(rawPending))
		}

		// Clear fault and unlock biometrically while STILL offline: must immediately reconcile and scrub SQLite!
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
	})
}
