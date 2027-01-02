package integration_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
)

func seedSec3558AnotherMe(t *testing.T, env *testEnv, ownerActorID, suffix string) (actorID, mgmtID, token string) {
	t.Helper()
	ctx := t.Context()
	actorID = "actor_am_3558_" + suffix
	mgmtID = "mgmt-" + actorID
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'AnotherMe 3558', $3)`,
		actorID, acmeTenant, "@"+actorID); err != nil {
		t.Fatalf("insert anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, user_artifact_owner_actor_id, visibility_scope, agent_type,
			represented_human_actor_id, computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Delegate safely', 'openai/gpt-5.4',
			$4, $4, 'sponsor', 'anotherme',
			$4, 'computer_fixture', 'codex', 'grant_files')`,
		actorID, acmeTenant, mgmtID, ownerActorID); err != nil {
		t.Fatalf("insert anotherme registration: %v", err)
	}
	issued, err := agentcredential.New(env.pool).IssueManaged(ctx, mgmtID, "sec3558-anotherme")
	if err != nil {
		t.Fatalf("issue anotherme credential: %v", err)
	}
	return actorID, mgmtID, issued.AccessToken
}

func seedSec3558Agent(t *testing.T, env *testEnv, ownerActorID, visibilityScope, suffix string) (actorID, mgmtID string) {
	t.Helper()
	ctx := t.Context()
	actorID = "actor_ag_3558_" + suffix
	mgmtID = "mgmt-" + actorID
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Agent 3558', $3)`,
		actorID, acmeTenant, "@"+actorID); err != nil {
		t.Fatalf("insert agent actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, user_artifact_owner_actor_id, visibility_scope, agent_type,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Assist safely', 'openai/gpt-5.4',
			$4, $4, $5, 'general',
			'computer_fixture', 'codex', 'grant_files')`,
		actorID, acmeTenant, mgmtID, ownerActorID, visibilityScope); err != nil {
		t.Fatalf("insert agent registration: %v", err)
	}
	return actorID, mgmtID
}

// TestSecurity3558P1_1ConcurrentLeaveDeleteVsCreateCommentThreadNoDeadlock
// hammers concurrent SetRoomParticipation(left/joined) and DeleteRoomMember
// against CommentService.CreateThread on a Room-bound Document across 64
// rounds, asserting zero PG17 SQLSTATE 40P01 deadlocks and zero HTTP 500s.
func TestSecurity3558P1_1ConcurrentLeaveDeleteVsCreateCommentThreadNoDeadlock(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := createPrivateRoom(t, env, alice, "P1-1 Deadlock Room "+suffix, "p1-1-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}

	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "p1-1-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create room native doc: %d %s", st, raw)
	}
	var doc roomDocumentResponse
	decode(t, raw, &doc)

	deadlocksBefore := currentDatabaseDeadlocks3511(t, env)
	var http500Count atomic.Int64
	var http400Count atomic.Int64
	var createdCount atomic.Int64

	runCommentCreate := func(client *http.Client, mustSucceed bool, roundTag string) {
		code, _, body := env.request(client, http.MethodPost, "/v0/documents/"+doc.ID+"/comment-threads", map[string]any{
			"current_context": map[string]any{"binding_kind": "room", "context_id": roomID},
			"anchor": map[string]any{
				"quoted_text":    "concurrent lock order probe",
				"block_id":       "blk-" + roundTag,
				"context_before": "",
				"context_after":  "",
			},
			"initial_comment": map[string]any{
				"segments": []map[string]any{{"type": "text", "content": "comment " + roundTag}},
			},
		}, "p1-1-cm-"+roundTag)
		if code == http.StatusCreated {
			createdCount.Add(1)
			return
		}
		if code == http.StatusBadRequest {
			http400Count.Add(1)
			t.Errorf("CreateThread(%s) returned unexpected HTTP 400: %s", roundTag, body)
			return
		}
		if code >= 500 {
			http500Count.Add(1)
			t.Errorf("CreateThread(%s) returned HTTP %d: %s", roundTag, code, body)
			return
		}
		if mustSucceed {
			t.Errorf("CreateThread(%s) expected HTTP 201 for active owner, got %d: %s", roundTag, code, body)
		}
	}

	// Phase A: 32 rounds racing SetRoomParticipation(left) vs CreateThread.
	for round := 0; round < 32; round++ {
		tag := fmt.Sprintf("leave-%d-%s", round, suffix)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			code, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{
				"status": "left",
			}, "")
			if code >= 500 {
				http500Count.Add(1)
				t.Errorf("SetRoomParticipation(left, %s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			runCommentCreate(alice, true, tag+"-a")
		}()
		go func() {
			defer wg.Done()
			<-start
			runCommentCreate(bob, false, tag+"-b")
		}()
		close(start)
		wg.Wait()

		// Rejoin Bob concurrently with comment creation for next round.
		startRejoin := make(chan struct{})
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-startRejoin
			code, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{
				"status": "joined",
			}, "")
			if code >= 500 {
				http500Count.Add(1)
				t.Errorf("SetRoomParticipation(joined, %s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			<-startRejoin
			runCommentCreate(alice, true, tag+"-r")
		}()
		close(startRejoin)
		wg.Wait()
	}

	// Phase B: 32 rounds racing DeleteRoomMember vs CreateThread.
	for round := 0; round < 32; round++ {
		tag := fmt.Sprintf("del-%d-%s", round, suffix)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			code, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID+"/members/actor_acme_bob", nil, "")
			if code >= 500 {
				http500Count.Add(1)
				t.Errorf("DeleteRoomMember(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			runCommentCreate(alice, true, tag+"-a")
		}()
		go func() {
			defer wg.Done()
			<-start
			runCommentCreate(bob, false, tag+"-b")
		}()
		close(start)
		wg.Wait()

		if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
			t.Fatalf("re-add Bob round %d: %d %s", round, code, body)
		}
	}

	deadlocksAfter := currentDatabaseDeadlocks3511(t, env)
	if got := http400Count.Load(); got != 0 {
		t.Fatalf("expected 0 HTTP 400 responses across 64 concurrent rounds, got %d", got)
	}
	if got := createdCount.Load(); got < 96 {
		t.Fatalf("expected at least 96 real HTTP 201 CreateThread writes, got %d", got)
	}
	if got := http500Count.Load(); got != 0 {
		t.Fatalf("expected 0 HTTP 500 responses across 64 concurrent rounds, got %d", got)
	}
	if delta := deadlocksAfter - deadlocksBefore; delta != 0 {
		t.Fatalf("pg_stat_database.deadlocks increased by %d (before=%d after=%d), want 0", delta, deadlocksBefore, deadlocksAfter)
	}
}

// TestSecurity3558P1_2EnterpriseSuspendAndOffboardRevokeHocuspocusCredentials
// verifies that enterprise member suspension (UpdateMembershipTx) and
// offboarding (OffboardMemberTx) atomically bump document_permission_counts
// and enqueue document.runtime_disconnect River jobs for all active Documents
// accessible to the member and their Agents without disconnecting active peers.
func TestSecurity3558P1_2EnterpriseSuspendAndOffboardRevokeHocuspocusCredentials(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	orgID, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "p1-2-"+suffix)
	bobAMID, _, _ := seedSec3558AnotherMe(t, env, "actor_acme_bob", "p1-2-"+suffix)

	roomID := createPrivateRoom(t, env, alice, "P1-2 Ent Room "+suffix, "p1-2-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, bobAMID, "member"); code != http.StatusOK {
		t.Fatalf("add Bob AnotherMe: %d %s", code, body)
	}

	// Create root-Room doc, child-Thread doc, and Bob-owned doc.
	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "p1-2-root-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create root doc: %d %s", st, raw)
	}
	var rootDoc roomDocumentResponse
	decode(t, raw, &rootDoc)

	env.createMessage(alice, roomID, "P1-2 thread root "+suffix, "p1-2-th-root-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3558_p1_2_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	st, _, thRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+threadID+"/documents", map[string]any{}, "p1-2-th-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create thread doc: %d %s", st, thRaw)
	}
	var threadDoc roomDocumentResponse
	decode(t, thRaw, &threadDoc)

	bobRoomID := createPrivateRoom(t, env, bob, "P1-2 Bob Owned Room "+suffix, "p1-2-bob-room-"+suffix)
	st, _, bobRaw := env.request(bob, http.MethodPost, "/v0/rooms/"+bobRoomID+"/documents", map[string]any{}, "p1-2-bob-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create Bob owned doc: %d %s", st, bobRaw)
	}
	var bobOwnedDoc roomDocumentResponse
	decode(t, bobRaw, &bobOwnedDoc)

	docs := []string{rootDoc.ID, threadDoc.ID, bobOwnedDoc.ID}
	for _, docID := range docs {
		code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+docID+"/collaboration-credentials", nil, "")
		if code != http.StatusOK && code != http.StatusCreated {
			t.Fatalf("pre-suspend Bob collab cred(%s): %d %s", docID, code, body)
		}
	}

	entRepo := ent.NewPostgresRepository(env.pool)

	assertTransitionRevokes := func(phase string, trigger func()) {
		t.Helper()
		permBefore := make(map[string]int64, len(docs))
		bobDiscBefore := make(map[string]int, len(docs))
		amDiscBefore := make(map[string]int, len(docs))
		aliceDiscBefore := make(map[string]int, len(docs))
		for _, docID := range docs {
			permBefore[docID] = documentPermissionCount(t, env, docID)
			bobDiscBefore[docID] = documentDisconnects(t, env, docID, "actor_acme_bob")
			amDiscBefore[docID] = documentDisconnects(t, env, docID, bobAMID)
			aliceDiscBefore[docID] = documentDisconnects(t, env, docID, "actor_acme_alice")
		}

		trigger()

		for _, docID := range docs {
			if got := documentPermissionCount(t, env, docID); got <= permBefore[docID] {
				t.Errorf("%s: doc %s permission_count did not increment: before=%d after=%d", phase, docID, permBefore[docID], got)
			}
			if got := documentDisconnects(t, env, docID, "actor_acme_bob"); got <= bobDiscBefore[docID] {
				t.Errorf("%s: doc %s missing document.runtime_disconnect for Bob: before=%d after=%d", phase, docID, bobDiscBefore[docID], got)
			}
			if got := documentDisconnects(t, env, docID, bobAMID); got <= amDiscBefore[docID] {
				t.Errorf("%s: doc %s missing document.runtime_disconnect for Bob AnotherMe: before=%d after=%d", phase, docID, amDiscBefore[docID], got)
			}
			if got := documentDisconnects(t, env, docID, "actor_acme_alice"); got != aliceDiscBefore[docID] {
				t.Errorf("%s: doc %s unexpectedly disconnected active peer Alice: before=%d after=%d", phase, docID, aliceDiscBefore[docID], got)
			}
		}

		// Verify Alice (benign active member) retains collaboration credential minting.
		for _, docID := range []string{rootDoc.ID, threadDoc.ID} {
			code, _, body := env.request(alice, http.MethodPost, "/v0/documents/"+docID+"/collaboration-credentials", nil, "")
			if code != http.StatusOK && code != http.StatusCreated {
				t.Errorf("%s: active Alice collab cred(%s) failed: %d %s", phase, docID, code, body)
			}
		}
	}

	// 1. Transition Bob -> suspended via UpdateMembershipTx.
	assertTransitionRevokes("suspended", func() {
		if _, err := entRepo.UpdateMembershipTx(ctx, ent.UpdateMembershipTxParams{
			OrgID:        orgID,
			TenantID:     acmeTenant,
			MemberID:     bobMemID,
			Role:         ent.RoleMember,
			Status:       ent.MemberStatusSuspended,
			SeatOccupied: false,
			Audit: &ent.AppendAuditInput{
				OrgID:      orgID,
				TenantID:   acmeTenant,
				Category:   "rbac",
				Action:     "member.updated",
				Outcome:    "success",
				Severity:   "info",
				Actor:      ent.AuditActor{AccountID: "account_alice", Role: ent.RoleOwner},
				TargetType: "enterprise_membership",
				TargetID:   bobMemID,
			},
		}); err != nil {
			t.Fatalf("UpdateMembershipTx(suspended): %v", err)
		}
	})

	// Re-activate Bob cleanly before testing offboarding.
	if _, err := entRepo.UpdateMembershipTx(ctx, ent.UpdateMembershipTxParams{
		OrgID:        orgID,
		TenantID:     acmeTenant,
		MemberID:     bobMemID,
		Role:         ent.RoleMember,
		Status:       ent.MemberStatusActive,
		SeatOccupied: true,
	}); err != nil {
		t.Fatalf("UpdateMembershipTx(active): %v", err)
	}

	// 2. Transition Bob -> offboarded via OffboardMemberTx.
	assertTransitionRevokes("offboarded", func() {
		if _, err := entRepo.OffboardMemberTx(ctx, ent.OffboardMemberTxParams{
			OrgID:          orgID,
			TenantID:       acmeTenant,
			MemberID:       bobMemID,
			ActorAccountID: "account_alice",
			Reason:         "security_3558_offboard",
			Audit: ent.AppendAuditInput{
				OrgID:      orgID,
				TenantID:   acmeTenant,
				Category:   "rbac",
				Action:     "member.offboarded",
				Outcome:    "success",
				Severity:   "high",
				Actor:      ent.AuditActor{AccountID: "account_alice", Role: ent.RoleOwner},
				TargetType: "enterprise_membership",
				TargetID:   bobMemID,
			},
		}); err != nil {
			t.Fatalf("OffboardMemberTx: %v", err)
		}
	})
}

// TestSecurity3558P1_3ChildThreadRemoveFromRoomEnqueuesRuntimeDisconnect
// verifies that unbinding a Document from a child Thread via RemoveFromRoom
// resolves the effective root Room membership, increments
// document_permission_counts, and enqueues document.runtime_disconnect River
// jobs for every non-owner root-Room member losing write access.
func TestSecurity3558P1_3ChildThreadRemoveFromRoomEnqueuesRuntimeDisconnect(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	bobAMID, _, _ := seedSec3558AnotherMe(t, env, "actor_acme_bob", "p1-3-"+suffix)
	roomID := createPrivateRoom(t, env, alice, "P1-3 Child Thread Room "+suffix, "p1-3-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, bobAMID, "member"); code != http.StatusOK {
		t.Fatalf("add Bob AnotherMe: %d %s", code, body)
	}

	env.createMessage(alice, roomID, "P1-3 thread root "+suffix, "p1-3-th-root-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3558_p1_3_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+threadID+"/documents", map[string]any{}, "p1-3-th-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create child-thread doc: %d %s", st, raw)
	}
	var threadDoc roomDocumentResponse
	decode(t, raw, &threadDoc)

	// Pre-unbind benign control: Bob can mint write collaboration credentials.
	if code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+threadDoc.ID+"/collaboration-credentials", nil, ""); code != http.StatusOK && code != http.StatusCreated {
		t.Fatalf("pre-unbind Bob collab cred: %d %s", code, body)
	}

	permBefore := documentPermissionCount(t, env, threadDoc.ID)
	bobDiscBefore := documentDisconnects(t, env, threadDoc.ID, "actor_acme_bob")
	amDiscBefore := documentDisconnects(t, env, threadDoc.ID, bobAMID)
	aliceDiscBefore := documentDisconnects(t, env, threadDoc.ID, "actor_acme_alice")

	var bindingVersion int64
	if err := env.pool.QueryRow(ctx, `
		SELECT access_epoch
		FROM document_context_bindings
		WHERE document_id=$1 AND binding_kind='room' AND room_id=$2 AND status='active'`,
		threadDoc.ID, threadID).Scan(&bindingVersion); err != nil {
		t.Fatalf("lookup thread binding version: %v", err)
	}

	code, _, body := env.request(alice, http.MethodPost, "/v0/documents/"+threadDoc.ID+"/room-bindings/"+threadID+"/remove", map[string]any{
		"expected_version": bindingVersion,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("RemoveFromRoom(child thread) status=%d body=%s", code, body)
	}

	if got := documentPermissionCount(t, env, threadDoc.ID); got <= permBefore {
		t.Errorf("child-thread RemoveFromRoom did not bump permission_count: before=%d after=%d", permBefore, got)
	}
	if got := documentDisconnects(t, env, threadDoc.ID, "actor_acme_bob"); got <= bobDiscBefore {
		t.Errorf("child-thread RemoveFromRoom did not enqueue runtime_disconnect for Bob: before=%d after=%d", bobDiscBefore, got)
	}
	if got := documentDisconnects(t, env, threadDoc.ID, bobAMID); got <= amDiscBefore {
		t.Errorf("child-thread RemoveFromRoom did not enqueue runtime_disconnect for Bob AnotherMe: before=%d after=%d", amDiscBefore, got)
	}
	if got := documentDisconnects(t, env, threadDoc.ID, "actor_acme_alice"); got != aliceDiscBefore {
		t.Errorf("child-thread RemoveFromRoom unexpectedly disconnected owner Alice: before=%d after=%d", aliceDiscBefore, got)
	}

	// Post-unbind: Bob is blocked from minting collaboration credentials; owner Alice succeeds.
	code, _, body = env.request(bob, http.MethodPost, "/v0/documents/"+threadDoc.ID+"/collaboration-credentials", nil, "")
	assertHumanBlocked(t, "post-unbind Bob collab cred", code, body)
	if code, _, body := env.request(alice, http.MethodPost, "/v0/documents/"+threadDoc.ID+"/collaboration-credentials", nil, ""); code != http.StatusOK && code != http.StatusCreated {
		t.Errorf("post-unbind owner Alice collab cred failed: %d %s", code, body)
	}
}

// TestSecurity3558P1_4DepartedMemberAnotherMeBlockedFromMessagesCommit verifies
// that once a Human leaves a Room, their active AnotherMe Agent cannot post
// text messages or publish documents via POST /api/agent/v1/messages/commit
// (even if the Agent's own room_member_states.left_at is NULL), while an active
// member's AnotherMe continues working normally.
func TestSecurity3558P1_4DepartedMemberAnotherMeBlockedFromMessagesCommit(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	bobAMID, _, bobAMToken := seedSec3558AnotherMe(t, env, "actor_acme_bob", "p1-4-bob-"+suffix)
	aliceAMID, _, aliceAMToken := seedSec3558AnotherMe(t, env, "actor_acme_alice", "p1-4-alice-"+suffix)

	roomID := createPrivateRoom(t, env, alice, "P1-4 AnotherMe Commit Room "+suffix, "p1-4-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, bobAMID, "member"); code != http.StatusOK {
		t.Fatalf("add Bob AnotherMe: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, aliceAMID, "member"); code != http.StatusOK {
		t.Fatalf("add Alice AnotherMe: %d %s", code, body)
	}

	// Create a child Thread under roomID and open it for Bob's AnotherMe.
	env.createMessage(alice, roomID, "P1-4 thread root "+suffix, "p1-4-th-root-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3558_p1_4_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_member_states(room_id, actor_id, thread_opened_at)
		VALUES ($1, $2, now())
		ON CONFLICT (room_id, actor_id) DO UPDATE SET thread_opened_at = now()`,
		threadID, bobAMID); err != nil {
		t.Fatalf("open thread for Bob AnotherMe: %v", err)
	}

	// Pre-departure benign controls: both Bob's and Alice's AnotherMe can commit messages and publish files.
	if st, raw := commitAgentMessage(t, env, bobAMToken, "room", roomID, agentTextMessage("room:"+roomID, "p1-4-bob-pre-"+suffix, "Bob AM pre-departure")); st != http.StatusOK {
		t.Fatalf("pre-departure Bob AM text commit: status=%d body=%s", st, raw)
	}
	if st, raw := commitAgentMessage(t, env, aliceAMToken, "room", roomID, agentTextMessage("room:"+roomID, "p1-4-alice-pre-"+suffix, "Alice AM pre-departure")); st != http.StatusOK {
		t.Fatalf("pre-departure Alice AM text commit: status=%d body=%s", st, raw)
	}

	// Bob leaves the Room.
	setSec3450RoomParticipation(t, env, bob, roomID, "left")

	// Simulate stale active AnotherMe state where the Agent's own left_at is cleared
	// while the owning Human Bob remains departed.
	if _, err := env.pool.Exec(ctx, `UPDATE room_member_states SET left_at = NULL WHERE room_id = $1 AND actor_id = $2`, roomID, bobAMID); err != nil {
		t.Fatalf("clear Bob AnotherMe left_at: %v", err)
	}

	// 1. Departed Bob's AnotherMe cannot post text message to the Room.
	st, raw := commitAgentMessage(t, env, bobAMToken, "room", roomID, agentTextMessage("room:"+roomID, "p1-4-bob-dep-text-"+suffix, "must fail"))
	assertStatusBlocked(t, "departed Bob AM text commit", st, raw)

	// 2. Departed Bob's AnotherMe cannot publish a document upload to the Room.
	uploadMeta := map[string]any{
		"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("p1-4-bob-dep-pub-"+suffix)),
		"inbox_id":      "room:" + roomID,
		"segments": []map[string]any{
			{"type": "text", "content": "Publishing file "},
			{"type": "document", "upload_id": "upload_0"},
		},
	}
	st, raw = commitAgentMessage(t, env, bobAMToken, "room", roomID, uploadMeta, agentCommitUpload{
		ID: "upload_0", Filename: "leaked.txt", Format: "plain_text", MediaType: "text/plain", Content: []byte("should fail\n"),
	})
	assertStatusBlocked(t, "departed Bob AM document upload commit", st, raw)

	// 3. Departed Bob's AnotherMe cannot post into child Thread under the departed Room.
	st, raw = commitAgentMessage(t, env, bobAMToken, "room", roomID, agentTextMessage("thread:"+threadID, "p1-4-bob-dep-thread-"+suffix, "thread must fail"))
	assertStatusBlocked(t, "departed Bob AM child thread commit", st, raw)

	// 4. Benign control: active Alice's AnotherMe still posts messages and publishes documents.
	if st, raw := commitAgentMessage(t, env, aliceAMToken, "room", roomID, agentTextMessage("room:"+roomID, "p1-4-alice-post-"+suffix, "Alice AM active")); st != http.StatusOK {
		t.Fatalf("active Alice AM text commit failed: status=%d body=%s", st, raw)
	}
	aliceUploadMeta := map[string]any{
		"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("p1-4-alice-pub-"+suffix)),
		"inbox_id":      "room:" + roomID,
		"segments": []map[string]any{
			{"type": "text", "content": "Alice active doc "},
			{"type": "document", "upload_id": "upload_0"},
		},
	}
	if st, raw := commitAgentMessage(t, env, aliceAMToken, "room", roomID, aliceUploadMeta, agentCommitUpload{
		ID: "upload_0", Filename: "active.txt", Format: "plain_text", MediaType: "text/plain", Content: []byte("active ok\n"),
	}); st != http.StatusOK {
		t.Fatalf("active Alice AM document upload failed: status=%d body=%s", st, raw)
	}

	// 5. Post-rejoin control: Bob rejoins -> Bob's AnotherMe can commit again.
	setSec3450RoomParticipation(t, env, bob, roomID, "joined")
	if st, raw := commitAgentMessage(t, env, bobAMToken, "room", roomID, agentTextMessage("room:"+roomID, "p1-4-bob-rejoin-"+suffix, "Bob AM rejoined")); st != http.StatusOK {
		t.Fatalf("rejoined Bob AM text commit failed: status=%d body=%s", st, raw)
	}
}

