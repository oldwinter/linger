package state

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestV3R9_1AutoBiometricSuspendAndSameStoreRemountInvalidateSidecarReadiness(t *testing.T) {
	t.Parallel()

	t.Run("auto-biometric-suspend-invalidates-before-unlock", func(t *testing.T) {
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
		if err := cfg.SetPreferences(config.AppPreferences{BiometricLock: true}); err != nil {
			t.Fatalf("SetPreferences BiometricLock: %v", err)
		}

		scope := st.OutboxSession().Scope
		st.SetOnline(false)
		if _, err := st.SendMessage(ctx, "room_general", "auto-suspend zero-byte meta payload", nil, nil); err != nil {
			t.Fatalf("offline SendMessage: %v", err)
		}

		// Automatic biometric lock via SetSuspended(true) (store.go:1319 path).
		st.SetSuspended(true)
		if !st.IsBiometricLocked() {
			t.Fatal("expected SetSuspended(true) with BiometricLock=true to engage biometric lock")
		}

		// Verify sidecar readiness is already cleared while suspended/locked.
		st.mu.RLock()
		loadedWhileLocked := st.pendingMetaLoadedCache[scope].cache != nil || st.pendingScrubsLoadedCache[scope].cache != nil
		st.mu.RUnlock()
		if loadedWhileLocked {
			t.Fatal("V3-R9-F1 regression: automatic biometric suspend left sidecar loaded readiness set")
		}

		// Truncate <scope>.pending-meta.json to 0 bytes while suspended/locked.
		metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
		if err := os.MkdirAll(filepath.Dir(metaPath), 0o700); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(metaPath, []byte{}, 0o600); err != nil {
			t.Fatalf("WriteFile 0-byte meta: %v", err)
		}

		// Resume + unlock + reconnect: MUST retain 0-byte meta and fail closed with 0 POSTs!
		st.SetSuspended(false)
		st.SetBiometricLocked(false)
		if _, statErr := os.Stat(metaPath); statErr != nil {
			t.Fatalf("V3-R9-F1 regression: unlock after auto biometric suspend deleted 0-byte meta: %v", statErr)
		}
		st.SetOnline(true)
		sent, drainErr := st.DrainMessageOutbox(ctx)
		if sent != 0 || drainErr == nil {
			t.Fatalf("V3-R9-F1 regression: drain after auto biometric suspend did not fail closed (sent=%d err=%v)", sent, drainErr)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("V3-R9-F1 regression: auto biometric suspend path issued POST despite 0-byte meta: postCount=%d", got)
		}
		if _, statErr := os.Stat(metaPath); statErr != nil {
			t.Fatalf("V3-R9-F1 regression: 0-byte meta was deleted after drain: %v", statErr)
		}
	})

	t.Run("same-store-remount-invalidates-sidecar-readiness", func(t *testing.T) {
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
			t.Fatalf("LoginDirect initial: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		host, ok := cfg.ActiveHost()
		if !ok {
			t.Fatal("expected active host")
		}
		scope := st.OutboxSession().Scope
		st.SetOnline(false)
		if _, err := st.SendMessage(ctx, "room_general", "same-store remount zero-byte meta payload", nil, nil); err != nil {
			t.Fatalf("offline SendMessage: %v", err)
		}

		// Disconnect same AppStore (closing cs1) and truncate <scope>.pending-meta.json to 0 bytes.
		st.Disconnect()
		metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
		if err := os.MkdirAll(filepath.Dir(metaPath), 0o700); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(metaPath, []byte{}, 0o600); err != nil {
			t.Fatalf("WriteFile 0-byte meta: %v", err)
		}

		// Remount the SAME AppStore on the same host/scope, pausing hydrateFromCache
		// right after bindWorkspaceSession publishes cs2 to prove readiness is invalidated
		// immediately on remount even before hydration runs!
		hydrateEntered := make(chan struct{})
		releaseHydrate := make(chan struct{})
		freeHydrate := sync.OnceFunc(func() { close(releaseHydrate) })
		t.Cleanup(freeHydrate)

		var hookOnce sync.Once
		st.mu.Lock()
		st.testBeforeHydrateReconcile = func() {
			hookOnce.Do(func() { close(hydrateEntered) })
			select {
			case <-releaseHydrate:
			case <-ctx.Done():
			}
		}
		st.mu.Unlock()

		st.SetOnline(true)
		reconnectDone := make(chan error, 1)
		go func() {
			reconnectDone <- st.ConnectHost(ctx, host.ID)
		}()

		select {
		case <-hydrateEntered:
		case <-ctx.Done():
			t.Fatal("timed out waiting for same-store remount hydrateFromCache entry")
		}

		// Early drain racing ahead of hydration on cs2 MUST fail closed with 0 POSTs!
		sentEarly, errEarly := st.DrainMessageOutbox(ctx)
		if sentEarly != 0 || errEarly == nil {
			t.Fatalf("V3-R9-F1 regression: same-store remount allowed early drain without rereading 0-byte meta (sent=%d err=%v)", sentEarly, errEarly)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("V3-R9-F1 regression: same-store remount issued POST before hydration reread meta: postCount=%d", got)
		}

		freeHydrate()
		select {
		case rErr := <-reconnectDone:
			if rErr != nil {
				t.Fatalf("same-store ConnectHost: %v", rErr)
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for same-store ConnectHost")
		}
		waitInitialConnectSettled(t, ctx, st)

		// Post-hydration drain MUST STILL fail closed with 0 POSTs and retain 0-byte meta!
		sentAfter, errAfter := st.DrainMessageOutbox(ctx)
		if sentAfter != 0 || errAfter == nil {
			t.Fatalf("V3-R9-F1 regression: post-remount drain did not fail closed (sent=%d err=%v)", sentAfter, errAfter)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("V3-R9-F1 regression: post-remount drain issued POST despite 0-byte meta: postCount=%d", got)
		}
		if _, statErr := os.Stat(metaPath); statErr != nil {
			t.Fatalf("V3-R9-F1 regression: 0-byte meta was deleted on same-store remount: %v", statErr)
		}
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

	// Store 2 pauses hydrateFromCache right after reading the persisted draft
	// from SQLite under cacheWriteMu.RLock(), before restorePersistedRoomDraftsLocked.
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

	// Concurrently call ClearDraftIfSeq("room_general", 0): bumps roomDraftSeq 0->1
	// under s.mu, then blocks on cacheWriteMu.Lock() waiting for hydrateFromCache!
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

	// Release hydrateFromCache; restorePersistedRoomDraftsLocked MUST see
	// roomDraftSeq["room_general"] > 0 and skip restoring the cleared draft so
	// ClearDraftIfSeq's writeRoomDraftToCache deletes it cleanly from SQLite!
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
