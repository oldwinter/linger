package state

import (
	"context"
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

func TestV3R5_1ColdBiometricLockNeverDeletesUnreadPendingScrubsSidecar(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	draftErr := errors.New("sqlite transient room_draft_meta write failure")
	outboxErr := errors.New("sqlite transient outbox payload update failure")
	var wrappedDB1 atomic.Pointer[v3r5FaultDB]
	baseOpener := cache.NewFastTestOpener()
	opener1 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r5FaultDB{DB: db, draftWriteErr: draftErr, outboxUpdErr: outboxErr}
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
	const totalIDs = maxRetractedPerRoom + 1
	batch := make([]string, totalIDs)
	for i := range totalIDs {
		batch[i] = fmt.Sprintf("msg_batch_%04d", i+1)
	}
	tailID := batch[totalIDs-1]
	qTail := InlineQuote{
		MessageID:  tailID,
		Text:       "> Alice:\n> SECRET_TAIL_513_COLD",
		SourceText: "> Alice:\n> SECRET_TAIL_513_COLD",
	}
	st1.SetOnline(false)
	if _, err := st1.SendMessageWithOptions(ctx, "room_general", qTail.Text+"\n\nkeep 513 outbox", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qTail},
	}); err != nil {
		t.Fatalf("offline SendMessageWithOptions: %v", err)
	}
	st1.SetDraftWithMetaFor(ctx, "room_general", qTail.Text+"\n\nkeep 513 draft", "", []InlineQuote{qTail})

	db1 := wrappedDB1.Load()
	if db1 == nil {
		t.Fatal("expected wrapped DB 1")
	}
	db1.failDraftWriteRemaining.Store(1)
	db1.failOutboxUpdRemaining.Store(1)

	ev := st1.RetractRoomMessages(ctx, "room_general", batch)
	if ev.CacheScrubError == "" {
		t.Fatal("expected CacheScrubError from injected faults")
	}
	st1.Close()

	sidecarPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
	rawBefore, err := os.ReadFile(sidecarPath)
	if err != nil || !strings.Contains(string(rawBefore), tailID) {
		t.Fatalf("expected seeded 513-ID sidecar before cold lock, err=%v rawLen=%d", err, len(rawBefore))
	}

	// Cold store 2: pause openWorkspace right after bindWorkspaceSession assigns
	// s.workspaceScope (before SQLite mounts or reads <scope>.pending-scrubs.json)
	// and trigger SetBiometricLocked(true).
	openEntered := make(chan struct{})
	releaseOpen := make(chan struct{})
	freeOpen := sync.OnceFunc(func() { close(releaseOpen) })
	t.Cleanup(freeOpen)

	var enteredOnce sync.Once
	coldOpener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		enteredOnce.Do(func() { close(openEntered) })
		select {
		case <-releaseOpen:
		case <-oCtx.Done():
			return nil, oCtx.Err()
		}
		return baseOpener(oCtx, path, busyTimeout)
	}

	cfg2 := config.NewStore(prefsBackend, secretsBackend)
	st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: coldOpener})
	loginDone := make(chan error, 1)
	go func() {
		_, lErr := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
		loginDone <- lErr
	}()

	select {
	case <-openEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for cold openWorkspace entry")
	}

	st2.SetBiometricLocked(true)
	rawAfterColdLock, readErr := os.ReadFile(sidecarPath)
	if readErr != nil || !strings.Contains(string(rawAfterColdLock), tailID) {
		t.Fatalf("V3-R5-F1 regression: cold SetBiometricLocked(true) deleted or truncated unread sidecar: err=%v rawLen=%d", readErr, len(rawAfterColdLock))
	}

	freeOpen()
	select {
	case <-loginDone:
	case <-ctx.Done():
		t.Fatal("timed out waiting for st2 LoginDirect completion")
	}
	st2.Close()

	// Healthy same-scope reopen MUST read the surviving 513-ID sidecar and scrub both draft and outbox.
	cfg3 := config.NewStore(prefsBackend, secretsBackend)
	st3 := NewAppStore(Options{ConfigStore: cfg3, DataDir: dataDir, CacheOpener: baseOpener})
	t.Cleanup(st3.Close)
	if _, err := st3.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("reopen LoginDirect st3: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st3)

	drafts, err := st3.Cache().ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta st3: %v", err)
	}
	if strings.Contains(drafts["room_general"], tailID) || strings.Contains(drafts["room_general"], "SECRET_TAIL_513_COLD") {
		t.Fatalf("V3-R5-F1 regression: msg_batch_0513 survived in draft after healthy reopen: %s", drafts["room_general"])
	}
	if !strings.Contains(drafts["room_general"], "keep 513 draft") {
		t.Fatalf("expected surviving draft body after healthy reopen, got: %s", drafts["room_general"])
	}
	rows, err := st3.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil {
		t.Fatalf("ListOutboxByKind st3: %v", err)
	}
	for _, row := range rows {
		if strings.Contains(row.PayloadJSON, tailID) || strings.Contains(row.PayloadJSON, "SECRET_TAIL_513_COLD") {
			t.Fatalf("V3-R5-F1 regression: msg_batch_0513 survived in outbox after healthy reopen: %s", row.PayloadJSON)
		}
	}
	if got := st3.PendingCacheScrubCount(); got != 0 {
		t.Fatalf("expected 0 pending scrubs after healthy reopen, got %d", got)
	}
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
					// Arm BOTH GetOutboxItem (SELECT) and MarkOutboxAttempt (UPDATE)
					// to fail inside recordOutboxItemFailure after the 1st 503.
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

	// Healthy 2nd drain MUST deliver the message cleanly instead of deleting it!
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

