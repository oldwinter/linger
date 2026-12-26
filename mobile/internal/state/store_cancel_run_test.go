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
	t.Parallel()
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
	t.Parallel()
	entered := make(chan struct{})
	releaseCh := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseCh) }) }

	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-releaseCh
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"run_id":"run_a","status":"canceled"}`))
	})
	t.Cleanup(release)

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

	release()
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
	t.Parallel()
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
	t.Parallel()
	entered := make(chan struct{})
	releaseCh := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseCh) }) }

	store, _ := setupCancelTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-releaseCh
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"RUN_CANCEL_UNCONFIRMED","message":"503 stale"}}`))
	})
	t.Cleanup(release)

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

	release()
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
	t.Parallel()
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
	t.Parallel()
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
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseRefresh) }) }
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
	t.Cleanup(release)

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

	release()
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
	t.Parallel()
	attempt1Started := make(chan struct{})
	releaseAttempt1 := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseAttempt1) }) }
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
	t.Cleanup(release)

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
	release()
	if err1 := <-attempt1Done; err1 == nil {
		t.Fatalf("expected attempt 1 to return 503 error to caller")
	}
	if got := store.Snapshot().TransientError; got != "" {
		t.Fatalf("late 503 from Attempt 1 on same active run must not overwrite global transientError, got %q", got)
	}
}

func TestCancelRunAlreadyTerminalNonEmptyStaleGetNeverRevertsCompletedRunB(t *testing.T) {
	t.Parallel()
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
			t.Parallel()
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
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseRefresh) }) }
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
			t.Cleanup(release)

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

			release()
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
	t.Parallel()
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

