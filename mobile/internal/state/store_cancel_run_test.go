package state

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func setupCancelTestStore(t *testing.T, cancelHandler http.HandlerFunc) (*AppStore, *testutil.FakeServer) {
	t.Helper()
	fake, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(fake.Close)
	fake.SeedAllFixtures()

	targetURL, err := url.Parse(fake.URL)
	if err != nil {
		t.Fatalf("url.Parse: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(targetURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v0/rooms/") && strings.HasSuffix(r.URL.Path, "/cancel") {
			cancelHandler(w, r)
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Close)

	if _, err := store.LoginDirect(context.Background(), proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	return store, fake
}

func TestCancelRunDoesNotOptimisticallyFlipAbortedOnCancelRequestedOrFailure(t *testing.T) {
	var mode atomic.Int32 // 0 = 503, 1 = cancel_requested, 2 = canceled
	var mu sync.Mutex
	var reqIDs []string

	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			RequestID string `json:"request_id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		reqIDs = append(reqIDs, body.RequestID)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch mode.Load() {
		case 0:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"RUN_CANCEL_UNCONFIRMED","message":"Cancellation not confirmed"}}`))
		case 1:
			_, _ = w.Write([]byte(`{"run_id":"run_a","status":"cancel_requested"}`))
		case 2:
			_, _ = w.Write([]byte(`{"run_id":"run_a","status":"canceled"}`))
		}
	})

	now := time.Now().UTC()
	store.mu.Lock()
	store.activeRuns = []api.RoomRunStatus{
		{
			RunID:     "run_a",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			CreatedAt: now,
			UpdatedAt: now,
		},
	}
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	ctx := context.Background()

	// 1. 503 failure must return error and keep run active.
	mode.Store(0)
	if _, err := store.CancelRunWithRequestID(ctx, "room_general", "run_a", "req-idem-1"); err == nil {
		t.Fatalf("expected 503 CancelRunWithRequestID to fail")
	}
	if runs := store.RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "active" {
		t.Fatalf("503 cancel must keep run active, got %+v", runs)
	}

	// 2. 200 cancel_requested must NOT optimistically flip active -> aborted.
	mode.Store(1)
	res, err := store.CancelRunWithRequestID(ctx, "room_general", "run_a", "req-idem-1")
	if err != nil {
		t.Fatalf("cancel_requested failed: %v", err)
	}
	if res.Status != "cancel_requested" {
		t.Fatalf("expected cancel_requested, got %q", res.Status)
	}
	if runs := store.RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "active" {
		t.Fatalf("cancel_requested must NOT flip run to aborted; got %+v", runs)
	}

	// 3. Offline must fail without flipping status to aborted.
	store.SetOnline(false)
	if _, err := store.CancelRunWithRequestID(ctx, "room_general", "run_a", "req-idem-1"); err == nil {
		t.Fatalf("expected offline CancelRunWithRequestID to fail")
	}
	if runs := store.RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "active" {
		t.Fatalf("offline cancel must keep run active, got %+v", runs)
	}
	store.mu.Lock()
	store.online = true
	store.mu.Unlock()
	if err := store.RefreshActiveHost(ctx); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}
	// Re-seed active run after refresh from fake server.
	store.mu.Lock()
	store.activeRuns = []api.RoomRunStatus{
		{
			RunID:     "run_a",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			CreatedAt: now,
			UpdatedAt: now,
		},
	}
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	// 4. Duplicate request_id retry returning server-confirmed "canceled" transitions run_a.
	mode.Store(2)
	res, err = store.CancelRunWithRequestID(ctx, "room_general", "run_a", "req-idem-1")
	if err != nil {
		t.Fatalf("confirmed cancel failed: %v", err)
	}
	if res.Status != "canceled" {
		t.Fatalf("expected canceled, got %q", res.Status)
	}
	if runs := store.RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "aborted" {
		t.Fatalf("server-confirmed canceled should transition run_a to aborted; got %+v", runs)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(reqIDs) != 3 || reqIDs[0] != "req-idem-1" || reqIDs[1] != "req-idem-1" || reqIDs[2] != "req-idem-1" {
		t.Fatalf("expected identical idempotent request_id across retries, got %v", reqIDs)
	}
}

func TestLateCancelReceiptForOldRunNeverPollutesNewRun(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})

	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"run_id":"run_a","status":"canceled"}`))
	})

	now := time.Now().UTC()
	store.mu.Lock()
	store.activeRuns = []api.RoomRunStatus{
		{
			RunID:     "run_a",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			CreatedAt: now,
			UpdatedAt: now,
		},
	}
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	errCh := make(chan error, 1)
	go func() {
		_, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-old-a")
		errCh <- err
	}()

	<-entered

	// Run A finishes and Run B starts while Run A's cancel receipt is still in flight.
	store.mu.Lock()
	store.activeRuns = []api.RoomRunStatus{
		{
			RunID:     "run_a",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "completed",
			CreatedAt: now,
			UpdatedAt: now.Add(time.Second),
		},
		{
			RunID:     "run_b",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			CreatedAt: now.Add(2 * time.Second),
			UpdatedAt: now.Add(2 * time.Second),
		},
	}
	store.statusMessage = "new_run_clean"
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	close(release)
	if err := <-errCh; err != nil {
		t.Fatalf("in-flight cancel returned unexpected error: %v", err)
	}

	runs := store.RoomRunStatuses("room_general")
	byID := make(map[string]string, len(runs))
	for _, run := range runs {
		byID[run.RunID] = run.Status
	}
	if byID["run_b"] != "active" {
		t.Fatalf("late receipt for run_a must never stop run_b; got %+v", byID)
	}
	if byID["run_a"] != "completed" {
		t.Fatalf("late receipt for run_a must not overwrite completed status; got %+v", byID)
	}
	snap := store.Snapshot()
	if snap.StatusMessage != "new_run_clean" {
		t.Fatalf("superseded cancel receipt should not overwrite status message, got %q", snap.StatusMessage)
	}
}
