package integration_test

import (
	"context"
	"net/http"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
)

func seedBobAnotherMeFor3511(t *testing.T, env *testEnv, suffix string) string {
	t.Helper()
	ctx := t.Context()
	agentID := "actor_bob_am_3511_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe', $3)`,
		agentID, acmeTenant, "@"+agentID); err != nil {
		t.Fatalf("insert bob anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, visibility_scope, agent_type, represented_human_actor_id,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Delegate safely', 'openai/gpt-5.4',
			'actor_acme_bob', 'sponsor', 'anotherme', 'actor_acme_bob',
			'computer_fixture', 'codex', 'grant_files')`,
		agentID, acmeTenant, "mgmt-"+agentID); err != nil {
		t.Fatalf("insert bob anotherme registration: %v", err)
	}
	return agentID
}

func currentDatabaseDeadlocks3511(t *testing.T, env *testEnv) int64 {
	t.Helper()
	ctx := t.Context()
	conn, err := env.pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire stats conn: %v", err)
	}
	defer conn.Release()
	if _, err := conn.Exec(ctx, `SELECT pg_stat_clear_snapshot()`); err != nil {
		t.Fatalf("pg_stat_clear_snapshot: %v", err)
	}
	var deadlocks int64
	if err := conn.QueryRow(ctx, `SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`).Scan(&deadlocks); err != nil {
		t.Fatalf("query pg_stat_database.deadlocks: %v", err)
	}
	return deadlocks
}

func countAdvisoryLockWaiters3511(ctx context.Context, env *testEnv, lockKey string) (int, error) {
	var waiters int
	err := env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM pg_locks l
		WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
		  AND l.locktype = 'advisory'
		  AND l.objsubid = 1
		  AND NOT l.granted
		  AND ((l.classid::bigint << 32) | (l.objid::bigint & x'ffffffff'::bigint)) = hashtextextended($1, 0)`,
		lockKey,
	).Scan(&waiters)
	return waiters, err
}

func waitForAdvisoryWaiter3511(t *testing.T, env *testEnv, lockKey string, minWaiters int, timeout time.Duration) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		n, err := countAdvisoryLockWaiters3511(t.Context(), env, lockKey)
		if err != nil {
			t.Fatalf("countAdvisoryLockWaiters(%q): %v", lockKey, err)
		}
		if n >= minWaiters {
			return true
		}
		time.Sleep(5 * time.Millisecond)
	}
	return false
}

func assertNoOrphanBtwAfterRemoval3511(
	t *testing.T,
	env *testEnv,
	bob *http.Client,
	groupRoomID, targetAgentID, candidateBtwID, msgSuffix string,
) {
	t.Helper()
	ctx := t.Context()

	if liveCount := countRows(t, env, `
		SELECT count(*)
		FROM rooms
		WHERE side_chat_of_room_id = $1
		  AND side_chat_kind = 'btw'
		  AND owner_human_actor_id = 'actor_acme_bob'
		  AND deleted_at IS NULL`,
		groupRoomID,
	); liveCount != 0 {
		t.Errorf("live Bob /btw rooms under %s = %d, want 0", groupRoomID, liveCount)
	}

	if candidateBtwID == "" {
		return
	}

	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id = $1 AND actor_id = 'actor_acme_bob'`, candidateBtwID); got != 0 {
		t.Errorf("orphan /btw %s: bobInBtw = %d, want 0", candidateBtwID, got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id = $1 AND actor_id = $2`, candidateBtwID, targetAgentID); got != 0 {
		t.Errorf("orphan /btw %s: agentInBtw(%s) = %d, want 0", candidateBtwID, targetAgentID, got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM rooms WHERE id = $1 AND deleted_at IS NOT NULL`, candidateBtwID); got != 1 {
		t.Errorf("orphan /btw %s: deleted_at count = %d, want 1", candidateBtwID, got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE room_id = $1 AND target_residency = 'active'`, candidateBtwID); got != 0 {
		t.Errorf("orphan /btw %s: active execution contexts = %d, want 0", candidateBtwID, got)
	}

	if st, _, body := env.request(bob, http.MethodGet, "/v0/rooms/"+candidateBtwID, nil, ""); st != http.StatusNotFound && st != http.StatusForbidden {
		t.Errorf("orphan /btw %s: Bob GET status = %d, want 403/404 body=%s", candidateBtwID, st, body)
	}
	if st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+candidateBtwID+"/messages", humanTextMessage("must fail closed after removal"), "btw-post-after-"+msgSuffix); st != http.StatusNotFound && st != http.StatusForbidden {
		t.Errorf("orphan /btw %s: Bob POST message status = %d, want 403/404 body=%s", candidateBtwID, st, body)
	}

	collabSvc := collaboration.New(env.pool, nil, nil, nil, nil, nil)
	if allowed, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, targetAgentID, candidateBtwID); err != nil || allowed {
		t.Errorf("orphan /btw %s: IsAgentAuthorizedEventRoom(%s) = (%v, %v), want (false, nil)", candidateBtwID, targetAgentID, allowed, err)
	}
	if wakes := countRows(t, env, `
		SELECT count(*)
		FROM agent_local_runs r
		JOIN agent_execution_contexts c ON c.context_key = r.context_key
		WHERE c.room_id = $1`, candidateBtwID); wakes != 0 {
		t.Errorf("orphan /btw %s: agent_local_runs = %d, want 0", candidateBtwID, wakes)
	}
	if inputs := countRows(t, env, `
		SELECT count(*)
		FROM agent_runtime_inputs i
		JOIN agent_execution_contexts c ON c.context_key = i.context_key
		WHERE c.room_id = $1`, candidateBtwID); inputs != 0 {
		t.Errorf("orphan /btw %s: agent_runtime_inputs = %d, want 0", candidateBtwID, inputs)
	}
}