func TestCancelRunAlreadyTerminalConcurrentHostRefreshNeverRevertsCompletedRunB(t *testing.T) {
	t.Parallel()
	type scenario struct {
		name        string
		hostFirst   bool
		preSeedRunB bool
	}
	scenarios := []scenario{
		{name: "host_first_new_run_b", hostFirst: true, preSeedRunB: false},
		{name: "host_last_new_run_b", hostFirst: false, preSeedRunB: false},
		{name: "host_first_preexisting_run_b", hostFirst: true, preSeedRunB: true},
		{name: "host_last_preexisting_run_b", hostFirst: false, preSeedRunB: true},
	}

	for _, sc := range scenarios {
		t.Run(sc.name, func(t *testing.T) {
			t.Parallel()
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
			var getSeq atomic.Int32
			cancelGetStarted := make(chan struct{})
			releaseCancelGet := make(chan struct{})
			var releaseCancelOnce sync.Once
			releaseCancel := func() { releaseCancelOnce.Do(func() { close(releaseCancelGet) }) }
			hostGetStarted := make(chan struct{})
			releaseHostGet := make(chan struct{})
			var releaseHostOnce sync.Once
			releaseHost := func() { releaseHostOnce.Do(func() { close(releaseHostGet) }) }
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
				if interceptRefresh.Load() && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/room-activity") {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"running_room_ids":["room_general"],"failed_room_ids":[],"running_tasks":[]}`))
					return
				}
				if interceptRefresh.Load() && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/rooms/room_general/run-statuses") {
					n := getSeq.Add(1)
					if n == 1 {
						close(cancelGetStarted)
						<-releaseCancelGet
					} else if n == 2 {
						close(hostGetStarted)
						<-releaseHostGet
					}
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write(staleGetBody)
					return
				}
				rp.ServeHTTP(w, r)
			}))
			t.Cleanup(proxy.Close)
			t.Cleanup(func() {
				releaseCancel()
				releaseHost()
			})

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

			// 1. Start already_terminal cancel follow-up GET and park it in flight.
			cancelDone := make(chan error, 1)
			go func() {
				_, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-dual-get")
				cancelDone <- err
			}()
			<-cancelGetStarted

			// 2. Start concurrent RefreshActiveHost full refresh and park its room GET in flight.
			hostDone := make(chan error, 1)
			go func() {
				hostDone <- store.RefreshActiveHost(context.Background())
			}()
			<-hostGetStarted

			// 3. While both stale GETs are in flight, SSE delivers Run B completed at ordinal 11.
			payload, err := json.Marshal(map[string]any{
				"kind": "agent_run.status_changed",
				"run": api.RoomRunStatus{
					RunID:        "run_b",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "completed",
					EventOrdinal: 11,
					CreatedAt:    now.Add(time.Second),
					UpdatedAt:    now.Add(3 * time.Second),
				},
			})
			if err != nil {
				t.Fatalf("marshal SSE payload: %v", err)
			}
			store.handleLiveRoomEvent(context.Background(), connGen, api.RoomEventEnvelope{
				RoomID:     "room_general",
				EventType:  "agent_run.status_changed",
				OccurredAt: now.Add(3 * time.Second),
				Payload:    payload,
			})

			assertRunBCompletedAndIdle := func(stage string) {
				t.Helper()
				runs := store.RoomRunStatuses("room_general")
				var foundB *api.RoomRunStatus
				for i := range runs {
					if runs[i].RunID == "run_b" {
						foundB = &runs[i]
					}
				}
				if foundB == nil {
					t.Fatalf("[%s] expected run_b in RoomRunStatuses, got %+v", stage, runs)
				}
				if foundB.Status != "completed" || foundB.EventOrdinal != 11 {
					t.Fatalf("[%s] stale GET regressed run_b: got status=%q ordinal=%d, want completed ordinal=11", stage, foundB.Status, foundB.EventOrdinal)
				}
				if store.Snapshot().WorkingRoomIDs["room_general"] {
					t.Fatalf("[%s] room_general must remain working=false after run_b completed, runs=%+v", stage, runs)
				}
			}

			if sc.hostFirst {
				releaseHost()
				if err := <-hostDone; err != nil {
					t.Fatalf("RefreshActiveHost failed: %v", err)
				}
				assertRunBCompletedAndIdle("after_host_refresh_first")

				releaseCancel()
				if err := <-cancelDone; err != nil {
					t.Fatalf("CancelRunWithRequestID failed: %v", err)
				}
				assertRunBCompletedAndIdle("after_cancel_followup_second")
			} else {
				releaseCancel()
				if err := <-cancelDone; err != nil {
					t.Fatalf("CancelRunWithRequestID failed: %v", err)
				}
				assertRunBCompletedAndIdle("after_cancel_followup_first")

				releaseHost()
				if err := <-hostDone; err != nil {
					t.Fatalf("RefreshActiveHost failed: %v", err)
				}
				assertRunBCompletedAndIdle("after_host_refresh_second")
			}
		})
	}
}

