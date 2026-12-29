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

	const (
		switchedRoom1ID = "room_switched_same_owner_1"
		switchedRoom2ID = "room_switched_same_owner_2"
	)
	var roomsCalls atomic.Int32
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
			n := roomsCalls.Add(1)
			roomID, roomName := switchedRoom1ID, "Switched Same Owner Room 1"
			if n >= 2 {
				roomID, roomName = switchedRoom2ID, "Switched Same Owner Room 2"
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{{ID: roomID, TenantID: srv.TenantID, Name: roomName}},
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
	if roomsCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 /rooms fetch after Refresh 1, got %d", roomsCalls.Load())
	}
	if rooms := store.Snapshot().Rooms; len(rooms) != 1 || rooms[0].ID != switchedRoom1ID {
		t.Fatalf("expected Refresh 1 to hydrate switched owner room %q, got %+v", switchedRoom1ID, rooms)
	}

	freeR2()
	if err2 := <-r2Done; err2 != nil {
		t.Fatalf("Refresh 2 failed: %v", err2)
	}
	final := store.OutboxSession()
	if !final.Verified || final.Scope != got.Scope {
		t.Fatalf("expected switched workspace to remain verified on %q, got scope=%q verified=%v", got.Scope, final.Scope, final.Verified)
	}
	if roomsCalls.Load() < 2 {
		t.Fatalf("expected >= 2 /rooms fetches after Refresh 2, got %d", roomsCalls.Load())
	}
	if rooms := store.Snapshot().Rooms; len(rooms) != 1 || rooms[0].ID != switchedRoom2ID {
		t.Fatalf("expected Refresh 2 to hydrate distinct room %q, got %+v", switchedRoom2ID, rooms)
	}
}

func TestWorkspaceRefreshStaleDifferentIdentityFencedByUnchangedNewerObservation(t *testing.T) {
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
	initial := store.OutboxSession()
	initialRooms := store.Snapshot().Rooms
	if !initial.Verified || initial.Scope == "" || len(initialRooms) == 0 {
		t.Fatalf("expected verified initial owner A with rooms, got scope=%q verified=%v rooms=%d", initial.Scope, initial.Verified, len(initialRooms))
	}

	var meCalls atomic.Int32
	var failTenants503 atomic.Bool
	r1AtMe := make(chan struct{})
	releaseR1Me := make(chan struct{})
	freeR1Me := sync.OnceFunc(func() { close(releaseR1Me) })
	t.Cleanup(freeR1Me)

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			if meCalls.Add(1) == 1 {
				// R1 gets seq=1 and blocks before delivering stale account B.
				close(r1AtMe)
				select {
				case <-releaseR1Me:
				case <-r.Context().Done():
					return true
				}
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_stale_B"}})
				return true
			}
			// Newer R2 observes unchanged current account A (without actor fallback so 503 /v0/tenants fails R2).
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: srv.Identity.Account})
			return true
		case "/v0/tenants":
			if failTenants503.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return true
			}
		case "/v0/tenants/" + srv.TenantID + "/rooms":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{
					{ID: "room_stale_b_1", TenantID: srv.TenantID, Name: "Stale B 1"},
					{ID: "room_stale_b_2", TenantID: srv.TenantID, Name: "Stale B 2"},
					{ID: "room_stale_b_3", TenantID: srv.TenantID, Name: "Stale B 3"},
				},
			})
			return true
		}
		return false
	})

	// 1. Start older R1 (will observe stale account B after stalling in /v0/me).
	r1Done := make(chan error, 1)
	go func() { r1Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r1AtMe:
	case <-ctx.Done():
		t.Fatal("timed out waiting for R1 at /v0/me")
	}

	// 2. Newer R2 observes unchanged account A, then fails transiently with 503 at /v0/tenants.
	failTenants503.Store(true)
	if err2 := store.RefreshActiveHost(ctx); err2 == nil {
		t.Fatal("expected R2 to fail on 503 /v0/tenants")
	}
	failTenants503.Store(false)

	// 3. Release stale R1(B): it MUST NOT clear A or bind/hydrate B.
	freeR1Me()
	if err1 := <-r1Done; !errors.Is(err1, context.Canceled) {
		t.Fatalf("expected stale R1(B) after newer R2(A) to fail with context.Canceled, got %v", err1)
	}
	after := store.OutboxSession()
	if !after.Verified || after.Scope != initial.Scope {
		t.Fatalf("stale R1(B) altered bound owner A: got scope=%q verified=%v, want scope=%q", after.Scope, after.Verified, initial.Scope)
	}
	for _, rm := range store.Snapshot().Rooms {
		if strings.HasPrefix(rm.ID, "room_stale_b_") {
			t.Fatalf("stale R1(B) hydrated room %q into owner A workspace", rm.ID)
		}
	}
}

