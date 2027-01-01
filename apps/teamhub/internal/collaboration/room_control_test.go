package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestTenantFailedRoomModelsFiltersRunningAndRedactsPrivateErrors(t *testing.T) {
	t.Parallel()
	failedAt := time.Date(2026, 12, 9, 11, 5, 0, 0, time.UTC)
	resetsAt := "2026-12-09T11:43:00Z"
	ids, rooms := tenantFailedRoomModels([]store.ListFailedRoomRunsForTenantAccountRow{
		{
			RoomID:           "room_running",
			RunID:            "run_running",
			AgentActorID:     "actor_1",
			AgentDisplayName: "Evolver",
			FailedAt:         pgtype.Timestamptz{Time: failedAt, Valid: true},
			AttemptCount:     1,
			EventOrdinal:     2,
			Terminal:         []byte(`{"type":"failed","error":"private secret","failure":{"code":"timeout"}}`),
		},
		{
			RoomID:           "room_failed",
			RunID:            "run_failed",
			StatusRoomID:     "thread_1",
			StatusRoomName:   "  PR   #731   review  ",
			AgentActorID:     "actor_2",
			AgentDisplayName: "Linger Evolver",
			FailedAt:         pgtype.Timestamptz{Time: failedAt, Valid: true},
			AttemptCount:     3,
			EventOrdinal:     7,
			VisibilityKind:   "background_proactive",
			VisibilityTitle:  "Nightly check",
			Terminal:         []byte(`{"type":"failed","error":"private native trace","failure":{"code":"rate_limited","runtime_type":"codex","runtime_version":"0.170.0","detail":"HTTP 429 quota exceeded","quota_resets_at":"` + resetsAt + `","profile_id":"sub_work"}}`),
			LatestActivity:   "  Running   ci\nchecks  ",
		},
		{
			RoomID:           "room_early_fail",
			RunID:            "run_early",
			StatusRoomID:     "",
			AgentActorID:     "actor_3",
			AgentDisplayName: "Linger",
			FailedAt:         pgtype.Timestamptz{Time: failedAt, Valid: true},
			AttemptCount:     0,
			EventOrdinal:     0,
			Terminal:         []byte(`{"type":"failed","error":"private native error without public failure"}`),
		},
	}, []string{"room_running"})

	if !slices.Equal(ids, []string{"room_failed", "room_early_fail"}) {
		t.Fatalf("ids = %v, want [room_failed room_early_fail]", ids)
	}
	if len(rooms) != 2 {
		t.Fatalf("len(rooms) = %d, want 2", len(rooms))
	}
	first := rooms[0]
	if first.RunId != "run_failed" || first.StatusRoomId == nil || *first.StatusRoomId != "thread_1" {
		t.Fatalf("first room ids = %+v", first)
	}
	if first.StatusRoomName == nil || *first.StatusRoomName != "PR #731 review" {
		t.Fatalf("status_room_name = %v", first.StatusRoomName)
	}
	if first.AttemptCount != 3 || first.EventOrdinal != 7 {
		t.Fatalf("counts = %+v", first)
	}
	if first.VisibilityKind == nil || *first.VisibilityKind != httpapi.BackgroundProactive {
		t.Fatalf("visibility_kind = %v", first.VisibilityKind)
	}
	if first.VisibilityTitle == nil || *first.VisibilityTitle != "Nightly check" {
		t.Fatalf("visibility_title = %v", first.VisibilityTitle)
	}
	if first.LatestActivity == nil || *first.LatestActivity != "Running ci checks" {
		t.Fatalf("latest_activity = %v", first.LatestActivity)
	}
	if first.Failure == nil || first.Failure.Code != "rate_limited" || first.Failure.Detail == nil || *first.Failure.Detail != "HTTP 429 quota exceeded" {
		t.Fatalf("failure = %+v", first.Failure)
	}
	if first.Failure.QuotaResetsAt == nil || first.Failure.ProfileId == nil || *first.Failure.ProfileId != "sub_work" {
		t.Fatalf("quota/profile = %+v", first.Failure)
	}
	second := rooms[1]
	if second.StatusRoomId != nil || second.Failure != nil || second.LatestActivity != nil {
		t.Fatalf("early fail optional fields = %+v", second)
	}
	encoded, err := json.Marshal(rooms)
	if err != nil {
		t.Fatalf("marshal failed rooms: %v", err)
	}
	if strings.Contains(string(encoded), "private") {
		t.Fatalf("private terminal.error leaked into public payload: %s", encoded)
	}
}