func TestCancelRunAlreadyTerminalBlocksLatePaginationGetAnd503Resurrection(t *testing.T) {
	t.Parallel()
	t.Run("empty_followup_then_late_load_room_messages_pagination_get", func(t *testing.T) {
		t.Parallel()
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
		var intercept atomic.Bool
		var getSeq atomic.Int32
		paginationGetStarted := make(chan struct{})
		releasePaginationGet := make(chan struct{})
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(releasePaginationGet) }) }
		now := time.Now().UTC().Truncate(time.Second)

		staleRunABody, err := json.Marshal(api.RoomRunStatusList{
			Items: []api.RoomRunStatus{
				{
					RunID:        "run_a",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 10,
					CreatedAt:    now,
					UpdatedAt:    now,
				},
			},
		})
		if err != nil {
			t.Fatalf("marshal staleRunABody: %v", err)
		}

		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/runs/run_a/cancel") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"run_id":"run_a","status":"already_terminal"}`))
				return
			}
			if intercept.Load() && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/rooms/room_general/run-statuses") {
				n := getSeq.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if n == 1 {
					// First GET is from older LoadRoomMessages pagination; hold it in flight.
					close(paginationGetStarted)
					<-releasePaginationGet
					_, _ = w.Write(staleRunABody)
					return
				}
				// Second GET is the already_terminal follow-up; TeamHub omits completed rows -> {"items":[]}.
				_, _ = w.Write([]byte(`{"items":[]}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)
		t.Cleanup(release)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		store := NewAppStore(Options{
			ConfigStore: cfgStore,
			DataDir:     t.TempDir(),
		})
		t.Cleanup(store.Close)
		if _, err := store.LoginDirect(context.Background(), proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		intercept.Store(true)

		store.mu.Lock()
		connGen := store.connGen
		store.activeRuns = []api.RoomRunStatus{
			{
				RunID:        "run_a",
				RoomID:       "room_general",
				Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
				Status:       "active",
				EventOrdinal: 10,
				CreatedAt:    now,
				UpdatedAt:    now,
			},
		}
		store.rebuildWorkingRoomsLocked()
		store.mu.Unlock()

		// 1. Start LoadRoomMessages pagination (older=true) and park its run-statuses GET in flight.
		loadDone := make(chan error, 1)
		go func() {
			loadDone <- store.LoadRoomMessages(context.Background(), "room_general", true)
		}()
		<-paginationGetStarted

		// 2. CancelRunWithRequestID receives already_terminal and follow-up GET returns {"items":[]}.
		res, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-empty-followup")
		if err != nil || res.Status != "already_terminal" {
			t.Fatalf("CancelRunWithRequestID: res=%+v err=%v", res, err)
		}
		if store.Snapshot().WorkingRoomIDs["room_general"] {
			t.Fatalf("expected working=false immediately after already_terminal with empty follow-up")
		}

		// 3. Release the stale pagination GET carrying run_a active/10 -> must NOT resurrect run_a or working=true.
		release()
		if err := <-loadDone; err != nil {
			t.Fatalf("LoadRoomMessages failed: %v", err)
		}
		if store.Snapshot().WorkingRoomIDs["room_general"] {
			t.Fatalf("late pagination GET resurrected working=true for confirmed-terminal run_a: runs=%+v", store.RoomRunStatuses("room_general"))
		}
		for _, r := range store.RoomRunStatuses("room_general") {
			if r.RunID == "run_a" && r.Status == "active" {
				t.Fatalf("late pagination GET resurrected active run_a: %+v", r)
			}
		}

		// 4. Late out-of-order SSE active event for run_a must also be ignored.
		staleSSE, err := json.Marshal(map[string]any{
			"kind": "agent_run.status_changed",
			"run": api.RoomRunStatus{
				RunID:        "run_a",
				RoomID:       "room_general",
				Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
				Status:       "active",
				EventOrdinal: 10,
				CreatedAt:    now,
				UpdatedAt:    now,
			},
		})
		if err != nil {
			t.Fatalf("marshal staleSSE: %v", err)
		}
		store.handleLiveRoomEvent(context.Background(), connGen, api.RoomEventEnvelope{
			RoomID:     "room_general",
			EventType:  "agent_run.status_changed",
			OccurredAt: now,
			Payload:    staleSSE,
		})
		if store.Snapshot().WorkingRoomIDs["room_general"] {
			t.Fatalf("late SSE active event resurrected confirmed-terminal run_a")
		}
	})

	t.Run("followup_503_immediately_clears_working_and_blocks_resurrection", func(t *testing.T) {
		t.Parallel()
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
		var mode atomic.Int32 // 0 = pass through, 1 = 503 follow-up, 2 = stale active/10 GET
		now := time.Now().UTC().Truncate(time.Second)

		staleRunABody, err := json.Marshal(api.RoomRunStatusList{
			Items: []api.RoomRunStatus{
				{
					RunID:        "run_a",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 10,
					CreatedAt:    now,
					UpdatedAt:    now,
				},
			},
		})
		if err != nil {
			t.Fatalf("marshal staleRunABody: %v", err)
		}

		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/runs/run_a/cancel") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"run_id":"run_a","status":"already_terminal"}`))
				return
			}
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/rooms/room_general/run-statuses") {
				switch mode.Load() {
				case 1:
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"temporary 503"}}`))
					return
				case 2:
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write(staleRunABody)
					return
				}
			}
			if mode.Load() == 2 && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/room-activity") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"running_room_ids":["room_general"],"failed_room_ids":[],"running_tasks":[]}`))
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

		store.mu.Lock()
		store.activeRuns = []api.RoomRunStatus{
			{
				RunID:        "run_a",
				RoomID:       "room_general",
				Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
				Status:       "active",
				EventOrdinal: 10,
				CreatedAt:    now,
				UpdatedAt:    now,
			},
		}
		store.rebuildWorkingRoomsLocked()
		store.mu.Unlock()

		// 1. Follow-up GET fails with 503 -> already_terminal must STILL clear working immediately.
		mode.Store(1)
		res, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-503-followup")
		if err != nil || res.Status != "already_terminal" {
			t.Fatalf("CancelRunWithRequestID: res=%+v err=%v", res, err)
		}
		if store.Snapshot().WorkingRoomIDs["room_general"] {
			t.Fatalf("expected working=false immediately when already_terminal follow-up GET returns 503; runs=%+v", store.RoomRunStatuses("room_general"))
		}
		for _, r := range store.RoomRunStatuses("room_general") {
			if r.RunID == "run_a" && r.Status == "active" {
				t.Fatalf("expected active run_a dropped immediately on already_terminal even when follow-up GET 503s: %+v", r)
			}
		}

		// 2. Subsequent stale pagination GET and full-host refresh returning run_a active/10 must NOT resurrect run_a.
		mode.Store(2)
		if err := store.LoadRoomMessages(context.Background(), "room_general", true); err != nil {
			t.Fatalf("LoadRoomMessages: %v", err)
		}
		if err := store.RefreshActiveHost(context.Background()); err != nil {
			t.Fatalf("RefreshActiveHost: %v", err)
		}
		if store.Snapshot().WorkingRoomIDs["room_general"] {
			t.Fatalf("stale GET/RefreshActiveHost resurrected working=true for confirmed-terminal run_a: runs=%+v", store.RoomRunStatuses("room_general"))
		}
		for _, r := range store.RoomRunStatuses("room_general") {
			if r.RunID == "run_a" && r.Status == "active" {
				t.Fatalf("stale GET/RefreshActiveHost resurrected active run_a: %+v", r)
			}
		}
	})
}