func TestWorkspaceRefreshOlderSameAccountBindNeverRegressesObservedIdentitySeq(t *testing.T) {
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
	store.SetOnline(false)

	const tenant2 = "ten_2_monotonic"
	var meCalls atomic.Int32
	var tenantCalls atomic.Int32
	r2AtTenants := make(chan struct{})
	releaseR2Tenants := make(chan struct{})
	freeR2Tenants := sync.OnceFunc(func() { close(releaseR2Tenants) })
	r3AtMe := make(chan struct{})
	releaseR3Me := make(chan struct{})
	freeR3Me := sync.OnceFunc(func() { close(releaseR3Me) })
	t.Cleanup(func() {
		freeR2Tenants()
		freeR3Me()
	})

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.URL.Path == "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			switch meCalls.Add(1) {
			case 1:
				// seq 2: account A (will stall at /v0/tenants and bind tenant2 later).
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: srv.Identity.Account})
				return true
			case 2:
				// seq 3: stale account B stalled in /v0/me.
				close(r3AtMe)
				select {
				case <-releaseR3Me:
				case <-r.Context().Done():
					return true
				}
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_stale_B_seq3"}})
				return true
			default:
				// seq 4: unchanged account A (no actor fallback so 503 /v0/tenants fails seq 4).
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: srv.Identity.Account})
				return true
			}
		case r.URL.Path == "/v0/tenants":
			switch tenantCalls.Add(1) {
			case 1:
				// seq 2 stalls here, then returns tenant2 under the same account A.
				close(r2AtTenants)
				select {
				case <-releaseR2Tenants:
				case <-r.Context().Done():
					return true
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.TenantList{
					Items: []api.Tenant{{ID: tenant2, Name: "Tenant 2 Monotonic", CreatedAt: time.Now().UTC()}},
				})
				return true
			case 2:
				// seq 4 fails transiently on /v0/tenants with 503.
				w.WriteHeader(http.StatusServiceUnavailable)
				return true
			}
		case r.URL.Path == "/v0/tenants/"+tenant2+"/rooms":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{{ID: "room_a_t2", TenantID: tenant2, Name: "Account A Tenant 2"}},
			})
			return true
		case strings.HasPrefix(r.URL.Path, "/v0/tenants/"+tenant2+"/"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[]}`))
			return true
		case r.URL.Path == "/v0/tenants/"+srv.TenantID+"/rooms":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{{ID: "room_stale_b_seq3", TenantID: srv.TenantID, Name: "Stale B Seq 3"}},
			})
			return true
		}
		return false
	})

	// 1. seq 2 (account A) finishes /v0/me and stalls at /v0/tenants.
	r2Done := make(chan error, 1)
	go func() { r2Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r2AtTenants:
	case <-ctx.Done():
		t.Fatal("timed out waiting for seq 2 at /v0/tenants")
	}

	// 2. seq 3 (account B) starts and stalls inside /v0/me.
	r3Done := make(chan error, 1)
	go func() { r3Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-r3AtMe:
	case <-ctx.Done():
		t.Fatal("timed out waiting for seq 3 at /v0/me")
	}

	// 3. seq 4 (unchanged account A) finishes /v0/me (advancing observedIdentitySeq) and hits 503 /v0/tenants.
	if err4 := store.RefreshActiveHost(ctx); err4 == nil {
		t.Fatal("expected seq 4 to fail on 503 /v0/tenants")
	}

	// 4. Release older seq 2 (A -> tenant2): binding (A, T2) must NOT regress observedIdentitySeq below seq 4.
	freeR2Tenants()
	if err2 := <-r2Done; err2 != nil {
		t.Fatalf("seq 2 bind (A, T2) failed: %v", err2)
	}
	boundT2 := store.OutboxSession()
	if !boundT2.Verified || boundT2.TenantID != tenant2 {
		t.Fatalf("expected verified (A, %s), got %+v", tenant2, boundT2)
	}

	// 5. Release stale seq 3 (B): must be fenced out by seq 4's observation and NEVER bind B.
	freeR3Me()
	if err3 := <-r3Done; !errors.Is(err3, context.Canceled) {
		t.Fatalf("expected stale seq 3 (B) to fail with context.Canceled, got %v", err3)
	}
	after := store.OutboxSession()
	if !after.Verified || after.Scope != boundT2.Scope || after.TenantID != tenant2 {
		t.Fatalf("stale seq 3 (B) corrupted (A, T2) workspace: got %+v, want scope=%q tenant=%q", after, boundT2.Scope, tenant2)
	}
	if rooms := store.Snapshot().Rooms; len(rooms) != 1 || rooms[0].ID != "room_a_t2" {
		t.Fatalf("expected only Account A Tenant 2 room, got %+v", rooms)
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

func TestWorkspaceSupersededRefreshNeverAdoptsDifferentTenantUnderSameAccount(t *testing.T) {
	t.Parallel()
	for _, blockAt := range []string{"me", "tenants"} {
		t.Run("blocked-at-"+blockAt, func(t *testing.T) {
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
			t1Session := store.OutboxSession()
			if !t1Session.Verified || t1Session.TenantID != srv.TenantID {
				t.Fatalf("unexpected initial T1 session: %+v", t1Session)
			}

			const tenant2 = "ten_2_same_account"
			var switchTenant2 atomic.Bool
			var t2QuickAsks atomic.Int32
			var gateMe atomic.Bool
			var gateTenants atomic.Bool
			gateMe.Store(blockAt == "me")
			gateTenants.Store(blockAt == "tenants")
			r1Blocked := make(chan struct{})
			releaseR1 := make(chan struct{})
			freeR1 := sync.OnceFunc(func() { close(releaseR1) })
			t.Cleanup(freeR1)

			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				switch {
				case r.URL.Path == "/v0/me":
					if gateMe.Swap(false) {
						close(r1Blocked)
						select {
						case <-releaseR1:
						case <-r.Context().Done():
							return true
						}
					}
					return false
				case r.URL.Path == "/v0/tenants":
					if gateTenants.Swap(false) {
						close(r1Blocked)
						select {
						case <-releaseR1:
						case <-r.Context().Done():
							return true
						}
					}
					if switchTenant2.Load() {
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(api.TenantList{
							Items: []api.Tenant{{ID: tenant2, Name: "Tenant 2", CreatedAt: time.Now().UTC()}},
						})
						return true
					}
					return false
				case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+tenant2+"/quick-ask":
					t2QuickAsks.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{
						Status:    api.QuickAskStatusAnswered,
						RoomID:    "room_t2",
						MessageID: "msg_t2",
					})
					return true
				case strings.HasPrefix(r.URL.Path, "/v0/tenants/"+tenant2+"/"):
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"items":[]}`))
					return true
				}
				return false
			})

			// 1. Start reconnect full refresh R1 while bound to (A, T1) and block at /me or /tenants.
			store.mu.RLock()
			gen := store.connGen
			store.mu.RUnlock()
			store.scheduleCoalescedRefresh(ctx, gen)
			select {
			case <-r1Blocked:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for R1 to block at %s", blockAt)
			}

			// 2. Manual refresh switches to different tenant T2 under the SAME account A.
			switchTenant2.Store(true)
			if err := store.RefreshActiveHost(ctx); err != nil {
				t.Fatalf("manual switch to T2 failed: %v", err)
			}
			t2Session := store.OutboxSession()
			if !t2Session.Verified || t2Session.TenantID != tenant2 || t2Session.Scope == t1Session.Scope || t2Session.Generation <= t1Session.Generation {
				t.Fatalf("expected verified T2 workspace with newer generation, got %+v (T1=%+v)", t2Session, t1Session)
			}

			// 3. Queue a new QuickAsk inside T2.
			if _, err := store.QueueQuickAsk(ctx, "t2-queued-ask", api.QuickAskSourceMobile); err != nil {
				t.Fatalf("QueueQuickAsk in T2: %v", err)
			}

			// 4. Release stale R1: it must NOT adopt T2's session or replay T2's QuickAsk.
			freeR1()
			if err := store.WaitBackgroundDrains(ctx); err != nil {
				t.Fatalf("WaitBackgroundDrains: %v", err)
			}
			if got := t2QuickAsks.Load(); got != 0 {
				t.Fatalf("superseded R1 adopted T2 session and sent %d QuickAsk POSTs, want 0", got)
			}
			if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
				t.Fatalf("expected T2 QuickAsk to remain pending, got %d", got)
			}
		})
	}
}

