package integration_test

import (
	"bytes"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func createParentRoomAtOrAboveMidHex3585(t *testing.T, env *testEnv, owner *http.Client, prefix string) string {
	t.Helper()
	for attempt := 0; attempt < 64; attempt++ {
		id := createPrivateRoom(t, env, owner, "3585 Parent "+prefix+" "+strconv.Itoa(attempt), "3585-p-"+prefix+"-"+strconv.Itoa(attempt))
		if id >= "room_8" {
			return id
		}
	}
	t.Fatalf("failed to allocate parent room >= room_8 after 64 attempts")
	return ""
}

func createSideChatSmallerThanParent3585(
	t *testing.T,
	env *testEnv,
	client *http.Client,
	parentID string,
	payload map[string]any,
) string {
	t.Helper()
	for attempt := 0; attempt < 64; attempt++ {
		st, _, body := env.request(client, http.MethodPost, "/v0/rooms/"+parentID+"/side-chats", payload, "")
		if st != http.StatusCreated {
			t.Fatalf("create side chat attempt %d status=%d body=%s", attempt, st, body)
		}
		var created struct {
			ID string `json:"id"`
		}
		decode(t, body, &created)
		if created.ID < parentID {
			return created.ID
		}
	}
	t.Fatalf("failed to allocate side chat ID < %s after 64 attempts", parentID)
	return ""
}

func registerGeneralAgent3585(t *testing.T, env *testEnv, sponsor *http.Client, name, key string) string {
	t.Helper()
	st, _, body := env.request(sponsor, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             name,
		"instructions":     "Assist safely across Group Rooms and Side Chats.",
		"runtime":          fixtureRuntime("gpt-5"),
		"visibility_scope": "workspace",
	}, key)
	if st != http.StatusCreated {
		t.Fatalf("register general agent %s status=%d body=%s", name, st, body)
	}
	var resp struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, body, &resp)
	return resp.Actor.ID
}