func TestCancelRunAlreadyTerminalDropsRunAAndWorkingImmediatelyBeforeFollowupGetReturns(t *testing.T) {
	t.Parallel()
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
	var intercept atomic.Bool
	followupStarted := make(chan struct{})
	releaseFollowup := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseFollowup) }) }
	var startedOnce sync.Once

	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/runs/run_a/cancel") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"run_id":"run_a","status":"already_terminal"}`))
			return
		}
		if intercept.Load() && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/rooms/room_general/run-statuses") {
			startedOnce.Do(func() { close(followupStarted) })
			<-releaseFollowup
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[]}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)
	t.Cleanup(release)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Close)
	if _, err := store.LoginDirect(context.Background(), proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	intercept.Store(true)

	now := time.Now().UTC().Truncate(time.Second)
	store.mu.Lock()
	store.activeRuns = []api.RoomRunStatus{
		{
			RunID:        "run_a",
			RoomID:       "room_general",
			Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:       "active",
			EventOrdinal: 10,
			CreatedAt:    now,
			UpdatedAt:    now,
		},
	}
	store.rebuildWorkingRoomsLocked()
	store.mu.Unlock()

	done := make(chan error, 1)
	go func() {
		_, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-immediate-drop")
		done <- err
	}()

	// Wait until the optional follow-up GET is blocked in flight.
	<-followupStarted

	// Even while the follow-up GET is hung, run_a must ALREADY be dropped and working=false!
	if store.Snapshot().WorkingRoomIDs["room_general"] {
		t.Fatalf("expected working=false immediately on already_terminal before follow-up GET returns")
	}
	for _, r := range store.RoomRunStatuses("room_general") {
		if r.RunID == "run_a" && r.Status == "active" {
			t.Fatalf("expected active run_a dropped immediately before follow-up GET returns, got %+v", r)
		}
	}

	release()
	if err := <-done; err != nil {
		t.Fatalf("CancelRunWithRequestID failed: %v", err)
	}
}