func TestWorkspaceBindSessionCapturedAtomicallyBeforeConcurrentTenantSwitch(t *testing.T) {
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
	t1Session := store.OutboxSession()
	if !t1Session.Verified || t1Session.TenantID != srv.TenantID {
		t.Fatalf("unexpected initial T1 session: %+v", t1Session)
	}

	const tenant2 = "ten_2_post_bind_race"
	var switchTenant2 atomic.Bool
	var t2QuickAsks atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.URL.Path == "/v0/tenants" && switchTenant2.Load():
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.TenantList{
				Items: []api.Tenant{{ID: tenant2, Name: "Tenant 2 Post-Bind", CreatedAt: time.Now().UTC()}},
			})
			return true
		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+tenant2+"/quick-ask":
			t2QuickAsks.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{
				Status:    api.QuickAskStatusAnswered,
				RoomID:    "room_t2_post_bind",
				MessageID: "msg_t2_post_bind",
			})
			return true
		case strings.HasPrefix(r.URL.Path, "/v0/tenants/"+tenant2+"/"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[]}`))
			return true
		}
		return false
	})

	// Pause R1 right after its bindWorkspace call returns while R2 switches to T2 and queues a T2 QuickAsk.
	var pauseOnce atomic.Bool
	pauseOnce.Store(true)
	r1AfterBind := make(chan struct{})
	releaseR1AfterBind := make(chan struct{})
	freeR1AfterBind := sync.OnceFunc(func() { close(releaseR1AfterBind) })
	t.Cleanup(freeR1AfterBind)
	store.mu.Lock()
	store.testAfterBindWorkspace = func() {
		if pauseOnce.Swap(false) {
			close(r1AfterBind)
			select {
			case <-releaseR1AfterBind:
			case <-ctx.Done():
			}
		}
	}
	gen := store.connGen
	store.mu.Unlock()

	store.scheduleCoalescedRefresh(ctx, gen)
	select {
	case <-r1AfterBind:
	case <-ctx.Done():
		t.Fatal("timed out waiting for R1 right after bindWorkspace")
	}

	switchTenant2.Store(true)
	if err := store.RefreshActiveHost(ctx); err != nil {
		t.Fatalf("R2 switch to T2 failed: %v", err)
	}
	t2Session := store.OutboxSession()
	if !t2Session.Verified || t2Session.TenantID != tenant2 || t2Session.Scope == t1Session.Scope {
		t.Fatalf("expected verified T2 workspace, got %+v", t2Session)
	}
	if _, err := store.QueueQuickAsk(ctx, "t2-post-bind-ask", api.QuickAskSourceMobile); err != nil {
		t.Fatalf("QueueQuickAsk in T2: %v", err)
	}

	freeR1AfterBind()
	if err := store.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains: %v", err)
	}
	if got := t2QuickAsks.Load(); got != 0 {
		t.Fatalf("R1 read T2 session after bindWorkspace and sent %d QuickAsk POSTs, want 0", got)
	}
	if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
		t.Fatalf("expected T2 QuickAsk to remain pending, got %d", got)
	}
}

func TestWorkspacePausedReconnectReverifiedSameOwnerPreservesReplay(t *testing.T) {
	t.Parallel()
	for _, blockAt := range []string{"me", "tenants"} {
		t.Run("blocked-at-"+blockAt, func(t *testing.T) {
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
			initial := store.OutboxSession()

			if _, err := store.QueueQuickAsk(ctx, "paused-reconnect-same-owner-"+blockAt, api.QuickAskSourceMobile); err != nil {
				t.Fatalf("QueueQuickAsk: %v", err)
			}
			if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
				t.Fatalf("pending quick asks = %d, want 1", got)
			}

			// Simulate SSE drop while online: pauses the workspace (Verified=false, generation+1, same scope/tenant).
			store.mu.RLock()
			gen := store.connGen
			store.mu.RUnlock()
			store.applyRealtimeState(ctx, gen, realtime.StateReconnecting, errors.New("stream drop"))
			paused := store.OutboxSession()
			if paused.Verified || paused.Scope != initial.Scope || paused.TenantID != initial.TenantID || paused.Generation != initial.Generation+1 {
				t.Fatalf("expected paused unverified same owner at gen+1, got %+v (initial=%+v)", paused, initial)
			}

			var gateMe atomic.Bool
			var gateTenants atomic.Bool
			gateMe.Store(blockAt == "me")
			gateTenants.Store(blockAt == "tenants")
			r1Blocked := make(chan struct{})
			releaseR1 := make(chan struct{})
			freeR1 := sync.OnceFunc(func() { close(releaseR1) })
			t.Cleanup(freeR1)

			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				switch r.URL.Path {
				case "/v0/me":
					if gateMe.Swap(false) {
						close(r1Blocked)
						select {
						case <-releaseR1:
						case <-r.Context().Done():
							return true
						}
					}
				case "/v0/tenants":
					if gateTenants.Swap(false) {
						close(r1Blocked)
						select {
						case <-releaseR1:
						case <-r.Context().Done():
							return true
						}
					}
				}
				return false
			})

			// Simulate SSE StateReconnecting -> StateConnected: launches reconnect full refresh R1 while paused.
			store.applyRealtimeState(ctx, gen, realtime.StateConnected, nil)
			select {
			case <-r1Blocked:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for paused reconnect refresh R1 at %s", blockAt)
			}

			// Manual refresh verifies the exact same (host, scope, tenant, generation) online while R1 is stalled.
			if err := store.RefreshActiveHost(ctx); err != nil {
				t.Fatalf("manual RefreshActiveHost failed: %v", err)
			}
			verified := store.OutboxSession()
			if !verified.Verified || verified.Scope != paused.Scope || verified.TenantID != paused.TenantID || verified.Generation != paused.Generation {
				t.Fatalf("expected identical reverified owner at gen %d, got %+v (paused=%+v)", paused.Generation, verified, paused)
			}
			if got := len(srv.SnapshotQuickAskRequests()); got != 0 {
				t.Fatalf("expected 0 quick-ask POSTs before R1 releases, got %d", got)
			}

			// Releasing R1 must preserve replay for the identical reverified online owner.
			freeR1()
			if err := store.WaitBackgroundDrains(ctx); err != nil {
				t.Fatalf("WaitBackgroundDrains: %v", err)
			}
			if got := len(srv.SnapshotQuickAskRequests()); got != 1 {
				t.Fatalf("quick-ask POSTs = %d, want 1", got)
			}
			if got := len(store.PendingQuickAskItems(ctx)); got != 0 {
				t.Fatalf("remaining queued quick asks = %d, want 0", got)
			}
		})
	}
}

func TestWorkspaceBindWorkspaceMuContentionSupersededReplay(t *testing.T) {
	t.Parallel()
	for _, sameOwner := range []bool{true, false} {
		name := "same-verified-online-owner-replays"
		if !sameOwner {
			name = "different-tenant-skips-replay"
		}
		t.Run(name, func(t *testing.T) {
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
			t1Session := store.OutboxSession()

			const tenant2 = "ten_2_workspace_mu_race"
			var switchTenant2 atomic.Bool
			var t2QuickAsks atomic.Int32
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				switch {
				case r.URL.Path == "/v0/tenants" && switchTenant2.Load():
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.TenantList{
						Items: []api.Tenant{{ID: tenant2, Name: "Tenant 2 WorkspaceMu", CreatedAt: time.Now().UTC()}},
					})
					return true
				case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+tenant2+"/quick-ask":
					t2QuickAsks.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{
						Status:    api.QuickAskStatusAnswered,
						RoomID:    "room_t2_wsmu",
						MessageID: "msg_t2_wsmu",
					})
					return true
				case strings.HasPrefix(r.URL.Path, "/v0/tenants/"+tenant2+"/"):
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"items":[]}`))
					return true
				}
				return false
			})

			if sameOwner {
				if _, err := store.QueueQuickAsk(ctx, "queued-workspace-mu-same", api.QuickAskSourceMobile); err != nil {
					t.Fatalf("QueueQuickAsk: %v", err)
				}
			}

			// Pause R1 after store_refresh.go's pre-bind check and immediately before bindWorkspaceSession
			// enters workspaceMu so manual R2 acquires workspaceMu and binds first.
			var pauseOnce atomic.Bool
			pauseOnce.Store(true)
			r1BeforeBind := make(chan struct{})
			releaseR1BeforeBind := make(chan struct{})
			freeR1BeforeBind := sync.OnceFunc(func() { close(releaseR1BeforeBind) })
			t.Cleanup(freeR1BeforeBind)

			store.mu.Lock()
			store.testBeforeBindWorkspace = func() {
				if pauseOnce.Swap(false) {
					close(r1BeforeBind)
					select {
					case <-releaseR1BeforeBind:
					case <-ctx.Done():
					}
				}
			}
			gen := store.connGen
			store.mu.Unlock()

			store.scheduleCoalescedRefresh(ctx, gen)
			select {
			case <-r1BeforeBind:
			case <-ctx.Done():
				t.Fatal("timed out waiting for R1 before bindWorkspaceSession")
			}

			if !sameOwner {
				switchTenant2.Store(true)
			}
			if err := store.RefreshActiveHost(ctx); err != nil {
				t.Fatalf("manual R2 RefreshActiveHost failed: %v", err)
			}
			if !sameOwner {
				t2Session := store.OutboxSession()
				if !t2Session.Verified || t2Session.TenantID != tenant2 || t2Session.Scope == t1Session.Scope {
					t.Fatalf("expected verified T2 workspace, got %+v", t2Session)
				}
				if _, err := store.QueueQuickAsk(ctx, "queued-workspace-mu-t2", api.QuickAskSourceMobile); err != nil {
					t.Fatalf("QueueQuickAsk in T2: %v", err)
				}
			}

			freeR1BeforeBind()
			if err := store.WaitBackgroundDrains(ctx); err != nil {
				t.Fatalf("WaitBackgroundDrains: %v", err)
			}
			if sameOwner {
				if got := len(srv.SnapshotQuickAskRequests()); got != 1 {
					t.Fatalf("quick-ask POSTs = %d, want 1", got)
				}
				if got := len(store.PendingQuickAskItems(ctx)); got != 0 {
					t.Fatalf("remaining queued quick asks = %d, want 0", got)
				}
			} else {
				if got := t2QuickAsks.Load(); got != 0 {
					t.Fatalf("superseded R1 replayed T2 QuickAsk (%d POSTs), want 0", got)
				}
				if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
					t.Fatalf("expected T2 QuickAsk to remain pending, got %d", got)
				}
			}
		})
	}
}

