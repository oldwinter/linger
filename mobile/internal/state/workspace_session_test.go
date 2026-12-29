package state

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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

func waitInitialConnectSettled(t *testing.T, ctx context.Context, store *AppStore) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for store.Snapshot().SSEState != realtime.StateConnected {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for initial SSE StateConnected (got %q)", store.Snapshot().SSEState)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := store.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains initial: %v", err)
	}
}

var workspaceTestOpener = sync.OnceValue(cache.NewFastTestOpener)

func TestRotateActiveTokenDuringWorkspaceCacheMount(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	requested, mounted := make(chan struct{}), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/companion/v1/token/rotate" {
			http.NotFound(w, r)
			return
		}
		close(requested)
		select {
		case <-mounted:
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"token":"rotated"}`))
		case <-ctx.Done():
		}
	}))
	t.Cleanup(srv.Close)
	client, err := api.NewClient(api.ClientConfig{
		BaseURL: srv.URL, AllowPlainHTTP: true, Mode: api.AuthModeCompanion, Token: "initial",
	})
	if err != nil {
		t.Fatal(err)
	}
	store := newTestAppStore(t, nil)
	host := config.HostProfile{ID: "host", Mode: config.HostModeCompanion, PrimaryURL: srv.URL}
	if err := store.cfg.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	if err := store.cfg.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}
	store.client, store.identityHostID, store.phase = client, host.ID, PhaseConnected
	store.workspaceKey = config.BindCredentials("initial", nil)

	// Start the RPC after verification and keep its response pending until
	// bindWorkspace has installed the real SQLite handle.
	var before OutboxSession
	rotated := make(chan error, 1)
	store.cacheOpener = func(op context.Context, path string, timeout time.Duration) (cache.DB, error) {
		before = store.OutboxSession()
		if !before.Verified || before.Client != client || before.Cache != nil {
			t.Fatal("expected a verified session without a cache during open")
		}
		go func() { rotated <- store.RotateActiveToken(ctx) }()
		select {
		case <-requested:
			return workspaceTestOpener()(op, path, timeout)
		case err := <-rotated:
			t.Fatalf("rotation returned before the request reached the server: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		return nil, ctx.Err()
	}
	me := &api.CurrentIdentity{Account: api.Account{ID: "account"}}
	if err := store.bindWorkspace(ctx, client, store.connGen, 1, me, "tenant"); err != nil {
		t.Fatal(err)
	}
	after := store.OutboxSession()
	if after.Cache == nil || after.Generation != before.Generation || after.Scope != before.Scope {
		t.Fatal("cache did not mount in the original workspace")
	}
	close(mounted)
	if err := <-rotated; err != nil {
		t.Fatalf("rotation across cache mount: %v", err)
	}
	if saved, err := store.cfg.LoadSecret(host.ID); err != nil || saved != "rotated" {
		t.Fatalf("rotated token was not persisted: %v", err)
	}

	// A missing cache must not excuse any other mismatch. Once an operation
	// has a handle, replacing it must still invalidate the operation.
	store.mu.RLock()
	defer store.mu.RUnlock()
	for name, change := range map[string]func(*OutboxSession){
		"workspace":  func(v *OutboxSession) { v.Generation++ },
		"connection": func(v *OutboxSession) { v.connGen++ },
		"scope":      func(v *OutboxSession) { v.Scope = "other" },
		"tenant":     func(v *OutboxSession) { v.TenantID = "other" },
		"host":       func(v *OutboxSession) { v.hostID = "other" },
		"client":     func(v *OutboxSession) { v.Client = nil },
		"unverified": func(v *OutboxSession) { v.Verified = false },
		"cache":      func(v *OutboxSession) { v.Cache = new(cache.Store) },
	} {
		stale := before
		change(&stale)
		if store.sameWorkspaceSessionLocked(stale) {
			t.Errorf("accepted stale %s across cache mount", name)
		}
	}
}

func TestWorkspaceRefreshConcurrentAccountSwitchDoesNotReturnNilUnbound(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	store := newTestAppStore(t, nil)
	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	oldScope := store.OutboxSession().Scope
	if oldScope == "" {
		t.Fatal("missing initial workspace scope")
	}
	store.SetOnline(false)

	var tenantCalls atomic.Int32
	r1AtTenants := make(chan struct{})
	r2AtTenants := make(chan struct{})
	releaseR1 := make(chan struct{})
	releaseR2 := make(chan struct{})
	freeR1 := sync.OnceFunc(func() { close(releaseR1) })
	freeR2 := sync.OnceFunc(func() { close(releaseR2) })
	t.Cleanup(func() {
		freeR1()
		freeR2()
	})

	const switchedRoomID = "room_switched_same_owner"
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_switched"}})
			return true
		case "/v0/tenants":
			n := tenantCalls.Add(1)
			if n == 1 {
				close(r1AtTenants)
				select {
				case <-releaseR1:
				case <-r.Context().Done():
					return true
				}
			} else if n == 2 {
				close(r2AtTenants)
				select {
				case <-releaseR2:
				case <-r.Context().Done():
					return true
				}
			}
			return false
		case "/v0/tenants/" + srv.TenantID + "/rooms":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{{ID: switchedRoomID, TenantID: srv.TenantID, Name: "Switched Same Owner Room"}},
			})
			return true
		}
		return false
	})

	r1Done := make(chan error, 1)
	go func() { r1Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r1AtTenants:
	case <-ctx.Done():
		t.Fatal("timed out waiting for Refresh 1 at /v0/tenants")
	}

	r2Done := make(chan error, 1)
	go func() { r2Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r2AtTenants:
	case <-ctx.Done():
		t.Fatal("timed out waiting for Refresh 2 at /v0/tenants")
	}

	// Release Refresh 1 while Refresh 2 (same replacement account) is still blocked in /v0/tenants.
	freeR1()
	if err1 := <-r1Done; err1 != nil {
		t.Fatalf("Refresh 1 failed unexpectedly for same-owner concurrent switch: %v", err1)
	}
	got := store.OutboxSession()
	if !got.Verified || got.Scope == "" || got.Scope == oldScope {
		t.Fatalf("Refresh 1 returned nil while workspace remained unbound: scope=%q verified=%v old=%q", got.Scope, got.Verified, oldScope)
	}
	if rooms := store.Snapshot().Rooms; len(rooms) != 1 || rooms[0].ID != switchedRoomID {
		t.Fatalf("expected Refresh 1 to hydrate switched owner room %q, got %+v", switchedRoomID, rooms)
	}

	freeR2()
	if err2 := <-r2Done; err2 != nil {
		t.Fatalf("Refresh 2 failed: %v", err2)
	}
	final := store.OutboxSession()
	if !final.Verified || final.Scope != got.Scope {
		t.Fatalf("expected switched workspace to remain verified on %q, got scope=%q verified=%v", got.Scope, final.Scope, final.Verified)
	}
	if rooms := store.Snapshot().Rooms; len(rooms) != 1 || rooms[0].ID != switchedRoomID {
		t.Fatalf("expected switched owner room %q after Refresh 2, got %+v", switchedRoomID, rooms)
	}
}

func TestWorkspaceRefreshCrossIdentitySwitchFencesStaleRefresh(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	store := newTestAppStore(t, nil)
	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if len(store.Snapshot().Rooms) == 0 {
		t.Fatal("expected initial account A rooms to be hydrated")
	}
	store.SetOnline(false)

	var meCalls atomic.Int32
	var tenantCalls atomic.Int32
	r1AtTenants := make(chan struct{})
	releaseR1 := make(chan struct{})
	freeR1 := sync.OnceFunc(func() { close(releaseR1) })
	t.Cleanup(freeR1)

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			if meCalls.Add(1) == 1 {
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_B"}})
			} else {
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_C"}})
			}
			return true
		case "/v0/tenants":
			n := tenantCalls.Add(1)
			if n == 1 {
				close(r1AtTenants)
				select {
				case <-releaseR1:
				case <-r.Context().Done():
					return true
				}
				return false
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		return false
	})

	// 1. R1 observes account B, clears A, and stalls at /v0/tenants.
	r1Done := make(chan error, 1)
	go func() { r1Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r1AtTenants:
	case <-ctx.Done():
		t.Fatal("timed out waiting for R1 at /v0/tenants")
	}

	// 2. R2 observes newer account C and fails transiently (503) at /v0/tenants.
	if err2 := store.RefreshActiveHost(ctx); err2 == nil {
		t.Fatal("expected R2 to fail on 503 /v0/tenants")
	}

	// 3. Release stale R1 (for account B): R1 must be fenced out and MUST NOT commit B or any rooms.
	freeR1()
	err1 := <-r1Done
	if !errors.Is(err1, context.Canceled) {
		t.Fatalf("expected stale R1(B) after newer R2(C) to fail with context.Canceled, got %v", err1)
	}
	sess := store.OutboxSession()
	if sess.Verified || sess.Scope != "" {
		t.Fatalf("stale R1(B) bound workspace after newer identity C was observed: scope=%q verified=%v", sess.Scope, sess.Verified)
	}
	if rooms := store.Snapshot().Rooms; len(rooms) != 0 {
		t.Fatalf("stale R1(B) hydrated %d rooms after newer identity C was observed: %+v", len(rooms), rooms)
	}
}

func TestWorkspaceSupersededReconnectRefreshPreservesReplayForSameOwner(t *testing.T) {
	t.Parallel()

	t.Run("same-verified-online-owner-replays", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		srv.SeedAllFixtures()

		store := newTestAppStore(t, nil)
		if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		waitInitialConnectSettled(t, ctx, store)

		if _, err := store.QueueQuickAsk(ctx, "queued-for-superseded-reconnect", api.QuickAskSourceMobile); err != nil {
			t.Fatalf("QueueQuickAsk: %v", err)
		}
		if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
			t.Fatalf("pending quick asks = %d, want 1", got)
		}

		var roomsCalls atomic.Int32
		reconnectAtRooms := make(chan struct{})
		releaseReconnect := make(chan struct{})
		freeReconnect := sync.OnceFunc(func() { close(releaseReconnect) })
		t.Cleanup(freeReconnect)

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == "/v0/tenants/"+srv.TenantID+"/rooms" && roomsCalls.Add(1) == 1 {
				close(reconnectAtRooms)
				select {
				case <-releaseReconnect:
				case <-r.Context().Done():
					return true
				}
			}
			return false
		})

		store.mu.RLock()
		gen := store.connGen
		store.mu.RUnlock()
		store.scheduleCoalescedRefresh(ctx, gen)
		select {
		case <-reconnectAtRooms:
		case <-ctx.Done():
			t.Fatal("timed out waiting for reconnect refresh at /rooms")
		}

		// Manual refresh completes cleanly for the identical verified online owner.
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("manual RefreshActiveHost failed: %v", err)
		}
		if got := len(srv.SnapshotQuickAskRequests()); got != 0 {
			t.Fatalf("expected 0 quick-ask POSTs before reconnect refresh releases, got %d", got)
		}

		// Releasing the superseded reconnect refresh must still replay for the identical verified online owner.
		freeReconnect()
		if err := store.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains after reconnect: %v", err)
		}
		if got := len(srv.SnapshotQuickAskRequests()); got != 1 {
			t.Fatalf("quick-ask POSTs = %d, want 1", got)
		}
		if got := len(store.PendingQuickAskItems(ctx)); got != 0 {
			t.Fatalf("remaining queued quick asks = %d, want 0", got)
		}
	})

	t.Run("owner-changed-superseded-skips-replay", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		srv.SeedAllFixtures()

		store := newTestAppStore(t, nil)
		if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		waitInitialConnectSettled(t, ctx, store)
		if _, err := store.QueueQuickAsk(ctx, "do-not-replay-after-owner-change", api.QuickAskSourceMobile); err != nil {
			t.Fatalf("QueueQuickAsk: %v", err)
		}

		var switchOwner atomic.Bool
		var roomsCalls atomic.Int32
		reconnectAtRooms := make(chan struct{})
		releaseReconnect := make(chan struct{})
		freeReconnect := sync.OnceFunc(func() { close(releaseReconnect) })
		t.Cleanup(freeReconnect)

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == "/v0/me" && switchOwner.Load() {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_different_owner"}})
				return true
			}
			if r.URL.Path == "/v0/tenants/"+srv.TenantID+"/rooms" && roomsCalls.Add(1) == 1 {
				close(reconnectAtRooms)
				select {
				case <-releaseReconnect:
				case <-r.Context().Done():
					return true
				}
			}
			return false
		})

		store.mu.RLock()
		gen := store.connGen
		store.mu.RUnlock()
		store.scheduleCoalescedRefresh(ctx, gen)
		select {
		case <-reconnectAtRooms:
		case <-ctx.Done():
			t.Fatal("timed out waiting for reconnect refresh at /rooms")
		}

		switchOwner.Store(true)
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("owner-switch RefreshActiveHost failed: %v", err)
		}
		// Queue a QuickAsk on the NEW owner; the stale reconnect refresh for the OLD owner must NOT replay it.
		if _, err := store.QueueQuickAsk(ctx, "new-owner-pending", api.QuickAskSourceMobile); err != nil {
			t.Fatalf("QueueQuickAsk on new owner: %v", err)
		}

		freeReconnect()
		if err := store.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains: %v", err)
		}
		if got := len(srv.SnapshotQuickAskRequests()); got != 0 {
			t.Fatalf("stale owner-changed reconnect refresh sent %d quick-ask POSTs, want 0", got)
		}
		if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
			t.Fatalf("expected new owner queued quick ask to remain untouched, got %d", got)
		}
	})

	t.Run("offline-superseded-skips-replay", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		srv.SeedAllFixtures()

		store := newTestAppStore(t, nil)
		if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		waitInitialConnectSettled(t, ctx, store)
		if _, err := store.QueueQuickAsk(ctx, "do-not-replay-offline", api.QuickAskSourceMobile); err != nil {
			t.Fatalf("QueueQuickAsk: %v", err)
		}

		var roomsCalls atomic.Int32
		reconnectAtRooms := make(chan struct{})
		releaseReconnect := make(chan struct{})
		freeReconnect := sync.OnceFunc(func() { close(releaseReconnect) })
		t.Cleanup(freeReconnect)

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == "/v0/tenants/"+srv.TenantID+"/rooms" && roomsCalls.Add(1) == 1 {
				close(reconnectAtRooms)
				select {
				case <-releaseReconnect:
				case <-r.Context().Done():
					return true
				}
			}
			return false
		})

		store.mu.RLock()
		gen := store.connGen
		store.mu.RUnlock()
		store.scheduleCoalescedRefresh(ctx, gen)
		select {
		case <-reconnectAtRooms:
		case <-ctx.Done():
			t.Fatal("timed out waiting for reconnect refresh at /rooms")
		}

		store.SetOnline(false)
		freeReconnect()
		if err := store.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains: %v", err)
		}
		if got := len(srv.SnapshotQuickAskRequests()); got != 0 {
			t.Fatalf("offline superseded reconnect refresh sent %d quick-ask POSTs, want 0", got)
		}
		if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
			t.Fatalf("expected offline queued quick ask to remain pending, got %d", got)
		}
	})
}

func TestWorkspaceSupersededRefreshNeverReturnsNilOnUnboundWorkspace(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	store := newTestAppStore(t, nil)
	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	store.SetOnline(false)

	var switchOwner atomic.Bool
	var gateRooms atomic.Bool
	gateRooms.Store(true)
	var gateTenants atomic.Bool
	r1AtRooms := make(chan struct{})
	releaseR1 := make(chan struct{})
	r2AtTenants := make(chan struct{})
	releaseR2 := make(chan struct{})
	freeR1 := sync.OnceFunc(func() { close(releaseR1) })
	freeR2 := sync.OnceFunc(func() { close(releaseR2) })
	t.Cleanup(func() {
		freeR1()
		freeR2()
	})

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/me":
			if switchOwner.Load() {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_owner_b"}})
				return true
			}
		case "/v0/tenants":
			if gateTenants.Swap(false) {
				close(r2AtTenants)
				select {
				case <-releaseR2:
				case <-r.Context().Done():
					return true
				}
			}
		case "/v0/tenants/" + srv.TenantID + "/rooms":
			if gateRooms.Swap(false) {
				close(r1AtRooms)
				select {
				case <-releaseR1:
				case <-r.Context().Done():
					return true
				}
			}
		}
		return false
	})

	// 1. R1 binds owner A and blocks inside /rooms.
	r1Done := make(chan error, 1)
	go func() { r1Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r1AtRooms:
	case <-ctx.Done():
		t.Fatal("timed out waiting for R1 at /rooms")
	}

	// 2. R2 detects owner change to B, clears workspace (empty scope), and stalls at /v0/tenants.
	switchOwner.Store(true)
	gateTenants.Store(true)
	r2Done := make(chan error, 1)
	go func() { r2Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r2AtTenants:
	case <-ctx.Done():
		t.Fatal("timed out waiting for R2 at /v0/tenants")
	}
	if sess := store.OutboxSession(); sess.Scope != "" || sess.Verified {
		t.Fatalf("expected unbound cleared workspace while R2 is at /v0/tenants, got scope=%q verified=%v", sess.Scope, sess.Verified)
	}

	// 3. Release R1: it must return a non-nil error (NEVER nil on an unbound empty workspace).
	freeR1()
	if err1 := <-r1Done; !errors.Is(err1, context.Canceled) {
		t.Fatalf("R1 superseded while workspace is unbound returned %v, want context.Canceled", err1)
	}

	freeR2()
	if err2 := <-r2Done; err2 != nil {
		t.Fatalf("R2 failed: %v", err2)
	}
	if sess := store.OutboxSession(); !sess.Verified || sess.Scope == "" {
		t.Fatalf("expected R2 to bind owner B, got scope=%q verified=%v", sess.Scope, sess.Verified)
	}
}

func TestWorkspaceScheduleRefreshWaitsForAccountChangeRecheckAndSkipsOffline(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	store := newTestAppStore(t, nil)
	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	oldScope := store.OutboxSession().Scope
	store.SetOnline(false)

	var meCalls atomic.Int32
	var roomsCalls atomic.Int32
	secondMe := make(chan struct{}, 1)
	recheckAtTenants := make(chan struct{})
	releaseRecheck := make(chan struct{})
	freeRecheck := sync.OnceFunc(func() { close(releaseRecheck) })
	t.Cleanup(freeRecheck)
	var gateTenants atomic.Bool
	gateTenants.Store(true)

	const postRecheckRoomID = "room_post_recheck_hydrated"
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/me":
			if meCalls.Add(1) == 2 {
				select {
				case secondMe <- struct{}{}:
				default:
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_recheck_switched"}})
			return true
		case "/v0/tenants":
			if gateTenants.Swap(false) {
				close(recheckAtTenants)
				select {
				case <-releaseRecheck:
				case <-r.Context().Done():
					return true
				}
			}
			return false
		case "/v0/tenants/" + srv.TenantID + "/rooms":
			roomsCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{{ID: postRecheckRoomID, TenantID: srv.TenantID, Name: "Post-Recheck Hydrated Room"}},
			})
			return true
		}
		return false
	})

	store.SetOnline(true)
	select {
	case <-recheckAtTenants:
	case <-ctx.Done():
		t.Fatal("timed out waiting for SetOnline recheck at /v0/tenants")
	}

	// Trigger scheduleCoalescedRefresh while SetOnline's account-change recheck
	// has already cleared the old workspace but not yet finished ListTenants/bindWorkspace.
	store.mu.RLock()
	gen := store.connGen
	store.mu.RUnlock()
	store.scheduleCoalescedRefresh(ctx, gen)

	select {
	case <-secondMe:
		t.Fatal("scheduleCoalescedRefresh issued /v0/me before account-change recheck completed")
	case <-time.After(80 * time.Millisecond):
	}
	if roomsCalls.Load() != 0 || len(store.Snapshot().Rooms) != 0 {
		t.Fatalf("expected 0 rooms before post-recheck hydration, calls=%d rooms=%+v", roomsCalls.Load(), store.Snapshot().Rooms)
	}

	freeRecheck()
	deadline := time.Now().Add(5 * time.Second)
	for {
		store.mu.RLock()
		running := store.refreshRunning
		store.mu.RUnlock()
		v := store.OutboxSession()
		if !running && v.Verified && v.Scope != "" && v.Scope != oldScope {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for switched recheck + refresh to settle (running=%v scope=%q verified=%v)", running, v.Scope, v.Verified)
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Positively verify full post-recheck hydration ran and populated the switched account's room.
	if roomsCalls.Load() < 1 {
		t.Fatalf("expected post-recheck full hydration to fetch /rooms at least once, got %d", roomsCalls.Load())
	}
	rooms := store.Snapshot().Rooms
	if len(rooms) != 1 || rooms[0].ID != postRecheckRoomID {
		t.Fatalf("expected post-recheck full hydration room %q, got %+v", postRecheckRoomID, rooms)
	}

	// Once offline, scheduleCoalescedRefresh must not start a network refresh.
	store.SetOnline(false)
	meCalls.Store(0)
	store.scheduleCoalescedRefresh(ctx, gen)
	deadline = time.Now().Add(5 * time.Second)
	for {
		store.mu.RLock()
		running := store.refreshRunning
		store.mu.RUnlock()
		if !running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("offline scheduleCoalescedRefresh did not exit")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := meCalls.Load(); got != 0 {
		t.Fatalf("offline scheduleCoalescedRefresh issued %d /v0/me requests, want 0", got)
	}
}

func TestWaitBackgroundDrainsTracksReconnectQuickAskAndCancelsCleanly(t *testing.T) {
	t.Parallel()
	for _, trigger := range []string{"set-online", "schedule-refresh"} {
		t.Run(trigger, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)
			srv.SeedAllFixtures()

			store := newTestAppStore(t, nil)
			if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
				t.Fatalf("ConfigurePreviewHost: %v", err)
			}
			waitInitialConnectSettled(t, ctx, store)

			if trigger == "set-online" {
				store.SetOnline(false)
				pauseDeadline := time.Now().Add(4 * time.Second)
				for store.Snapshot().SSEState != realtime.StatePaused {
					if time.Now().After(pauseDeadline) {
						t.Fatalf("SSE did not reach paused (got %q)", store.Snapshot().SSEState)
					}
					time.Sleep(5 * time.Millisecond)
				}
			}
			if _, err := store.QueueQuickAsk(ctx, "blocked-reconnect-quickask-"+trigger, api.QuickAskSourceMobile); err != nil {
				t.Fatalf("QueueQuickAsk: %v", err)
			}

			qaStarted := make(chan struct{})
			releaseQA := make(chan struct{})
			freeQA := sync.OnceFunc(func() { close(releaseQA) })
			t.Cleanup(freeQA)
			var onceQA atomic.Bool

			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/quick-ask") && onceQA.CompareAndSwap(false, true) {
					close(qaStarted)
					select {
					case <-releaseQA:
					case <-r.Context().Done():
						return true
					}
				}
				return false
			})

			if trigger == "set-online" {
				store.SetOnline(true)
			} else {
				store.mu.RLock()
				gen := store.connGen
				store.mu.RUnlock()
				store.scheduleCoalescedRefresh(ctx, gen)
			}

			select {
			case <-qaStarted:
			case <-ctx.Done():
				t.Fatal("timed out waiting for reconnect QuickAsk POST to start")
			}

			// Canceled wait must return promptly while QuickAsk POST stays blocked.
			shortCtx, shortCancel := context.WithTimeout(ctx, 30*time.Millisecond)
			err = store.WaitBackgroundDrains(shortCtx)
			shortCancel()
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("WaitBackgroundDrains with short deadline returned %v, want DeadlineExceeded", err)
			}

			// Uncanceled wait must block until the in-flight reconnect QuickAsk POST completes.
			waitDone := make(chan error, 1)
			go func() { waitDone <- store.WaitBackgroundDrains(ctx) }()
			select {
			case wErr := <-waitDone:
				t.Fatalf("WaitBackgroundDrains returned early while reconnect QuickAsk POST was still blocked: %v", wErr)
			case <-time.After(40 * time.Millisecond):
			}

			freeQA()
			select {
			case wErr := <-waitDone:
				if wErr != nil {
					t.Fatalf("WaitBackgroundDrains after QuickAsk release: %v", wErr)
				}
			case <-ctx.Done():
				t.Fatal("WaitBackgroundDrains did not return after QuickAsk POST completed")
			}

			if got := len(srv.SnapshotQuickAskRequests()); got != 1 {
				t.Fatalf("recorded QuickAsk POSTs = %d, want 1", got)
			}
			if got := len(store.PendingQuickAskItems(ctx)); got != 0 {
				t.Fatalf("remaining queued QuickAsks = %d, want 0", got)
			}
		})
	}
}
