package opscanvas

import (
	"context"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// TestHandoffWireCrashWindowIdempotentDispatchPostgres verifies P1-1 against a
// real migrated TeamHub PostgreSQL database when TEST_DATABASE_URL is set:
//  1. A crash AFTER WakeDispatcher.DispatchHandoff commits a message to PG and
//     BEFORE sidecar persists status=dispatched leaves an expired queued run;
//     a fresh Service retrying after >5s reconciles sidecar to dispatched with
//     strictly 1 row in messages and 1 message.created row in room_events.
//  2. Concurrent WakeDispatcher.DispatchHandoff calls for the same
//     (tenantID, wireID, operationID) serialize via pg_advisory_xact_lock and
//     commit strictly 1 message row with AlreadyDispatched=true on replays.
func TestHandoffWireCrashWindowIdempotentDispatchPostgres(t *testing.T) {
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
	tenant := "ten_r7pg_" + suffix
	owner := "human_o_" + suffix
	agentA := "agent_a_" + suffix
	agentB := "agent_b_" + suffix
	roomSrc := "room_src_" + suffix
	roomDst := "room_dst_" + suffix

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		if _, err := pool.Exec(ctx, "DELETE FROM room_member_states WHERE room_id = ANY($1)", []string{roomSrc, roomDst}); err != nil {
			t.Errorf("cleanup room_member_states: %v", err)
		}
		for _, table := range []string{
			"messages",
			"room_events",
			"room_members",
			"rooms",
			"agent_registrations",
			"actors",
		} {
			if _, err := pool.Exec(ctx, "DELETE FROM "+table+" WHERE tenant_id=$1", tenant); err != nil {
				t.Errorf("cleanup %s: %v", table, err)
			}
		}
		if _, err := pool.Exec(ctx, "DELETE FROM accounts WHERE id=$1", owner); err != nil {
			t.Errorf("cleanup accounts: %v", err)
		}
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')`, owner)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$4,'human','Owner O',$1,NULL),
		($2,$4,'agent','Agent A',NULL,'agent-'||$2),
		($3,$4,'agent','Agent B',NULL,'agent-'||$3)`, owner, agentA, agentB, tenant)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		VALUES
		($1,$3,$1,'active','Test A','test-model',$4,'comp_1','codex','grant_1'),
		($2,$3,$2,'active','Test B','test-model',$4,'comp_1','codex','grant_1')`, agentA, agentB, tenant, owner)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES
		($1,$3,'Source Room',$4),
		($2,$3,'Target Room',$4)`, roomSrc, roomDst, tenant, owner)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$3,$4,'owner',$4),($1,$3,$5,'member',$4),
		($2,$3,$4,'owner',$4),($2,$3,$6,'member',$4)`, roomSrc, roomDst, tenant, owner, agentA, agentB)

	var (
		clockMu sync.Mutex
		now     = time.Now().UTC()
	)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	dataRoot := t.TempDir()
	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{Pool: pool})
	svc1 := New(Config{
		Pool:                    pool,
		DataRoot:                dataRoot,
		HandoffDispatchCallback: dispatcher.DispatchHandoff,
		Now:                     getNow,
	})
	scope := Scope{AccountID: owner, TenantID: tenant, HumanActorID: owner}

	created, err := svc1.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-pg-r7-wire",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomDst},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Crash-window PG idempotency check",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}

	ev := HandoffTriggerEvent{
		TenantID:      tenant,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "pg-crash-evt-1",
	}
	opID := deriveTriggerOperationID(created.Wire.WireID, HandoffTriggerOnComplete, ev.SourceEventID, "")

	// Seed the pre-crash queued run in sidecar, then commit the real PG message
	// via DispatchHandoff without persisting status=dispatched to sidecar.
	ts := getNow()
	exp := ts.Add(5 * time.Second)
	if err := svc1.store.withWireLock(tenant, func() error {
		st, rErr := svc1.store.readHandoffStateUnlocked(tenant)
		if rErr != nil {
			return rErr
		}
		run := persistedHandoffRun{
			OperationID:          opID,
			SourceEventID:        ev.SourceEventID,
			Status:               HandoffRunStatusQueued,
			ChainID:              "hchain_pg_crash",
			HopCount:             1,
			VisitedNodeIDs:       []string{RoomNodeID(roomSrc)},
			WireConfigRevision:   1,
			SnapshotSource:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
			SnapshotTarget:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomDst},
			SnapshotTrigger:      HandoffTriggerOnComplete,
			PromptRendered:       "Crash-window PG idempotency check",
			CreatedAt:            ts,
			UpdatedAt:            ts,
			ClaimToken:           "hqatt_pg_crash",
			ClaimExpiresAt:       &exp,
			QueuedAttemptID:      "hqatt_pg_crash",
			QueuedLeaseExpiresAt: &exp,
		}
		rec := run.toReceipt()
		st.Wires[0].Runs = append(st.Wires[0].Runs, run)
		st.Wires[0].LastRunReceipt = &rec
		return svc1.store.writeHandoffStateUnlocked(tenant, st)
	}); err != nil {
		t.Fatalf("seed queued run: %v", err)
	}

	firstReceipt, err := dispatcher.DispatchHandoff(ctx, HandoffDispatchEvent{
		TenantID:     tenant,
		AccountID:    owner,
		HumanActorID: owner,
		WireID:       created.Wire.WireID,
		OperationID:  opID,
		Source:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Target:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomDst},
		Trigger:      HandoffTriggerOnComplete,
		Prompt:       "Crash-window PG idempotency check",
		ChainID:      "hchain_pg_crash",
		HopCount:     1,
		MaxHops:      DefaultHandoffHops,
		TriggeredAt:  ts,
	})
	if err != nil {
		t.Fatalf("initial DispatchHandoff: %v", err)
	}
	if firstReceipt.AlreadyDispatched {
		t.Fatalf("expected initial DispatchHandoff AlreadyDispatched=false, got %+v", firstReceipt)
	}

	// 5.1s later, a fresh Service retries -> MUST reconcile to dispatched with 1 PG message!
	advance(5100 * time.Millisecond)
	svc2 := New(Config{
		Pool:                    pool,
		DataRoot:                dataRoot,
		HandoffDispatchCallback: dispatcher.DispatchHandoff,
		Now:                     getNow,
	})
	recs, err := svc2.TriggerHandoff(ctx, ev)
	if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched {
		t.Fatalf("fresh retry = (%+v, %v), want 1 dispatched", recs, err)
	}

	var msgCount, eventCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2`, tenant, roomDst).Scan(&msgCount); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM room_events WHERE tenant_id=$1 AND room_id=$2 AND event_type='message.created'`, tenant, roomDst).Scan(&eventCount); err != nil {
		t.Fatal(err)
	}
	if msgCount != 1 || eventCount != 1 {
		t.Fatalf("after crash-window retry: messages=%d room_events=%d, want strictly 1 each", msgCount, eventCount)
	}

	// Concurrent direct DispatchHandoff calls for a new operation MUST also commit strictly 1 row.
	const workers = 6
	concOpID := "hwop_pg_conc_1"
	concEvent := HandoffDispatchEvent{
		TenantID:     tenant,
		AccountID:    owner,
		HumanActorID: owner,
		WireID:       created.Wire.WireID,
		OperationID:  concOpID,
		Source:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Target:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomDst},
		Trigger:      HandoffTriggerOnComplete,
		Prompt:       "Concurrent PG advisory lock dedup",
		ChainID:      "hchain_pg_conc",
		HopCount:     1,
		MaxHops:      DefaultHandoffHops,
		TriggeredAt:  getNow(),
	}
	var (
		wg        sync.WaitGroup
		startGate = make(chan struct{})
		results   = make([]HandoffDispatchReceipt, workers)
		errs      = make([]error, workers)
	)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startGate
			results[idx], errs[idx] = dispatcher.DispatchHandoff(ctx, concEvent)
		}(i)
	}
	close(startGate)
	wg.Wait()

	wantConcMsgID := opsCanvasHandoffMessageID(tenant, created.Wire.WireID, concOpID)
	fresh, replays := 0, 0
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent worker %d err = %v", i, errs[i])
		}
		if results[i].MessageID != wantConcMsgID {
			t.Fatalf("concurrent worker %d msgID=%q, want %q", i, results[i].MessageID, wantConcMsgID)
		}
		if results[i].AlreadyDispatched {
			replays++
		} else {
			fresh++
		}
	}
	if fresh != 1 || replays != workers-1 {
		t.Fatalf("concurrent PG dispatch fresh=%d replays=%d, want 1 and %d", fresh, replays, workers-1)
	}

	var concMsgCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND id=$2`, tenant, wantConcMsgID).Scan(&concMsgCount); err != nil {
		t.Fatal(err)
	}
	if concMsgCount != 1 {
		t.Fatalf("concurrent PG messages for %s = %d, want 1", wantConcMsgID, concMsgCount)
	}
}
