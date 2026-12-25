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

func TestAlreadyTerminalCancelRefreshesAndClearsRoomActiveRunsWithoutCancellation(t *testing.T) {
	store, fake := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"run_id":"run_done","status":"already_terminal"}`))
	})

	// Server has no remaining active runs in room_general.
	fake.RunStatusesByRoom["room_general"] = []api.RoomRunStatus{}

	now := time.Now().UTC()
	store.mu.Lock()
	store.activeRuns = []api.RoomRunStatus{
		{
			RunID:     "run_done",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			CreatedAt: now,
			UpdatedAt: now,
		},
	}
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	res, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_done", "req-term-1")
	if err != nil {
		t.Fatalf("already_terminal cancel failed: %v", err)
	}
	if res.Status != "already_terminal" {
		t.Fatalf("expected already_terminal, got %q", res.Status)
	}
	if runs := store.RoomRunStatuses("room_general"); len(runs) != 0 {
		t.Fatalf("expected already_terminal refresh to clear stale active runs, got %+v", runs)
	}
}

func TestStale503CancelNeverPollutesTransientErrorWhenIdleOrSupersededByFollowUp(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})

	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"RUN_CANCEL_UNCONFIRMED","message":"503 stale"}}`))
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
	store.transientError = ""
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	errCh := make(chan error, 1)
	go func() {
		_, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-stale-503")
		errCh <- err
	}()
	<-entered

	// Case 1: Run A completes and the room becomes completely idle before 503 returns.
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
	}
	store.transientError = ""
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	close(release)
	if err := <-errCh; err == nil {
		t.Fatalf("expected 503 error to be returned to caller")
	}
	if got := store.Snapshot().TransientError; got != "" {
		t.Fatalf("stale 503 for completed run in idle room must not pollute transientError, got %q", got)
	}

	// Case 2: Run A is active+replied while follow-up Run B (unreplied) is active -> Run A 503 must not pollute transientError.
	store2, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"RUN_CANCEL_UNCONFIRMED","message":"503 replied"}}`))
	})
	store2.mu.Lock()
	store2.activeRuns = []api.RoomRunStatus{
		{
			RunID:     "run_a",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			Replied:   true,
			CreatedAt: now,
			UpdatedAt: now,
		},
		{
			RunID:     "run_b",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			Replied:   false,
			CreatedAt: now.Add(time.Second),
			UpdatedAt: now.Add(time.Second),
		},
	}
	store2.transientError = ""
	store2.rebuildWorkingRoomsLocked()
	store2.mu.Unlock()

	if _, err := store2.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-replied-503"); err == nil {
		t.Fatalf("expected 503 error to be returned to caller")
	}
	if got := store2.Snapshot().TransientError; got != "" {
		t.Fatalf("stale 503 for replied run superseded by Run B must not pollute transientError, got %q", got)
	}
}

func TestCancelRunRejectsMismatchedReceiptRunIDWithoutMutatingLocalState(t *testing.T) {
	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"run_id":"run_wrong_target","status":"canceled"}`))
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

	if _, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-mismatch-1"); err == nil {
		t.Fatalf("expected mismatched run_id receipt to fail closed")
	}
	if runs := store.RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "active" {
		t.Fatalf("mismatched run_id receipt must not flip run_a to aborted, got %+v", runs)
	}
}