func TestStalePaginationAndHostRefreshNeverEraseNewerSSEActiveRunB(t *testing.T) {
	t.Parallel()
	modes := []string{"load_room_messages", "refresh_active_host"}
	for _, mode := range modes {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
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
			var intercept atomic.Bool
			var getSeq atomic.Int32
			staleGetStarted := make(chan struct{})
			releaseStaleGet := make(chan struct{})
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseStaleGet) }) }
			now := time.Now().UTC().Truncate(time.Second)

			staleRunABody, err := json.Marshal(api.RoomRunStatusList{
				Items: []api.RoomRunStatus{
					{
						RunID:        "run_a",
						RoomID:       "room_general",
						Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
						Status:       "active",
						EventOrdinal: 10,
						CreatedAt:    now,
						UpdatedAt:    now,
					},
				},
			})
			if err != nil {
				t.Fatalf("marshal staleRunABody: %v", err)
			}

			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/runs/run_a/cancel") {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"run_id":"run_a","status":"already_terminal"}`))
					return
				}
				if intercept.Load() && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/room-activity") {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"running_room_ids":["room_general"],"failed_room_ids":[],"running_tasks":[]}`))
					return
				}
				if intercept.Load() && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/rooms/room_general/run-statuses") {
					n := getSeq.Add(1)
					w.Header().Set("Content-Type", "application/json")
					if n == 1 {
						close(staleGetStarted)
						<-releaseStaleGet
						_, _ = w.Write(staleRunABody)
						return
					}
					// Follow-up GET after already_terminal returns empty list.
					_, _ = w.Write([]byte(`{"items":[]}`))
					return
				}
				rp.ServeHTTP(w, r)
			}))
			t.Cleanup(proxy.Close)
			t.Cleanup(release)

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			store := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     t.TempDir(),
			})
			t.Cleanup(store.Close)
			if _, err := store.LoginDirect(context.Background(), proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			intercept.Store(true)

			// Seed pre-existing Run A and another pre-existing stale Run Old that existed BEFORE the GET
			// (Run Old is omitted by server GET and must be cleared, unlike newer SSE Run B).
			store.mu.Lock()
			connGen := store.connGen
			store.activeRuns = []api.RoomRunStatus{
				{
					RunID:        "run_a",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 10,
					CreatedAt:    now,
					UpdatedAt:    now,
				},
				{
					RunID:        "run_old_omitted",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 3,
					CreatedAt:    now.Add(-time.Minute),
					UpdatedAt:    now.Add(-time.Minute),
				},
			}
			store.rebuildWorkingRoomsLocked()
			store.mu.Unlock()

			// 1. Start stale LoadRoomMessages or RefreshActiveHost and park its run-statuses GET in flight.
			staleDone := make(chan error, 1)
			go func() {
				if mode == "load_room_messages" {
					staleDone <- store.LoadRoomMessages(context.Background(), "room_general", true)
				} else {
					staleDone <- store.RefreshActiveHost(context.Background())
				}
			}()
			<-staleGetStarted

			// 2. Run A confirms already_terminal with empty follow-up GET.
			res, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_a", "req-cancel-a")
			if err != nil || res.Status != "already_terminal" {
				t.Fatalf("CancelRunWithRequestID: res=%+v err=%v", res, err)
			}

			// 3. New Run B starts via SSE AFTER the stale GET was initiated.
			runBPayload, err := json.Marshal(map[string]any{
				"kind": "agent_run.status_changed",
				"run": api.RoomRunStatus{
					RunID:        "run_b",
					RoomID:       "room_general",
					Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
					Status:       "active",
					EventOrdinal: 1,
					CreatedAt:    now.Add(5 * time.Second),
					UpdatedAt:    now.Add(5 * time.Second),
				},
			})
			if err != nil {
				t.Fatalf("marshal runBPayload: %v", err)
			}
			store.handleLiveRoomEvent(context.Background(), connGen, api.RoomEventEnvelope{
				RoomID:     "room_general",
				EventType:  "agent_run.status_changed",
				OccurredAt: now.Add(5 * time.Second),
				Payload:    runBPayload,
			})

			// 4. Release the stale GET carrying only [run_a active/10].
			release()
			if err := <-staleDone; err != nil {
				t.Fatalf("%s failed: %v", mode, err)
			}

			// Assert: Run B remains active and working=true; Run A and pre-GET omitted Run Old are gone.
			runs := store.RoomRunStatuses("room_general")
			var foundB, foundA, foundOld bool
			for _, r := range runs {
				switch r.RunID {
				case "run_b":
					foundB = r.Status == "active"
				case "run_a":
					if r.Status == "active" {
						foundA = true
					}
				case "run_old_omitted":
					foundOld = true
				}
			}
			if !foundB {
				t.Fatalf("[%s] stale GET erased newer SSE active run_b; runs=%+v", mode, runs)
			}
			if foundA {
				t.Fatalf("[%s] stale GET resurrected confirmed-terminal run_a; runs=%+v", mode, runs)
			}
			if foundOld {
				t.Fatalf("[%s] pre-GET omitted run_old_omitted should have been cleared; runs=%+v", mode, runs)
			}
			if !store.Snapshot().WorkingRoomIDs["room_general"] {
				t.Fatalf("[%s] room_general must stay working=true while run_b is active; runs=%+v", mode, runs)
			}
		})
	}
}