func TestWorkspaceSupersededTransientRefreshErrorPreservesReplay(t *testing.T) {
	t.Parallel()
	for _, failAt := range []string{"me", "tenants"} {
		t.Run("superseded-"+failAt+"-503-replays", func(t *testing.T) {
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

			if _, err := store.QueueQuickAsk(ctx, "superseded-503-"+failAt, api.QuickAskSourceMobile); err != nil {
				t.Fatalf("QueueQuickAsk: %v", err)
			}

			var gateMe atomic.Bool
			var gateTenants atomic.Bool
			gateMe.Store(failAt == "me")
			gateTenants.Store(failAt == "tenants")
			var actorlessMeOnce atomic.Bool
			actorlessMeOnce.Store(failAt == "tenants")
			r1Blocked := make(chan struct{})
			releaseR1 := make(chan struct{})
			freeR1 := sync.OnceFunc(func() { close(releaseR1) })
			t.Cleanup(freeR1)

			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				switch r.URL.Path {
				case "/v0/me":
					if gateMe.Swap(false) {
						close(r1Blocked)
						select {
						case <-releaseR1:
						case <-r.Context().Done():
							return true
						}
						w.WriteHeader(http.StatusServiceUnavailable)
						return true
					}
					if actorlessMeOnce.Swap(false) {
						// Omit actor fallback so R1's 503 /v0/tenants actually fails R1.
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: srv.Identity.Account})
						return true
					}
				case "/v0/tenants":
					if gateTenants.Swap(false) {
						close(r1Blocked)
						select {
						case <-releaseR1:
						case <-r.Context().Done():
							return true
						}
						w.WriteHeader(http.StatusServiceUnavailable)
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
			case <-r1Blocked:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for R1 at %s", failAt)
			}

			// Manual R2 verifies the exact same online pinned owner while R1 is blocked.
			if err := store.RefreshActiveHost(ctx); err != nil {
				t.Fatalf("manual R2 RefreshActiveHost failed: %v", err)
			}
			if got := len(srv.SnapshotQuickAskRequests()); got != 0 {
				t.Fatalf("expected 0 quick-ask POSTs before R1 releases, got %d", got)
			}

			// Release R1 with transient 503: superseded by identical verified online owner, so drain must run.
			freeR1()
			if err := store.WaitBackgroundDrains(ctx); err != nil {
				t.Fatalf("WaitBackgroundDrains: %v", err)
			}
			if got := len(srv.SnapshotQuickAskRequests()); got != 1 {
				t.Fatalf("quick-ask POSTs = %d, want 1", got)
			}
			if got := len(store.PendingQuickAskItems(ctx)); got != 0 {
				t.Fatalf("remaining queued quick asks = %d, want 0", got)
			}
		})
	}

	t.Run("superseded-me-503-different-tenant-skips-replay", func(t *testing.T) {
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
		t1Session := store.OutboxSession()

		const tenant2 = "ten_2_superseded_503"
		var switchTenant2 atomic.Bool
		var t2QuickAsks atomic.Int32
		var gateMe atomic.Bool
		gateMe.Store(true)
		r1Blocked := make(chan struct{})
		releaseR1 := make(chan struct{})
		freeR1 := sync.OnceFunc(func() { close(releaseR1) })
		t.Cleanup(freeR1)

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			switch {
			case r.URL.Path == "/v0/me" && gateMe.Swap(false):
				close(r1Blocked)
				select {
				case <-releaseR1:
				case <-r.Context().Done():
					return true
				}
				w.WriteHeader(http.StatusServiceUnavailable)
				return true
			case r.URL.Path == "/v0/tenants" && switchTenant2.Load():
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.TenantList{
					Items: []api.Tenant{{ID: tenant2, Name: "Tenant 2 Superseded 503", CreatedAt: time.Now().UTC()}},
				})
				return true
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+tenant2+"/quick-ask":
				t2QuickAsks.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{Status: api.QuickAskStatusAnswered, RoomID: "room_t2", MessageID: "msg_t2"})
				return true
			case strings.HasPrefix(r.URL.Path, "/v0/tenants/"+tenant2+"/"):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"items":[]}`))
				return true
			}
			return false
		})

		store.mu.RLock()
		gen := store.connGen
		store.mu.RUnlock()
		store.scheduleCoalescedRefresh(ctx, gen)
		select {
		case <-r1Blocked:
		case <-ctx.Done():
			t.Fatal("timed out waiting for R1 at /v0/me")
		}

		switchTenant2.Store(true)
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("R2 switch to T2 failed: %v", err)
		}
		if sess := store.OutboxSession(); !sess.Verified || sess.TenantID != tenant2 || sess.Scope == t1Session.Scope {
			t.Fatalf("expected verified T2 workspace, got %+v", sess)
		}
		if _, err := store.QueueQuickAsk(ctx, "t2-503-skip", api.QuickAskSourceMobile); err != nil {
			t.Fatalf("QueueQuickAsk in T2: %v", err)
		}

		freeR1()
		if err := store.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains: %v", err)
		}
		if got := t2QuickAsks.Load(); got != 0 {
			t.Fatalf("superseded 503 R1 replayed T2 QuickAsk (%d POSTs), want 0", got)
		}
		if got := len(store.PendingQuickAskItems(ctx)); got != 1 {
			t.Fatalf("expected T2 QuickAsk to remain pending, got %d", got)
		}
	})

	t.Run("negative-controls", func(t *testing.T) {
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

		// 1. Un-superseded 503 at /v0/me and /v0/tenants must still return an error.
		var mode atomic.Value
		mode.Store("")
		cancelBlocked := make(chan struct{})
		releaseCancel := make(chan struct{})
		freeCancel := sync.OnceFunc(func() { close(releaseCancel) })
		authBlocked := make(chan struct{})
		releaseAuth := make(chan struct{})
		freeAuth := sync.OnceFunc(func() { close(releaseAuth) })
		t.Cleanup(func() {
			freeCancel()
			freeAuth()
		})
		var gateMe atomic.Bool

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			m := mode.Load().(string)
			switch r.URL.Path {
			case "/v0/me":
				if m == "me503" {
					w.WriteHeader(http.StatusServiceUnavailable)
					return true
				}
				if m == "tenants503" {
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: srv.Identity.Account})
					return true
				}
				if m == "superseded-cancel" && gateMe.Swap(false) {
					close(cancelBlocked)
					select {
					case <-releaseCancel:
					case <-r.Context().Done():
						return true
					}
					w.WriteHeader(http.StatusServiceUnavailable)
					return true
				}
				if m == "superseded-401" && gateMe.Swap(false) {
					close(authBlocked)
					select {
					case <-releaseAuth:
					case <-r.Context().Done():
						return true
					}
					w.WriteHeader(http.StatusUnauthorized)
					return true
				}
				if m == "unsuperseded-401" {
					w.WriteHeader(http.StatusUnauthorized)
					return true
				}
			case "/v0/tenants":
				if m == "tenants503" {
					w.WriteHeader(http.StatusServiceUnavailable)
					return true
				}
			}
			return false
		})

		mode.Store("me503")
		if err := store.RefreshActiveHost(ctx); err == nil {
			t.Fatal("expected un-superseded /v0/me 503 to return error")
		}
		mode.Store("tenants503")
		if err := store.RefreshActiveHost(ctx); err == nil {
			t.Fatal("expected un-superseded /v0/tenants 503 to return error")
		}

		// 2. Caller ctx cancellation must NEVER fall back to superseded success.
		mode.Store("superseded-cancel")
		gateMe.Store(true)
		r1Ctx, r1Cancel := context.WithCancel(ctx)
		r1Done := make(chan error, 1)
		go func() { r1Done <- store.RefreshActiveHost(r1Ctx) }()
		select {
		case <-cancelBlocked:
		case <-ctx.Done():
			t.Fatal("timed out waiting for canceled R1 at /v0/me")
		}
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("R2 RefreshActiveHost failed: %v", err)
		}
		r1Cancel()
		if err := <-r1Done; !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled R1 returned %v, want context.Canceled", err)
		}

		// 3. Superseded 401 auth denial must NEVER be swallowed as success.
		mode.Store("superseded-401")
		gateMe.Store(true)
		r1AuthDone := make(chan error, 1)
		go func() { r1AuthDone <- store.RefreshActiveHost(ctx) }()
		select {
		case <-authBlocked:
		case <-ctx.Done():
			t.Fatal("timed out waiting for 401 R1 at /v0/me")
		}
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("R2 RefreshActiveHost before 401 failed: %v", err)
		}
		freeAuth()
		if err := <-r1AuthDone; !identityDenied(err) {
			t.Fatalf("superseded 401 returned %v, want auth denial error", err)
		}

		// 4. Un-superseded 401 auth denial still expires workspace.
		mode.Store("unsuperseded-401")
		if err := store.RefreshActiveHost(ctx); !identityDenied(err) {
			t.Fatalf("un-superseded 401 returned %v, want auth denial error", err)
		}
		if store.Snapshot().Phase != PhaseExpired || store.OutboxSession().Verified {
			t.Fatalf("expected PhaseExpired after un-superseded 401, got phase=%q verified=%v", store.Snapshot().Phase, store.OutboxSession().Verified)
		}
	})
}

func TestWorkspaceSupersededCanceledRefreshNeverReturnsNil(t *testing.T) {
	t.Parallel()

	t.Run("lock-wait-cancel-after-superseded-503", func(t *testing.T) {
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

		var gateMe atomic.Bool
		gateMe.Store(true)
		r1AtMe := make(chan struct{})
		releaseR1Me := make(chan struct{})
		freeR1Me := sync.OnceFunc(func() { close(releaseR1Me) })
		t.Cleanup(freeR1Me)

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == "/v0/me" && gateMe.Swap(false) {
				close(r1AtMe)
				select {
				case <-releaseR1Me:
				case <-r.Context().Done():
					return true
				}
				w.WriteHeader(http.StatusServiceUnavailable)
				return true
			}
			return false
		})

		r1Ctx, r1Cancel := context.WithCancel(ctx)
		defer r1Cancel()
		// Cancel r1Ctx right after the pre-lock check and before s.mu.RLock() inside supersededTransientErrorOutcome.
		store.testBeforeSupersededErrLock = func() {
			r1Cancel()
		}

		r1Done := make(chan error, 1)
		go func() { r1Done <- store.RefreshActiveHost(r1Ctx) }()
		select {
		case <-r1AtMe:
		case <-ctx.Done():
			t.Fatal("timed out waiting for R1 at /v0/me")
		}

		// Identical R2 succeeds and advances appliedRefreshSeq > R1.
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("R2 RefreshActiveHost failed: %v", err)
		}

		// Release R1's 503: R1's ctx cancels while waiting to acquire s.mu.RLock().
		freeR1Me()
		if err := <-r1Done; !errors.Is(err, context.Canceled) {
			t.Fatalf("superseded 503 canceled while awaiting s.mu returned %v, want context.Canceled", err)
		}
	})

	t.Run("cancel-during-legacy-messages-after-identical-r2", func(t *testing.T) {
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

		var gateMessages atomic.Bool
		gateMessages.Store(true)
		r1AtMessages := make(chan struct{})
		releaseR1Messages := make(chan struct{})
		freeR1Messages := sync.OnceFunc(func() { close(releaseR1Messages) })
		t.Cleanup(freeR1Messages)

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			if strings.HasSuffix(r.URL.Path, "/inbox/needs-you") {
				// Force legacy /messages scan path.
				w.WriteHeader(http.StatusNotFound)
				return true
			}
			if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v0/rooms/") && strings.HasSuffix(r.URL.Path, "/messages") && gateMessages.Swap(false) {
				close(r1AtMessages)
				select {
				case <-releaseR1Messages:
				case <-r.Context().Done():
					return true
				}
			}
			return false
		})

		r1Ctx, r1Cancel := context.WithCancel(ctx)
		defer r1Cancel()
		r1Done := make(chan error, 1)
		go func() { r1Done <- store.RefreshActiveHost(r1Ctx) }()
		select {
		case <-r1AtMessages:
		case <-ctx.Done():
			t.Fatal("timed out waiting for R1 at legacy /messages")
		}

		// Identical R2 completes cleanly, superseding R1.
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("R2 RefreshActiveHost failed: %v", err)
		}

		// Cancel R1 while blocked in /messages and release.
		r1Cancel()
		freeR1Messages()
		if err := <-r1Done; !errors.Is(err, context.Canceled) {
			t.Fatalf("superseded R1 canceled during legacy /messages returned %v, want context.Canceled", err)
		}
	})

	t.Run("cancel-during-cache-write-after-identical-r2", func(t *testing.T) {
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

		var blockEmbed atomic.Bool
		embedStarted := make(chan struct{})
		releaseEmbed := make(chan struct{})
		freeEmbed := sync.OnceFunc(func() { close(releaseEmbed) })
		t.Cleanup(freeEmbed)
		store.Cache().SetEmbedder("r6-cancel-cache-write", func(string) []float32 {
			if blockEmbed.Swap(false) {
				close(embedStarted)
				<-releaseEmbed
			}
			return []float32{1, 0}
		})

		blockEmbed.Store(true)
		r1Ctx, r1Cancel := context.WithCancel(ctx)
		defer r1Cancel()
		r1Done := make(chan error, 1)
		go func() { r1Done <- store.RefreshActiveHost(r1Ctx) }()
		select {
		case <-embedStarted:
		case <-ctx.Done():
			t.Fatal("timed out waiting for R1 inside UpsertRooms")
		}

		// Identical R2 completes cleanly, superseding R1.
		if err := store.RefreshActiveHost(ctx); err != nil {
			t.Fatalf("R2 RefreshActiveHost failed: %v", err)
		}

		// Cancel R1 during UpsertRooms and release.
		r1Cancel()
		freeEmbed()
		if err := <-r1Done; !errors.Is(err, context.Canceled) {
			t.Fatalf("superseded R1 canceled during UpsertRooms returned %v, want context.Canceled", err)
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

func TestWorkspaceRefreshRejectsUnboundAfterCacheWrite(t *testing.T) {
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
	store.SetOnline(false)

	var blockEmbed atomic.Bool
	embedStarted := make(chan struct{})
	releaseEmbed := make(chan struct{})
	freeEmbed := sync.OnceFunc(func() { close(releaseEmbed) })
	t.Cleanup(freeEmbed)

	store.Cache().SetEmbedder("r3-test-block", func(string) []float32 {
		if blockEmbed.Swap(false) {
			close(embedStarted)
			<-releaseEmbed
		}
		return []float32{1, 0}
	})

	var switchToB503 atomic.Bool
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if !switchToB503.Load() {
			return false
		}
		switch r.URL.Path {
		case "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_cache_write_b"}})
			return true
		case "/v0/tenants":
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		return false
	})

	// 1. Start R1 and block it inside cs.UpsertRooms via the embedder hook.
	blockEmbed.Store(true)
	r1Done := make(chan error, 1)
	go func() { r1Done <- store.RefreshActiveHost(ctx) }()
	select {
	case <-embedStarted:
	case <-ctx.Done():
		t.Fatal("timed out waiting for R1 inside UpsertRooms")
	}

	// 2. Switch to account B whose /v0/tenants returns 503 (clears workspace to unbound with 0 rooms).
	switchToB503.Store(true)
	if err2 := store.RefreshActiveHost(ctx); err2 == nil {
		t.Fatal("expected R2 to fail on 503 /v0/tenants")
	}

	// 3. Release R1 from UpsertRooms: R1 MUST return non-nil error and workspace must remain unbound with 0 rooms.
	freeEmbed()
	if err1 := <-r1Done; !errors.Is(err1, context.Canceled) {
		t.Fatalf("R1 superseded during UpsertRooms returned %v, want context.Canceled", err1)
	}
	sess := store.OutboxSession()
	if sess.Verified || sess.Scope != "" {
		t.Fatalf("expected unbound workspace after R1 released from UpsertRooms, got scope=%q verified=%v", sess.Scope, sess.Verified)
	}
	if rooms := store.Snapshot().Rooms; len(rooms) != 0 {
		t.Fatalf("expected 0 rooms after unbound supersession during UpsertRooms, got %+v", rooms)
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

func TestWaitBackgroundDrainsTracksBiometricUnlockResumeBeforeMeAndQuickAsk(t *testing.T) {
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

	// Queue a QuickAsk while connected & settled, then lock biometric overlay.
	// Staying online with SSE already connected isolates SetBiometricLocked(false)'s
	// own resumeWorkspace goroutine with zero competing SetOnline/SSE drains.
	if _, err := store.QueueQuickAsk(ctx, "queued-before-biometric-lock", api.QuickAskSourceMobile); err != nil {
		t.Fatalf("QueueQuickAsk: %v", err)
	}
	store.SetBiometricLocked(true)
	if err := store.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains while locked: %v", err)
	}

	meStarted := make(chan struct{})
	releaseMe := make(chan struct{})
	freeMe := sync.OnceFunc(func() { close(releaseMe) })
	t.Cleanup(freeMe)
	qaStarted := make(chan struct{})
	releaseQA := make(chan struct{})
	freeQA := sync.OnceFunc(func() { close(releaseQA) })
	t.Cleanup(freeQA)
	var gateMe atomic.Bool
	gateMe.Store(true)
	var gateQA atomic.Bool
	gateQA.Store(true)

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/me" && gateMe.Swap(false) {
			close(meStarted)
			select {
			case <-releaseMe:
			case <-r.Context().Done():
				return true
			}
		}
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/quick-ask") && gateQA.Swap(false) {
			close(qaStarted)
			select {
			case <-releaseQA:
			case <-r.Context().Done():
				return true
			}
		}
		return false
	})

	// Unlock biometric overlay: resume goroutine must be tracked BEFORE /v0/me even finishes.
	store.SetBiometricLocked(false)
	select {
	case <-meStarted:
	case <-ctx.Done():
		t.Fatal("timed out waiting for biometric unlock resume /v0/me")
	}

	// While /v0/me is still blocked (before QuickAsk POST), WaitBackgroundDrains must NOT return nil.
	shortCtx, shortCancel := context.WithTimeout(ctx, 30*time.Millisecond)
	err = store.WaitBackgroundDrains(shortCtx)
	shortCancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("WaitBackgroundDrains while unlock /v0/me was blocked returned %v, want DeadlineExceeded", err)
	}

	waitDone := make(chan error, 1)
	go func() { waitDone <- store.WaitBackgroundDrains(ctx) }()
	select {
	case wErr := <-waitDone:
		t.Fatalf("WaitBackgroundDrains returned early during unlock /v0/me: %v", wErr)
	case <-time.After(30 * time.Millisecond):
	}

	// Release /v0/me -> QuickAsk POST starts and blocks; WaitBackgroundDrains must still remain blocked.
	freeMe()
	select {
	case <-qaStarted:
	case <-ctx.Done():
		t.Fatal("timed out waiting for QuickAsk POST after unlock /v0/me release")
	}
	select {
	case wErr := <-waitDone:
		t.Fatalf("WaitBackgroundDrains returned early while unlock QuickAsk POST was blocked: %v", wErr)
	case <-time.After(30 * time.Millisecond):
	}

	// Release QuickAsk POST -> WaitBackgroundDrains must return nil and QuickAsk must be delivered.
	freeQA()
	select {
	case wErr := <-waitDone:
		if wErr != nil {
			t.Fatalf("WaitBackgroundDrains after unlock QuickAsk release: %v", wErr)
		}
	case <-ctx.Done():
		t.Fatal("WaitBackgroundDrains did not return after unlock QuickAsk POST finished")
	}
	if got := len(srv.SnapshotQuickAskRequests()); got != 1 {
		t.Fatalf("recorded QuickAsk POSTs = %d, want 1", got)
	}
	if got := len(store.PendingQuickAskItems(ctx)); got != 0 {
		t.Fatalf("remaining queued QuickAsks = %d, want 0", got)
	}
}
