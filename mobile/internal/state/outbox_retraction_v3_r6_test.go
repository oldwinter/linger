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
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestV3R6_1SetOnlineBeforeMetadataLoadGatesReplayOnSidecarReadiness(t *testing.T) {
	t.Parallel()

	t.Run("set-online-before-hydrate-drops-exhausted-without-sixth-post", func(t *testing.T) {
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
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503"}}`))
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
		if _, err := st1.SendMessage(ctx, "room_general", "r6f1 exhausted payload", nil, nil); err != nil {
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

		// Exhaust attempt 5 with both DELETE and UPDATE failing so SQLite stays at 4
		// while <scope>.pending-meta.json records exhausted_outbox_ids.
		if sent, dErr := st1.DrainMessageOutbox(ctx); sent != 0 || !errors.Is(dErr, ackErr) {
			t.Fatalf("expected 5th attempt ackErr, got sent=%d err=%v", sent, dErr)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("expected 1 POST before restart, got %d", got)
		}
		st1.Close()

		// Cold store 2: pause hydrateFromCache right BEFORE reconcilePendingCacheScrubsOnMount
		// (after bindWorkspaceSession already mounted s.cacheStore = cs) and race SetOnline(true)
		// + DrainMessageOutbox ahead of background hydration!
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

		// Trigger SetOnline(true) while hydrateFromCache is still paused BEFORE loading sidecar!
		st2.SetOnline(true)
		sentRace, raceErr := st2.DrainMessageOutbox(ctx)
		if sentRace != 0 || raceErr != nil {
			t.Fatalf("expected gated early drain to drop exhausted item cleanly, got sent=%d err=%v", sentRace, raceErr)
		}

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

		if got := postCount.Load(); got != 1 {
			t.Fatalf("V3-R6-F1 regression: SetOnline/drain before metadata load sent POST 6 (postCount=%d)", got)
		}
		rowsAfter, err := st2.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("expected exhausted row ACK-deleted, got rows=%+v err=%v", rowsAfter, err)
		}
		if got := st2.Snapshot().CacheStats.Outbox; got != 0 {
			t.Fatalf("expected CacheStats.Outbox=0 after gated reconciliation, got %d", got)
		}
		metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
		if _, statErr := os.Stat(metaPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected pending-meta sidecar cleaned after reconciliation, statErr=%v", statErr)
		}
	})

	t.Run("unreadable-meta-sidecar-fails-closed-without-sixth-post", func(t *testing.T) {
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
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503"}}`))
				return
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
		if _, err := st1.SendMessage(ctx, "room_general", "r6f1 unreadable meta payload", nil, nil); err != nil {
			t.Fatalf("offline SendMessage: %v", err)
		}
		rows, err := st1.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 outbox row, got rows=%+v err=%v", rows, err)
		}
		rowID := rows[0].ID
		for i := range 4 {
			if err := st1.Cache().MarkOutboxAttempt(ctx, rowID, "prior 503"); err != nil {
				t.Fatalf("seed MarkOutboxAttempt %d: %v", i, err)
			}
		}
		st1.Close()

		// Seed valid <scope>.pending-meta.json marking rowID exhausted.
		metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
		rawMeta, _ := json.Marshal(pendingMetaSidecar{ExhaustedOutboxIDs: []int64{rowID}})
		if err := os.WriteFile(metaPath, rawMeta, 0o600); err != nil {
			t.Fatalf("WriteFile metaPath: %v", err)
		}

		// Store 2 experiences a transient read error on <scope>.pending-meta.json:
		// drain MUST fail closed (0 POSTs) and MUST NOT delete metaPath!
		readFault := errors.New("simulated EIO reading pending-meta.json")
		var failRead atomic.Bool
		failRead.Store(true)

		cfg2 := config.NewStore(prefsBackend, secretsBackend)
		st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: baseOpener})
		t.Cleanup(st2.Close)
		st2.mu.Lock()
		st2.testReadSidecarFile = func(p string) ([]byte, error) {
			if failRead.Load() && strings.HasSuffix(p, ".pending-meta.json") {
				return nil, readFault
			}
			return os.ReadFile(p)
		}
		st2.mu.Unlock()

		if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect st2: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st2)

		sent1, err1 := st2.DrainMessageOutbox(ctx)
		if sent1 != 0 || !errors.Is(err1, readFault) {
			t.Fatalf("V3-R6-F1 regression: unreadable meta sidecar did not fail closed: sent=%d err=%v", sent1, err1)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("V3-R6-F1 regression: unreadable meta sidecar allowed POST 6: postCount=%d", got)
		}
		if _, statErr := os.Stat(metaPath); statErr != nil {
			t.Fatalf("V3-R6-F2 regression: failed read deleted pending-meta.json: %v", statErr)
		}

		// Once readable again, follow-up drain reconciles and ACK-deletes rowID with 0 POSTs.
		failRead.Store(false)
		sent2, err2 := st2.DrainMessageOutbox(ctx)
		if sent2 != 0 || err2 != nil {
			t.Fatalf("expected clean ACK-drop after sidecar readability restored, got sent=%d err=%v", sent2, err2)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("expected 0 POSTs after sidecar readability restored, got %d", got)
		}
		rowsAfter, err := st2.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("expected 0 outbox rows after recovery, got rows=%+v err=%v", rowsAfter, err)
		}
	})
}