type activityFakeDB struct {
	mu                sync.Mutex
	runningRooms      [][]any
	failedRooms       [][]any
	runningTasks      [][]any
	openActivities    [][]any
	tasksErr          error
	openActivitiesErr error
	openActivityCalls int
	queryCount        int
	onQuery           func(ctx context.Context, sql string, args []any)
}

func (db *activityFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *activityFakeDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return fakeRow{err: errors.New("unexpected QueryRow")}
}

func (db *activityFakeDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	db.mu.Lock()
	hook := db.onQuery
	db.mu.Unlock()
	if hook != nil {
		hook(ctx, sql, args)
	}
	db.mu.Lock()
	defer db.mu.Unlock()
	db.queryCount++
	switch {
	case strings.Contains(sql, "-- name: ListRunningRoomIDsForTenantAccount "):
		return &fakeRows{values: db.runningRooms}, nil
	case strings.Contains(sql, "-- name: ListFailedRoomRunsForTenantAccount "):
		return &fakeRows{values: db.failedRooms}, nil
	case strings.Contains(sql, "-- name: ListTenantRunningTasks "):
		if db.tasksErr != nil {
			return nil, db.tasksErr
		}
		return &fakeRows{values: db.runningTasks}, nil
	case strings.Contains(sql, "-- name: ListRunningRoomOpenActivitiesForTenantAccount "):
		db.openActivityCalls++
		if db.openActivitiesErr != nil {
			return nil, db.openActivitiesErr
		}
		return &fakeRows{values: db.openActivities}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func TestTenantRoomActivityIncludesRunningTasksAndFiltersQuiet(t *testing.T) {
	t.Parallel()
	startedA := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)
	startedB := time.Date(2026, 7, 24, 10, 5, 0, 0, time.UTC)
	failedAt := time.Date(2026, 7, 24, 10, 8, 0, 0, time.UTC)
	longSummary := strings.Repeat("é", 180)
	db := &activityFakeDB{
		runningRooms: [][]any{{"room_1"}},
		failedRooms: [][]any{
			{
				"room_1", "run_1", "room_1", "", "actor_1", "Agent 1",
				pgtype.Timestamptz{Time: failedAt, Valid: true}, int32(1), int64(2),
				"foreground", "", []byte(`{"type":"failed","error":"boom","failure":{"code":"timeout"}}`), "Step 1",
			},
			{
				"room_2", "run_2", "room_2", "", "actor_2", "Linger Evolver",
				pgtype.Timestamptz{Time: failedAt, Valid: true}, int32(2), int64(5),
				"foreground", "", []byte(`{"type":"failed","error":"private error","failure":{"code":"model_service_error","runtime_type":"codex","detail":"HTTP 502 upstream timeout"}}`), "Checking CI",
			},
		},
		runningTasks: [][]any{
			{
				"workitem_1",
				"workitem_1",
				"Audit sidebar telemetry",
				"room_origin",
				"actor_specialist",
				"Code Reviewer",
				"room_specialist_dm",
				pgtype.Timestamptz{Time: startedA, Valid: true},
				"  Running   unit\ntests  ",
				"running",
				false,
			},
			{
				"workitem_quiet",
				"workitem_quiet",
				"Proactive silent check",
				"room_another_me",
				"actor_another_me",
				"Another Me",
				"room_another_me",
				pgtype.Timestamptz{Time: startedA, Valid: true},
				"Scanning inbox",
				"running",
				true,
			},
			{
				"workitem_2",
				"workitem_2",
				"Await approval",
				"room_origin",
				"actor_ops",
				"   ",
				"",
				pgtype.Timestamptz{Time: startedB, Valid: true},
				longSummary,
				"waiting_for_approval",
				false,
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1")
	if err != nil {
		t.Fatalf("TenantRoomActivity returned error: %v", err)
	}
	if db.queryCount != 4 {
		t.Fatalf("expected exactly 4 queries (3 concurrent + 1 batched open activities, no N+1), got %d", db.queryCount)
	}
	if !slices.Equal(got.RunningRoomIds, []string{"room_1"}) {
		t.Fatalf("RunningRoomIds = %v, want [room_1]", got.RunningRoomIds)
	}
	if !slices.Equal(got.FailedRoomIds, []string{"room_2"}) {
		t.Fatalf("FailedRoomIds = %v, want [room_2]", got.FailedRoomIds)
	}
	if got.FailedRooms == nil || len(*got.FailedRooms) != 1 {
		t.Fatalf("FailedRooms = %+v, want 1 failed room", got.FailedRooms)
	}
	failedRoom := (*got.FailedRooms)[0]
	if failedRoom.RoomId != "room_2" || failedRoom.RunId != "run_2" || failedRoom.AgentDisplayName != "Linger Evolver" {
		t.Fatalf("failedRoom = %+v", failedRoom)
	}
	if failedRoom.Failure == nil || failedRoom.Failure.Code != "model_service_error" || failedRoom.Failure.Detail == nil || *failedRoom.Failure.Detail != "HTTP 502 upstream timeout" {
		t.Fatalf("failedRoom.Failure = %+v", failedRoom.Failure)
	}
	if failedRoom.LatestActivity == nil || *failedRoom.LatestActivity != "Checking CI" {
		t.Fatalf("failedRoom.LatestActivity = %v", failedRoom.LatestActivity)
	}
	if got.RunningTasks == nil || len(*got.RunningTasks) != 2 {
		t.Fatalf("RunningTasks = %+v, want 2 non-quiet tasks", got.RunningTasks)
	}
	first := (*got.RunningTasks)[0]
	if first.TaskId != "workitem_1" || first.WorkItemId != "workitem_1" || first.OriginRoomId != "room_origin" {
		t.Fatalf("first task ids = %+v", first)
	}
	if first.AssigneeAgentId != "actor_specialist" || first.AssigneeName == nil || *first.AssigneeName != "Code Reviewer" {
		t.Fatalf("first task assignee = %+v", first)
	}
	if first.AssigneeRoomId == nil || *first.AssigneeRoomId != "room_specialist_dm" {
		t.Fatalf("first task assignee_room_id = %v, want room_specialist_dm", first.AssigneeRoomId)
	}
	if first.LatestSummary == nil || *first.LatestSummary != "Running unit tests" {
		t.Fatalf("first task latest_summary = %v, want 'Running unit tests'", first.LatestSummary)
	}
	if first.Status != httpapi.TenantRunningTaskStatusRunning || !first.StartedAt.Equal(startedA) {
		t.Fatalf("first task status/time = %+v", first)
	}

	second := (*got.RunningTasks)[1]
	if second.AssigneeName != nil || second.AssigneeRoomId != nil {
		t.Fatalf("second task empty optional fields must be omitted, got %+v", second)
	}
	if second.Status != httpapi.TenantRunningTaskStatusWaitingForApproval {
		t.Fatalf("second task status = %q, want waiting_for_approval", second.Status)
	}
	if second.LatestSummary == nil || len([]rune(*second.LatestSummary)) != maxTenantRunningTaskSummaryRunes || !strings.HasSuffix(*second.LatestSummary, "…") {
		t.Fatalf("second task summary = %v, want truncated to %d runes with ellipsis", second.LatestSummary, maxTenantRunningTaskSummaryRunes)
	}

	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal TenantRoomActivity: %v", err)
	}
	if strings.Contains(string(encoded), "workitem_quiet") {
		t.Fatalf("quiet task leaked into JSON: %s", encoded)
	}
}

func TestTenantRoomActivityEmptyAndConcurrentRace(t *testing.T) {
	t.Parallel()
	db := &activityFakeDB{}
	svc := &Service{queries: store.New(db)}

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1")
			if err != nil {
				errs <- err
				return
			}
			if got.RunningTasks == nil || len(*got.RunningTasks) != 0 {
				errs <- fmt.Errorf("expected non-nil empty RunningTasks, got %+v", got.RunningTasks)
			}
			if got.FailedRooms == nil || len(*got.FailedRooms) != 0 {
				errs <- fmt.Errorf("expected non-nil empty FailedRooms, got %+v", got.FailedRooms)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestTenantRoomActivityPropagatesTaskQueryError(t *testing.T) {
	t.Parallel()
	db := &activityFakeDB{tasksErr: errors.New("boom")}
	svc := &Service{queries: store.New(db)}
	if _, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1"); err == nil {
		t.Fatal("expected error from ListTenantRunningTasks")
	}
}

func TestTenantRoomActivitySingleflightCoalescesIsolatesAndDetachesCancel(t *testing.T) {
	t.Parallel()
	now := pgtype.Timestamptz{Time: time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC), Valid: true}
	entered := make(chan struct{})
	release := make(chan struct{})
	allPeersJoined := make(chan struct{})
	var enteredOnce sync.Once
	var joinedOnce sync.Once
	var firstCalls sync.Mutex
	callsByAccount := map[string]int{}

	const peers = 6
	db := &activityFakeDB{
		runningRooms: [][]any{{"room_1"}},
		openActivities: [][]any{{
			"room_1",
			"run_1",
			int64(7),
			now,
			[]byte(`{"type":"activity.started","activity_id":"a1","kind":"command","title":"Bash","content":[{"format":"json","label":"Input","content":"{\"command\":\"ls -la\"}"}]}`),
		}},
		onQuery: func(ctx context.Context, sql string, args []any) {
			if !strings.Contains(sql, "-- name: ListRunningRoomIDsForTenantAccount ") {
				return
			}
			accountID := ""
			if len(args) >= 1 {
				accountID, _ = args[0].(string)
			}
			firstCalls.Lock()
			callsByAccount[accountID]++
			firstCalls.Unlock()
			if accountID == "acc_1" {
				enteredOnce.Do(func() { close(entered) })
				<-release
				if ctx.Err() != nil {
					t.Errorf("singleflight detached context unexpectedly canceled: %v", ctx.Err())
				}
			}
		},
	}
	svc := &Service{queries: store.New(db)}
	svc.activityFlight.SetOnJoinHook(func(key string, waiters int) {
		if key == "tenant_1\x00acc_1" && waiters == 1+peers {
			joinedOnce.Do(func() { close(allPeersJoined) })
		}
	})

	firstCtx, cancelFirst := context.WithCancel(t.Context())
	defer cancelFirst()

	firstErrCh := make(chan error, 1)
	go func() {
		_, err := svc.TenantRoomActivity(firstCtx, "acc_1", "tenant_1")
		firstErrCh <- err
	}()
	<-entered

	// Launch coalesced peers for acc_1 AND an independent caller for acc_2.
	peerResults := make(chan httpapi.TenantRoomActivity, peers)
	peerErrs := make(chan error, peers)
	for range peers {
		go func() {
			got, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1")
			if err != nil {
				peerErrs <- err
				return
			}
			// Mutate returned slices and maps to verify defensive cloning prevents data races.
			if len(got.RunningRoomIds) > 0 {
				got.RunningRoomIds[0] = "mutated"
			}
			if got.RunningRoomActivities == nil || (*got.RunningRoomActivities)["room_1"] != httpapi.RoomRunningActivityKindShell {
				peerErrs <- fmt.Errorf("expected shell activity for room_1, got %+v", got.RunningRoomActivities)
				return
			}
			(*got.RunningRoomActivities)["room_1"] = httpapi.RoomRunningActivityKindPython
			peerResults <- got
		}()
	}

	// Deterministically confirm all peers have joined the shared flight before
	// canceling the initiating caller or releasing the backend gate.
	<-allPeersJoined

	otherGot, err := svc.TenantRoomActivity(t.Context(), "acc_2", "tenant_1")
	if err != nil {
		t.Fatalf("different account must not block on acc_1 flight: %v", err)
	}
	if !slices.Equal(otherGot.RunningRoomIds, []string{"room_1"}) {
		t.Fatalf("acc_2 RunningRoomIds = %v, want [room_1]", otherGot.RunningRoomIds)
	}

	// Cancel the initiating caller while the flight is in progress.
	cancelFirst()
	if err := <-firstErrCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled first caller err = %v, want context.Canceled", err)
	}

	// Release the in-flight query; every coalesced peer must succeed cleanly.
	close(release)
	for range peers {
		select {
		case err := <-peerErrs:
			t.Fatalf("coalesced peer failed after first caller canceled: %v", err)
		case <-peerResults:
		}
	}

	firstCalls.Lock()
	acc1Count := callsByAccount["acc_1"]
	acc2Count := callsByAccount["acc_2"]
	firstCalls.Unlock()
	if acc1Count != 1 {
		t.Fatalf("expected acc_1 concurrent burst to coalesce into 1 flight, got %d", acc1Count)
	}
	if acc2Count != 1 {
		t.Fatalf("expected acc_2 isolated call count = 1, got %d", acc2Count)
	}

	// A subsequent sequential call after flight completion must execute fresh (no stale TTL cache).
	if _, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1"); err != nil {
		t.Fatalf("sequential refresh failed: %v", err)
	}
	firstCalls.Lock()
	afterSeqCount := callsByAccount["acc_1"]
	firstCalls.Unlock()
	if afterSeqCount != 2 {
		t.Fatalf("expected fresh read after singleflight completed (no TTL cache), got %d calls", afterSeqCount)
	}
}

func TestTenantRoomActivitySingleflightCancelsBackendWhenAllWaitersCancel(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	secondJoined := make(chan struct{})
	backendCanceled := make(chan struct{})
	var enteredOnce, joinedOnce, cancelOnce sync.Once
	var mu sync.Mutex
	calls := 0

	db := &activityFakeDB{
		runningRooms: [][]any{{"room_1"}},
		onQuery: func(ctx context.Context, sql string, _ []any) {
			if !strings.Contains(sql, "-- name: ListRunningRoomIDsForTenantAccount ") {
				return
			}
			mu.Lock()
			calls++
			callNum := calls
			mu.Unlock()
			if callNum == 1 {
				enteredOnce.Do(func() { close(entered) })
				<-ctx.Done()
				cancelOnce.Do(func() { close(backendCanceled) })
			}
		},
	}
	svc := &Service{queries: store.New(db)}
	svc.activityFlight.SetOnJoinHook(func(key string, waiters int) {
		if key == "tenant_1\x00acc_1" && waiters == 2 {
			joinedOnce.Do(func() { close(secondJoined) })
		}
	})

	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()

	err1 := make(chan error, 1)
	err2 := make(chan error, 1)
	go func() {
		_, err := svc.TenantRoomActivity(ctx1, "acc_1", "tenant_1")
		err1 <- err
	}()
	<-entered
	go func() {
		_, err := svc.TenantRoomActivity(ctx2, "acc_1", "tenant_1")
		err2 <- err
	}()
	<-secondJoined

	cancel1()
	if err := <-err1; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 1 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		t.Fatal("backend canceled while caller 2 was still waiting")
	default:
	}

	cancelStart := time.Now()
	cancel2()
	if err := <-err2; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 2 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		if elapsed := time.Since(cancelStart); elapsed > 200*time.Millisecond {
			t.Fatalf("backend stayed active %v after all waiters canceled", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for backend cancellation after all waiters canceled")
	}

	got, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1")
	if err != nil {
		t.Fatalf("fresh read after canceled flight failed: %v", err)
	}
	if !slices.Equal(got.RunningRoomIds, []string{"room_1"}) {
		t.Fatalf("fresh RunningRoomIds = %v, want [room_1]", got.RunningRoomIds)
	}
}

func TestTenantRoomActivityClassifiesOpenToolsWithoutCommandLeak(t *testing.T) {
	t.Parallel()
	now := pgtype.Timestamptz{Time: time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC), Valid: true}
	db := &activityFakeDB{
		runningRooms: [][]any{{"room_1"}, {"room_2"}, {"room_3"}},
		openActivities: [][]any{
			{
				"room_1",
				"run_1",
				int64(7),
				now,
				[]byte(`{"type":"activity.started","activity_id":"a1","kind":"command","title":"Bash","content":[{"format":"json","label":"Input","content":"{\"command\":\"TOKEN=secret-abc curl https://example.com\"}"}]}`),
			},
			{
				"room_2",
				"run_2",
				int64(9),
				now,
				[]byte(`{"type":"activity.started","activity_id":"a2","kind":"command","title":"Bash","content":[{"format":"json","label":"Input","content":"{\"command\":\"uv run --with pandas analyze.py\"}"}]}`),
			},
			{
				"room_3",
				"run_3",
				int64(4),
				now,
				[]byte(`{"type":"activity.started","activity_id":"a3","kind":"read","title":"Read","content":[{"format":"json","label":"Input","content":"{\"file_path\":\"/etc/hosts\"}"}]}`),
			},
		},
	}
	svc := &Service{queries: store.New(db)}
	got, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1")
	if err != nil {
		t.Fatalf("TenantRoomActivity returned error: %v", err)
	}
	if got.RunningRoomActivities == nil {
		t.Fatal("expected non-nil RunningRoomActivities")
	}
	activities := *got.RunningRoomActivities
	if activities["room_1"] != httpapi.RoomRunningActivityKindShell {
		t.Fatalf("room_1 activity = %q, want shell", activities["room_1"])
	}
	if activities["room_2"] != httpapi.RoomRunningActivityKindPython {
		t.Fatalf("room_2 activity = %q, want python", activities["room_2"])
	}
	if _, exists := activities["room_3"]; exists {
		t.Fatalf("room_3 running Read tool must omit activity kind, got %+v", activities)
	}
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal TenantRoomActivity: %v", err)
	}
	for _, forbidden := range []string{"secret-abc", "curl", "analyze.py", "/etc/hosts"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatalf("raw command or path %q leaked into room-activity JSON: %s", forbidden, encoded)
		}
	}
}

