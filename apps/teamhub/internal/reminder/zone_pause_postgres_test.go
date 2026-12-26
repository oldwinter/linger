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
// migrated PostgreSQL database that when Human A pauses an Ops Canvas Project
// Context Zone containing a shared Room:
//  1. Human A's scheduled routine cleanly skips firing (0 messages posted,
//     skipped_inactive with A's zoneId in summary).
//  2. Human B's scheduled routine in the SAME shared Room continues unaffected
//     with zero leakage of Human A's zoneId.
//  3. After Human A resumes the zone, Human A's next occurrence delivers normally.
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
	humanA := "human_rzpa_" + suffix
	humanB := "human_rzpb_" + suffix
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
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id IN ($1,$2)", humanA, humanB)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,$1||'@example.com','x'),
		($2,$2||'@example.com','x')`, humanA, humanB)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES
		($1,$3,'human','Zone Owner A',$1),
		($2,$3,'human','Shared Member B',$2)`, humanA, humanB, tenantID)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Shared Zone Room',$3)`, roomID, tenantID, humanA)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),
		($1,$2,$4,'member',$3)`, roomID, tenantID, humanA, humanB)

	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	dueAt := now.Add(-time.Minute)
	routineA := "rtn_zpa_" + suffix
	routineB := "rtn_zpb_" + suffix
	exec(`INSERT INTO room_reminders(id,tenant_id,room_id,created_by_actor_id,name,instruction,cadence_kind,timezone,hour,minute,enabled,next_run_at) VALUES
		($1,$3,$4,$5,'Owner A Daily Routine','Summarize project status A','daily','UTC',10,0,true,$7),
		($2,$3,$4,$6,'Member B Daily Routine','Summarize project status B','daily','UTC',10,0,true,$7)`,
		routineA, routineB, tenantID, roomID, humanA, humanB, dueAt)

	svc := New(pool)
	svc.SetClock(func() time.Time { return now })
	zonePausedForA := true
	svc.SetRoutinePauseChecker(func(_ context.Context, tID, ownerAccountID, rID, _ string) (bool, string) {
		if tID == tenantID && ownerAccountID == humanA && rID == roomID && zonePausedForA {
			return true, "paused by project context zone pzone_owner_a_secret"
		}
		return false, ""
	})

	// 1. Human A's routine MUST skip delivery while A's zone is paused.
	resA, deliveredA, err := svc.fireOccurrence(ctx, routineA, dueAt)
	if err != nil {
		t.Fatalf("fireOccurrence A while paused: %v", err)
	}
	if deliveredA || resA.FireStatus != RunStatusSkippedInactive {
		t.Fatalf("expected A skipped_inactive while paused, got delivered=%v res=%+v", deliveredA, resA)
	}
	var runSummaryA string
	if err := pool.QueryRow(ctx, `SELECT summary FROM routine_runs WHERE routine_id=$1 ORDER BY created_at DESC LIMIT 1`, routineA).Scan(&runSummaryA); err != nil {
		t.Fatalf("read routine_runs summary A: %v", err)
	}
	if !strings.Contains(runSummaryA, "pzone_owner_a_secret") {
		t.Fatalf("expected A's zone pause reason in A's routine_runs summary, got %q", runSummaryA)
	}

	// 2. Human B's routine in the SAME shared room MUST fire unaffected with zero leak of A's zoneId!
	resB, deliveredB, err := svc.fireOccurrence(ctx, routineB, dueAt)
	if err != nil {
		t.Fatalf("fireOccurrence B while A paused: %v", err)
	}
	if !deliveredB {
		t.Fatalf("CROSS-ACCOUNT PAUSE VIOLATION: expected B routine to fire unaffected while A paused, got res=%+v", resB)
	}
	var runSummaryB string
	if err := pool.QueryRow(ctx, `SELECT coalesce(summary,'') FROM routine_runs WHERE routine_id=$1 ORDER BY created_at DESC LIMIT 1`, routineB).Scan(&runSummaryB); err != nil {
		t.Fatalf("read routine_runs summary B: %v", err)
	}
	if strings.Contains(runSummaryB, "pzone_owner_a_secret") {
		t.Fatalf("ZONE ID LEAKAGE into B's routine summary: %q", runSummaryB)
	}
	var msgCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2`, tenantID, roomID).Scan(&msgCount); err != nil {
		t.Fatalf("count messages: %v", err)
	}
	if msgCount != 1 {
		t.Fatalf("expected exactly 1 message (from B only) while A paused, got %d", msgCount)
	}

	// 3. Resume A's zone and fire A's next occurrence -> delivers normally!
	zonePausedForA = false
	var nextDueA time.Time
	if err := pool.QueryRow(ctx, `SELECT next_run_at FROM room_reminders WHERE id=$1`, routineA).Scan(&nextDueA); err != nil {
		t.Fatalf("read next_run_at A: %v", err)
	}
	svc.SetClock(func() time.Time { return nextDueA.Add(time.Second) })
	_, deliveredAfterResume, err := svc.fireOccurrence(ctx, routineA, nextDueA)
	if err != nil || !deliveredAfterResume {
		t.Fatalf("expected A delivered=true after zone resumed, got delivered=%v err=%v", deliveredAfterResume, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2`, tenantID, roomID).Scan(&msgCount); err != nil {
		t.Fatalf("count messages after resume: %v", err)
	}
	if msgCount != 2 {
		t.Fatalf("expected 2 total messages after A resumed, got %d", msgCount)
	}
}

// TestEventDrivenRoutinePausedByProjectContextZonePostgres proves against a
// real migrated PostgreSQL database that fireOrFoldEventListener strictly
// enforces owner-scoped Project Context Zone pause:
//  1. When Human A pauses Zone Z on shared Room R, Human A's event_listener
//     routine cleanly skips firing (Skipped=true, skipped_inactive with A's zoneId).
//  2. Human B's event_listener routine in the SAME shared Room R fires
//     unaffected with zero leakage of Human A's zoneId.
//  3. After Human A resumes Zone Z, Human A's next event fires normally.
func TestEventDrivenRoutinePausedByProjectContextZonePostgres(t *testing.T) {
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
	tenantID := "ten_ezp_" + suffix
	humanA := "human_ezpa_" + suffix
	humanB := "human_ezpb_" + suffix
	roomID := "room_ezp_" + suffix
	routineA := "rtn_ezpa_" + suffix
	routineB := "rtn_ezpb_" + suffix
	compA := "comp_ezpa_" + suffix
	compB := "comp_ezpb_" + suffix

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		_, _ = pool.Exec(ctx, "DELETE FROM local_computers WHERE owner_tenant_id=$1", tenantID)
		for _, tbl := range []string{
			"routine_event_listener_receipts",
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
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id IN ($1,$2)", humanA, humanB)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,$1||'@example.com','x'),
		($2,$2||'@example.com','x')`, humanA, humanB)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES
		($1,$3,'human','Event Owner A',$1),
		($2,$3,'human','Event Owner B',$2)`, humanA, humanB, tenantID)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Shared Event Room',$3)`, roomID, tenantID, humanA)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),
		($1,$2,$4,'member',$3)`, roomID, tenantID, humanA, humanB)
	exec(`INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,last_seen_at) VALUES
		($1,'Owner A Mac','online',$3,$4,clock_timestamp()),
		($2,'Owner B Mac','online',$3,$5,clock_timestamp())`, compA, compB, tenantID, humanA, humanB)

	rulesJSON := `[{"source":"github","event":"labeled"}]`
	exec(`INSERT INTO room_reminders(id,tenant_id,room_id,created_by_actor_id,event_owner_actor_id,name,instruction,cadence_kind,timezone,enabled,event_rules) VALUES
		($1,$3,$4,$5,$5,'Owner A Event Listener','Review labeled PR A','event_listener','UTC',true,$7::jsonb),
		($2,$3,$4,$6,$6,'Owner B Event Listener','Review labeled PR B','event_listener','UTC',true,$7::jsonb)`,
		routineA, routineB, tenantID, roomID, humanA, humanB, rulesJSON)

	now := time.Date(2026, 12, 26, 11, 0, 0, 0, time.UTC)
	svc := New(pool)
	svc.SetClock(func() time.Time { return now })
	zonePausedForA := true
	svc.SetRoutinePauseChecker(func(_ context.Context, tID, ownerAccountID, rID, _ string) (bool, string) {
		if tID == tenantID && ownerAccountID == humanA && rID == roomID && zonePausedForA {
			return true, "paused by project context zone pzone_evt_a_only"
		}
		return false, ""
	})

	// 1. Human A's event_listener routine MUST skip while A's zone is paused.
	resA, okA, err := svc.fireOrFoldEventListener(ctx, routineA, EventListenerEvent{
		TenantID:     tenantID,
		OwnerActorID: humanA,
		ComputerID:   compA,
		Source:       "github",
		Event:        "labeled",
		EventID:      "evt-a-paused-1",
		Subject:      "PR #101",
		ActorKind:    "human",
		ActorHandle:  "teammate",
	}, nil)
	if err != nil {
		t.Fatalf("fireOrFoldEventListener A while paused: %v", err)
	}
	if !okA || !resA.Skipped || resA.MessageID != "" {
		t.Fatalf("expected A event_listener skipped while paused, got ok=%v res=%+v", okA, resA)
	}
	var sumA string
	if err := pool.QueryRow(ctx, `SELECT summary FROM routine_runs WHERE id=$1`, resA.RunID).Scan(&sumA); err != nil {
		t.Fatalf("read A event_listener run summary: %v", err)
	}
	if !strings.Contains(sumA, "pzone_evt_a_only") {
		t.Fatalf("expected A's zone pause reason in A's event_listener run summary, got %q", sumA)
	}

	// 2. Human B's event_listener routine in the SAME shared room MUST fire unaffected!
	resB, okB, err := svc.fireOrFoldEventListener(ctx, routineB, EventListenerEvent{
		TenantID:     tenantID,
		OwnerActorID: humanB,
		ComputerID:   compB,
		Source:       "github",
		Event:        "labeled",
		EventID:      "evt-b-while-a-paused-1",
		Subject:      "PR #102",
		ActorKind:    "human",
		ActorHandle:  "teammate",
	}, nil)
	if err != nil {
		t.Fatalf("fireOrFoldEventListener B while A paused: %v", err)
	}
	if !okB || resB.Skipped || resB.MessageID == "" {
		t.Fatalf("CROSS-ACCOUNT EVENT PAUSE VIOLATION: expected B event_listener to fire, got ok=%v res=%+v", okB, resB)
	}
	var sumB string
	if err := pool.QueryRow(ctx, `SELECT coalesce(summary,'') FROM routine_runs WHERE id=$1`, resB.RunID).Scan(&sumB); err != nil {
		t.Fatalf("read B event_listener run summary: %v", err)
	}
	if strings.Contains(sumB, "pzone_evt_a_only") {
		t.Fatalf("ZONE ID LEAKAGE into B's event_listener run summary: %q", sumB)
	}

	// 3. Resume A's zone -> next event for Human A fires normally!
	zonePausedForA = false
	resA2, okA2, err := svc.fireOrFoldEventListener(ctx, routineA, EventListenerEvent{
		TenantID:     tenantID,
		OwnerActorID: humanA,
		ComputerID:   compA,
		Source:       "github",
		Event:        "labeled",
		EventID:      "evt-a-resumed-2",
		Subject:      "PR #103",
		ActorKind:    "human",
		ActorHandle:  "teammate",
	}, nil)
	if err != nil {
		t.Fatalf("fireOrFoldEventListener A after resume: %v", err)
	}
	if !okA2 || resA2.Skipped || resA2.MessageID == "" {
		t.Fatalf("expected A event_listener to fire after resume, got ok=%v res=%+v", okA2, resA2)
	}
}