func TestV3R6_2FailedSidecarReadRetainsFileAndScrubsOnceReadable(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		useChmod bool
	}{
		{name: "injected-read-fault", useChmod: false},
		{name: "chmod-0000-permission-fault", useChmod: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if tc.useChmod && os.Geteuid() == 0 {
				t.Skip("chmod 0000 does not deny reads when running as uid 0")
			}

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			draftErr := errors.New("sqlite transient room_draft_meta failure")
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
			q := InlineQuote{
				MessageID:  "msg_r6f2_secret",
				Text:       "> Alice:\n> SECRET_R6F2_DRAFT",
				SourceText: "> Alice:\n> SECRET_R6F2_DRAFT",
			}
			st1.SetDraftWithMetaFor(ctx, "room_general", q.Text+"\n\nkeep body r6f2", "", []InlineQuote{q})
			db1 := wrappedDB1.Load()
			if db1 == nil {
				t.Fatal("expected wrapped DB 1")
			}
			db1.failDraftWriteRemaining.Store(1)

			ev := st1.RetractRoomMessage(ctx, "room_general", "msg_r6f2_secret")
			if ev.CacheScrubError == "" {
				t.Fatal("expected CacheScrubError from injected draft write failure")
			}
			st1.Close()

			sidecarPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
			if _, statErr := os.Stat(sidecarPath); statErr != nil {
				t.Fatalf("expected pending-scrubs.json before unreadable mount: %v", statErr)
			}

			if tc.useChmod {
				if err := os.Chmod(sidecarPath, 0o000); err != nil {
					t.Fatalf("chmod 0000: %v", err)
				}
				t.Cleanup(func() { _ = os.Chmod(sidecarPath, 0o600) })
			}

			// Mount store 2 while sidecar is unreadable + exercise biometric lock/unlock + close.
			cfg2 := config.NewStore(prefsBackend, secretsBackend)
			st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: baseOpener})
			if !tc.useChmod {
				st2.mu.Lock()
				st2.testReadSidecarFile = func(p string) ([]byte, error) {
					if strings.HasSuffix(p, ".pending-scrubs.json") {
						return nil, errors.New("simulated EACCES reading pending-scrubs.json")
					}
					return os.ReadFile(p)
				}
				st2.mu.Unlock()
			}
			if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect st2: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st2)
			st2.SetBiometricLocked(true)
			st2.SetBiometricLocked(false)
			st2.Close()

			// Sidecar MUST STILL EXIST untouched on disk!
			if tc.useChmod {
				if err := os.Chmod(sidecarPath, 0o600); err != nil {
					t.Fatalf("restore chmod 0600: %v", err)
				}
			}
			rawIntact, readErr := os.ReadFile(sidecarPath)
			if readErr != nil || !strings.Contains(string(rawIntact), "msg_r6f2_secret") {
				t.Fatalf("V3-R6-F2 regression: failed sidecar read deleted or overwrote valid sidecar: err=%v raw=%s", readErr, string(rawIntact))
			}

			// Mount healthy store 3: MUST read intact sidecar, scrub draft quote from SQLite, and clean up sidecar.
			cfg3 := config.NewStore(prefsBackend, secretsBackend)
			st3 := NewAppStore(Options{ConfigStore: cfg3, DataDir: dataDir, CacheOpener: baseOpener})
			t.Cleanup(st3.Close)
			if _, err := st3.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect st3: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st3)

			drafts, err := st3.Cache().ListRoomDraftMeta(ctx)
			if err != nil {
				t.Fatalf("ListRoomDraftMeta st3: %v", err)
			}
			if strings.Contains(drafts["room_general"], "msg_r6f2_secret") || strings.Contains(drafts["room_general"], "SECRET_R6F2_DRAFT") {
				t.Fatalf("V3-R6-F2 regression: withdrawn draft quote survived healthy reopen: %s", drafts["room_general"])
			}
			if !strings.Contains(drafts["room_general"], "keep body r6f2") {
				t.Fatalf("expected surviving draft body after healthy reopen, got: %s", drafts["room_general"])
			}
			if _, statErr := os.Stat(sidecarPath); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("expected sidecar cleaned after healthy scrub, statErr=%v", statErr)
			}
		})
	}
}

