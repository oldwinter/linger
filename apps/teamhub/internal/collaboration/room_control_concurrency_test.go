package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type barrierActivityDB struct {
	mu               sync.Mutex
	entered          chan string
	release          chan struct{}
	waitBeforeFail   chan struct{}
	errByQuery       map[string]error
	blockQuery       string
	siblingCanceled  atomic.Bool
	inFlight         atomic.Int32
	maxInFlight      atomic.Int32
	runningRows      [][]any
	failedRows       [][]any
	taskRows         [][]any
	openActivityRows [][]any
}

func (db *barrierActivityDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *barrierActivityDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return fakeRow{err: errors.New("unexpected QueryRow")}
}

func (db *barrierActivityDB) Query(ctx context.Context, sql string, _ ...any) (pgx.Rows, error) {
	cur := db.inFlight.Add(1)
	defer db.inFlight.Add(-1)
	for {
		prev := db.maxInFlight.Load()
		if cur <= prev || db.maxInFlight.CompareAndSwap(prev, cur) {
			break
		}
	}

	var name string
	var rows [][]any
	switch {
	case strings.Contains(sql, "-- name: ListRunningRoomIDsForTenantAccount "):
		name = "running"
		rows = db.runningRows
	case strings.Contains(sql, "-- name: ListFailedRoomRunsForTenantAccount "):
		name = "failed"
		rows = db.failedRows
	case strings.Contains(sql, "-- name: ListTenantRunningTasks "):
		name = "tasks"
		rows = db.taskRows
	case strings.Contains(sql, "-- name: ListRunningRoomOpenActivitiesForTenantAccount "):
		return &fakeRows{values: db.openActivityRows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}

	if db.entered != nil {
		db.entered <- name
	}
	if db.release != nil {
		select {
		case <-db.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if db.blockQuery == name {
		if db.waitBeforeFail != nil {
			close(db.waitBeforeFail)
		}
		<-ctx.Done()
		db.siblingCanceled.Store(true)
		return nil, ctx.Err()
	}

	db.mu.Lock()
	err := db.errByQuery[name]
	db.mu.Unlock()
	if err != nil {
		if db.waitBeforeFail != nil {
			select {
			case <-db.waitBeforeFail:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return nil, err
	}
	return &fakeRows{values: rows}, nil
}

func TestTenantRoomActivityExecutesThreeQueriesConcurrently(t *testing.T) {
	t.Parallel()
	failedAt := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	db := &barrierActivityDB{
		entered:     make(chan string, 3),
		release:     make(chan struct{}),
		runningRows: [][]any{{"room_1"}},
		failedRows: [][]any{
			{
				"room_1", "run_1", "room_1", "", "actor_1", "Agent 1",
				pgtype.Timestamptz{Time: failedAt, Valid: true}, int32(1), int64(2),
				"foreground", "", []byte(`{"type":"failed","failure":{"code":"timeout"}}`), "Step 1",
			},
			{
				"room_2", "run_2", "room_2", "", "actor_2", "Agent 2",
				pgtype.Timestamptz{Time: failedAt, Valid: true}, int32(1), int64(3),
				"foreground", "", []byte(`{"type":"failed","failure":{"code":"timeout"}}`), "Step 2",
			},
		},
		taskRows: [][]any{
			{
				"task_1", "task_1", "Title", "room_1", "actor_2", "Agent 2", "room_dm",
				pgtype.Timestamptz{Time: failedAt, Valid: true}, "Working", "running", false,
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	type callResult struct {
		activity httpapi.TenantRoomActivity
		err      error
	}
	done := make(chan callResult, 1)
	go func() {
		activity, err := svc.TenantRoomActivity(t.Context(), "acct_1", "tenant_1")
		done <- callResult{activity: activity, err: err}
	}()

	seen := map[string]bool{}
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	for len(seen) < 3 {
		select {
		case name := <-db.entered:
			seen[name] = true
		case <-timer.C:
			close(db.release)
			t.Fatalf("expected all 3 activity queries to enter concurrently, only saw %v", seen)
		}
	}
	if gotMax := db.maxInFlight.Load(); gotMax != 3 {
		close(db.release)
		t.Fatalf("max in-flight queries = %d, want 3", gotMax)
	}
	close(db.release)
	got := <-done

	if got.err != nil {
		t.Fatalf("TenantRoomActivity returned error: %v", got.err)
	}
	if !slices.Equal(got.activity.RunningRoomIds, []string{"room_1"}) {
		t.Fatalf("RunningRoomIds = %v, want [room_1]", got.activity.RunningRoomIds)
	}
	if !slices.Equal(got.activity.FailedRoomIds, []string{"room_2"}) {
		t.Fatalf("FailedRoomIds = %v, want [room_2]", got.activity.FailedRoomIds)
	}
	if got.activity.FailedRooms == nil || len(*got.activity.FailedRooms) != 1 {
		t.Fatalf("FailedRooms = %+v, want 1", got.activity.FailedRooms)
	}
	if got.activity.RunningTasks == nil || len(*got.activity.RunningTasks) != 1 {
		t.Fatalf("RunningTasks = %+v, want 1", got.activity.RunningTasks)
	}
}

func TestTenantRoomActivityCancelsSiblingsAndPreservesErrorLabels(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		failQuery string
		blockOne  string
		wantLabel string
	}{
		{name: "running rooms fails", failQuery: "running", blockOne: "failed", wantLabel: "load Room activity"},
		{name: "failed rooms fails", failQuery: "failed", blockOne: "tasks", wantLabel: "load failed Room activity"},
		{name: "running tasks fails", failQuery: "tasks", blockOne: "running", wantLabel: "load running Tasks activity"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			sentinel := errors.New("synthetic query error")
			db := &barrierActivityDB{
				blockQuery:     tc.blockOne,
				waitBeforeFail: make(chan struct{}),
				errByQuery:     map[string]error{tc.failQuery: sentinel},
			}
			svc := &Service{queries: store.New(db)}

			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()

			_, err := svc.TenantRoomActivity(ctx, "acct_1", "tenant_1")
			if err == nil {
				t.Fatalf("expected error from %s failure", tc.failQuery)
			}
			if !errors.Is(err, sentinel) {
				t.Fatalf("error = %v, want wrapped sentinel", err)
			}
			if !strings.Contains(err.Error(), tc.wantLabel) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantLabel)
			}
			if !db.siblingCanceled.Load() {
				t.Fatalf("expected blocked sibling query %q to observe context cancellation", tc.blockOne)
			}
		})
	}
}

func TestTenantRoomActivitySequentialHelperNeverRunsConcurrently(t *testing.T) {
	t.Parallel()
	db := &barrierActivityDB{}
	got, err := tenantRoomActivity(t.Context(), store.New(db), "acct_1", "tenant_1")
	if err != nil {
		t.Fatalf("tenantRoomActivity returned error: %v", err)
	}
	if gotMax := db.maxInFlight.Load(); gotMax != 1 {
		t.Fatalf("sequential tenantRoomActivity max in-flight = %d, want 1", gotMax)
	}
	if got.FailedRooms == nil || len(*got.FailedRooms) != 0 {
		t.Fatalf("expected non-nil empty FailedRooms, got %+v", got.FailedRooms)
	}
	if got.RunningTasks == nil || len(*got.RunningTasks) != 0 {
		t.Fatalf("expected non-nil empty RunningTasks, got %+v", got.RunningTasks)
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal activity: %v", err)
	}
	if !strings.Contains(string(raw), `"failed_rooms":[]`) || !strings.Contains(string(raw), `"running_tasks":[]`) {
		t.Fatalf("unexpected empty JSON encoding: %s", raw)
	}
}