func TestCancelRunAlreadyTerminalStaleRefreshPreservesConcurrentNewActiveRunB(t *testing.T) {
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
	var interceptRefresh atomic.Bool
	refreshStarted := make(chan struct{})
	releaseRefresh := make(chan struct{})
	var startedOnce sync.Once
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/runs/run_a/cancel") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"run_id":"run_a","status":"already_terminal"}`))
			return
		}
		if interceptRefresh.Load() && r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/run-statuses") {
			startedOnce.Do(func() { close(refreshStarted) })
			<-releaseRefresh
			w.Header().Set("Content-Type", "application/json")
			// Simulate stale GET snapshot that predates Run B.
			_, _ = w.Write([]byte(`{"items":[]}`))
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
	interceptRefresh.Store(true)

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

	done := make(chan error, 1)
	go func() {
		_, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-stale-get")
		done <- err
	}()

	<-refreshStarted
	// While ListRoomRunStatuses is in flight outside s.mu, Run B becomes active locally.
	store.mu.Lock()
	store.activeRuns = append(store.activeRuns, api.RoomRunStatus{
		RunID:     "run_b",
		RoomID:    "room_general",
		Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
		Status:    "active",
		CreatedAt: now.Add(time.Second),
		UpdatedAt: now.Add(time.Second),
	})
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	close(releaseRefresh)
	if err := <-done; err != nil {
		t.Fatalf("CancelRunWithRequestID failed: %v", err)
	}

	runs := store.RoomRunStatuses("room_general")
	if len(runs) != 1 || runs[0].RunID != "run_b" || runs[0].Status != "active" {
		t.Fatalf("stale already_terminal refresh must preserve active run_b and drop run_a, got %+v", runs)
	}
	if !store.Snapshot().WorkingRoomIDs["room_general"] {
		t.Fatalf("room_general must remain marked working while run_b is active")
	}
}