// TestSecurity3511DeterministicBtwCreateVsDeleteRoomMember uses PG17 advisory
// lock barriers to exercise both serialization orderings between
// CreateSideChat(kind=btw) and DeleteRoomMember for Workspace Agent and
// AnotherMe targets, asserting zero orphan /btw cabins, zero HTTP 500s, and
// zero SQLSTATE 40P01 deadlocks.
func TestSecurity3511DeterministicBtwCreateVsDeleteRoomMember(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	baseSuffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	bobAnotherMeID := seedBobAnotherMeFor3511(t, env, baseSuffix)

	targets := []struct {
		name    string
		agentID string
	}{
		{name: "workspace_agent", agentID: "actor_acme_official"},
		{name: "anotherme", agentID: bobAnotherMeID},
	}

	for _, target := range targets {
		t.Run(target.name+"/create_first_barrier", func(t *testing.T) {
			suffix := baseSuffix + "-cf-" + target.name
			groupRoomID := createPrivateRoom(t, env, alice, "3511 Barrier A "+suffix, "3511-ba-"+suffix)
			if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); st != http.StatusOK {
				t.Fatalf("add workspace agent=%d %s", st, body)
			}
			if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
				t.Fatalf("add bob=%d %s", st, body)
			}

			deadlocksBefore := currentDatabaseDeadlocks3511(t, env)

			blockerTx, err := env.pool.Begin(ctx)
			if err != nil {
				t.Fatalf("begin blocker tx: %v", err)
			}
			defer func() { _ = blockerTx.Rollback(ctx) }()
			agentLockKey := "agent-authority|" + target.agentID
			if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, agentLockKey); err != nil {
				t.Fatalf("hold agent lock: %v", err)
			}

			type reqResult struct {
				status int
				body   []byte
			}
			createDone := make(chan reqResult, 1)
			go func() {
				st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
					"kind":                  "btw",
					"target_agent_actor_id": target.agentID,
				}, "")
				createDone <- reqResult{status: st, body: body}
			}()

			if !waitForAdvisoryWaiter3511(t, env, agentLockKey, 1, 10*time.Second) {
				t.Fatalf("timed out waiting for CreateSideChat to block on %s", agentLockKey)
			}

			deleteDone := make(chan reqResult, 1)
			go func() {
				st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/members/actor_acme_bob", nil, "")
				deleteDone <- reqResult{status: st, body: body}
			}()

			// Wait until DeleteRoomMember queues behind room-membership|<groupRoomID>.
			roomLockKey := "room-membership|" + groupRoomID
			if !waitForAdvisoryWaiter3511(t, env, roomLockKey, 1, 10*time.Second) {
				t.Errorf("DeleteRoomMember did not serialize on %s behind CreateSideChat", roomLockKey)
			}

			if err := blockerTx.Rollback(ctx); err != nil {
				t.Fatalf("release blocker tx: %v", err)
			}

			createRes := <-createDone
			deleteRes := <-deleteDone

			if deleteRes.status != http.StatusNoContent {
				t.Errorf("DeleteRoomMember status = %d, want 204 body=%s", deleteRes.status, deleteRes.body)
			}
			if createRes.status != http.StatusCreated && createRes.status != http.StatusNotFound && createRes.status != http.StatusForbidden {
				t.Errorf("CreateSideChat status = %d, want 201/403/404 body=%s", createRes.status, createRes.body)
			}
			var createdBtwID string
			if createRes.status == http.StatusCreated {
				var created struct {
					ID string `json:"id"`
				}
				decode(t, createRes.body, &created)
				createdBtwID = created.ID
			}

			assertNoOrphanBtwAfterRemoval3511(t, env, bob, groupRoomID, target.agentID, createdBtwID, suffix)

			if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
				t.Errorf("pg_stat_database.deadlocks delta = %d, want 0", delta)
			}
		})

		t.Run(target.name+"/delete_first_barrier", func(t *testing.T) {
			suffix := baseSuffix + "-df-" + target.name
			groupRoomID := createPrivateRoom(t, env, alice, "3511 Barrier B "+suffix, "3511-bb-"+suffix)
			if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); st != http.StatusOK {
				t.Fatalf("add workspace agent=%d %s", st, body)
			}
			if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
				t.Fatalf("add bob=%d %s", st, body)
			}

			// Seed one prior /btw so DeleteRoomMember always takes agent-authority|<target.agentID>
			// for both workspace_agent and anotherme targets.
			st, _, seedBody := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
				"kind":                  "btw",
				"target_agent_actor_id": target.agentID,
			}, "")
			if st != http.StatusCreated {
				t.Fatalf("seed prior /btw=%d %s", st, seedBody)
			}
			var seededBtw struct {
				ID string `json:"id"`
			}
			decode(t, seedBody, &seededBtw)

			deadlocksBefore := currentDatabaseDeadlocks3511(t, env)

			blockerTx, err := env.pool.Begin(ctx)
			if err != nil {
				t.Fatalf("begin blocker tx: %v", err)
			}
			defer func() { _ = blockerTx.Rollback(ctx) }()
			agentLockKey := "agent-authority|" + target.agentID
			if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, agentLockKey); err != nil {
				t.Fatalf("hold agent lock: %v", err)
			}

			type reqResult struct {
				status int
				body   []byte
			}
			deleteDone := make(chan reqResult, 1)
			go func() {
				st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/members/actor_acme_bob", nil, "")
				deleteDone <- reqResult{status: st, body: body}
			}()

			if !waitForAdvisoryWaiter3511(t, env, agentLockKey, 1, 10*time.Second) {
				t.Fatalf("timed out waiting for DeleteRoomMember to block on %s", agentLockKey)
			}

			createDone := make(chan reqResult, 1)
			go func() {
				st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
					"kind":                  "btw",
					"target_agent_actor_id": target.agentID,
				}, "")
				createDone <- reqResult{status: st, body: body}
			}()

			// Wait until CreateSideChat queues behind DeleteRoomMember on
			// room-membership|<groupRoomID> without taking any membership row lock.
			roomLockKey := "room-membership|" + groupRoomID
			if !waitForAdvisoryWaiter3511(t, env, roomLockKey, 1, 10*time.Second) {
				t.Errorf("CreateSideChat did not serialize on %s behind DeleteRoomMember", roomLockKey)
			}

			if err := blockerTx.Rollback(ctx); err != nil {
				t.Fatalf("release blocker tx: %v", err)
			}

			deleteRes := <-deleteDone
			createRes := <-createDone

			if deleteRes.status != http.StatusNoContent {
				t.Errorf("DeleteRoomMember status = %d, want 204 body=%s", deleteRes.status, deleteRes.body)
			}
			if createRes.status != http.StatusNotFound && createRes.status != http.StatusForbidden {
				t.Errorf("CreateSideChat after DeleteRoomMember won lock: status = %d, want 403/404 body=%s", createRes.status, createRes.body)
			}

			assertNoOrphanBtwAfterRemoval3511(t, env, bob, groupRoomID, target.agentID, seededBtw.ID, suffix+"-seed")
			if createRes.status == http.StatusCreated {
				var leaked struct {
					ID string `json:"id"`
				}
				decode(t, createRes.body, &leaked)
				assertNoOrphanBtwAfterRemoval3511(t, env, bob, groupRoomID, target.agentID, leaked.ID, suffix+"-leaked")
			}

			if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
				t.Errorf("pg_stat_database.deadlocks delta = %d, want 0", delta)
			}
		})
	}

	t.Run("direct_delete_btw_while_delete_member_waits_on_child_lock", func(t *testing.T) {
		suffix := baseSuffix + "-direct-del"
		groupRoomID := createPrivateRoom(t, env, alice, "3511 Direct Del "+suffix, "3511-dd-"+suffix)
		if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); st != http.StatusOK {
			t.Fatalf("add workspace agent=%d %s", st, body)
		}
		if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
			t.Fatalf("add bob=%d %s", st, body)
		}
		st, _, seedBody := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
			"kind":                  "btw",
			"target_agent_actor_id": "actor_acme_official",
		}, "")
		if st != http.StatusCreated {
			t.Fatalf("seed /btw=%d %s", st, seedBody)
		}
		var seededBtw struct {
			ID string `json:"id"`
		}
		decode(t, seedBody, &seededBtw)

		deadlocksBefore := currentDatabaseDeadlocks3511(t, env)

		blockerTx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin blocker tx: %v", err)
		}
		defer func() { _ = blockerTx.Rollback(ctx) }()
		agentLockKey := "agent-authority|actor_acme_official"
		if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, agentLockKey); err != nil {
			t.Fatalf("hold agent lock: %v", err)
		}

		type reqResult struct {
			status int
			body   []byte
		}
		// Bob directly deletes the /btw Room via DELETE /v0/rooms/:btw, which takes
		// room-membership|<btw> and pauses on agent-authority|actor_acme_official.
		directDelDone := make(chan reqResult, 1)
		go func() {
			st, _, body := env.request(bob, http.MethodDelete, "/v0/rooms/"+seededBtw.ID, nil, "")
			directDelDone <- reqResult{status: st, body: body}
		}()
		if !waitForAdvisoryWaiter3511(t, env, agentLockKey, 1, 10*time.Second) {
			t.Fatalf("timed out waiting for direct DELETE /v0/rooms/%s to block on %s", seededBtw.ID, agentLockKey)
		}

		// Alice removes Bob from the parent Room: DeleteRoomMember sees seededBtw
		// and blocks on room-membership|<btw> until direct deletion commits.
		memberDelDone := make(chan reqResult, 1)
		go func() {
			st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/members/actor_acme_bob", nil, "")
			memberDelDone <- reqResult{status: st, body: body}
		}()
		childLockKey := "room-membership|" + seededBtw.ID
		if !waitForAdvisoryWaiter3511(t, env, childLockKey, 1, 10*time.Second) {
			t.Fatalf("timed out waiting for DeleteRoomMember to block on %s", childLockKey)
		}

		if err := blockerTx.Rollback(ctx); err != nil {
			t.Fatalf("release blocker tx: %v", err)
		}

		directRes := <-directDelDone
		memberRes := <-memberDelDone
		if directRes.status != http.StatusNoContent {
			t.Errorf("direct DELETE /v0/rooms/%s status=%d want 204 body=%s", seededBtw.ID, directRes.status, directRes.body)
		}
		if memberRes.status != http.StatusNoContent {
			t.Errorf("DeleteRoomMember after concurrent direct /btw delete status=%d want 204 body=%s", memberRes.status, memberRes.body)
		}
		assertNoOrphanBtwAfterRemoval3511(t, env, bob, groupRoomID, "actor_acme_official", seededBtw.ID, suffix)
		if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
			t.Errorf("pg_stat_database.deadlocks delta = %d, want 0", delta)
		}
	})
}

