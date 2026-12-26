package reminder

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestIdempotentHumanCallerReplayKey(t *testing.T) {
	plain := HumanCaller("acc_1").replayKey("runRoutine:rtn_1", "opscanvas-wake:qrule_1")
	if plain != (idempotency.Key{}) {
		t.Fatalf("HumanCaller must keep zero replayKey, got %+v", plain)
	}

	idem := IdempotentHumanCaller("acc_1").replayKey("runRoutine:rtn_1", "opscanvas-wake:qrule_1")
	want := idempotency.AccountKey("acc_1", "runRoutine:rtn_1", "opscanvas-wake:qrule_1")
	if idem != want {
		t.Fatalf("IdempotentHumanCaller replayKey = %+v, want %+v", idem, want)
	}

	emptyKey := IdempotentHumanCaller("acc_1").replayKey("runRoutine:rtn_1", "   ")
	if emptyKey != (idempotency.Key{}) {
		t.Fatalf("IdempotentHumanCaller with blank key must return zero key, got %+v", emptyKey)
	}
}

// TestRunNowIdempotentReplayAndNoMentionSettledHookPostgres exercises P2-2 and P2-4
// against a real migrated PostgreSQL database when TEST_DATABASE_URL is set:
//  1. Calling RunNow twice via IdempotentHumanCaller with the same key/hash creates
//     strictly 1 routine_runs record and replays the second call.
//  2. Firing a no-mention routine (WokeAgent=false -> immediate succeeded) invokes
//     OnRoutineRunSettled post-commit with status="succeeded".
func TestRunNowIdempotentReplayAndNoMentionSettledHookPostgres(t *testing.T) {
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
	tenant, room := "ten_oc_"+suffix, "room_oc_"+suffix
	alice := "alice_oc_" + suffix
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		exec("DELETE FROM river_job WHERE args->>'reminder_id' IN (SELECT id FROM room_reminders WHERE tenant_id=$1)", tenant)
		for _, table := range []string{"routine_runs", "room_reminders", "messages", "room_events", "room_members", "rooms", "actors"} {
			_, _ = pool.Exec(ctx, "DELETE FROM "+table+" WHERE tenant_id=$1", tenant)
		}
		_, _ = pool.Exec(ctx, "DELETE FROM command_replays WHERE scope=$1", idempotency.AccountScope(alice))
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id=$1", alice)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')`, alice)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES ($1,$2,'human','Alice',$1,NULL)`, alice, tenant)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Ops',$3)`, room, tenant, alice)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES ($1,$2,$3,'owner',$3)`, room, tenant, alice)

	svc := New(pool)
	var settledEvents []string
	svc.OnRoutineRunSettled(func(_ context.Context, tid, rid, status string) error {
		settledEvents = append(settledEvents, tid+":"+rid+":"+status)
		return nil
	})

	// Create a routine with NO mention_actor_id so WokeAgent=false -> immediate succeeded.
	hour, minute := 9, 0
	created, err := svc.Create(ctx, HumanCaller(alice), room, "", nil, CreateInput{
		Name:        "No-mention checklist",
		Instruction: "Post reminder without agent mention",
		Cadence:     Cadence{Kind: "daily", Hour: &hour, Minute: &minute, Timezone: "UTC"},
	})
	if err != nil {
		t.Fatalf("Create routine: %v", err)
	}

	routineID := created.Value.ID
	idemKey := "opscanvas-wake:qrule_test_" + suffix
	sum := sha256.Sum256([]byte(tenant + "\x00" + idemKey + "\x00" + routineID))

	// First RunNow executes and settles immediately to succeeded -> fires OnRoutineRunSettled!
	res1, err := svc.RunNow(ctx, IdempotentHumanCaller(alice), routineID, idemKey, sum[:])
	if err != nil {
		t.Fatalf("first RunNow: %v", err)
	}
	if res1.Replay {
		t.Fatal("first RunNow should not be a replay")
	}

	// Second RunNow with same key/hash (simulating Phase 3 write failure + RetryReadyRules)
	// MUST replay without creating a second routine_runs row!
	res2, err := svc.RunNow(ctx, IdempotentHumanCaller(alice), routineID, idemKey, sum[:])
	if err != nil {
		t.Fatalf("second RunNow: %v", err)
	}
	if !res2.Replay {
		t.Fatal("second RunNow with identical IdempotentHumanCaller key MUST return Replay=true")
	}

	var runCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM routine_runs WHERE tenant_id=$1 AND routine_id=$2`, tenant, routineID).Scan(&runCount); err != nil {
		t.Fatalf("count routine_runs: %v", err)
	}
	if runCount != 1 {
		t.Fatalf("P2-2 VIOLATION: expected strictly 1 routine_runs row across replay, got %d", runCount)
	}

	wantSettled := tenant + ":" + routineID + ":" + RunStatusSucceeded
	if len(settledEvents) != 1 || settledEvents[0] != wantSettled {
		t.Fatalf("P2-4 VIOLATION: expected OnRoutineRunSettled [%s] for WokeAgent=false RunNow, got %v", wantSettled, settledEvents)
	}
	_ = store.New(pool)
}