func TestCancelRunSameActiveRunAttempt1Late503DoesNotPolluteTransientErrorAfterAttempt2(t *testing.T) {
	attempt1Started := make(chan struct{})
	releaseAttempt1 := make(chan struct{})
	var callNum int32
	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		n := atomic.AddInt32(&callNum, 1)
		if n == 1 {
			close(attempt1Started)
			<-releaseAttempt1
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"RUN_CANCEL_UNCONFIRMED","message":"A1 late 503"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"run_id":"run_a","status":"cancel_requested"}`))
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
	store.transientError = ""
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	attempt1Done := make(chan error, 1)
	go func() {
		_, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-same-k")
		attempt1Done <- err
	}()
	<-attempt1Started

	// Attempt 2 starts on the same active Run A and succeeds with cancel_requested.
	res2, err2 := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-same-k")
	if err2 != nil || res2.Status != "cancel_requested" {
		t.Fatalf("attempt 2 expected cancel_requested, got res=%+v err=%v", res2, err2)
	}

	// Now Attempt 1 finishes late with 503 -> must return error to Attempt 1 caller,
	// but MUST NOT overwrite global transientError!
	close(releaseAttempt1)
	if err1 := <-attempt1Done; err1 == nil {
		t.Fatalf("expected attempt 1 to return 503 error to caller")
	}
	if got := store.Snapshot().TransientError; got != "" {
		t.Fatalf("late 503 from Attempt 1 on same active run must not overwrite global transientError, got %q", got)
	}
}

func TestCancelRunAlreadyTerminalNonEmptyStaleGetNeverRevertsCompletedRunB(t *testing.T) {
	type scenario struct {
		name               string
		preSeedRunB        bool
		deliverActiveFirst bool
		completeRunADuring bool
	}
	scenarios := []scenario{
		{
			name:               "run_b_enters_active_then_completes_via_sse_during_get",
			preSeedRunB:        false,
			deliverActiveFirst: true,
			completeRunADuring: false,
		},
		{
			name:               "run_b_only_terminal_sse_arrives_during_get",
			preSeedRunB:        false,
			deliverActiveFirst: false,
			completeRunADuring: false,
		},
		{
			name:               "run_b_preexisted_and_both_a_and_b_complete_via_sse_during_get",
			preSeedRunB:        true,
			deliverActiveFirst: false,
			completeRunADuring: true,
		},
	}

	for _, sc := range scenarios {
		t.Run(sc.name, func(t *testing.T) {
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
			var interceptRefresh atomic.Bool
			refreshStarted := make(chan struct{})
			releaseRefresh := make(chan struct{})
			var startedOnce sync.Once
			now := time.Now().UTC().Truncate(time.Second)

			staleGetBody, err := json.Marshal(api.RoomRunStatusList{
				Items: []api.RoomRunStatus{
					{
						RunID:        "run_b",
						RoomID:       "room_general",
						Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
						Status:       "active",
						EventOrdinal: 10,
						CreatedAt:    now.Add(time.Second),
						UpdatedAt:    now.Add(2 * time.Second),
					},
				},
			})
			if err != nil {
				t.Fatalf("marshal stale GET body: %v", err)
			}

			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/runs/run_a/cancel") {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"run_id":"run_a","status":"already_terminal"}`))
					return
				}
				if interceptRefresh.Load() && r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/run-statuses") {
					startedOnce.Do(func() { close(refreshStarted) })
					<-releaseRefresh
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write(staleGetBody)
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
			interceptRefresh.Store(true)

			store.mu.Lock()
			connGen := store.connGen
			initialRuns := []api.RoomRunStatus{
				{
					RunID:        "run_a",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 5,
					CreatedAt:    now,
					UpdatedAt:    now,
				},
			}
			if sc.preSeedRunB {
				initialRuns = append(initialRuns, api.RoomRunStatus{
					RunID:        "run_b",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 10,
					CreatedAt:    now.Add(time.Second),
					UpdatedAt:    now.Add(2 * time.Second),
				})
			}
			store.activeRuns = initialRuns
			store.rebuildWorkingRoomsLocked()
			store.mu.Unlock()

			done := make(chan error, 1)
			go func() {
				_, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-stale-nonempty-get")
				done <- err
			}()

			<-refreshStarted

			sendRunEvent := func(run api.RoomRunStatus, occurredAt time.Time) {
				payload, mErr := json.Marshal(map[string]any{
					"kind": "agent_run.status_changed",
					"run":  run,
				})
				if mErr != nil {
					t.Fatalf("marshal SSE event: %v", mErr)
				}
				store.handleLiveRoomEvent(context.Background(), connGen, api.RoomEventEnvelope{
					RoomID:     "room_general",
					EventType:  "agent_run.status_changed",
					OccurredAt: occurredAt,
					Payload:    payload,
				})
			}

			if sc.completeRunADuring {
				sendRunEvent(api.RoomRunStatus{
					RunID:        "run_a",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "completed",
					EventOrdinal: 6,
					CreatedAt:    now,
					UpdatedAt:    now.Add(2 * time.Second),
				}, now.Add(2*time.Second))
			}
			if sc.deliverActiveFirst {
				sendRunEvent(api.RoomRunStatus{
					RunID:        "run_b",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 10,
					CreatedAt:    now.Add(time.Second),
					UpdatedAt:    now.Add(2 * time.Second),
				}, now.Add(2*time.Second))
			}
			sendRunEvent(api.RoomRunStatus{
				RunID:        "run_b",
				RoomID:       "room_general",
				Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
				Status:       "completed",
				EventOrdinal: 11,
				CreatedAt:    now.Add(time.Second),
				UpdatedAt:    now.Add(3 * time.Second),
			}, now.Add(3*time.Second))

			close(releaseRefresh)
			if err := <-done; err != nil {
				t.Fatalf("CancelRunWithRequestID failed: %v", err)
			}

			runs := store.RoomRunStatuses("room_general")
			var foundB *api.RoomRunStatus
			for i := range runs {
				if runs[i].RunID == "run_b" {
					foundB = &runs[i]
				}
			}
			if foundB == nil {
				t.Fatalf("expected run_b in RoomRunStatuses, got %+v", runs)
			}
			if foundB.Status != "completed" || foundB.EventOrdinal != 11 {
				t.Fatalf("stale GET regressed run_b: got status=%q ordinal=%d, want completed ordinal=11", foundB.Status, foundB.EventOrdinal)
			}
			if store.Snapshot().WorkingRoomIDs["room_general"] {
				t.Fatalf("room_general must remain working=false after run_b completed, runs=%+v", runs)
			}
		})
	}
}