// TestSecurity3558P1_5OpsCanvasDepartedRoomPrivateAgentAndSuspendedMemberIsolation
// verifies OpsCanvas excludes departed Rooms and room-only private Agents from
// snapshots, rejects Handoff Wire and Zone bindings referencing departed Rooms
// or room-only private Agents, and returns empty snapshots for suspended
// enterprise members while preserving benign active members.
func TestSecurity3558P1_5OpsCanvasDepartedRoomPrivateAgentAndSuspendedMemberIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	_, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "p1-5-"+suffix)

	departedRoomID := createPrivateRoom(t, env, alice, "P1-5 Departed Room "+suffix, "p1-5-dep-"+suffix)
	activeRoomID := createPrivateRoom(t, env, alice, "P1-5 Active Room "+suffix, "p1-5-act-"+suffix)
	for _, rID := range []string{departedRoomID, activeRoomID} {
		if code, body := putRoomMember(t, env, alice, rID, "actor_acme_bob", "member"); code != http.StatusOK {
			t.Fatalf("add Bob to %s: %d %s", rID, code, body)
		}
	}

	privateAgentID, _ := seedSec3558Agent(t, env, "actor_acme_alice", "sponsor", "priv-"+suffix)
	workspaceAgentID, _ := seedSec3558Agent(t, env, "actor_acme_alice", "workspace", "ws-"+suffix)
	if code, body := putRoomMember(t, env, alice, departedRoomID, privateAgentID, "member"); code != http.StatusOK {
		t.Fatalf("add privateAgent to departedRoom: %d %s", code, body)
	}

	// Pre-departure benign control: Bob sees both Rooms, privateAgent, and workspaceAgent.
	st, _, raw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/ops-canvas/snapshot", nil, "")
	if st != http.StatusOK {
		t.Fatalf("pre-departure Bob snapshot: %d %s", st, raw)
	}
	for _, want := range []string{departedRoomID, activeRoomID, privateAgentID, workspaceAgentID} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("pre-departure Bob snapshot missing %s: %s", want, raw)
		}
	}

	// Bob departs departedRoomID.
	setSec3450RoomParticipation(t, env, bob, departedRoomID, "left")

	// 1. OpsCanvas snapshot excludes departedRoomID and room-only privateAgentID,
	//    while preserving activeRoomID and workspaceAgentID.
	st, _, raw = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/ops-canvas/snapshot", nil, "")
	if st != http.StatusOK {
		t.Fatalf("post-departure Bob snapshot: %d %s", st, raw)
	}
	if strings.Contains(string(raw), departedRoomID) {
		t.Errorf("post-departure OpsCanvas snapshot leaked departed room %s", departedRoomID)
	}
	if strings.Contains(string(raw), privateAgentID) {
		t.Errorf("post-departure OpsCanvas snapshot leaked room-only private agent %s", privateAgentID)
	}
	for _, want := range []string{activeRoomID, workspaceAgentID} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("post-departure OpsCanvas snapshot dropped active node %s", want)
		}
	}

	// 2. Handoff Wire creation referencing departedRoomID or privateAgentID fails closed.
	wireCases := []struct {
		name   string
		source map[string]any
		target map[string]any
	}{
		{
			name:   "departed_room_source",
			source: map[string]any{"kind": "room", "id": departedRoomID},
			target: map[string]any{"kind": "room", "id": activeRoomID},
		},
		{
			name:   "departed_room_target",
			source: map[string]any{"kind": "room", "id": activeRoomID},
			target: map[string]any{"kind": "room", "id": departedRoomID},
		},
		{
			name:   "departed_private_agent_target",
			source: map[string]any{"kind": "room", "id": activeRoomID},
			target: map[string]any{"kind": "agent", "id": privateAgentID},
		},
	}
	for _, wc := range wireCases {
		st, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/ops-canvas/handoff-wires", map[string]any{
			"operationId":           "p1-5-wire-" + wc.name + "-" + suffix,
			"source":                wc.source,
			"target":                wc.target,
			"trigger":               "on_complete",
			"handoffPromptTemplate": "Summarize result",
		}, "")
		assertHumanBlocked(t, "handoff wire "+wc.name, st, body)
	}

	// 3. Zone creation binding departedRoomID or privateAgentID fails closed.
	st, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/ops-canvas/zones", map[string]any{
		"operationId":   "p1-5-zone-room-" + suffix,
		"title":         "Departed Room Zone",
		"color":         "#3B82F6",
		"memberRoomIds": []string{departedRoomID},
	}, "")
	assertHumanBlocked(t, "zone binding departed room", st, body)

	st, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/ops-canvas/zones", map[string]any{
		"operationId":    "p1-5-zone-agent-" + suffix,
		"title":          "Departed Private Agent Zone",
		"color":          "#3B82F6",
		"memberAgentIds": []string{privateAgentID},
	}, "")
	assertHumanBlocked(t, "zone binding room-only private agent", st, body)

	// Benign control: Bob can still bind activeRoomID and workspaceAgentID in a Zone.
	if st, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/ops-canvas/zones", map[string]any{
		"operationId":    "p1-5-zone-ok-" + suffix,
		"title":          "Active Room Zone",
		"color":          "#3B82F6",
		"memberRoomIds":  []string{activeRoomID},
		"memberAgentIds": []string{workspaceAgentID},
	}, ""); st != http.StatusCreated {
		t.Fatalf("benign active Zone creation failed: %d %s", st, body)
	}

	// 4. Direct OpsCanvas Service verification for suspended enterprise member (both
	//    actor_id populated and actor_id NULL) and live AuthorizeHandoffEndpoints.
	ocSvc := opscanvas.New(opscanvas.Config{
		Pool:     env.pool,
		DataRoot: t.TempDir(),
	})
	bobScope := opscanvas.Scope{
		TenantID:     acmeTenant,
		AccountID:    "account_bob",
		HumanActorID: "actor_acme_bob",
	}
	aliceScope := opscanvas.Scope{
		TenantID:     acmeTenant,
		AccountID:    "account_alice",
		HumanActorID: "actor_acme_alice",
	}

	for _, tc := range []struct {
		name         string
		clearActorID bool
	}{
		{"suspended_actor_id", false},
		{"suspended_null_actor_id", true},
	} {
		setSec3450EnterpriseStatus(t, env, bobMemID, "suspended", tc.clearActorID)
		snap, err := ocSvc.GetSnapshot(ctx, bobScope)
		if err != nil {
			t.Fatalf("%s: GetSnapshot error: %v", tc.name, err)
		}
		if len(snap.Nodes) != 0 {
			t.Errorf("%s: suspended enterprise member snapshot leaked %d nodes: %+v", tc.name, len(snap.Nodes), snap.Nodes)
		}
		if _, err := ocSvc.CreateHandoffWire(ctx, bobScope, opscanvas.CreateHandoffWireInput{
			OperationID:           "p1-5-susp-wire-" + tc.name + "-" + suffix,
			Source:                opscanvas.HandoffEndpoint{Kind: opscanvas.HandoffEndpointKindRoom, ID: activeRoomID},
			Target:                opscanvas.HandoffEndpoint{Kind: opscanvas.HandoffEndpointKindAgent, ID: workspaceAgentID},
			Trigger:               opscanvas.HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Should fail",
		}); err == nil {
			t.Errorf("%s: expected suspended member CreateHandoffWire to fail", tc.name)
		}
	}

	// Benign control: active owner Alice still sees all rooms and agents.
	aliceSnap, err := ocSvc.GetSnapshot(ctx, aliceScope)
	if err != nil {
		t.Fatalf("active Alice GetSnapshot: %v", err)
	}
	aliceIDs := make(map[string]bool, len(aliceSnap.Nodes))
	for _, n := range aliceSnap.Nodes {
		aliceIDs[n.ID] = true
	}
	for _, want := range []string{
		opscanvas.RoomNodeID(departedRoomID),
		opscanvas.RoomNodeID(activeRoomID),
		opscanvas.AgentNodeID(privateAgentID),
		opscanvas.AgentNodeID(workspaceAgentID),
	} {
		if !aliceIDs[want] {
			t.Errorf("active Alice snapshot missing expected node %s", want)
		}
	}
}