func TestV3R5_3FailedFourthUpdateAndFailedFifthDeleteUpdateNeverExceedFivePosts(t *testing.T) {
	t.Parallel()

	t.Run("failed-fourth-update-caps-at-five-posts", func(t *testing.T) {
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

		// Attempt 4: POST fails (503) and MarkOutboxAttempt UPDATE fails (SQLite stays at 3).
		sent4, err4 := st.DrainMessageOutbox(ctx)
		if sent4 != 0 || !errors.Is(err4, updateErr) {
			t.Fatalf("expected 4th attempt drain to surface updateErr, got sent=%d err=%v", sent4, err4)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("expected 1 POST on 4th attempt, got %d", got)
		}

		// Attempt 5: POST fails (503) -> RAM attempt floor (4) + 1 == 5 -> ACK-deletes row!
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

		// Follow-up drain MUST send 0 extra POSTs (total 3 prior + 2 POSTs = 5).
		sent6, err6 := st.DrainMessageOutbox(ctx)
		if sent6 != 0 || err6 != nil || postCount.Load() != 2 {
			t.Fatalf("V3-R5-F3 regression: follow-up drain sent >5 attempts: sent=%d err=%v postCount=%d", sent6, err6, postCount.Load())
		}
	})

	t.Run("failed-fifth-delete-and-update-survives-restart", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		ackErr := errors.New("sqlite persistent 5th DELETE failure")
		updateErr := errors.New("sqlite persistent 5th UPDATE failure")
		var wrappedDB atomic.Pointer[v3r5FaultDB]
		var postCount atomic.Int32

		origHandler := srv.Server.Config.Handler
		srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				n := postCount.Add(1)
				if n == 1 {
					if db := wrappedDB.Load(); db != nil {
						db.failAckAlways.Store(true)
						db.failMarkAttemptAlways.Store(true)
					}
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 5th 503"}}`))
				return
			}
			origHandler.ServeHTTP(w, r)
		})

		baseOpener := cache.NewFastTestOpener()
		opener1 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, oErr := baseOpener(oCtx, path, busyTimeout)
			if oErr != nil {
				return nil, oErr
			}
			w := &v3r5FaultDB{DB: db, ackErr: ackErr, markAttemptErr: updateErr}
			wrappedDB.Store(w)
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
		st1.mu.Lock()
		st1.online = false
		st1.mu.Unlock()
		if _, err := st1.SendMessage(ctx, "room_general", "fifth delete+update fail payload", nil, nil); err != nil {
			t.Fatalf("offline SendMessage: %v", err)
		}
		rows, err := st1.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 outbox row, got rows=%+v err=%v", rows, err)
		}
		for i := range 4 {
			if err := st1.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
				t.Fatalf("seed MarkOutboxAttempt %d: %v", i, err)
			}
		}
		st1.mu.Lock()
		st1.online = true
		st1.mu.Unlock()

		// 5th attempt: POST returns 503, BOTH AckOutbox DELETE and fallback MarkOutboxAttempt UPDATE fail.
		sent, drainErr := st1.DrainMessageOutbox(ctx)
		if sent != 0 || !errors.Is(drainErr, ackErr) {
			t.Fatalf("expected 5th attempt to return ackErr without sending, got sent=%d err=%v", sent, drainErr)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("expected 1 POST before restart, got %d", got)
		}
		// Confirm SQLite still has Attempts == 4 (both DELETE and UPDATE failed!).
		rowsPreClose, err := st1.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsPreClose) != 1 || rowsPreClose[0].Attempts != 4 {
			t.Fatalf("expected SQLite row still at attempts=4 after double fault, got rows=%+v err=%v", rowsPreClose, err)
		}
		metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
		if rawMeta, mErr := os.ReadFile(metaPath); mErr != nil || !strings.Contains(string(rawMeta), `"exhausted_outbox_ids"`) {
			t.Fatalf("expected persisted exhaustion metadata sidecar before restart, err=%v raw=%s", mErr, string(rawMeta))
		}
		st1.Close()

		// Reopen brand-new AppStore with healthy SQLite (all RAM fences gone).
		cfg2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: baseOpener})
		t.Cleanup(st2.Close)
		if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("reopen LoginDirect st2: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st2)

		sent2, err2 := st2.DrainMessageOutbox(ctx)
		if sent2 != 0 || err2 != nil {
			t.Fatalf("expected clean 0-send drain on restart, got sent=%d err=%v", sent2, err2)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("V3-R5-F3 regression: restart issued 6th POST after failed 5th DELETE+UPDATE: postCount=%d", got)
		}
		rowsAfterRestart, err := st2.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsAfterRestart) != 0 {
			t.Fatalf("V3-R5-F3 regression: exhausted row was not ACK-deleted on restart: rows=%+v err=%v", rowsAfterRestart, err)
		}
		if got := st2.Snapshot().CacheStats.Outbox; got != 0 {
			t.Fatalf("expected CacheStats.Outbox=0 after restart reconciliation, got %d", got)
		}
	})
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

			// Same workspace/conn/offline generation: enqueue a regular message whose
			// aggregate RefreshCacheStats advances cacheStatsAppliedTicket with Outbox=2.
			if _, err := st.SendMessage(ctx, "room_general", "same-gen regular message", nil, nil); err != nil {
				t.Fatalf("same-gen offline SendMessage: %v", err)
			}
			if got := st.Snapshot().CacheStats.Outbox; got != 2 {
				t.Fatalf("expected aggregate CacheStats.Outbox=2, got %d", got)
			}

			// Release the earlier-ticket QuickAsk/Handoff refresh: its stale aggregate
			// (1) must NOT overwrite Outbox=2, while its kind count (1) MUST apply!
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
	// Fail room_draft_meta writes across both retractions (including evInf's
	// pre-flush attempt of evConf) so both remain pending across biometric lock/unlock.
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

	// A newer page (SnapshotRoomSeq=20 > 10) returning msg_inf_r5f6 live MUST keep
	// msg_inf_r5f6 visible while msg_conf_r5f6 stays hidden!
	st.mu.Lock()
	filtered := st.filterPageMessagesLocked("room_general", api.MessagePage{
		SnapshotRoomSeq: 20,
		Items: []api.Message{
			{ID: "msg_inf_r5f6", RoomID: "room_general", RawMessage: "still live on newer page"},
			{ID: "msg_conf_r5f6", RoomID: "room_general", RawMessage: "truly withdrawn"},
		},
	})
	st.mu.Unlock()

	foundInf := false
	foundConf := false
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