func TestPreGetSeqPerRoomClearsPreRunStatusesSSEAndPreservesOn503(t *testing.T) {
	t.Parallel()
	type runStatusesOutcome string
	const (
		outcomeOtherFailed runStatusesOutcome = "other_failed"
		outcomeEmptyList   runStatusesOutcome = "empty_list"
		outcomeError503    runStatusesOutcome = "error_503"
	)

	modes := []string{"load_room_messages", "refresh_active_host"}
	outcomes := []runStatusesOutcome{outcomeOtherFailed, outcomeEmptyList, outcomeError503}

	for _, mode := range modes {
		for _, outcome := range outcomes {
			name := mode + "/" + string(outcome)
			t.Run(name, func(t *testing.T) {
				t.Parallel()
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
				var intercept atomic.Bool
				preReqStarted := make(chan struct{})
				releasePreReq := make(chan struct{})
				var preStartedOnce sync.Once
				var releaseOnce sync.Once
				release := func() { releaseOnce.Do(func() { close(releasePreReq) }) }
				var runStatusesCalls atomic.Int32
				now := time.Now().UTC().Truncate(time.Second)

				otherFailedBody, err := json.Marshal(api.RoomRunStatusList{
					Items: []api.RoomRunStatus{
						{
							RunID:        "run_other",
							RoomID:       "room_general",
							Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
							Status:       "failed",
							EventOrdinal: 2,
							CreatedAt:    now.Add(-2 * time.Minute),
							UpdatedAt:    now.Add(-time.Minute),
						},
					},
				})
				if err != nil {
					t.Fatalf("marshal otherFailedBody: %v", err)
				}

				proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if intercept.Load() && r.Method == http.MethodGet {
						if mode == "load_room_messages" && strings.HasSuffix(r.URL.Path, "/rooms/room_general/messages") {
							preStartedOnce.Do(func() { close(preReqStarted) })
							<-releasePreReq
							rp.ServeHTTP(w, r)
							return
						}
						if mode == "refresh_active_host" && strings.HasSuffix(r.URL.Path, "/room-activity") {
							preStartedOnce.Do(func() { close(preReqStarted) })
							<-releasePreReq
							w.Header().Set("Content-Type", "application/json")
							_, _ = w.Write([]byte(`{"running_room_ids":["room_general"],"failed_room_ids":[],"running_tasks":[]}`))
							return
						}
						if strings.HasSuffix(r.URL.Path, "/rooms/room_general/run-statuses") {
							runStatusesCalls.Add(1)
							w.Header().Set("Content-Type", "application/json")
							switch outcome {
							case outcomeOtherFailed:
								_, _ = w.Write(otherFailedBody)
							case outcomeEmptyList:
								_, _ = w.Write([]byte(`{"items":[]}`))
							case outcomeError503:
								w.WriteHeader(http.StatusServiceUnavailable)
								_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"temporary 503"}}`))
							}
							return
						}
					}
					rp.ServeHTTP(w, r)
				}))
				t.Cleanup(proxy.Close)
				t.Cleanup(release)

				cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
				store := NewAppStore(Options{
					ConfigStore: cfgStore,
					DataDir:     t.TempDir(),
				})
				t.Cleanup(store.Close)
				if _, err := store.LoginDirect(context.Background(), proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
					t.Fatalf("LoginDirect: %v", err)
				}

				store.mu.Lock()
				connGen := store.connGen
				store.activeRuns = nil
				store.rebuildWorkingRoomsLocked()
				store.mu.Unlock()

				intercept.Store(true)

				done := make(chan error, 1)
				go func() {
					if mode == "load_room_messages" {
						done <- store.LoadRoomMessages(context.Background(), "room_general", true)
					} else {
						done <- store.RefreshActiveHost(context.Background())
					}
				}()

				// Wait until the prerequisite request (/messages or /room-activity) is blocked
				// BEFORE /run-statuses has been issued.
				<-preReqStarted
				if got := runStatusesCalls.Load(); got != 0 {
					t.Fatalf("[%s] expected 0 /run-statuses calls while prerequisite request is blocked, got %d", name, got)
				}

				// Deliver run_old/active via SSE BEFORE /run-statuses is issued.
				oldPayload, err := json.Marshal(map[string]any{
					"kind": "agent_run.status_changed",
					"run": api.RoomRunStatus{
						RunID:        "run_old",
						RoomID:       "room_general",
						Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
						Status:       "active",
						EventOrdinal: 4,
						CreatedAt:    now,
						UpdatedAt:    now,
					},
				})
				if err != nil {
					t.Fatalf("marshal oldPayload: %v", err)
				}
				store.handleLiveRoomEvent(context.Background(), connGen, api.RoomEventEnvelope{
					RoomID:     "room_general",
					EventType:  "agent_run.status_changed",
					OccurredAt: now,
					Payload:    oldPayload,
				})
				if !store.Snapshot().WorkingRoomIDs["room_general"] {
					t.Fatalf("[%s] expected room_general working=true after SSE run_old/active", name)
				}

				// Release prerequisite request so /run-statuses executes and returns outcome.
				release()
				if err := <-done; err != nil {
					t.Fatalf("[%s] %s failed: %v", name, mode, err)
				}
				if got := runStatusesCalls.Load(); got == 0 {
					t.Fatalf("[%s] expected /run-statuses GET to execute", name)
				}

				runs := store.RoomRunStatuses("room_general")
				var foundOldActive, foundOtherFailed bool
				for _, r := range runs {
					if r.RunID == "run_old" && r.Status == "active" {
						foundOldActive = true
					}
					if r.RunID == "run_other" && r.Status == "failed" {
						foundOtherFailed = true
					}
				}

				switch outcome {
				case outcomeOtherFailed:
					if foundOldActive {
						t.Fatalf("[%s] stale run_old written before /run-statuses must be cleared when /run-statuses returns [other/failed]; runs=%+v", name, runs)
					}
					if !foundOtherFailed {
						t.Fatalf("[%s] expected run_other/failed in merged runs; runs=%+v", name, runs)
					}
					if store.Snapshot().WorkingRoomIDs["room_general"] {
						t.Fatalf("[%s] expected working=false when /run-statuses returns only [other/failed]; runs=%+v", name, runs)
					}
				case outcomeEmptyList:
					if foundOldActive || len(runs) != 0 {
						t.Fatalf("[%s] stale run_old written before /run-statuses must be cleared on successful empty []; runs=%+v", name, runs)
					}
					if store.Snapshot().WorkingRoomIDs["room_general"] {
						t.Fatalf("[%s] expected working=false on successful empty /run-statuses []; runs=%+v", name, runs)
					}
				case outcomeError503:
					if !foundOldActive {
						t.Fatalf("[%s] run_old/active must be preserved when /run-statuses fails with 503; runs=%+v", name, runs)
					}
					if !store.Snapshot().WorkingRoomIDs["room_general"] {
						t.Fatalf("[%s] expected working=true preserved when /run-statuses fails with 503; runs=%+v", name, runs)
					}
				}
			})
		}
	}
}

func TestSingleRoomEmptyRunStatusesPreservesOtherRoomActivityFallback(t *testing.T) {
	t.Parallel()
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
	var intercept atomic.Bool

	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if intercept.Load() {
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/room-activity") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"running_room_ids":["room_ops"],"failed_room_ids":[],"running_tasks":[]}`))
				return
			}
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/rooms/room_ops/run-statuses") {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"room_ops run-statuses 503"}}`))
				return
			}
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/rooms/room_general/run-statuses") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"items":[]}`))
				return
			}
			if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/rooms/room_general/runs/run_gen_a/cancel") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"run_id":"run_gen_a","status":"already_terminal"}`))
				return
			}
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

	intercept.Store(true)

	// 1. Full host refresh reports room_ops running while room_ops /run-statuses fails with 503
	// so room_ops has no cached activeRuns row and relies solely on workingRoomIDs["room_ops"].
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}
	if runs := store.RoomRunStatuses("room_ops"); len(runs) != 0 {
		t.Fatalf("expected no cached run rows for room_ops after 503, got %+v", runs)
	}
	snap := store.Snapshot()
	if !snap.HasRoomRunningActivity("room_ops") {
		t.Fatalf("expected room_ops HasRoomRunningActivity=true after /room-activity + 503 fallback")
	}
	if snap.HasRoomRunningActivity("room_general") {
		t.Fatalf("expected room_general HasRoomRunningActivity=false initially")
	}

	// 2. Initial LoadRoomMessages on room_general returning empty {"items":[]} must NOT clear room_ops.
	if err := store.LoadRoomMessages(context.Background(), "room_general", false); err != nil {
		t.Fatalf("LoadRoomMessages(initial): %v", err)
	}
	snap = store.Snapshot()
	if !snap.HasRoomRunningActivity("room_ops") {
		t.Fatalf("initial LoadRoomMessages on room_general cleared room_ops HasRoomRunningActivity")
	}
	if snap.HasRoomRunningActivity("room_general") {
		t.Fatalf("expected room_general HasRoomRunningActivity=false after initial empty load")
	}

	// 3. Pagination LoadRoomMessages on room_general returning empty {"items":[]} must NOT clear room_ops.
	if err := store.LoadRoomMessages(context.Background(), "room_general", true); err != nil {
		t.Fatalf("LoadRoomMessages(older): %v", err)
	}
	snap = store.Snapshot()
	if !snap.HasRoomRunningActivity("room_ops") {
		t.Fatalf("pagination LoadRoomMessages on room_general cleared room_ops HasRoomRunningActivity")
	}
	if snap.HasRoomRunningActivity("room_general") {
		t.Fatalf("expected room_general HasRoomRunningActivity=false after pagination empty load")
	}

	// 4. Single-room cancel/reconcile on room_general must clear room_general without clearing room_ops.
	now := time.Now().UTC().Truncate(time.Second)
	store.mu.Lock()
	store.activeRuns = append(store.activeRuns, api.RoomRunStatus{
		RunID:        "run_gen_a",
		RoomID:       "room_general",
		Agent:        api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
		Status:       "active",
		EventOrdinal: 5,
		CreatedAt:    now,
		UpdatedAt:    now,
	})
	store.updateWorkingRoomLocked("room_general")
	store.mu.Unlock()

	if !store.Snapshot().HasRoomRunningActivity("room_general") {
		t.Fatalf("expected room_general HasRoomRunningActivity=true with active run_gen_a")
	}
	res, err := store.CancelRunWithRequestID(context.Background(), "room_general", "run_gen_a", "req-cross-room")
	if err != nil || res.Status != "already_terminal" {
		t.Fatalf("CancelRunWithRequestID: res=%+v err=%v", res, err)
	}
	snap = store.Snapshot()
	if !snap.HasRoomRunningActivity("room_ops") {
		t.Fatalf("single-room cancel on room_general cleared room_ops HasRoomRunningActivity")
	}
	if snap.HasRoomRunningActivity("room_general") {
		t.Fatalf("expected room_general HasRoomRunningActivity=false after already_terminal cancel")
	}
}