func TestV3R6_3LaggingSQLitePersistsEachFloorAdvanceAcrossExpiryAndRestart(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	updateErr := errors.New("sqlite transient 3rd attempt UPDATE failure")
	var wrappedDB atomic.Pointer[v3r5FaultDB]
	var postCount atomic.Int32

	origHandler := srv.Server.Config.Handler
	srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
			n := postCount.Add(1)
			if n == 1 {
				// Fail UPDATE on attempt 3 (SQLite stays at 2, RAM/sidecar advance to 3).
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
	opener1 := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, oErr := baseOpener(oCtx, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		w := &v3r5FaultDB{DB: db, markAttemptErr: updateErr}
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
	if _, err := st1.SendMessage(ctx, "room_general", "r6f3 lagging floor payload", nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}
	rows, err := st1.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 outbox row, got rows=%+v err=%v", rows, err)
	}
	rowID := rows[0].ID
	// Seed 2 prior attempts in SQLite.
	for i := range 2 {
		if err := st1.Cache().MarkOutboxAttempt(ctx, rowID, "prior 503"); err != nil {
			t.Fatalf("seed MarkOutboxAttempt %d: %v", i, err)
		}
	}
	st1.mu.Lock()
	st1.online = true
	connGen := st1.connGen
	st1.mu.Unlock()

	// Attempt 3: POST returns 503, SQLite UPDATE fails -> SQLite=2, RAM=3, sidecar=3.
	if sent3, err3 := st1.DrainMessageOutbox(ctx); sent3 != 0 || !errors.Is(err3, updateErr) {
		t.Fatalf("expected attempt 3 updateErr, got sent=%d err=%v", sent3, err3)
	}
	// Attempt 4: POST returns 503, SQLite UPDATE SUCCEEDS -> SQLite=3, RAM=4, sidecar MUST advance to 4!
	if sent4, err4 := st1.DrainMessageOutbox(ctx); sent4 != 0 || err4 == nil {
		t.Fatalf("expected attempt 4 503 error, got sent=%d err=%v", sent4, err4)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("expected 2 POSTs (attempt 3 + attempt 4) before expiry, got %d", got)
	}
	rowsMid, err := st1.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsMid) != 1 || rowsMid[0].Attempts != 3 {
		t.Fatalf("expected SQLite lagging at attempts=3 after attempt 4, got rows=%+v err=%v", rowsMid, err)
	}

	// Verify sidecar ALREADY persisted floor 4 BEFORE expiry/close!
	metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
	rawMeta, readErr := os.ReadFile(metaPath)
	if readErr != nil {
		t.Fatalf("expected pending-meta.json after attempt 4 advance: %v", readErr)
	}
	var parsedMeta pendingMetaSidecar
	if err := json.Unmarshal(rawMeta, &parsedMeta); err != nil {
		t.Fatalf("unmarshal pending-meta.json: %v", err)
	}
	if got := parsedMeta.OutboxMinAttempts[rowID]; got != 4 {
		t.Fatalf("V3-R6-F3 regression: sidecar stayed at floor=%d instead of advancing to 4 while SQLite lagged at 3", got)
	}

	// Trigger auth expiry (clears workspaceScope!) and close store.
	st1.applyRealtimeState(ctx, connGen, realtime.StateExpired, api.ErrUnauthorized)
	st1.Close()

	// Reopen brand-new AppStore with healthy SQLite (RAM cleared).
	cfg2 := config.NewStore(prefsBackend, secretsBackend)
	st2 := NewAppStore(Options{ConfigStore: cfg2, DataDir: dataDir, CacheOpener: baseOpener})
	t.Cleanup(st2.Close)
	if _, err := st2.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect st2: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st2)

	// Initial connect drain (or explicit follow-up drain) MUST send strictly 1
	// final POST (attempt 5) and drop the row, never issuing POST 6!
	if sent5, _ := st2.DrainMessageOutbox(ctx); sent5 != 0 {
		t.Fatalf("expected 0 delivered messages under 503, got sent=%d", sent5)
	}
	if got := postCount.Load(); got != 3 {
		t.Fatalf("V3-R6-F3 regression: expected strictly 3 POSTs total (attempts 3, 4, 5), got %d", got)
	}
	rowsAfter5, err := st2.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter5) != 0 {
		t.Fatalf("V3-R6-F3 regression: row survived past attempt 5 after restart: rows=%+v err=%v", rowsAfter5, err)
	}
	if got := st2.Snapshot().CacheStats.Outbox; got != 0 {
		t.Fatalf("expected CacheStats.Outbox=0 after attempt 5 drop, got %d", got)
	}

	// Follow-up drain MUST send 0 extra POSTs (NEVER 6 total attempts!).
	sent6, err6 := st2.DrainMessageOutbox(ctx)
	if sent6 != 0 || err6 != nil || postCount.Load() != 3 {
		t.Fatalf("V3-R6-F3 regression: follow-up drain sent POST 6: sent=%d err=%v postCount=%d", sent6, err6, postCount.Load())
	}
}