// TestSecurity3585P1_1RecapSideChatVsDeleteRoomAndArchiveTOCTOU verifies:
//   - Controlled advisory-lock barrier and 25-round concurrency storm between
//     RecapSideChat and DeleteRoom(parent) with forced sideChat.ID < parent.ID
//     yield 0 SQLSTATE 40P01 deadlocks and 0 HTTP 500s.
//   - SetRoomArchive(parent, true) serializes with RecapSideChat so an archived
//     parent never accepts a post-archive recap message.
func TestSecurity3585P1_1RecapSideChatVsDeleteRoomAndArchiveTOCTOU(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	ctx := t.Context()
	baseSuffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	t.Run("deterministic_barrier_recap_vs_delete_parent", func(t *testing.T) {
		parentID := createParentRoomAtOrAboveMidHex3585(t, env, alice, baseSuffix+"-bar")
		sideChatID := createSideChatSmallerThanParent3585(t, env, alice, parentID, map[string]any{
			"title": "Barrier Recap Child",
		})
		if sideChatID >= parentID {
			t.Fatalf("expected sideChatID %q < parentID %q", sideChatID, parentID)
		}
		env.createMessage(alice, sideChatID, "Recap material before delete", "3585-p11-bar-msg-"+baseSuffix)

		deadlocksBefore := currentDatabaseDeadlocks3511(t, env)

		blockerTx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin blocker tx: %v", err)
		}
		defer func() { _ = blockerTx.Rollback(ctx) }()
		parentLockKey := "room-membership|" + parentID
		if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, parentLockKey); err != nil {
			t.Fatalf("lock %s: %v", parentLockKey, err)
		}

		type reqRes struct {
			status int
			body   []byte
		}
		recapCh := make(chan reqRes, 1)
		deleteCh := make(chan reqRes, 1)
		go func() {
			st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+parentID+"/side-chats/"+sideChatID+"/recap", map[string]any{
				"summary": "Barrier recap summary",
			}, "")
			recapCh <- reqRes{status: st, body: body}
		}()
		go func() {
			st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+parentID, nil, "")
			deleteCh <- reqRes{status: st, body: body}
		}()

		if !waitForAdvisoryWaiter3511(t, env, parentLockKey, 2, 10*time.Second) {
			t.Fatalf("expected both RecapSideChat and DeleteRoom to queue on %s", parentLockKey)
		}
		if err := blockerTx.Rollback(ctx); err != nil {
			t.Fatalf("release blocker tx: %v", err)
		}

		recapRes := <-recapCh
		deleteRes := <-deleteCh
		if deleteRes.status != http.StatusNoContent {
			t.Fatalf("DeleteRoom(parent) status=%d want 204 body=%s", deleteRes.status, deleteRes.body)
		}
		if recapRes.status != http.StatusCreated && recapRes.status != http.StatusNotFound {
			t.Fatalf("RecapSideChat status=%d want 201 or 404 body=%s", recapRes.status, recapRes.body)
		}
		if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
			t.Fatalf("pg_stat_database.deadlocks delta=%d want 0", delta)
		}
	})

	t.Run("concurrency_storm_25_rounds_recap_vs_delete_parent", func(t *testing.T) {
		deadlocksBefore := currentDatabaseDeadlocks3511(t, env)
		const rounds = 25
		for round := 0; round < rounds; round++ {
			rSuffix := baseSuffix + "-r" + strconv.Itoa(round)
			parentID := createParentRoomAtOrAboveMidHex3585(t, env, alice, rSuffix)
			sideChatID := createSideChatSmallerThanParent3585(t, env, alice, parentID, map[string]any{
				"title": "Storm Recap " + strconv.Itoa(round),
			})
			env.createMessage(alice, sideChatID, "Storm recap body "+rSuffix, "3585-p11-storm-msg-"+rSuffix)

			var readyWG, doneWG sync.WaitGroup
			start := make(chan struct{})
			readyWG.Add(2)
			doneWG.Add(2)

			var recapStatus, deleteStatus int
			var recapBody, deleteBody []byte

			go func() {
				defer doneWG.Done()
				readyWG.Done()
				<-start
				recapStatus, _, recapBody = env.request(alice, http.MethodPost, "/v0/rooms/"+parentID+"/side-chats/"+sideChatID+"/recap", map[string]any{
					"summary": "Storm summary " + rSuffix,
				}, "")
			}()
			go func() {
				defer doneWG.Done()
				readyWG.Done()
				<-start
				deleteStatus, _, deleteBody = env.request(alice, http.MethodDelete, "/v0/rooms/"+parentID, nil, "")
			}()

			readyWG.Wait()
			close(start)
			doneWG.Wait()

			if deleteStatus == http.StatusInternalServerError || recapStatus == http.StatusInternalServerError {
				t.Fatalf("round %d HTTP 500: recap=(%d %s) delete=(%d %s)", round, recapStatus, recapBody, deleteStatus, deleteBody)
			}
			if deleteStatus != http.StatusNoContent {
				t.Fatalf("round %d DeleteRoom status=%d want 204 body=%s", round, deleteStatus, deleteBody)
			}
			if recapStatus != http.StatusCreated && recapStatus != http.StatusNotFound {
				t.Fatalf("round %d RecapSideChat status=%d want 201/404 body=%s", round, recapStatus, recapBody)
			}
		}
		if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
			t.Fatalf("storm pg_stat_database.deadlocks delta=%d want 0", delta)
		}
	})

	t.Run("set_room_archive_parent_toctou_blocks_recap", func(t *testing.T) {
		parentID := createParentRoomAtOrAboveMidHex3585(t, env, alice, baseSuffix+"-arch")
		sideChatID := createSideChatSmallerThanParent3585(t, env, alice, parentID, map[string]any{
			"title": "Archive TOCTOU Child",
		})
		env.createMessage(alice, sideChatID, "Archive race body", "3585-p11-arch-msg-"+baseSuffix)
		parentMsgsBefore := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, parentID)
		deadlocksBefore := currentDatabaseDeadlocks3511(t, env)

		// Hold room-mutation|<parentID> so SetRoomArchive acquires
		// room-membership|<parentID> and pauses right before archiving.
		blockerTx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin blocker tx: %v", err)
		}
		defer func() { _ = blockerTx.Rollback(ctx) }()
		mutationLockKey := "room-mutation|" + parentID
		if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, mutationLockKey); err != nil {
			t.Fatalf("lock %s: %v", mutationLockKey, err)
		}

		type reqRes struct {
			status int
			body   []byte
		}
		archiveCh := make(chan reqRes, 1)
		go func() {
			st, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+parentID+"/archive", map[string]any{
				"archived": true,
			}, "")
			archiveCh <- reqRes{status: st, body: body}
		}()

		if !waitForAdvisoryWaiter3511(t, env, mutationLockKey, 1, 10*time.Second) {
			t.Fatalf("timed out waiting for SetRoomArchive to pause on %s", mutationLockKey)
		}

		recapCh := make(chan reqRes, 1)
		go func() {
			st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+parentID+"/side-chats/"+sideChatID+"/recap", map[string]any{
				"summary": "Must never land in archived parent",
			}, "")
			recapCh <- reqRes{status: st, body: body}
		}()

		parentLockKey := "room-membership|" + parentID
		if !waitForAdvisoryWaiter3511(t, env, parentLockKey, 1, 10*time.Second) {
			t.Fatalf("RecapSideChat did not wait on %s behind SetRoomArchive", parentLockKey)
		}

		if err := blockerTx.Rollback(ctx); err != nil {
			t.Fatalf("release blocker tx: %v", err)
		}

		archiveRes := <-archiveCh
		recapRes := <-recapCh
		if archiveRes.status != http.StatusOK {
			t.Fatalf("SetRoomArchive status=%d want 200 body=%s", archiveRes.status, archiveRes.body)
		}
		if recapRes.status != http.StatusConflict || !bytes.Contains(recapRes.body, []byte("ROOM_ARCHIVED")) {
			t.Fatalf("RecapSideChat after archive status=%d body=%s, want 409 ROOM_ARCHIVED", recapRes.status, recapRes.body)
		}
		if parentMsgsAfter := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, parentID); parentMsgsAfter != parentMsgsBefore {
			t.Fatalf("recap leaked into archived parent: messages %d -> %d", parentMsgsBefore, parentMsgsAfter)
		}
		if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
			t.Fatalf("archive TOCTOU deadlocks delta=%d want 0", delta)
		}
	})
}

