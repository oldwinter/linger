package opscanvas

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// TestWakeDispatcherAndReminderIntegrationPostgres verifies P1-1, P2-2, and P2-4
// end-to-end against a real migrated TeamHub PostgreSQL database when
// TEST_DATABASE_URL is set.
func TestWakeDispatcherAndReminderIntegrationPostgres(t *testing.T) {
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
	tenant := "ten_ocpg_" + suffix
	sponsor := "human_s_" + suffix
	memberH := "human_h_" + suffix
	agentA := "agent_a_" + suffix
	roomR1 := "room_r1_" + suffix
	roomR2 := "room_r2_" + suffix
	taskT := "wi_t_" + suffix

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		exec("DELETE FROM river_job WHERE args->>'reminder_id' IN (SELECT id FROM room_reminders WHERE tenant_id=$1)", tenant)
		for _, table := range []string{
			"routine_runs", "room_reminders", "work_item_room_links", "work_item_assignments",
			"work_items", "messages", "room_events", "room_member_states", "room_members",
			"rooms", "agent_registrations", "actors",
		} {
			_, _ = pool.Exec(ctx, "DELETE FROM "+table+" WHERE tenant_id=$1", tenant)
		}
		_, _ = pool.Exec(ctx, "DELETE FROM command_replays WHERE scope IN ($1,$2)",
			idempotency.AccountScope(sponsor), idempotency.AccountScope(memberH))
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id IN ($1,$2)", sponsor, memberH)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x'),($2,$2||'@example.com','x')`, sponsor, memberH)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$4,'human','Sponsor S',$1,NULL),
		($2,$4,'human','Member H',$2,NULL),
		($3,$4,'agent','Agent A',NULL,'agent-'||$3)`, sponsor, memberH, agentA, tenant)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		VALUES($1,$2,$1,'active','Test','test-model',$3,'comp_test','codex','grant_test')`, agentA, tenant, sponsor)

	// R1: group room containing Sponsor S, Member H, and Agent A.
	// R2: private work room containing ONLY Sponsor S and Agent A (H is NOT a member!).
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$3,'Group R1',$4),($2,$3,'Private Work R2',$4)`, roomR1, roomR2, tenant, sponsor)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$3,$4,'owner',$4),($1,$3,$5,'member',$4),($1,$3,$6,'member',$4),
		($2,$3,$4,'owner',$4),($2,$3,$6,'member',$4)`, roomR1, roomR2, tenant, sponsor, memberH, agentA)

	exec(`INSERT INTO work_items(id,tenant_id,number,kind,title,description,priority,state,version,created_by_actor_id,updated_by_actor_id)
		VALUES ($1,$2,1,'task','Shared task with private work room','', 'medium', 'waiting', 1, $3, $3)`, taskT, tenant, sponsor)
	exec(`INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id) VALUES ($1,$2,$3,$4)`, taskT, tenant, agentA, sponsor)
	exec(`INSERT INTO work_item_room_links(work_item_id,tenant_id,room_id,link_type,linked_by_actor_id) VALUES
		($1,$2,$3,'origin',$5),($1,$2,$4,'work',$5)`, taskT, tenant, roomR1, roomR2, sponsor)

	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{Pool: pool})

	// P1-1 Case 1: Member H wakes Task T -> MUST NEVER write into private work room R2 (0 messages in R2);
	// safely wakes in authorized origin room R1 instead.
	if err := dispatcher.Dispatch(ctx, WakeEvent{
		TenantID:      tenant,
		AccountID:     memberH,
		HumanActorID:  memberH,
		RuleID:        "qrule_pg_1",
		WaitForNodeID: "task:upstream",
		QueuedNodeID:  TaskNodeID(taskT),
	}); err != nil {
		t.Fatalf("P1-1 dispatchTask for H failed: %v", err)
	}
	var r2Count, r1Count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, roomR2).Scan(&r2Count); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, roomR1).Scan(&r1Count); err != nil {
		t.Fatal(err)
	}
	if r2Count != 0 {
		t.Fatalf("P1-1 VIOLATION: private work room R2 received %d unauthorized messages!", r2Count)
	}
	if r1Count != 1 {
		t.Fatalf("expected authorized origin room R1 to receive 1 message, got %d", r1Count)
	}

	// P1-1 Case 2: Remove H from R1 and attempt dispatchRoom -> MUST fail with ErrWakeUnauthorized and 0 new messages!
	exec(`DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, roomR1, memberH)
	if err := dispatcher.Dispatch(ctx, WakeEvent{
		TenantID:      tenant,
		AccountID:     memberH,
		HumanActorID:  memberH,
		RuleID:        "qrule_pg_2",
		WaitForNodeID: "task:upstream",
		QueuedNodeID:  RoomNodeID(roomR1),
	}); !errors.Is(err, ErrWakeUnauthorized) {
		t.Fatalf("P1-1 VIOLATION: removed member H dispatchRoom err = %v, want ErrWakeUnauthorized", err)
	}
	var r1AfterRemoval int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, roomR1).Scan(&r1AfterRemoval); err != nil {
		t.Fatal(err)
	}
	if r1AfterRemoval != r1Count {
		t.Fatalf("P1-1 VIOLATION: removed member H wrote message into R1 (before=%d after=%d)", r1Count, r1AfterRemoval)
	}

	// P2-4 End-to-End: No-mention routine (WokeAgent=false) triggers reminder.OnRoutineRunSettled ->
	// opscanvas.Service.OnRoutineRunSettled -> queue-after rule transitions immediately to dispatched!
	remSvc := reminder.New(pool)
	hour, minute := 9, 0
	createdRoutine, err := remSvc.Create(ctx, reminder.HumanCaller(sponsor), roomR1, "", nil, reminder.CreateInput{
		Name:        "Immediate complete routine",
		Instruction: "Broadcast status without mentioning agent",
		Cadence:     reminder.Cadence{Kind: "daily", Hour: &hour, Minute: &minute, Timezone: "UTC"},
	})
	if err != nil {
		t.Fatalf("create no-mention routine: %v", err)
	}

	now := time.Now().UTC()
	fakeR := newFakeReader()
	fakeR.setRaw(tenant, RawState{
		Automations: []AutomationRecord{{ID: createdRoutine.Value.ID, Name: "Immediate complete routine", RoomID: roomR1, Enabled: true, UpdatedAt: now}},
		Tasks:       []TaskRecord{{ID: taskT, Title: "Target", State: "waiting", UpdatedAt: now}},
	})
	var woke atomic.Int32
	ocSvc := New(Config{
		Reader:   fakeR,
		DataRoot: t.TempDir(),
		WakeCallback: func(_ context.Context, ev WakeEvent) error {
			if ev.WaitForNodeID == AutomationNodeID(createdRoutine.Value.ID) && ev.QueuedNodeID == TaskNodeID(taskT) {
				woke.Add(1)
			}
			return nil
		},
		Now: func() time.Time { return now },
	})
	remSvc.OnRoutineRunSettled(ocSvc.OnRoutineRunSettled)

	scopeSponsor := Scope{AccountID: sponsor, TenantID: tenant, HumanActorID: sponsor}
	ruleRes, err := ocSvc.CreateQueueAfter(ctx, scopeSponsor, CreateQueueAfterInput{
		OperationID:   "op-routine-wait-" + suffix,
		WaitForNodeID: AutomationNodeID(createdRoutine.Value.ID),
		QueuedNodeID:  TaskNodeID(taskT),
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter waiting on routine: %v", err)
	}
	reqHash := sha256.Sum256([]byte(tenant + "\x00run-now-" + suffix + "\x00" + createdRoutine.Value.ID))
	if _, err := remSvc.RunNow(ctx, reminder.IdempotentHumanCaller(sponsor), createdRoutine.Value.ID, "run-now-"+suffix, reqHash[:]); err != nil {
		t.Fatalf("RunNow no-mention routine: %v", err)
	}
	if woke.Load() != 1 {
		t.Fatalf("P2-4 VIOLATION: expected no-mention routine RunNow to wake downstream rule once, got %d", woke.Load())
	}
	snap, err := ocSvc.GetSnapshot(ctx, scopeSponsor)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	var gotStatus QueueRuleStatus
	for _, r := range snap.QueueRules {
		if r.RuleID == ruleRes.Rule.RuleID {
			gotStatus = r.Status
		}
	}
	if gotStatus != QueueRuleStatusDispatched {
		t.Fatalf("P2-4 VIOLATION: rule status = %q, want dispatched", gotStatus)
	}
}
