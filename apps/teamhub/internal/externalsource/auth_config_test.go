package externalsource

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
)

// fakeManagedComposio serves the managed auth configs.
type fakeManagedComposio struct {
	mu       sync.Mutex
	toolkits []map[string]any
	fail     atomic.Bool
	configs  map[string]string // toolkit -> auth config ID
	finds    atomic.Int32
	creates  atomic.Int32
	onCreate func()
}

func (f *fakeManagedComposio) serve(t *testing.T) *composio.Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		switch {
		case r.URL.Path == "/api/v3.1/toolkits":
			if f.fail.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"items": f.toolkits, "next_cursor": ""})
		case r.URL.Path == "/api/v3.1/auth_configs" && r.Method == http.MethodGet:
			f.finds.Add(1)
			toolkit := r.URL.Query().Get("toolkit_slug")
			items := []any{}
			if id := f.configs[toolkit]; id != "" {
				items = append(items, map[string]any{
					"id": id, "name": r.URL.Query().Get("search"), "auth_scheme": "OAUTH2",
					"is_composio_managed": true, "status": "ENABLED", "toolkit": map[string]any{"slug": toolkit},
				})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items, "next_cursor": ""})
		case r.URL.Path == "/api/v3.1/auth_configs" && r.Method == http.MethodPost:
			f.creates.Add(1)
			if f.onCreate != nil {
				f.onCreate()
			}
			var request struct {
				Toolkit struct {
					Slug string `json:"slug"`
				} `json:"toolkit"`
				AuthConfig struct {
					Name string `json:"name"`
				} `json:"auth_config"`
			}
			_ = json.NewDecoder(r.Body).Decode(&request)
			id := "ac_" + request.Toolkit.Slug
			f.configs[request.Toolkit.Slug] = id
			_ = json.NewEncoder(w).Encode(map[string]any{
				"toolkit": map[string]any{"slug": request.Toolkit.Slug},
				"auth_config": map[string]any{
					"id": id, "name": request.AuthConfig.Name, "auth_scheme": "OAUTH2",
					"is_composio_managed": true, "status": "ENABLED", "toolkit": map[string]any{"slug": request.Toolkit.Slug},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	client, err := composio.New(composio.Config{APIKey: "test-key", EnvironmentKey: "test", BaseURL: server.URL, HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func managedToolkitItem(slug string) map[string]any {
	return map[string]any{"slug": slug, "name": slug, "composio_managed_auth_schemes": []string{"OAUTH2"}}
}

func TestAuthConfigIsFoundOrCreatedOncePerProcess(t *testing.T) {
	fake := &fakeManagedComposio{toolkits: []map[string]any{managedToolkitItem("gmail")}, configs: map[string]string{"slack": "ac_existing"}}
	service := New(nil, nil)
	if err := service.ConfigureManagedApps(t.Context(), fake.serve(t), nil); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	ids := make([]string, 8)
	for i := range ids {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id, err := service.ensureAuthConfig(t.Context(), "gmail")
			if err != nil {
				t.Error(err)
			}
			ids[i] = id
		}()
	}
	wg.Wait()
	for _, id := range ids {
		if id != "ac_gmail" {
			t.Fatalf("ids=%v", ids)
		}
	}
	if fake.creates.Load() != 1 || fake.finds.Load() != 1 {
		t.Fatalf("concurrent first use must find and create once: finds=%d creates=%d", fake.finds.Load(), fake.creates.Load())
	}
	if id, err := service.ensureAuthConfig(t.Context(), "slack"); err != nil || id != "ac_existing" || fake.creates.Load() != 1 {
		t.Fatalf("an existing auth config must be reused: id=%q err=%v creates=%d", id, err, fake.creates.Load())
	}
}

// An auth config found with the previous key belongs to another Composio
// project, so a lookup the key changed under is not cached.
func TestAuthConfigFoundBeforeAKeyChangeIsNotCached(t *testing.T) {
	fake := &fakeManagedComposio{toolkits: []map[string]any{managedToolkitItem("gmail")}, configs: map[string]string{}}
	service := New(nil, nil)
	if err := service.ConfigureManagedApps(t.Context(), fake.serve(t), nil); err != nil {
		t.Fatal(err)
	}
	fake.onCreate = func() { service.setManagedKey("another-key") }
	if _, err := service.ensureAuthConfig(t.Context(), "gmail"); err == nil {
		t.Fatal("a lookup the key changed under must fail")
	}
	fake.onCreate = nil
	if id, err := service.ensureAuthConfig(t.Context(), "gmail"); err != nil || id != "ac_gmail" || fake.finds.Load() != 2 {
		t.Fatalf("the next lookup must look again: id=%q err=%v finds=%d", id, err, fake.finds.Load())
	}
}

func TestAuthConfigWaiterHonorsContextCancellationAndCancelsOrphanFlight(t *testing.T) {
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	canceled := make(chan struct{}, 2)
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v3.1/auth_configs" && r.Method == http.MethodGet {
			hits.Add(1)
			select {
			case started <- struct{}{}:
			default:
			}
			select {
			case <-release:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"items": []any{map[string]any{
						"id": "ac_gmail", "name": r.URL.Query().Get("search"), "auth_scheme": "OAUTH2",
						"is_composio_managed": true, "status": "ENABLED", "toolkit": map[string]any{"slug": "gmail"},
					}},
					"next_cursor": "",
				})
			case <-r.Context().Done():
				select {
				case canceled <- struct{}{}:
				default:
				}
			}
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)
	client, err := composio.New(composio.Config{APIKey: "test-key", EnvironmentKey: "test", BaseURL: server.URL, HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	service := New(nil, nil)
	if err := service.ConfigureManagedApps(t.Context(), client, nil); err != nil {
		t.Fatal(err)
	}

	// Waiter 1 starts the flight; waiter 2 joins and cancels early without
	// blocking on an uncancellable mutex or aborting waiter 1.
	firstDone := make(chan error, 1)
	var firstID string
	go func() {
		id, err := service.ensureAuthConfig(t.Context(), "gmail")
		firstID = id
		firstDone <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("first lookup did not start")
	}

	waiterCtx, cancelWaiter := context.WithTimeout(t.Context(), 25*time.Millisecond)
	defer cancelWaiter()
	if _, err := service.ensureAuthConfig(waiterCtx, "gmail"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("canceled waiter err=%v want DeadlineExceeded", err)
	}

	close(release)
	if err := <-firstDone; err != nil || firstID != "ac_gmail" {
		t.Fatalf("first waiter id=%q err=%v want ac_gmail", firstID, err)
	}
	if hits.Load() != 1 {
		t.Fatalf("shared flight issued %d requests want 1", hits.Load())
	}

	// Canceling the sole waiter must abort the upstream HTTP request as well.
	release = make(chan struct{})
	service.setManagedKey("second-key")
	soleCtx, cancelSole := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancelSole()
	if _, err := service.ensureAuthConfig(soleCtx, "gmail"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("sole canceled waiter err=%v want DeadlineExceeded", err)
	}
	select {
	case <-canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("abandoned auth config flight did not cancel upstream HTTP request")
	}
}

func TestBeginConnectionCheckUsesInProcessLockWithoutPool(t *testing.T) {
	service := &Service{}
	connA := Connection{ID: "conn_a", Provider: "gmail", UpstreamConnectionID: "up_a"}
	connB := Connection{ID: "conn_b", Provider: "gmail", UpstreamConnectionID: "up_b"}

	_, checkA, err := service.beginConnectionCheck(t.Context(), connA, 1)
	if err != nil {
		t.Fatalf("begin checkA: %v", err)
	}
	// Distinct upstream proceeds concurrently with nil pool.
	_, checkB, err := service.beginConnectionCheck(t.Context(), connB, 1)
	if err != nil {
		t.Fatalf("begin checkB: %v", err)
	}
	// Duplicate upstream defers immediately without touching a pool.
	var deferred *connectionCheckDeferred
	if _, _, err := service.beginConnectionCheck(t.Context(), connA, 1); !errors.As(err, &deferred) {
		t.Fatalf("duplicate checkA err=%v want connectionCheckDeferred", err)
	}
	// Release is idempotent and lets the next check proceed.
	checkA.release()
	checkA.release()
	_, checkA2, err := service.beginConnectionCheck(t.Context(), connA, 2)
	if err != nil {
		t.Fatalf("re-acquire checkA after release: %v", err)
	}
	var resErr error
	checkA2.finish(&resErr)
	checkB.finish(&resErr)

	service.connectionChecksMu.Lock()
	remaining := len(service.connectionChecks)
	service.connectionChecksMu.Unlock()
	if remaining != 0 {
		t.Fatalf("connectionChecks leaked %d entries", remaining)
	}
}
