package state

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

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

func TestRefreshActiveHostConcurrentAccountSwitchDoesNotReturnNilUnbound(t *testing.T) {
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

	// Release Refresh 1 while Refresh 2 is still blocked in /v0/tenants.
	freeR1()
	err1 := <-r1Done
	if err1 == nil {
		got := store.OutboxSession()
		if !got.Verified || got.Scope == "" || got.Scope == oldScope {
			t.Fatalf("Refresh 1 returned nil while workspace remained unbound: scope=%q verified=%v old=%q", got.Scope, got.Verified, oldScope)
		}
	}

	freeR2()
	if err2 := <-r2Done; err2 != nil {
		t.Fatalf("Refresh 2 failed: %v", err2)
	}
	final := store.OutboxSession()
	if !final.Verified || final.Scope == "" || final.Scope == oldScope {
		t.Fatalf("expected switched workspace to be verified, got scope=%q verified=%v", final.Scope, final.Verified)
	}
}

func TestScheduleRefreshWaitsForAccountChangeRecheckAndSkipsOffline(t *testing.T) {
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
	secondMe := make(chan struct{}, 1)
	recheckAtTenants := make(chan struct{})
	releaseRecheck := make(chan struct{})
	freeRecheck := sync.OnceFunc(func() { close(releaseRecheck) })
	t.Cleanup(freeRecheck)
	var gateTenants atomic.Bool
	gateTenants.Store(true)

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