func TestTenantRoomActivityDegradesGracefullyOnOpenActivityError(t *testing.T) {
	t.Parallel()
	db := &activityFakeDB{
		runningRooms:      [][]any{{"room_1"}},
		openActivitiesErr: errors.New("transient open activity lookup failure"),
	}
	svc := &Service{queries: store.New(db)}
	got, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1")
	if err != nil {
		t.Fatalf("expected graceful degradation on non-canceled error, got err: %v", err)
	}
	if !slices.Equal(got.RunningRoomIds, []string{"room_1"}) {
		t.Fatalf("RunningRoomIds = %v, want [room_1]", got.RunningRoomIds)
	}
	if got.RunningRoomActivities != nil {
		t.Fatalf("expected nil RunningRoomActivities on degraded lookup, got %+v", got.RunningRoomActivities)
	}

	// Context cancellation still propagates cleanly.
	canceledDB := &activityFakeDB{
		runningRooms:      [][]any{{"room_1"}},
		openActivitiesErr: context.Canceled,
	}
	canceledSvc := &Service{queries: store.New(canceledDB)}
	if _, err := canceledSvc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled to propagate, got %v", err)
	}
}

func TestTenantRoomActivityTransactionalHelperSkipsOpenActivityEnrichment(t *testing.T) {
	t.Parallel()
	db := &activityFakeDB{
		runningRooms:      [][]any{{"room_1"}},
		openActivitiesErr: errors.New("transactional helper must never call open activity enrichment"),
	}
	got, err := tenantRoomActivity(t.Context(), store.New(db), "acc_1", "tenant_1")
	if err != nil {
		t.Fatalf("tenantRoomActivity returned error: %v", err)
	}
	if db.openActivityCalls != 0 {
		t.Fatalf("transactional tenantRoomActivity invoked open activities %d times, want 0", db.openActivityCalls)
	}
	if !slices.Equal(got.RunningRoomIds, []string{"room_1"}) {
		t.Fatalf("RunningRoomIds = %v, want [room_1]", got.RunningRoomIds)
	}
	if got.RunningRoomActivities != nil {
		t.Fatalf("expected nil RunningRoomActivities in transactional helper, got %+v", got.RunningRoomActivities)
	}
}