// TestSecurity3558PG17ExplainZeroTempSpillAllModifiedQueries verifies
// EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) across all modified and added SQL
// queries in #3558 under force_custom_plan, force_generic_plan, and warmed
// auto plan modes, asserting Temp Read Blocks == 0 and Temp Written Blocks == 0.
func TestSecurity3558PG17ExplainZeroTempSpillAllModifiedQueries(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	_, _, _ = seedSec3450EnterpriseOrg(t, env, "ex3558-"+suffix)
	bobAMID, bobMgmtID, _ := seedSec3558AnotherMe(t, env, "actor_acme_bob", "ex3558-"+suffix)

	roomID := createPrivateRoom(t, env, alice, "EX3558 Room "+suffix, "ex3558-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, bobAMID, "member"); code != http.StatusOK {
		t.Fatalf("add Bob AnotherMe: %d %s", code, body)
	}

	env.createMessage(alice, roomID, "EX3558 thread root "+suffix, "ex3558-th-root-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_ex3558_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+threadID+"/documents", map[string]any{}, "ex3558-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create thread doc: %d %s", st, raw)
	}
	var doc roomDocumentResponse
	decode(t, raw, &doc)

	// Run RevokeEnterpriseMemberDocumentAccessTx inside a rolled-back tx to confirm
	// zero-error execution of the live helper against PG17 schema before EXPLAIN.
	if tx, err := env.pool.Begin(ctx); err != nil {
		t.Fatalf("begin smoke tx: %v", err)
	} else {
		if err := document.RevokeEnterpriseMemberDocumentAccessTx(ctx, tx, acmeTenant, "account_bob", "actor_acme_bob", "account_alice"); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatalf("RevokeEnterpriseMemberDocumentAccessTx smoke: %v", err)
		}
		_ = tx.Rollback(ctx)
	}

	if _, err := env.pool.Exec(ctx, `ANALYZE`); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}

	getRoomAgentAuthSQL := loadSlice2CompiledSQLCConst(t, "room_agent.sql.go", "getRoomAgentMessageAuthority")
	getSendThreadSQL := loadSlice2CompiledSQLCConst(t, "agent_send_message.sql.go", "getAgentSendMessageThreadRoom")

	type explainCase struct {
		name string
		sql  string
		args string
	}
	cases := []explainCase{
		{
			name: "LockRoomScopeBoundDocuments",
			sql: `SELECT document.id
				FROM documents document
				WHERE document.tenant_id = $1
				  AND document.status = 'active'
				  AND document.id IN (
				      SELECT binding.document_id
				      FROM rooms room
				      JOIN document_context_bindings binding
				        ON binding.room_id = room.id
				       AND binding.tenant_id = room.tenant_id
				       AND binding.binding_kind = 'room'
				       AND binding.status = 'active'
				      WHERE room.tenant_id = $1
				        AND (room.id = ANY($2::text[]) OR room.parent_room_id = ANY($2::text[]))
				  )
				ORDER BY document.id
				FOR KEY SHARE OF document`,
			args: fmt.Sprintf("'%s',ARRAY['%s']::text[]", acmeTenant, roomID),
		},
		{
			name: "listAccessibleDocumentActorPairsTx",
			sql: `WITH RECURSIVE target_actors AS MATERIALIZED (
				SELECT actor_id FROM unnest($2::text[]) AS t(actor_id)
			),
			member_rooms AS (
				SELECT rm.room_id AS id, rm.tenant_id, rm.actor_id, 0 AS depth, ARRAY[rm.room_id] AS visited
				FROM target_actors ta
				JOIN active_room_members rm ON rm.actor_id = ta.actor_id AND rm.tenant_id = $1
				JOIN rooms root_room ON root_room.id = rm.room_id AND root_room.tenant_id = $1 AND root_room.deleted_at IS NULL
				UNION ALL
				SELECT child.id, child.tenant_id, mr.actor_id, mr.depth + 1, mr.visited || child.id
				FROM member_rooms mr
				JOIN rooms child ON child.parent_room_id = mr.id AND child.tenant_id = mr.tenant_id AND child.deleted_at IS NULL
				WHERE mr.depth < 16 AND NOT (child.id = ANY(mr.visited))
			),
			accessible_pairs AS (
				SELECT d.id AS document_id, ta.actor_id FROM target_actors ta
				JOIN documents d ON d.owner_actor_id = ta.actor_id AND d.tenant_id = $1 AND d.status = 'active'
				UNION
				SELECT c.document_id, c.target_actor_id AS actor_id FROM target_actors ta
				JOIN document_direct_collaborators c ON c.target_actor_id = ta.actor_id AND c.tenant_id = $1 AND c.status = 'active'
				JOIN documents d ON d.id = c.document_id AND d.tenant_id = $1 AND d.status = 'active'
				UNION
				SELECT b.document_id, mr.actor_id FROM member_rooms mr
				JOIN document_context_bindings b ON b.room_id = mr.id AND b.tenant_id = $1 AND b.binding_kind = 'room' AND b.status = 'active'
				JOIN documents d ON d.id = b.document_id AND d.tenant_id = $1 AND d.status = 'active'
				UNION
				SELECT b.document_id, w.owner_actor_id AS actor_id FROM target_actors ta
				JOIN personal_wikis w ON w.owner_actor_id = ta.actor_id AND w.tenant_id = $1 AND w.deleted_at IS NULL
				JOIN document_context_bindings b ON b.wiki_id = w.id AND b.tenant_id = $1 AND b.binding_kind IN ('wiki_source', 'wiki_page') AND b.status = 'active'
				JOIN documents d ON d.id = b.document_id AND d.tenant_id = $1 AND d.status = 'active'
			)
			SELECT document_id, actor_id FROM accessible_pairs ORDER BY document_id ASC, actor_id ASC`,
			args: fmt.Sprintf("'%s',ARRAY['actor_acme_bob','%s']::text[]", acmeTenant, bobAMID),
		},
		{
			name: "invalidateBindingAccess_child_thread",
			sql: `WITH RECURSIVE room_chain AS (
				SELECT r.id, r.tenant_id, r.parent_room_id, r.deletion_started_at, 0 AS depth, ARRAY[r.id] AS visited
				FROM rooms r WHERE $4='room' AND r.id=$3 AND r.tenant_id=$2
				UNION ALL
				SELECT parent.id, parent.tenant_id, parent.parent_room_id, parent.deletion_started_at, c.depth+1, c.visited || parent.id
				FROM room_chain c
				JOIN rooms parent ON parent.id=c.parent_room_id AND parent.tenant_id=c.tenant_id AND parent.deleted_at IS NULL
				WHERE c.parent_room_id IS NOT NULL AND c.depth < 16 AND NOT (parent.id = ANY(c.visited))
			),
			membership_room AS (
				SELECT id AS room_id, tenant_id FROM room_chain WHERE parent_room_id IS NULL AND deletion_started_at IS NULL LIMIT 1
			),
			sources AS (
				SELECT owner_actor_id AS actor_id FROM documents WHERE id=$1 AND tenant_id=$2
				UNION
				SELECT member.actor_id FROM membership_room mr
				JOIN active_room_members member ON member.room_id=mr.room_id AND member.tenant_id=mr.tenant_id
			)
			SELECT DISTINCT sources.actor_id, sources.actor_id=document.owner_actor_id
			FROM documents document JOIN sources ON true
			WHERE document.id=$1 AND document.tenant_id=$2 AND document.status='active'
			ORDER BY sources.actor_id`,
			args: fmt.Sprintf("'%s','%s','%s','room'", doc.ID, acmeTenant, threadID),
		},
		{
			name: "GetRoomAgentMessageAuthority",
			sql:  getRoomAgentAuthSQL,
			args: fmt.Sprintf("'%s','%s'", roomID, bobMgmtID),
		},
		{
			name: "GetAgentSendMessageThreadRoom",
			sql:  getSendThreadSQL,
			args: fmt.Sprintf("'%s','%s','%s'", threadID, acmeTenant, bobAMID),
		},
		{
			name: "agentauth_room_case",
			sql: `SELECT room.id
				FROM rooms room
				JOIN rooms access_room
				  ON access_room.id=COALESCE(room.parent_room_id, room.id)
				 AND access_room.tenant_id=room.tenant_id
				 AND access_room.parent_room_id IS NULL
				 AND access_room.deleted_at IS NULL
				 AND access_room.deletion_started_at IS NULL
				JOIN active_room_members member
				  ON member.room_id=access_room.id AND member.tenant_id=room.tenant_id AND member.actor_id=$3
				JOIN agent_registrations reg
				  ON reg.actor_id=$3 AND reg.tenant_id=$2 AND reg.status='active'
				WHERE room.id=$1 AND room.tenant_id=$2 AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
				  AND room_actor_participating(access_room.id, $3)
				  AND (reg.agent_type <> 'anotherme' OR (reg.represented_human_actor_id IS NOT NULL
				      AND EXISTS (SELECT 1 FROM active_room_members owner_member WHERE owner_member.room_id=access_room.id AND owner_member.tenant_id=$2 AND owner_member.actor_id=reg.represented_human_actor_id)
				      AND room_actor_participating(access_room.id, reg.represented_human_actor_id)))`,
			args: fmt.Sprintf("'%s','%s','%s'", roomID, acmeTenant, bobAMID),
		},
		{
			name: "lockPublicationRoom",
			sql: `SELECT room.id
				FROM rooms room
				JOIN rooms access_room
				  ON access_room.id=COALESCE(room.parent_room_id, room.id)
				 AND access_room.tenant_id=room.tenant_id
				 AND access_room.parent_room_id IS NULL
				 AND access_room.deleted_at IS NULL
				 AND access_room.deletion_started_at IS NULL
				JOIN room_members member
				  ON member.room_id=access_room.id AND member.tenant_id=room.tenant_id AND member.actor_id=$3
				JOIN agent_registrations reg
				  ON reg.actor_id=$3 AND reg.tenant_id=$2 AND reg.status='active'
				WHERE room.id=$1 AND room.tenant_id=$2 AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
				  AND room_actor_participating(access_room.id, $3)
				  AND (reg.agent_type <> 'anotherme' OR (reg.represented_human_actor_id IS NOT NULL
				      AND EXISTS (SELECT 1 FROM active_room_members owner_member WHERE owner_member.room_id=access_room.id AND owner_member.tenant_id=$2 AND owner_member.actor_id=reg.represented_human_actor_id)
				      AND room_actor_participating(access_room.id, reg.represented_human_actor_id)))
				FOR SHARE OF room,member`,
			args: fmt.Sprintf("'%s','%s','%s'", roomID, acmeTenant, bobAMID),
		},
		{
			name: "createAgentMessageAttachmentWithIdentityTx",
			sql: `SELECT EXISTS(
				SELECT 1 FROM actors agent
				JOIN agent_registrations registration
				  ON registration.actor_id=agent.id AND registration.tenant_id=agent.tenant_id AND registration.status='active'
				JOIN rooms room
				  ON room.id=$3 AND room.tenant_id=agent.tenant_id AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
				JOIN rooms access_room
				  ON access_room.id=COALESCE(room.parent_room_id, room.id)
				 AND access_room.tenant_id=room.tenant_id AND access_room.parent_room_id IS NULL
				 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
				JOIN active_room_members agent_member
				  ON agent_member.room_id=access_room.id AND agent_member.tenant_id=room.tenant_id AND agent_member.actor_id=agent.id
				WHERE agent.id=$1 AND agent.tenant_id=$2 AND agent.kind='agent'
				  AND room_actor_participating(access_room.id, agent.id)
				  AND (registration.agent_type <> 'anotherme' OR (registration.represented_human_actor_id IS NOT NULL
				      AND EXISTS (SELECT 1 FROM active_room_members owner_member WHERE owner_member.room_id=access_room.id AND owner_member.tenant_id=room.tenant_id AND owner_member.actor_id=registration.represented_human_actor_id)
				      AND room_actor_participating(access_room.id, registration.represented_human_actor_id)))
			)`,
			args: fmt.Sprintf("'%s','%s','%s'", bobAMID, acmeTenant, roomID),
		},
		{
			name: "opscanvas_loadRooms",
			sql: `SELECT rm.id
				FROM rooms rm
				JOIN actors caller ON caller.tenant_id=rm.tenant_id AND caller.id=$3 AND caller.account_id=$2 AND caller.kind='human'
				JOIN rooms access_room ON access_room.id=COALESCE(rm.parent_room_id, rm.id)
				 AND access_room.tenant_id=rm.tenant_id AND access_room.parent_room_id IS NULL
				 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
				JOIN active_room_members membership ON membership.room_id=access_room.id AND membership.tenant_id=rm.tenant_id AND membership.actor_id=caller.id
				WHERE rm.tenant_id=$1 AND rm.deleted_at IS NULL AND rm.deletion_started_at IS NULL
				  AND room_actor_participating(access_room.id, caller.id)
				  AND NOT EXISTS (SELECT 1 FROM enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND em.actor_id=caller.id AND em.status <> 'active')
				  AND NOT EXISTS (SELECT 1 FROM enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND caller.account_id IS NOT NULL AND em.account_id=caller.account_id AND em.status <> 'active')
				ORDER BY rm.updated_at DESC, rm.id ASC LIMIT $4`,
			args: fmt.Sprintf("'%s','account_bob','actor_acme_bob',250", acmeTenant),
		},
		{
			name: "opscanvas_loadAgents",
			sql: `SELECT reg.actor_id
				FROM agent_registrations reg
				JOIN actors agent ON agent.id=reg.actor_id AND agent.tenant_id=reg.tenant_id
				JOIN actors caller ON caller.tenant_id=reg.tenant_id AND caller.id=$3 AND caller.account_id=$2 AND caller.kind='human'
				WHERE reg.tenant_id=$1 AND reg.status='active'
				  AND NOT EXISTS (SELECT 1 FROM enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND em.actor_id=caller.id AND em.status <> 'active')
				  AND NOT EXISTS (SELECT 1 FROM enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND caller.account_id IS NOT NULL AND em.account_id=caller.account_id AND em.status <> 'active')
				  AND (reg.visibility_scope='workspace' OR reg.created_by_actor_id=caller.id
				      OR EXISTS (
				          SELECT 1 FROM active_room_members cm
				          JOIN rooms sr ON sr.id=cm.room_id AND sr.tenant_id=reg.tenant_id AND sr.parent_room_id IS NULL AND sr.deleted_at IS NULL AND sr.deletion_started_at IS NULL
				          JOIN active_room_members am ON am.room_id=sr.id AND am.tenant_id=reg.tenant_id AND am.actor_id=reg.actor_id
				          WHERE cm.actor_id=caller.id AND cm.tenant_id=reg.tenant_id
				            AND room_actor_participating(sr.id, caller.id) AND room_actor_participating(sr.id, reg.actor_id)
				      ))
				ORDER BY reg.created_at ASC, reg.actor_id ASC LIMIT $4`,
			args: fmt.Sprintf("'%s','account_bob','actor_acme_bob',200", acmeTenant),
		},
		{
			name: "opscanvas_authorizeRoomsByID",
			sql: `SELECT rm.id
				FROM rooms rm
				JOIN actors caller ON caller.tenant_id=rm.tenant_id AND caller.id=$3 AND caller.account_id=$2 AND caller.kind='human'
				JOIN rooms access_room ON access_room.id=COALESCE(rm.parent_room_id, rm.id)
				 AND access_room.tenant_id=rm.tenant_id AND access_room.parent_room_id IS NULL
				 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
				JOIN active_room_members membership ON membership.room_id=access_room.id AND membership.tenant_id=rm.tenant_id AND membership.actor_id=caller.id
				WHERE rm.tenant_id=$1 AND rm.id=ANY($4::text[]) AND rm.deleted_at IS NULL AND rm.deletion_started_at IS NULL
				  AND room_actor_participating(access_room.id, caller.id)
				  AND NOT EXISTS (SELECT 1 FROM enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND em.actor_id=caller.id AND em.status <> 'active')`,
			args: fmt.Sprintf("'%s','account_bob','actor_acme_bob',ARRAY['%s']::text[]", acmeTenant, roomID),
		},
		{
			name: "opscanvas_authorizeAgentsByID",
			sql: `SELECT reg.actor_id
				FROM agent_registrations reg
				JOIN actors agent ON agent.id=reg.actor_id AND agent.tenant_id=reg.tenant_id
				JOIN actors caller ON caller.tenant_id=reg.tenant_id AND caller.id=$3 AND caller.account_id=$2 AND caller.kind='human'
				WHERE reg.tenant_id=$1 AND reg.actor_id=ANY($4::text[]) AND reg.status='active'
				  AND NOT EXISTS (SELECT 1 FROM enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND em.actor_id=caller.id AND em.status <> 'active')
				  AND (reg.visibility_scope='workspace' OR reg.created_by_actor_id=caller.id
				      OR EXISTS (
				          SELECT 1 FROM active_room_members cm
				          JOIN rooms sr ON sr.id=cm.room_id AND sr.tenant_id=reg.tenant_id AND sr.parent_room_id IS NULL AND sr.deleted_at IS NULL AND sr.deletion_started_at IS NULL
				          JOIN active_room_members am ON am.room_id=sr.id AND am.tenant_id=reg.tenant_id AND am.actor_id=reg.actor_id
				          WHERE cm.actor_id=caller.id AND cm.tenant_id=reg.tenant_id
				            AND room_actor_participating(sr.id, caller.id) AND room_actor_participating(sr.id, reg.actor_id)
				      ))`,
			args: fmt.Sprintf("'%s','account_bob','actor_acme_bob',ARRAY['%s']::text[]", acmeTenant, bobAMID),
		},
	}

	modes := []struct {
		name    string
		mode    string
		warmups int
	}{
		{"force_custom", "force_custom_plan", 0},
		{"force_generic", "force_generic_plan", 0},
		{"auto_warm", "auto", 7},
	}

	var checkTempSpills func(plan map[string]any) (int64, int64)
	checkTempSpills = func(plan map[string]any) (int64, int64) {
		var tr, tw int64
		if v, ok := plan["Temp Read Blocks"].(float64); ok {
			tr += int64(v)
		}
		if v, ok := plan["Temp Written Blocks"].(float64); ok {
			tw += int64(v)
		}
		if sub, ok := plan["Plans"].([]any); ok {
			for _, child := range sub {
				if cm, ok := child.(map[string]any); ok {
					cr, cw := checkTempSpills(cm)
					tr += cr
					tw += cw
				}
			}
		}
		return tr, tw
	}

	conn, err := env.pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire explain conn: %v", err)
	}
	defer conn.Release()

	for i, tc := range cases {
		for j, pm := range modes {
			stmt := fmt.Sprintf("s3558_ex_%d_%d", i, j)
			if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+pm.mode, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("SET plan_cache_mode: %v", err)
			}
			if _, err := conn.Exec(ctx, "PREPARE "+stmt+" AS "+tc.sql, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("PREPARE %s (%s): %v", tc.name, pm.mode, err)
			}
			execSQL := "EXECUTE " + stmt + "(" + tc.args + ")"
			for w := 0; w < pm.warmups; w++ {
				rows, qErr := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
				if qErr != nil {
					t.Fatalf("warmup %s (%s): %v", tc.name, pm.mode, qErr)
				}
				for rows.Next() {
				}
				rows.Close()
			}
			var raw []byte
			if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
				t.Fatalf("EXPLAIN %s (%s): %v", tc.name, pm.mode, err)
			}
			_, _ = conn.Exec(ctx, "DEALLOCATE "+stmt, pgx.QueryExecModeSimpleProtocol)

			var parsed []map[string]any
			if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed) == 0 {
				t.Fatalf("parse EXPLAIN JSON %s (%s): %v", tc.name, pm.mode, err)
			}
			rootPlan, _ := parsed[0]["Plan"].(map[string]any)
			tr, tw := checkTempSpills(rootPlan)
			if tr != 0 || tw != 0 {
				t.Errorf("%s (%s) temp spills read=%d written=%d want 0/0\nplan=%s", tc.name, pm.mode, tr, tw, string(raw))
			}
		}
	}
}
