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

func TestSubtractRoomIDs(t *testing.T) {
	if got := subtractRoomIDs(nil, []string{"a"}); got == nil || len(got) != 0 {
		t.Fatalf("nil ids = %v", got)
	}
	if got := subtractRoomIDs([]string{"a", "b"}, nil); !slices.Equal(got, []string{"a", "b"}) {
		t.Fatalf("no exclude = %v", got)
	}
	if got := subtractRoomIDs([]string{"a", "b", "c"}, []string{"b"}); !slices.Equal(got, []string{"a", "c"}) {
		t.Fatalf("subtract = %v", got)
	}
}

type activityFakeDB struct {
	mu           sync.Mutex
	runningRooms [][]any
	failedRooms  [][]any
	runningTasks [][]any
	tasksErr     error
	queryCount   int
}

func (db *activityFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *activityFakeDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return fakeRow{err: errors.New("unexpected QueryRow")}
}

func (db *activityFakeDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	db.mu.Lock()
	defer db.mu.Unlock()
	db.queryCount++
	switch {
	case strings.Contains(sql, "-- name: ListRunningRoomIDsForTenantAccount "):
		return &fakeRows{values: db.runningRooms}, nil
	case strings.Contains(sql, "-- name: ListFailedRoomIDsForTenantAccount "):
		return &fakeRows{values: db.failedRooms}, nil
	case strings.Contains(sql, "-- name: ListTenantRunningTasks "):
		if db.tasksErr != nil {
			return nil, db.tasksErr
		}
		return &fakeRows{values: db.runningTasks}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func TestTenantRoomActivityIncludesRunningTasksAndFiltersQuiet(t *testing.T) {
	startedA := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)
	startedB := time.Date(2026, 7, 24, 10, 5, 0, 0, time.UTC)
	longSummary := strings.Repeat("é", 180)
	db := &activityFakeDB{
		runningRooms: [][]any{{"room_1"}},
		failedRooms:  [][]any{{"room_1"}, {"room_2"}},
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
	if db.queryCount != 3 {
		t.Fatalf("expected exactly 3 queries (no N+1), got %d", db.queryCount)
	}
	if !slices.Equal(got.RunningRoomIds, []string{"room_1"}) {
		t.Fatalf("RunningRoomIds = %v, want [room_1]", got.RunningRoomIds)
	}
	if !slices.Equal(got.FailedRoomIds, []string{"room_2"}) {
		t.Fatalf("FailedRoomIds = %v, want [room_2]", got.FailedRoomIds)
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
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestTenantRoomActivityPropagatesTaskQueryError(t *testing.T) {
	db := &activityFakeDB{tasksErr: errors.New("boom")}
	svc := &Service{queries: store.New(db)}
	if _, err := svc.TenantRoomActivity(t.Context(), "acc_1", "tenant_1"); err == nil {
		t.Fatal("expected error from ListTenantRunningTasks")
	}
}
