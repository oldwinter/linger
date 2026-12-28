package state

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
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