// TestSecurity3511ConcurrencyStormBtwCreateVsDeleteAndLeave drives natural
// 25-round concurrency storms of CreateSideChat(kind=btw) against
// DeleteRoomMember and SetRoomParticipation(left), plus concurrent Side Chat
// update/delete/recap against DeleteRoomMember, asserting 0 deadlocks in
// pg_stat_database, 0 HTTP 500s, and 0 orphan or unisolated /btw cabins.
func TestSecurity3511ConcurrencyStormBtwCreateVsDeleteAndLeave(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	baseSuffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	bobAnotherMeID := seedBobAnotherMeFor3511(t, env, baseSuffix)
	collabSvc := collaboration.New(env.pool, nil, nil, nil, nil, nil)

	deadlocksBefore := currentDatabaseDeadlocks3511(t, env)

	// 1. 25 rounds: CreateSideChat(kind=btw) vs DeleteRoomMember.
	const stormRounds = 25
	for round := range stormRounds {
		roundSuffix := baseSuffix + "-del-" + strconv.Itoa(round)
		groupRoomID := createPrivateRoom(t, env, alice, "3511 Storm Del "+roundSuffix, "3511-sd-"+roundSuffix)
		if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); st != http.StatusOK {
			t.Fatalf("round %d add workspace agent=%d %s", round, st, body)
		}
		if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
			t.Fatalf("round %d add bob=%d %s", round, st, body)
		}

		targetAgentID := "actor_acme_official"
		if round%2 == 1 {
			targetAgentID = bobAnotherMeID
		}
		if round%3 == 0 {
			st, _, seedBody := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
				"kind":                  "btw",
				"target_agent_actor_id": targetAgentID,
			}, "")
			if st != http.StatusCreated {
				t.Fatalf("round %d seed prior /btw=%d %s", round, st, seedBody)
			}
		}

		start := make(chan struct{})
		var (
			wg           sync.WaitGroup
			createStatus int
			createBody   []byte
			deleteStatus int
			deleteBody   []byte
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			createStatus, _, createBody = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
				"kind":                  "btw",
				"target_agent_actor_id": targetAgentID,
			}, "")
		}()
		go func() {
			defer wg.Done()
			<-start
			deleteStatus, _, deleteBody = env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/members/actor_acme_bob", nil, "")
		}()
		close(start)
		wg.Wait()

		if deleteStatus != http.StatusNoContent {
			t.Errorf("round %d DeleteRoomMember status=%d want 204 body=%s", round, deleteStatus, deleteBody)
		}
		if createStatus != http.StatusCreated && createStatus != http.StatusNotFound && createStatus != http.StatusForbidden {
			t.Errorf("round %d CreateSideChat status=%d want 201/403/404 body=%s", round, createStatus, createBody)
		}
		var createdBtwID string
		if createStatus == http.StatusCreated {
			var created struct {
				ID string `json:"id"`
			}
			decode(t, createBody, &created)
			createdBtwID = created.ID
		}
		assertNoOrphanBtwAfterRemoval3511(t, env, bob, groupRoomID, targetAgentID, createdBtwID, roundSuffix)
	}

	// 2. 25 rounds: CreateSideChat(kind=btw, target=AnotherMe) vs SetRoomParticipation(left).
	for round := range stormRounds {
		roundSuffix := baseSuffix + "-leave-" + strconv.Itoa(round)
		groupRoomID := createPrivateRoom(t, env, alice, "3511 Storm Leave "+roundSuffix, "3511-sl-"+roundSuffix)
		if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
			t.Fatalf("leave round %d add bob=%d %s", round, st, body)
		}

		start := make(chan struct{})
		var (
			wg           sync.WaitGroup
			createStatus int
			createBody   []byte
			leaveStatus  int
			leaveBody    []byte
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			createStatus, _, createBody = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
				"kind":                  "btw",
				"target_agent_actor_id": bobAnotherMeID,
			}, "")
		}()
		go func() {
			defer wg.Done()
			<-start
			leaveStatus, _, leaveBody = env.request(bob, http.MethodPut, "/v0/rooms/"+groupRoomID+"/participation", map[string]any{
				"status": "left",
			}, "")
		}()
		close(start)
		wg.Wait()

		if leaveStatus != http.StatusOK {
			t.Errorf("leave round %d SetRoomParticipation status=%d want 200 body=%s", round, leaveStatus, leaveBody)
		}
		if createStatus != http.StatusCreated && createStatus != http.StatusConflict {
			t.Errorf("leave round %d CreateSideChat status=%d want 201/409 body=%s", round, createStatus, createBody)
		}
		if createStatus == http.StatusCreated {
			var created struct {
				ID string `json:"id"`
			}
			decode(t, createBody, &created)

			if got := countRows(t, env, `SELECT count(*) FROM room_member_states WHERE room_id = $1 AND actor_id = 'actor_acme_bob' AND left_at IS NOT NULL`, created.ID); got != 1 {
				t.Errorf("leave round %d /btw %s Bob left_at count=%d want 1", round, created.ID, got)
			}
			if got := countRows(t, env, `SELECT count(*) FROM room_member_states WHERE room_id = $1 AND actor_id = $2 AND left_at IS NOT NULL`, created.ID, bobAnotherMeID); got != 1 {
				t.Errorf("leave round %d /btw %s AnotherMe left_at count=%d want 1", round, created.ID, got)
			}
			if got := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE room_id = $1 AND agent_actor_id = $2 AND target_residency = 'active'`, created.ID, bobAnotherMeID); got != 0 {
				t.Errorf("leave round %d /btw %s AnotherMe active contexts=%d want 0", round, created.ID, got)
			}
			if allowed, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAnotherMeID, created.ID); err != nil || allowed {
				t.Errorf("leave round %d /btw %s IsAgentAuthorizedEventRoom=(%v, %v) want (false, nil)", round, created.ID, allowed, err)
			}
			if st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+created.ID+"/messages", humanTextMessage("blocked while left"), "btw-left-post-"+roundSuffix); st != http.StatusForbidden {
				t.Errorf("leave round %d /btw %s POST while left status=%d want 403 body=%s", round, created.ID, st, body)
			}
		}
	}

	// 3. 10 rounds: UpdateSideChat + DeleteSideChat + RecapSideChat vs DeleteRoomMember.
	for round := range 10 {
		roundSuffix := baseSuffix + "-ops-" + strconv.Itoa(round)
		groupRoomID := createPrivateRoom(t, env, alice, "3511 Storm Ops "+roundSuffix, "3511-so-"+roundSuffix)
		if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); st != http.StatusOK {
			t.Fatalf("ops round %d add workspace agent=%d %s", round, st, body)
		}
		if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
			t.Fatalf("ops round %d add bob=%d %s", round, st, body)
		}
		st, _, seedBody := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
			"kind":                  "btw",
			"target_agent_actor_id": "actor_acme_official",
		}, "")
		if st != http.StatusCreated {
			t.Fatalf("ops round %d seed /btw=%d %s", round, st, seedBody)
		}
		var btw struct {
			ID string `json:"id"`
		}
		decode(t, seedBody, &btw)

		start := make(chan struct{})
		var (
			wg           sync.WaitGroup
			opStatus     int
			opBody       []byte
			deleteStatus int
			deleteBody   []byte
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			switch round % 3 {
			case 0:
				opStatus, _, opBody = env.request(bob, http.MethodPatch, "/v0/rooms/"+groupRoomID+"/side-chats/"+btw.ID, map[string]any{
					"title": "Renamed " + roundSuffix,
				}, "")
			case 1:
				opStatus, _, opBody = env.request(bob, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/side-chats/"+btw.ID, nil, "")
			default:
				opStatus, _, opBody = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+btw.ID+"/recap", map[string]any{
					"summary": "Quick recap " + roundSuffix,
				}, "")
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			deleteStatus, _, deleteBody = env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/members/actor_acme_bob", nil, "")
		}()
		close(start)
		wg.Wait()

		if deleteStatus != http.StatusNoContent {
			t.Errorf("ops round %d DeleteRoomMember status=%d want 204 body=%s", round, deleteStatus, deleteBody)
		}
		if opStatus >= http.StatusInternalServerError {
			t.Errorf("ops round %d side-chat op status=%d body=%s", round, opStatus, opBody)
		}
		assertNoOrphanBtwAfterRemoval3511(t, env, bob, groupRoomID, "actor_acme_official", btw.ID, roundSuffix)
	}

	if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
		t.Errorf("pg_stat_database.deadlocks delta = %d, want 0", delta)
	}
}