func TestCancelAttemptSeqReclaimedOnTerminalEventAndGetWithoutSeqReuse(t *testing.T) {
	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"run_id":"run_sse","status":"cancel_requested"}`))
	})

	now := time.Now().UTC().Truncate(time.Second)
	store.mu.Lock()
	connGen := store.connGen
	store.activeRuns = []api.RoomRunStatus{
		{
			RunID:        "run_sse",
			RoomID:       "room_general",
			Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:       "active",
			EventOrdinal: 1,
			CreatedAt:    now,
			UpdatedAt:    now,
		},
	}
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	if _, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_sse", "req-sse"); err != nil {
		t.Fatalf("CancelRunWithRequestID(run_sse): %v", err)
	}
	store.mu.RLock()
	seq1 := store.cancelAttemptSeq[cancelAttemptKey("room_general", "run_sse")]
	store.mu.RUnlock()
	if seq1 == 0 {
		t.Fatalf("expected cancelAttemptSeq entry after cancel_requested")
	}

	// SSE terminal transition must reclaim the cancelAttemptSeq entry.
	payload, err := json.Marshal(map[string]any{
		"kind": "agent_run.status_changed",
		"run": api.RoomRunStatus{
			RunID:        "run_sse",
			RoomID:       "room_general",
			Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:       "completed",
			EventOrdinal: 2,
			CreatedAt:    now,
			UpdatedAt:    now.Add(time.Second),
		},
	})
	if err != nil {
		t.Fatalf("marshal SSE payload: %v", err)
	}
	store.handleLiveRoomEvent(context.Background(), connGen, api.RoomEventEnvelope{
		RoomID:     "room_general",
		EventType:  "agent_run.status_changed",
		OccurredAt: now.Add(time.Second),
		Payload:    payload,
	})
	store.mu.RLock()
	remainingAfterSSE := len(store.cancelAttemptSeq)
	store.mu.RUnlock()
	if remainingAfterSSE != 0 {
		t.Fatalf("expected cancelAttemptSeq to be reclaimed after SSE terminal event, got len=%d", remainingAfterSSE)
	}

	// Subsequent GET removal must also reclaim cancelAttemptSeq entries, and monotonic
	// nextCancelAttemptSeq must never restart from 1.
	store2, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"run_id":"run_get","status":"cancel_requested"}`))
	})
	store2.mu.Lock()
	store2.activeRuns = []api.RoomRunStatus{
		{
			RunID:        "run_get",
			RoomID:       "room_general",
			Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:       "active",
			EventOrdinal: 1,
			CreatedAt:    now,
			UpdatedAt:    now,
		},
	}
	store2.rebuildWorkingRoomsLocked()
	store2.mu.Unlock()

	if _, err := store2.CancelRunWithRequestID(context.Background(), "room_general", "run_get", "req-get-1"); err != nil {
		t.Fatalf("CancelRunWithRequestID(run_get): %v", err)
	}
	store2.mu.Lock()
	firstSeq := store2.cancelAttemptSeq[cancelAttemptKey("room_general", "run_get")]
	store2.mergeRoomRunsLocked("room_general", nil)
	remainingAfterGET := len(store2.cancelAttemptSeq)
	// Re-seed an active run and ensure nextCancelAttemptSeq keeps advancing strictly.
	store2.activeRuns = []api.RoomRunStatus{
		{
			RunID:        "run_get",
			RoomID:       "room_general",
			Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:       "active",
			EventOrdinal: 3,
			CreatedAt:    now.Add(2 * time.Second),
			UpdatedAt:    now.Add(2 * time.Second),
		},
	}
	store2.rebuildWorkingRoomsLocked()
	store2.mu.Unlock()

	if remainingAfterGET != 0 {
		t.Fatalf("expected cancelAttemptSeq to be reclaimed after GET removal, got len=%d", remainingAfterGET)
	}
	if _, err := store2.CancelRunWithRequestID(context.Background(), "room_general", "run_get", "req-get-2"); err != nil {
		t.Fatalf("second CancelRunWithRequestID(run_get): %v", err)
	}
	store2.mu.RLock()
	secondSeq := store2.cancelAttemptSeq[cancelAttemptKey("room_general", "run_get")]
	store2.mu.RUnlock()
	if secondSeq <= firstSeq {
		t.Fatalf("expected globally monotonic cancelAttemptSeq without reset: first=%d second=%d", firstSeq, secondSeq)
	}
}