func TestNormalizeDismissFailedRunIDsValidationAndDeduplication(t *testing.T) {
	t.Parallel()
	tooMany := make([]string, MaxDismissFailedRunIDs+1)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("run-%d", i)
	}
	cases := []struct {
		name  string
		input []string
		want  []string
	}{
		{name: "single valid", input: []string{"local-run-9e9e2e4206fe4500b493491ae482aecf"}, want: []string{"local-run-9e9e2e4206fe4500b493491ae482aecf"}},
		{name: "batch deduplicates preserving order", input: []string{"run-b", "run-a", "run-b"}, want: []string{"run-b", "run-a"}},
		{name: "empty slice rejected", input: []string{}},
		{name: "nil slice rejected", input: nil},
		{name: "over max rejected", input: tooMany},
		{name: "empty id rejected", input: []string{""}},
		{name: "whitespace id rejected", input: []string{" run-1"}},
		{name: "embedded space rejected", input: []string{"run 1"}},
		{name: "nul byte rejected", input: []string{"run-\x00-1"}},
		{name: "control byte rejected", input: []string{"run-\n-1"}},
		{name: "del byte rejected", input: []string{"run-\x7f-1"}},
		{name: "invalid utf8 rejected", input: []string{"run-\xff-1"}},
		{name: "replacement char rejected", input: []string{"run-\ufffd-1"}},
		{name: "overlong id rejected", input: []string{strings.Repeat("a", maxDismissFailedRunIDBytes+1)}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NormalizeDismissFailedRunIDs(tc.input)
			if tc.want == nil {
				if !errors.Is(err, ErrInvalidDismissFailedRuns) {
					t.Fatalf("err = %v, want ErrInvalidDismissFailedRuns", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("got = %v, want %v", got, tc.want)
			}
		})
	}
}
