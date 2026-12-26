package reminder

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// TestScheduledRoutinePausedByProjectContextZonePostgres proves against a real
// migrated PostgreSQL database that when an enclosing Ops Canvas Project Context
// Zone is paused, fireOccurrence cleanly skips firing (0 messages posted, 0
// agent wakes) and records an honest skipped_inactive run with the zone reason,
// and resumes normal delivery once unpaused.
func TestScheduledRoutinePausedByProjectContextZonePostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("%016x", time.Now().UnixNano())
	tenantID := "ten_rzp_" + suffix
	humanID := "human_rzp_" + suffix
	roomID := "room_rzp_" + suffix

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		for _, tbl := range []string{
			"routine_runs",
			"room_reminders",
			"messages",
			"room_events",
			"room_member_states",
			"room_members",
			"rooms",
			"actors",
		} {
			_, _ = pool.Exec(ctx, "DELETE FROM "+tbl+" WHERE tenant_id=$1", tenantID)
		}
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id=$1", humanID)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')`, humanID)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES ($1,$2,'human','Zone Owner',$1)`, humanID, tenantID)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Paused Zone Room',$3)`, roomID, tenantID, humanID)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES ($1,$2,$3,'owner',$3)`, roomID, tenantID, humanID)

	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	dueAt := now.Add(-time.Minute)
	routineID := "rtn_zpause_" + suffix
	exec(`INSERT INTO room_reminders(id,tenant_id,room_id,created_by_actor_id,name,instruction,cadence_kind,timezone,hour,minute,enabled,next_run_at) VALUES
		($1,$2,$3,$4,'Zone Daily Routine','Summarize project status','daily','UTC',10,0,true,$5)`,
		routineID, tenantID, roomID, humanID, dueAt)

	svc := New(pool)
	svc.SetClock(func() time.Time { return now })
	zonePaused := true
	svc.SetRoutinePauseChecker(func(tID, rID, _ string) (bool, string) {
		if tID == tenantID && rID == roomID && zonePaused {
			return true, "paused by project context zone pzone_test_1"
		}
		return false, ""
	})

	// 1. While zone is paused: fireOccurrence MUST skip delivery (0 messages written).
	res, delivered, err := svc.fireOccurrence(ctx, routineID, dueAt)
	if err != nil {
		t.Fatalf("fireOccurrence while paused: %v", err)
	}
	if delivered {
		t.Fatalf("expected delivered=false while zone paused, got res=%+v", res)
	}
	if res.FireStatus != RunStatusSkippedInactive {
		t.Fatalf("expected fireStatus=%q, got %q", RunStatusSkippedInactive, res.FireStatus)
	}
	var msgCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2`, tenantID, roomID).Scan(&msgCount); err != nil {
		t.Fatalf("count messages: %v", err)
	}
	if msgCount != 0 {
		t.Fatalf("PAUSED ZONE VIOLATION: expected 0 messages posted by paused routine, got %d", msgCount)
	}
	var runSummary string
	if err := pool.QueryRow(ctx, `SELECT summary FROM routine_runs WHERE routine_id=$1 ORDER BY created_at DESC LIMIT 1`, routineID).Scan(&runSummary); err != nil {
		t.Fatalf("read routine_runs summary: %v", err)
	}
	if !strings.Contains(runSummary, "pzone_test_1") {
		t.Fatalf("expected zone pause reason in routine_runs summary, got %q", runSummary)
	}

	// 2. Resume zone and fire next occurrence -> delivers normally!
	zonePaused = false
	var nextDue time.Time
	if err := pool.QueryRow(ctx, `SELECT next_run_at FROM room_reminders WHERE id=$1`, routineID).Scan(&nextDue); err != nil {
		t.Fatalf("read next_run_at: %v", err)
	}
	svc.SetClock(func() time.Time { return nextDue.Add(time.Second) })
	_, deliveredAfterResume, err := svc.fireOccurrence(ctx, routineID, nextDue)
	if err != nil {
		t.Fatalf("fireOccurrence after resume: %v", err)
	}
	if !deliveredAfterResume {
		t.Fatal("expected delivered=true after zone resumed")
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2`, tenantID, roomID).Scan(&msgCount); err != nil {
		t.Fatalf("count messages after resume: %v", err)
	}
	if msgCount != 1 {
		t.Fatalf("expected 1 message posted after zone resumed, got %d", msgCount)
	}
}