// TestSecurity3585P1_2AgentDeletionLockOrderAllFivePairs verifies that
// ExecuteTenantAgentDeletion acquires room-membership advisory locks in
// canonical parent -> child order even when child.ID < parent.ID, avoiding
// SQLSTATE 40P01 deadlocks against all 5 concurrent operations:
// DeleteRoomMember, UpdateSideChat, DeleteSideChat, DeleteRoom, and
// SetRoomParticipation(left).
func TestSecurity3585P1_2AgentDeletionLockOrderAllFivePairs(t *testing.T) {
	allowParallelIntegrationTest(t)
	agentMgmt := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnv(t, agentMgmt)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	baseSuffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	type pairCase struct {
		name     string
		useBtw   bool
		op       func(t *testing.T, parentID, childID, agentID string) (int, []byte)
		okStatus func(int) bool
	}

	pairs := []pairCase{
		{
			name: "vs_DeleteRoomMember",
			op: func(_ *testing.T, parentID, _, agentID string) (int, []byte) {
				st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+parentID+"/members/"+agentID, nil, "")
				return st, body
			},
			okStatus: func(st int) bool { return st == http.StatusNoContent || st == http.StatusNotFound },
		},
		{
			name: "vs_UpdateSideChat",
			op: func(_ *testing.T, parentID, childID, _ string) (int, []byte) {
				st, _, body := env.request(alice, http.MethodPatch, "/v0/rooms/"+parentID+"/side-chats/"+childID, map[string]any{
					"title": "Renamed during agent delete",
				}, "")
				return st, body
			},
			okStatus: func(st int) bool { return st == http.StatusOK || st == http.StatusNotFound },
		},
		{
			name:   "vs_DeleteSideChat",
			useBtw: true,
			op: func(_ *testing.T, parentID, childID, _ string) (int, []byte) {
				st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+parentID+"/side-chats/"+childID, nil, "")
				return st, body
			},
			okStatus: func(st int) bool { return st == http.StatusNoContent || st == http.StatusNotFound },
		},
		{
			name: "vs_DeleteRoom",
			op: func(_ *testing.T, parentID, _, _ string) (int, []byte) {
				st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+parentID, nil, "")
				return st, body
			},
			okStatus: func(st int) bool { return st == http.StatusNoContent || st == http.StatusNotFound },
		},
		{
			name: "vs_SetRoomParticipation_left",
			op: func(_ *testing.T, parentID, _, _ string) (int, []byte) {
				st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+parentID+"/participation", map[string]any{
					"status": "left",
				}, "")
				return st, body
			},
			okStatus: func(st int) bool { return st == http.StatusOK },
		},
	}

	setupPair := func(t *testing.T, suffix string, useBtw bool) (parentID, childID, agentID string) {
		t.Helper()
		agentID = registerGeneralAgent3585(t, env, alice, "P12 Bot "+suffix, "p12-ag-"+suffix)
		parentID = createParentRoomAtOrAboveMidHex3585(t, env, alice, suffix)
		for _, actorID := range []string{"actor_acme_bob", agentID} {
			if st, body := putRoomMember(t, env, alice, parentID, actorID, "member"); st != http.StatusOK {
				t.Fatalf("add %s to %s: %d %s", actorID, parentID, st, body)
			}
		}
		payload := map[string]any{"title": "P12 Std " + suffix}
		if useBtw {
			payload = map[string]any{
				"kind":                  "btw",
				"target_agent_actor_id": agentID,
				"title":                 "P12 Btw " + suffix,
			}
		}
		childID = createSideChatSmallerThanParent3585(t, env, alice, parentID, payload)
		if childID >= parentID {
			t.Fatalf("expected childID %q < parentID %q", childID, parentID)
		}
		return parentID, childID, agentID
	}

	for _, tc := range pairs {
		t.Run(tc.name, func(t *testing.T) {
			deadlocksBefore := currentDatabaseDeadlocks3511(t, env)

			// 1. Controlled barrier proving BOTH sides queue on room-membership|<parentID>
			// first even though childID < parentID.
			barSuffix := baseSuffix + "-" + tc.name + "-bar"
			parentID, childID, agentID := setupPair(t, barSuffix, tc.useBtw)
			blockerTx, err := env.pool.Begin(ctx)
			if err != nil {
				t.Fatalf("begin blocker tx: %v", err)
			}
			defer func() { _ = blockerTx.Rollback(ctx) }()
			parentLockKey := "room-membership|" + parentID
			if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, parentLockKey); err != nil {
				t.Fatalf("lock %s: %v", parentLockKey, err)
			}

			type reqRes struct {
				status int
				body   []byte
			}
			delAgentCh := make(chan reqRes, 1)
			peerOpCh := make(chan reqRes, 1)
			go func() {
				st, _, body := env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/agents/"+agentID, nil, "")
				delAgentCh <- reqRes{status: st, body: body}
			}()
			go func() {
				st, body := tc.op(t, parentID, childID, agentID)
				peerOpCh <- reqRes{status: st, body: body}
			}()

			if !waitForAdvisoryWaiter3511(t, env, parentLockKey, 2, 10*time.Second) {
				t.Fatalf("%s: expected ExecuteTenantAgentDeletion and peer op to both wait on %s (child=%s < parent=%s)",
					tc.name, parentLockKey, childID, parentID)
			}
			if err := blockerTx.Rollback(ctx); err != nil {
				t.Fatalf("release blocker tx: %v", err)
			}
			delRes := <-delAgentCh
			peerRes := <-peerOpCh
			if delRes.status != http.StatusNoContent {
				t.Fatalf("%s barrier ExecuteTenantAgentDeletion status=%d want 204 body=%s", tc.name, delRes.status, delRes.body)
			}
			if !tc.okStatus(peerRes.status) {
				t.Fatalf("%s barrier peer op status=%d body=%s", tc.name, peerRes.status, peerRes.body)
			}

			// 2. Concurrent storm across 6 rounds per pair with forced childID < parentID.
			for round := 0; round < 6; round++ {
				rSuffix := baseSuffix + "-" + tc.name + "-r" + strconv.Itoa(round)
				pID, cID, aID := setupPair(t, rSuffix, tc.useBtw)
				var readyWG, doneWG sync.WaitGroup
				start := make(chan struct{})
				readyWG.Add(2)
				doneWG.Add(2)

				var delStatus, peerStatus int
				var delBody, peerBody []byte
				go func() {
					defer doneWG.Done()
					readyWG.Done()
					<-start
					delStatus, _, delBody = env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/agents/"+aID, nil, "")
				}()
				go func() {
					defer doneWG.Done()
					readyWG.Done()
					<-start
					peerStatus, peerBody = tc.op(t, pID, cID, aID)
				}()
				readyWG.Wait()
				close(start)
				doneWG.Wait()

				if delStatus == http.StatusInternalServerError || peerStatus == http.StatusInternalServerError {
					t.Fatalf("%s round %d HTTP 500: delAgent=(%d %s) peer=(%d %s)", tc.name, round, delStatus, delBody, peerStatus, peerBody)
				}
				if delStatus != http.StatusNoContent {
					t.Fatalf("%s round %d delAgent status=%d want 204 body=%s", tc.name, round, delStatus, delBody)
				}
				if !tc.okStatus(peerStatus) {
					t.Fatalf("%s round %d peer status=%d body=%s", tc.name, round, peerStatus, peerBody)
				}
			}

			if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
				t.Fatalf("%s pg_stat_database.deadlocks delta=%d want 0", tc.name, delta)
			}
		})
	}
}

// TestSecurity3585P1_3GroupSideChatCreationDoesNotReactivateDeparted verifies:
//   - Serial: Creating a new group standard side chat while Bob is departed
//     inherits left_at and left_room_seq=0 for Bob and Bob's AnotherMe,
//     prevents Bob from reading/writing, keeps Bob's AnotherMe unauthorized
//     with 0 meta contexts and 0 agent_runtime_inputs even on @everyone prompt,
//     preserves active member & Workspace Agent functionality, and cleanly
//     restores Bob & Bob's AnotherMe on parent rejoin without backfilling gap
//     messages to Bob's AnotherMe.
//   - Concurrent: 25-round storm racing CreateSideChat(standard, @everyone)
//     against SetRoomParticipation(left) with 0 deadlocks and 0 reactivation.
func TestSecurity3585P1_3GroupSideChatCreationDoesNotReactivateDeparted(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	baseSuffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	bobAnotherMeID := seedBobAnotherMeFor3511(t, env, "3585-"+baseSuffix)
	collabSvc := collaboration.New(env.pool, nil, nil, nil, nil, nil)

	t.Run("serial_departed_isolation_and_rejoin_safety", func(t *testing.T) {
		suffix := baseSuffix + "-serial"
		groupRoomID := createPrivateRoom(t, env, alice, "3585 P13 Group "+suffix, "3585-p13-grp-"+suffix)
		for _, actorID := range []string{"actor_acme_official", "actor_acme_bob"} {
			if st, body := putRoomMember(t, env, alice, groupRoomID, actorID, "member"); st != http.StatusOK {
				t.Fatalf("add %s status=%d body=%s", actorID, st, body)
			}
		}

		// Bob leaves parent Group Room.
		if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+groupRoomID+"/participation", map[string]any{"status": "left"}, ""); st != http.StatusOK {
			t.Fatalf("bob leave parent status=%d body=%s", st, body)
		}

		const gapSecret = "TOP_SECRET_GAP_INITIAL_PROMPT_3585"
		st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
			"title":          "Secret Subgroup",
			"initial_prompt": "@everyone " + gapSecret,
		}, "")
		if st != http.StatusCreated {
			t.Fatalf("alice create group side chat status=%d body=%s", st, body)
		}
		var created struct {
			ID string `json:"id"`
		}
		decode(t, body, &created)
		scNewID := created.ID

		// 1. Departed Bob cannot read any message in sc_new.
		st, _, body = env.request(bob, http.MethodGet, "/v0/rooms/"+scNewID+"/messages", nil, "")
		if st != http.StatusOK {
			t.Fatalf("bob get sc_new messages status=%d body=%s", st, body)
		}
		if bytes.Contains(body, []byte(gapSecret)) {
			t.Fatalf("departed Bob read initial prompt in sc_new: %s", body)
		}

		// 2. Departed Bob cannot write in sc_new.
		st, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+scNewID+"/messages", humanTextMessage("departed write attempt"), "p13-dep-write-"+suffix)
		if st != http.StatusForbidden || !bytes.Contains(body, []byte("ROOM_LEFT")) {
			t.Fatalf("departed Bob write in sc_new status=%d body=%s, want 403 ROOM_LEFT", st, body)
		}

		// 3. Both Bob and Bob's AnotherMe have left_at IS NOT NULL and left_room_seq == 0 in sc_new.
		for _, actorID := range []string{"actor_acme_bob", bobAnotherMeID} {
			if got := countRows(t, env, `
				SELECT count(*)
				FROM room_member_states s
				JOIN room_members m ON m.room_id = s.room_id AND m.actor_id = s.actor_id
				WHERE s.room_id = $1 AND s.actor_id = $2
				  AND s.left_at IS NOT NULL
				  AND s.left_room_seq = 0
				  AND s.participation_epoch_id = m.membership_epoch_id`, scNewID, actorID); got != 1 {
				t.Fatalf("expected departed state (left_room_seq=0) for %s in %s, got count=%d", actorID, scNewID, got)
			}
		}

		// 4. Departed Bob's AnotherMe is unauthorized, has 0 meta contexts, and 0 queued runtime inputs.
		if allowed, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAnotherMeID, scNewID); err != nil || allowed {
			t.Fatalf("departed Bob AnotherMe IsAgentAuthorizedEventRoom=(%v, %v), want (false, nil)", allowed, err)
		}
		bobScope := collaboration.AgentRoomEventScope{
			TenantID: acmeTenant, AgentActorID: bobAnotherMeID, SponsorActorID: "actor_acme_bob",
		}
		if evs, err := collabSvc.ReadAgentRoomEventsThrough(ctx, bobScope, scNewID, 0, 100000, 100); err != nil || len(evs) != 0 {
			t.Fatalf("departed Bob AnotherMe ReadAgentRoomEventsThrough len=%d err=%v, want 0", len(evs), err)
		}
		if ctxCount := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE agent_actor_id=$1 AND room_id=$2`, bobAnotherMeID, scNewID); ctxCount != 0 {
			t.Fatalf("departed Bob AnotherMe meta contexts in sc_new=%d, want 0", ctxCount)
		}
		if inputCount := countRows(t, env, `
			SELECT count(*)
			FROM agent_runtime_inputs i
			JOIN agent_execution_contexts c ON c.context_key = i.context_key
			WHERE c.agent_actor_id = $1 AND c.room_id = $2`, bobAnotherMeID, scNewID); inputCount != 0 {
			t.Fatalf("departed Bob AnotherMe agent_runtime_inputs in sc_new=%d, want 0", inputCount)
		}

		// 5. Benign active control: Alice and Workspace Agent still work normally.
		st, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+scNewID+"/messages", nil, "")
		if st != http.StatusOK || !bytes.Contains(body, []byte(gapSecret)) {
			t.Fatalf("active Alice missing initial prompt in sc_new: %d %s", st, body)
		}
		if allowed, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, "actor_acme_official", scNewID); err != nil || !allowed {
			t.Fatalf("active workspace agent IsAgentAuthorizedEventRoom=(%v, %v), want (true, nil)", allowed, err)
		}
		if wsInputs := countRows(t, env, `
			SELECT count(*)
			FROM agent_runtime_inputs i
			JOIN agent_execution_contexts c ON c.context_key = i.context_key
			WHERE c.agent_actor_id = 'actor_acme_official' AND c.room_id = $1`, scNewID); wsInputs < 1 {
			t.Fatalf("active workspace agent agent_runtime_inputs in sc_new=%d, want >= 1", wsInputs)
		}

		// 6. Bob rejoins parent Group Room: restores access and meta context without leaking gap messages to AnotherMe.
		if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+groupRoomID+"/participation", map[string]any{"status": "joined"}, ""); st != http.StatusOK {
			t.Fatalf("bob rejoin parent status=%d body=%s", st, body)
		}
		if allowed, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAnotherMeID, scNewID); err != nil || !allowed {
			t.Fatalf("rejoined Bob AnotherMe IsAgentAuthorizedEventRoom=(%v, %v), want (true, nil)", allowed, err)
		}
		if activeCtx := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE agent_actor_id=$1 AND room_id=$2 AND target_residency='active' AND terminal_reason IS NULL`, bobAnotherMeID, scNewID); activeCtx != 1 {
			t.Fatalf("rejoined Bob AnotherMe active meta context count=%d, want 1", activeCtx)
		}

		const postRejoinText = "POST_REJOIN_VISIBLE_MSG_3585"
		env.createMessage(bob, scNewID, postRejoinText, "p13-rejoin-write-"+suffix)

		postEvs, err := collabSvc.ReadAgentRoomEventsThrough(ctx, bobScope, scNewID, 0, 100000, 100)
		if err != nil {
			t.Fatalf("rejoined Bob AnotherMe ReadAgentRoomEventsThrough: %v", err)
		}
		sawPostRejoin := false
		for _, ev := range postEvs {
			payloadStr := string(ev.Payload)
			if strings.Contains(payloadStr, gapSecret) {
				t.Fatalf("rejoined Bob AnotherMe leaked gap secret in event seq=%d payload=%s", ev.RoomSeq, payloadStr)
			}
			if strings.Contains(payloadStr, postRejoinText) {
				sawPostRejoin = true
			}
		}
		if !sawPostRejoin {
			t.Fatalf("rejoined Bob AnotherMe did not observe post-rejoin message; events=%d", len(postEvs))
		}
	})

	t.Run("concurrency_storm_25_rounds_create_sidechat_vs_leave", func(t *testing.T) {
		deadlocksBefore := currentDatabaseDeadlocks3511(t, env)
		const rounds = 25
		for round := 0; round < rounds; round++ {
			rSuffix := baseSuffix + "-p13s-" + strconv.Itoa(round)
			groupRoomID := createPrivateRoom(t, env, alice, "3585 P13 Storm "+rSuffix, "3585-p13s-grp-"+rSuffix)
			for _, actorID := range []string{"actor_acme_official", "actor_acme_bob"} {
				if st, body := putRoomMember(t, env, alice, groupRoomID, actorID, "member"); st != http.StatusOK {
					t.Fatalf("round %d add %s: %d %s", round, actorID, st, body)
				}
			}

			promptSecret := "STORM_GAP_SECRET_" + rSuffix
			var readyWG, doneWG sync.WaitGroup
			start := make(chan struct{})
			readyWG.Add(2)
			doneWG.Add(2)

			var createStatus, leaveStatus int
			var createBody, leaveBody []byte
			go func() {
				defer doneWG.Done()
				readyWG.Done()
				<-start
				createStatus, _, createBody = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
					"title":          "Storm SC " + strconv.Itoa(round),
					"initial_prompt": "@everyone " + promptSecret,
				}, "")
			}()
			go func() {
				defer doneWG.Done()
				readyWG.Done()
				<-start
				leaveStatus, _, leaveBody = env.request(bob, http.MethodPut, "/v0/rooms/"+groupRoomID+"/participation", map[string]any{
					"status": "left",
				}, "")
			}()

			readyWG.Wait()
			close(start)
			doneWG.Wait()

			if createStatus != http.StatusCreated || leaveStatus != http.StatusOK {
				t.Fatalf("round %d create=(%d %s) leave=(%d %s)", round, createStatus, createBody, leaveStatus, leaveBody)
			}
			var created struct {
				ID string `json:"id"`
			}
			decode(t, createBody, &created)
			scID := created.ID

			// Regardless of lock winner, after both commit Bob and Bob's AnotherMe MUST be departed in scID.
			if allowed, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAnotherMeID, scID); err != nil || allowed {
				t.Fatalf("round %d bobAnotherMe still authorized in %s: (%v, %v)", round, scID, allowed, err)
			}
			if st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+scID+"/messages", humanTextMessage("must fail"), "p13s-w-"+rSuffix); st != http.StatusForbidden {
				t.Fatalf("round %d departed Bob write status=%d want 403 body=%s", round, st, body)
			}

			// When Bob's leave serialized BEFORE CreateSideChat (left_room_seq == 0),
			// Bob must see 0 messages and Bob's AnotherMe must have 0 queued inputs.
			var bobLeftSeq int64
			if err := env.pool.QueryRow(ctx, `SELECT left_room_seq FROM room_member_states WHERE room_id=$1 AND actor_id='actor_acme_bob' AND left_at IS NOT NULL`, scID).Scan(&bobLeftSeq); err != nil {
				t.Fatalf("round %d query bob left_room_seq in %s: %v", round, scID, err)
			}
			if bobLeftSeq == 0 {
				st, _, msgBody := env.request(bob, http.MethodGet, "/v0/rooms/"+scID+"/messages", nil, "")
				if st != http.StatusOK || bytes.Contains(msgBody, []byte(promptSecret)) {
					t.Fatalf("round %d leave-first leaked initial prompt to Bob: %d %s", round, st, msgBody)
				}
				if inputs := countRows(t, env, `
					SELECT count(*)
					FROM agent_runtime_inputs i
					JOIN agent_execution_contexts c ON c.context_key = i.context_key
					WHERE c.agent_actor_id = $1 AND c.room_id = $2`, bobAnotherMeID, scID); inputs != 0 {
					t.Fatalf("round %d leave-first enqueued %d agent_runtime_inputs for Bob AnotherMe", round, inputs)
				}
			}
		}
		if delta := currentDatabaseDeadlocks3511(t, env) - deadlocksBefore; delta != 0 {
			t.Fatalf("p13 storm pg_stat_database.deadlocks delta=%d want 0", delta)
		}
	})
}

// TestSecurity3585P1_4DepartedSideChatLeaksMutationsAndThreads verifies:
//   - Departed member gets 0 post-departure latest message leaks and
//     unread_message_count == 0 in ListSideChats, ListTenantSideChats, and
//     GetSideChatSummaryForAccount.
//   - Departed member receives 403 ROOM_LEFT on PATCH /side-chats/:id and
//     POST /messages/:id/thread (both parent room and side chat messages).
//   - Active member continues to observe post-departure messages, update side
//     chats, and create threads normally.
func TestSecurity3585P1_4DepartedSideChatLeaksMutationsAndThreads(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	groupRoomID := createPrivateRoom(t, env, alice, "3585 P14 Group "+suffix, "3585-p14-grp-"+suffix)
	if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob status=%d body=%s", st, body)
	}

	st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"title": "Shared Group Thread",
	}, "")
	if st != http.StatusCreated {
		t.Fatalf("create side chat status=%d body=%s", st, body)
	}
	var sc struct {
		ID string `json:"id"`
	}
	decode(t, body, &sc)

	const (
		preParentMsg  = "PRE_DEPARTURE_PARENT_3585"
		preScMsg      = "PRE_DEPARTURE_SIDECHAT_3585"
		postParentMsg = "POST_DEPARTURE_PARENT_SECRET_3585"
		postScMsg     = "POST_DEPARTURE_SIDECHAT_SECRET_3585"
	)
	env.createMessage(alice, groupRoomID, preParentMsg, "p14-pre-parent-"+suffix)
	env.createMessage(alice, sc.ID, preScMsg, "p14-pre-sc-"+suffix)

	var preParentMsgID, preScMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 AND body=$2`, groupRoomID, preParentMsg).Scan(&preParentMsgID); err != nil {
		t.Fatalf("lookup preParentMsgID: %v", err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 AND body=$2`, sc.ID, preScMsg).Scan(&preScMsgID); err != nil {
		t.Fatalf("lookup preScMsgID: %v", err)
	}

	// Bob leaves parent Group Room.
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+groupRoomID+"/participation", map[string]any{"status": "left"}, ""); st != http.StatusOK {
		t.Fatalf("bob leave status=%d body=%s", st, body)
	}

	// Alice posts post-departure secrets in both parent and side chat.
	env.createMessage(alice, groupRoomID, postParentMsg, "p14-post-parent-"+suffix)
	env.createMessage(alice, sc.ID, postScMsg, "p14-post-sc-"+suffix)

	var postParentMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 AND body=$2`, groupRoomID, postParentMsg).Scan(&postParentMsgID); err != nil {
		t.Fatalf("lookup postParentMsgID: %v", err)
	}

	type sideChatListResp struct {
		Items []struct {
			ID                 string `json:"id"`
			UnreadMessageCount int64  `json:"unread_message_count"`
			LatestMessage      *struct {
				RawMessage string `json:"raw_message"`
			} `json:"latest_message"`
		} `json:"items"`
	}

	// 1. ListSideChats (room-scoped) for departed Bob: 0 leak, unread == 0, pre-departure latest preserved.
	st, _, body = env.request(bob, http.MethodGet, "/v0/rooms/"+groupRoomID+"/side-chats", nil, "")
	if st != http.StatusOK {
		t.Fatalf("bob ListSideChats status=%d body=%s", st, body)
	}
	if bytes.Contains(body, []byte(postScMsg)) {
		t.Fatalf("ListSideChats leaked post-departure message to Bob: %s", body)
	}
	var roomList sideChatListResp
	decode(t, body, &roomList)
	found := false
	for _, item := range roomList.Items {
		if item.ID != sc.ID {
			continue
		}
		found = true
		if item.UnreadMessageCount != 0 {
			t.Fatalf("ListSideChats unread_message_count=%d want 0", item.UnreadMessageCount)
		}
		if item.LatestMessage == nil || item.LatestMessage.RawMessage != preScMsg {
			t.Fatalf("ListSideChats latest_message=%+v want %q", item.LatestMessage, preScMsg)
		}
	}
	if !found {
		t.Fatalf("ListSideChats missing side chat %s for Bob", sc.ID)
	}

	// 2. ListTenantSideChats for departed Bob: 0 leak, unread == 0.
	st, _, body = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/side-chats", nil, "")
	if st != http.StatusOK {
		t.Fatalf("bob ListTenantSideChats status=%d body=%s", st, body)
	}
	if bytes.Contains(body, []byte(postScMsg)) {
		t.Fatalf("ListTenantSideChats leaked post-departure message to Bob: %s", body)
	}
	var tenantList sideChatListResp
	decode(t, body, &tenantList)
	found = false
	for _, item := range tenantList.Items {
		if item.ID != sc.ID {
			continue
		}
		found = true
		if item.UnreadMessageCount != 0 {
			t.Fatalf("ListTenantSideChats unread_message_count=%d want 0", item.UnreadMessageCount)
		}
		if item.LatestMessage == nil || item.LatestMessage.RawMessage != preScMsg {
			t.Fatalf("ListTenantSideChats latest_message=%+v want %q", item.LatestMessage, preScMsg)
		}
	}
	if !found {
		t.Fatalf("ListTenantSideChats missing side chat %s for Bob", sc.ID)
	}

	// 3. Direct GetSideChatSummaryForAccount for departed Bob: 0 leak, unread == 0.
	summaryRow, err := store.New(env.pool).GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		AccountID:    "account_bob",
		ParentRoomID: groupRoomID,
		SideChatID:   sc.ID,
	})
	if err != nil {
		t.Fatalf("GetSideChatSummaryForAccount(bob): %v", err)
	}
	if summaryRow.UnreadMessageCount != 0 {
		t.Fatalf("GetSideChatSummaryForAccount unread=%d want 0", summaryRow.UnreadMessageCount)
	}
	if summaryRow.LatestMessageRawMessage != preScMsg {
		t.Fatalf("GetSideChatSummaryForAccount latest=%q want %q", summaryRow.LatestMessageRawMessage, preScMsg)
	}

	// 4. Departed Bob blocked with 403 ROOM_LEFT on PATCH /v0/rooms/:id/side-chats/:scId
	// and POST /v0/rooms/:id/side-chats/:scId/recap.
	st, _, body = env.request(bob, http.MethodPatch, "/v0/rooms/"+groupRoomID+"/side-chats/"+sc.ID, map[string]any{
		"title": "Hijacked by Bob",
	}, "")
	if st != http.StatusForbidden || !bytes.Contains(body, []byte("ROOM_LEFT")) {
		t.Fatalf("departed Bob PATCH side-chat status=%d body=%s, want 403 ROOM_LEFT", st, body)
	}
	var currentTitle string
	if err := env.pool.QueryRow(ctx, `SELECT name FROM rooms WHERE id=$1`, sc.ID).Scan(&currentTitle); err != nil {
		t.Fatalf("read side chat title: %v", err)
	}
	if currentTitle != "Shared Group Thread" {
		t.Fatalf("departed Bob mutated side chat title to %q", currentTitle)
	}

	parentMsgsBeforeRecap := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, groupRoomID)
	st, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+sc.ID+"/recap", map[string]any{
		"summary": "Departed Bob recap attempt",
	}, "")
	if st != http.StatusForbidden || !bytes.Contains(body, []byte("ROOM_LEFT")) {
		t.Fatalf("departed Bob POST side-chat recap status=%d body=%s, want 403 ROOM_LEFT", st, body)
	}
	if parentMsgsAfterRecap := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, groupRoomID); parentMsgsAfterRecap != parentMsgsBeforeRecap {
		t.Fatalf("departed Bob recap leaked into parent room: messages %d -> %d", parentMsgsBeforeRecap, parentMsgsAfterRecap)
	}

	// 5. Departed Bob blocked with 403 ROOM_LEFT on POST /v0/rooms/:id/messages/:msgId/thread.
	for _, tc := range []struct {
		name      string
		roomID    string
		messageID string
	}{
		{"parent_pre_departure_msg", groupRoomID, preParentMsgID},
		{"parent_post_departure_msg", groupRoomID, postParentMsgID},
		{"sidechat_pre_departure_msg", sc.ID, preScMsgID},
	} {
		st, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+tc.roomID+"/messages/"+tc.messageID+"/thread", map[string]any{}, "p14-th-"+tc.name+"-"+suffix)
		if st != http.StatusForbidden || !bytes.Contains(body, []byte("ROOM_LEFT")) {
			t.Fatalf("departed Bob CreateOrGetMessageThread(%s) status=%d body=%s, want 403 ROOM_LEFT", tc.name, st, body)
		}
	}
	if threads := countRows(t, env, `SELECT count(*) FROM rooms WHERE parent_room_id IN ($1, $2)`, groupRoomID, sc.ID); threads != 0 {
		t.Fatalf("departed Bob created %d threads, want 0", threads)
	}

	// 6. Benign active Alice sees post-departure message, can PATCH side chat, and can create Thread.
	st, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+groupRoomID+"/side-chats", nil, "")
	if st != http.StatusOK || !bytes.Contains(body, []byte(postScMsg)) {
		t.Fatalf("active Alice ListSideChats missing latest post-departure message: %d %s", st, body)
	}
	st, _, body = env.request(alice, http.MethodPatch, "/v0/rooms/"+groupRoomID+"/side-chats/"+sc.ID, map[string]any{
		"title": "Updated by Alice",
	}, "")
	if st != http.StatusOK {
		t.Fatalf("active Alice PATCH side-chat status=%d body=%s", st, body)
	}
	st, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/messages/"+preParentMsgID+"/thread", map[string]any{}, "p14-alice-th-"+suffix)
	if st != http.StatusCreated && st != http.StatusOK {
		t.Fatalf("active Alice CreateOrGetMessageThread status=%d body=%s", st, body)
	}
}

// TestSecurity3585ExplainZeroSpillAllModifiedQueries verifies EXPLAIN
// (ANALYZE, BUFFERS, FORMAT JSON) across force_custom_plan, force_generic_plan,
// and warmed auto plan modes for every SQL query modified or added in #3585,
// asserting temp_read == 0 and temp_written == 0.
func TestSecurity3585ExplainZeroSpillAllModifiedQueries(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	bobAnotherMeID := seedBobAnotherMeFor3511(t, env, "3585-exp-"+suffix)

	groupRoomID := createParentRoomAtOrAboveMidHex3585(t, env, alice, "exp-"+suffix)
	for _, actorID := range []string{"actor_acme_official", "actor_acme_bob"} {
		if st, body := putRoomMember(t, env, alice, groupRoomID, actorID, "member"); st != http.StatusOK {
			t.Fatalf("add %s status=%d body=%s", actorID, st, body)
		}
	}
	scID := createSideChatSmallerThanParent3585(t, env, alice, groupRoomID, map[string]any{
		"title": "Explain 3585 SC",
	})
	env.createMessage(alice, scID, "Explain pre-departure", "exp-3585-pre-"+suffix)
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+groupRoomID+"/participation", map[string]any{"status": "left"}, ""); st != http.StatusOK {
		t.Fatalf("bob leave status=%d body=%s", st, body)
	}
	env.createMessage(alice, scID, "Explain post-departure", "exp-3585-post-"+suffix)
	if _, err := env.pool.Exec(ctx, `ANALYZE`); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}

	leftAt := pgtype.Timestamptz{Time: time.Now().UTC().Truncate(time.Second), Valid: true}
	probes := []struct {
		name string
		run  func(q *store.Queries)
	}{
		{"ListSideChatsForDirectRoom_active", func(q *store.Queries) {
			_, _ = q.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
				AccountID: "account_alice", ParentRoomID: groupRoomID, SideChatKind: "", IncludeArchived: true, EphemeralFilter: "include",
			})
		}},
		{"ListSideChatsForDirectRoom_departed", func(q *store.Queries) {
			_, _ = q.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
				AccountID: "account_bob", ParentRoomID: groupRoomID, SideChatKind: "", IncludeArchived: true, EphemeralFilter: "include",
			})
		}},
		{"ListSideChatsForTenantAccount_active", func(q *store.Queries) {
			_, _ = q.ListSideChatsForTenantAccount(ctx, store.ListSideChatsForTenantAccountParams{
				TenantID: acmeTenant, AccountID: "account_alice", IncludeArchived: true, EphemeralFilter: "include",
			})
		}},
		{"ListSideChatsForTenantAccount_departed", func(q *store.Queries) {
			_, _ = q.ListSideChatsForTenantAccount(ctx, store.ListSideChatsForTenantAccountParams{
				TenantID: acmeTenant, AccountID: "account_bob", IncludeArchived: true, EphemeralFilter: "include",
			})
		}},
		{"GetSideChatSummaryForAccount_departed", func(q *store.Queries) {
			_, _ = q.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
				AccountID: "account_bob", ParentRoomID: groupRoomID, SideChatID: scID,
			})
		}},
		{"ListActiveRoomMembersForGroupSideChat", func(q *store.Queries) {
			_, _ = q.ListActiveRoomMembersForGroupSideChat(ctx, store.ListActiveRoomMembersForGroupSideChatParams{
				RoomID: groupRoomID, TenantID: acmeTenant,
			})
		}},
		{"SetSideChatInheritedDepartedState", func(q *store.Queries) {
			_ = q.SetSideChatInheritedDepartedState(ctx, store.SetSideChatInheritedDepartedStateParams{
				LeftAt: leftAt, RoomID: scID, ActorID: "actor_acme_bob",
			})
		}},
		{"ListRoomIDsInCanonicalLockOrder", func(q *store.Queries) {
			_, _ = q.ListRoomIDsInCanonicalLockOrder(ctx, []string{scID, groupRoomID})
		}},
		{"ListAgentRoomIDsForDeletion", func(q *store.Queries) {
			_, _ = q.ListAgentRoomIDsForDeletion(ctx, store.ListAgentRoomIDsForDeletionParams{
				TenantID: acmeTenant, ActorID: "actor_acme_official",
			})
		}},
		{"ListAgentRoomIDsForPendingDecisionCheck", func(q *store.Queries) {
			_, _ = q.ListAgentRoomIDsForPendingDecisionCheck(ctx, store.ListAgentRoomIDsForPendingDecisionCheckParams{
				TenantID: acmeTenant, ActorID: "actor_acme_official",
			})
		}},
		{"ListAgentPerRoomMetaContextCandidates", func(q *store.Queries) {
			_, _ = q.ListAgentPerRoomMetaContextCandidates(ctx, bobAnotherMeID)
		}},
		{"ReactivateSuspendedMetaContextsForParticipation", func(q *store.Queries) {
			_ = q.ReactivateSuspendedMetaContextsForParticipation(ctx, store.ReactivateSuspendedMetaContextsForParticipationParams{
				AgentActorID: bobAnotherMeID, RoomIds: []string{groupRoomID, scID},
			})
		}},
	}

	for probeIdx, p := range probes {
		capDB := &sqlCaptureDB3194{}
		p.run(store.New(capDB))
		for _, mode := range []string{"force_custom_plan", "force_generic_plan", "auto"} {
			t.Run(p.name+"/"+mode, func(t *testing.T) {
				planJSON, genPlans, custPlans := explainPlanMode3460(t, ctx, env, probeIdx, p.name, mode, capDB.sql, capDB.args...)
				summary := summarizeExplain3194(t, planJSON)
				t.Logf("EXPLAIN %s [%s]: root=%s time=%.3fms shared_blocks=%d temp_written=%d generic_plans=%d custom_plans=%d",
					p.name, mode, summary.rootType, summary.totalMs, summary.sharedBlocks, summary.tempWritten, genPlans, custPlans)
				assertZeroTempReadBlocks3328(t, p.name+"/"+mode, planJSON)
				if summary.tempWritten != 0 {
					t.Fatalf("%s [%s] temp_written=%d want 0:\n%s", p.name, mode, summary.tempWritten, planJSON)
				}
			})
		}
	}
}
