package integration_test

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
)

func uploadAndBindPlainTextDoc3713(
	t *testing.T,
	env *testEnv,
	client *http.Client,
	roomID, keyPrefix string,
) string {
	t.Helper()
	fields := map[string]string{
		"filename":              keyPrefix + ".txt",
		"representation_format": "plain_text",
		"media_type":            "text/plain",
	}
	st, _, raw := requestUnifiedDocumentUpload(t, env, client, "up-"+keyPrefix, fields, keyPrefix+".txt", []byte("body "+keyPrefix))
	if st != http.StatusCreated {
		t.Fatalf("upload plain-text doc %s: status=%d body=%s", keyPrefix, st, raw)
	}
	var uploaded struct {
		ID string `json:"id"`
	}
	decode(t, raw, &uploaded)
	if uploaded.ID == "" {
		t.Fatalf("uploaded doc %s missing ID: %s", keyPrefix, raw)
	}
	bindSt, _, bindBody := env.request(client, http.MethodPut, "/v0/rooms/"+roomID+"/documents/"+uploaded.ID, nil, "")
	if bindSt != http.StatusOK && bindSt != http.StatusCreated {
		t.Fatalf("bind doc %s to room %s: status=%d body=%s", uploaded.ID, roomID, bindSt, bindBody)
	}
	return uploaded.ID
}

// TestSecurity3713F1PutRoomMemberVsUpdateMetadataTrashNoDeadlock hammers
// concurrent PutRoomMember against Document UpdateMetadata and Trash across
// 64 rounds, asserting zero PG17 SQLSTATE 40P01 deadlocks and zero HTTP 500s.
func TestSecurity3713F1PutRoomMemberVsUpdateMetadataTrashNoDeadlock(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	_ = seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := createPrivateRoom(t, env, alice, "F1 Deadlock Room "+suffix, "f1-room-"+suffix)
	metaDocID := uploadAndBindPlainTextDoc3713(t, env, alice, roomID, "f1-meta-"+suffix)

	deadlocksBefore := currentDatabaseDeadlocks3511(t, env)
	var http500Count atomic.Int64
	var putOKCount atomic.Int64
	var patchOKCount atomic.Int64
	var trashOKCount atomic.Int64

	for round := 0; round < 64; round++ {
		tag := fmt.Sprintf("f1-r%d-%s", round, suffix)
		trashDocID := uploadAndBindPlainTextDoc3713(t, env, alice, roomID, tag)

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member")
			if code == http.StatusOK {
				putOKCount.Add(1)
			} else if code >= 500 {
				http500Count.Add(1)
				t.Errorf("PutRoomMember(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			code, _, body := env.request(alice, http.MethodPatch, "/v0/documents/"+metaDocID, map[string]any{
				"title": fmt.Sprintf("F1 Meta Title %d %s", round, suffix),
			}, "")
			if code == http.StatusOK {
				patchOKCount.Add(1)
			} else if code >= 500 || code == http.StatusBadRequest {
				if code >= 500 {
					http500Count.Add(1)
				}
				t.Errorf("UpdateMetadata(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			code, _, body := env.request(alice, http.MethodDelete, "/v0/documents/"+trashDocID, nil, "")
			if code == http.StatusOK || code == http.StatusNoContent {
				trashOKCount.Add(1)
			} else if code >= 500 || code == http.StatusBadRequest {
				if code >= 500 {
					http500Count.Add(1)
				}
				t.Errorf("Trash(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		close(start)
		wg.Wait()

		code, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID+"/members/actor_acme_bob", nil, "")
		if code != http.StatusNoContent {
			t.Fatalf("cleanup DeleteRoomMember(%s): %d %s", tag, code, body)
		}
	}

	deadlocksAfter := currentDatabaseDeadlocks3511(t, env)
	if got := http500Count.Load(); got != 0 {
		t.Fatalf("F1 storm expected 0 HTTP 500s, got %d", got)
	}
	if putOKCount.Load() != 64 || patchOKCount.Load() == 0 || trashOKCount.Load() == 0 {
		t.Fatalf("F1 storm insufficient real writes: put=%d patch=%d trash=%d", putOKCount.Load(), patchOKCount.Load(), trashOKCount.Load())
	}
	if delta := deadlocksAfter - deadlocksBefore; delta != 0 {
		t.Fatalf("F1 storm pg_stat_database.deadlocks delta=%d (before=%d after=%d), want 0", delta, deadlocksBefore, deadlocksAfter)
	}
}

// TestSecurity3713F2RemoveFromRoomVsUpdateMetadataTrashNoDeadlock hammers
// concurrent RemoveFromRoom against UpdateMetadata and Trash on the exact same
// Document across 64 rounds, asserting zero PG17 SQLSTATE 40P01 deadlocks and
// zero HTTP 500s.
func TestSecurity3713F2RemoveFromRoomVsUpdateMetadataTrashNoDeadlock(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := createPrivateRoom(t, env, alice, "F2 Deadlock Room "+suffix, "f2-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}

	deadlocksBefore := currentDatabaseDeadlocks3511(t, env)
	var http500Count atomic.Int64
	var removeOKCount atomic.Int64
	var patchOKCount atomic.Int64
	var trashOKCount atomic.Int64

	for round := 0; round < 64; round++ {
		tag := fmt.Sprintf("f2-r%d-%s", round, suffix)
		docID := uploadAndBindPlainTextDoc3713(t, env, alice, roomID, tag)

		var bindingVersion int64
		if err := env.pool.QueryRow(ctx, `
			SELECT access_epoch
			FROM document_context_bindings
			WHERE document_id=$1 AND binding_kind='room' AND room_id=$2 AND status='active'`,
			docID, roomID).Scan(&bindingVersion); err != nil {
			t.Fatalf("lookup binding version(%s): %v", tag, err)
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			code, _, body := env.request(alice, http.MethodPost, "/v0/documents/"+docID+"/room-bindings/"+roomID+"/remove", map[string]any{
				"expected_version": bindingVersion,
			}, "")
			if code == http.StatusOK {
				removeOKCount.Add(1)
			} else if code >= 500 || code == http.StatusBadRequest {
				if code >= 500 {
					http500Count.Add(1)
				}
				t.Errorf("RemoveFromRoom(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			code, _, body := env.request(alice, http.MethodPatch, "/v0/documents/"+docID, map[string]any{
				"title": fmt.Sprintf("F2 Renamed %d %s", round, suffix),
			}, "")
			if code == http.StatusOK {
				patchOKCount.Add(1)
			} else if code >= 500 || code == http.StatusBadRequest {
				if code >= 500 {
					http500Count.Add(1)
				}
				t.Errorf("UpdateMetadata(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			code, _, body := env.request(alice, http.MethodDelete, "/v0/documents/"+docID, nil, "")
			if code == http.StatusOK || code == http.StatusNoContent {
				trashOKCount.Add(1)
			} else if code >= 500 || code == http.StatusBadRequest {
				if code >= 500 {
					http500Count.Add(1)
				}
				t.Errorf("Trash(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		close(start)
		wg.Wait()
	}

	deadlocksAfter := currentDatabaseDeadlocks3511(t, env)
	if got := http500Count.Load(); got != 0 {
		t.Fatalf("F2 storm expected 0 HTTP 500s, got %d", got)
	}
	if removeOKCount.Load()+patchOKCount.Load()+trashOKCount.Load() == 0 {
		t.Fatalf("F2 storm produced zero real writes")
	}
	if delta := deadlocksAfter - deadlocksBefore; delta != 0 {
		t.Fatalf("F2 storm pg_stat_database.deadlocks delta=%d (before=%d after=%d), want 0", delta, deadlocksBefore, deadlocksAfter)
	}
}

// TestSecurity3713F3DeleteRoomVsUpdateMetadataTrashCreateThreadNoDeadlock
// hammers concurrent DeleteRoom against UpdateMetadata, Trash, and valid HTTP
// 201 CreateThread across 64 rounds, asserting zero PG17 SQLSTATE 40P01
// deadlocks, zero HTTP 400s, zero HTTP 500s, and a strong count of real HTTP
// 201 CreateThread commits racing DeleteRoomInTx.
func TestSecurity3713F3DeleteRoomVsUpdateMetadataTrashCreateThreadNoDeadlock(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	deadlocksBefore := currentDatabaseDeadlocks3511(t, env)
	var http400Count atomic.Int64
	var http500Count atomic.Int64
	var deleteRoomOKCount atomic.Int64
	var primingCreatedCount atomic.Int64
	var commentCreatedCount atomic.Int64
	var commentNotFoundCount atomic.Int64

	// Verify baseline CreateThread as Room member Bob returns HTTP 201 with
	// this exact payload so concurrent rounds truly exercise CommentService
	// lock acquisition (rooms -> documents -> lock_document_event_scopes) and
	// fail with 404 NOT_FOUND (never 400 INVALID_REQUEST) if DeleteRoom wins.
	baselineRoomID := createPrivateRoom(t, env, alice, "F3 Baseline "+suffix, "f3-base-"+suffix)
	if code, body := putRoomMember(t, env, alice, baselineRoomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob to F3 baseline room: %d %s", code, body)
	}
	stBase, _, rawBase := env.request(alice, http.MethodPost, "/v0/rooms/"+baselineRoomID+"/documents", map[string]any{}, "f3-base-doc-"+suffix)
	if stBase != http.StatusCreated {
		t.Fatalf("create F3 baseline doc: %d %s", stBase, rawBase)
	}
	var baseDoc roomDocumentResponse
	decode(t, rawBase, &baseDoc)
	baseCode, _, baseBody := env.request(bob, http.MethodPost, "/v0/documents/"+baseDoc.ID+"/comment-threads", map[string]any{
		"current_context": map[string]any{"binding_kind": "room", "context_id": baselineRoomID},
		"anchor": map[string]any{
			"quoted_text":    "f3 baseline probe",
			"block_id":       "blk-base-" + suffix,
			"context_before": "",
			"context_after":  "",
		},
		"initial_comment": map[string]any{
			"segments": []map[string]any{{"type": "text", "content": "f3 baseline comment"}},
		},
	}, "f3-base-cm-"+suffix)
	if baseCode != http.StatusCreated {
		t.Fatalf("baseline CreateThread expected HTTP 201, got %d: %s", baseCode, baseBody)
	}

	recordCreateThreadOutcome := func(label string, code int, body []byte, isPriming bool) {
		switch {
		case code == http.StatusCreated:
			if isPriming {
				primingCreatedCount.Add(1)
			} else {
				commentCreatedCount.Add(1)
			}
		case code == http.StatusNotFound:
			var errResp struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(body, &errResp); err != nil || errResp.Error.Code != "NOT_FOUND" {
				t.Errorf("CreateThread(%s) HTTP 404 unexpected error payload: %s", label, body)
				return
			}
			commentNotFoundCount.Add(1)
		case code == http.StatusBadRequest:
			http400Count.Add(1)
			t.Errorf("CreateThread(%s) returned unexpected HTTP 400: %s", label, body)
		case code >= 500:
			http500Count.Add(1)
			t.Errorf("CreateThread(%s) returned HTTP %d: %s", label, code, body)
		default:
			t.Errorf("CreateThread(%s) returned unexpected HTTP %d: %s", label, code, body)
		}
	}

	for round := 0; round < 64; round++ {
		tag := fmt.Sprintf("f3-r%d-%s", round, suffix)
		roomID := createPrivateRoom(t, env, alice, "F3 Room "+tag, "f3-room-"+tag)
		if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
			t.Fatalf("add Bob(%s): %d %s", tag, code, body)
		}
		metaDocID := uploadAndBindPlainTextDoc3713(t, env, alice, roomID, tag+"-meta")
		trashDocID := uploadAndBindPlainTextDoc3713(t, env, alice, roomID, tag+"-trash")

		st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "f3-native-"+tag)
		if st != http.StatusCreated {
			t.Fatalf("create native doc(%s): %d %s", tag, st, raw)
		}
		var nativeDoc roomDocumentResponse
		decode(t, raw, &nativeDoc)

		// Fire two concurrent Bob CreateThread requests on the same Room lock
		// first; the instant the winner commits and closes deleteGate, the
		// queued second CreateThread is in-flight on LockTenantDeliveryRooms /
		// documents FOR KEY SHARE right as DeleteRoom, UpdateMetadata, Trash,
		// and a third CreateThread collide with it inside PostgreSQL.
		start := make(chan struct{})
		deleteGate := make(chan struct{})
		var triggerDelete sync.Once
		var ready sync.WaitGroup
		var wg sync.WaitGroup
		ready.Add(6)
		wg.Add(6)

		for worker := 0; worker < 2; worker++ {
			wTag := fmt.Sprintf("%s-w%d", tag, worker)
			go func() {
				defer wg.Done()
				defer triggerDelete.Do(func() { close(deleteGate) })
				ready.Done()
				<-start
				code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+nativeDoc.ID+"/comment-threads", map[string]any{
					"current_context": map[string]any{"binding_kind": "room", "context_id": roomID},
					"anchor": map[string]any{
						"quoted_text":    "f3 lock order probe",
						"block_id":       "blk-" + wTag,
						"context_before": "",
						"context_after":  "",
					},
					"initial_comment": map[string]any{
						"segments": []map[string]any{{"type": "text", "content": "f3 comment " + wTag}},
					},
				}, "f3-cm-"+wTag)
				isPriming := false
				triggerDelete.Do(func() {
					isPriming = true
					close(deleteGate)
				})
				recordCreateThreadOutcome(wTag, code, body, isPriming)
			}()
		}

		go func() {
			defer wg.Done()
			ready.Done()
			<-deleteGate
			code, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID, nil, "")
			switch {
			case code == http.StatusNoContent || code == http.StatusOK:
				deleteRoomOKCount.Add(1)
			case code == http.StatusBadRequest:
				http400Count.Add(1)
				t.Errorf("DeleteRoom(%s) HTTP 400: %s", tag, body)
			case code >= 500:
				http500Count.Add(1)
				t.Errorf("DeleteRoom(%s) HTTP %d: %s", tag, code, body)
			default:
				t.Errorf("DeleteRoom(%s) unexpected HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			ready.Done()
			<-deleteGate
			code, _, body := env.request(alice, http.MethodPatch, "/v0/documents/"+metaDocID, map[string]any{
				"title": "F3 Renamed " + tag,
			}, "")
			if code >= 500 || code == http.StatusBadRequest {
				if code == http.StatusBadRequest {
					http400Count.Add(1)
				}
				if code >= 500 {
					http500Count.Add(1)
				}
				t.Errorf("UpdateMetadata(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			ready.Done()
			<-deleteGate
			code, _, body := env.request(alice, http.MethodDelete, "/v0/documents/"+trashDocID, nil, "")
			if code >= 500 || code == http.StatusBadRequest {
				if code == http.StatusBadRequest {
					http400Count.Add(1)
				}
				if code >= 500 {
					http500Count.Add(1)
				}
				t.Errorf("Trash(%s) HTTP %d: %s", tag, code, body)
			}
		}()
		go func() {
			defer wg.Done()
			ready.Done()
			<-deleteGate
			wTag := tag + "-w2"
			code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+nativeDoc.ID+"/comment-threads", map[string]any{
				"current_context": map[string]any{"binding_kind": "room", "context_id": roomID},
				"anchor": map[string]any{
					"quoted_text":    "f3 lock order probe",
					"block_id":       "blk-" + wTag,
					"context_before": "",
					"context_after":  "",
				},
				"initial_comment": map[string]any{
					"segments": []map[string]any{{"type": "text", "content": "f3 comment " + wTag}},
				},
			}, "f3-cm-"+wTag)
			recordCreateThreadOutcome(wTag, code, body, false)
		}()

		ready.Wait()
		close(start)
		wg.Wait()
	}

	deadlocksAfter := currentDatabaseDeadlocks3511(t, env)
	deadlocksDelta := deadlocksAfter - deadlocksBefore
	t.Logf("F3 storm completed 64 rounds: deleteRoomOK=%d commentCreated201=%d commentPriming201=%d commentNotFound404=%d http400=%d http500=%d deadlocksDelta=%d",
		deleteRoomOKCount.Load(), commentCreatedCount.Load(), primingCreatedCount.Load(), commentNotFoundCount.Load(), http400Count.Load(), http500Count.Load(), deadlocksDelta)
	if got := http400Count.Load(); got != 0 {
		t.Fatalf("F3 storm expected 0 HTTP 400s, got %d", got)
	}
	if got := http500Count.Load(); got != 0 {
		t.Fatalf("F3 storm expected 0 HTTP 500s, got %d", got)
	}
	if deleteRoomOKCount.Load() != 64 {
		t.Fatalf("F3 storm expected 64 DeleteRoom successes, got %d", deleteRoomOKCount.Load())
	}
	if got := primingCreatedCount.Load(); got != 64 {
		t.Fatalf("F3 storm expected 64 priming CreateThread HTTP 201s, got %d", got)
	}
	if total := commentCreatedCount.Load() + commentNotFoundCount.Load(); total != 128 {
		t.Fatalf("F3 storm expected 128 accounted concurrent CreateThread outcomes (201+404), got %d (201=%d 404=%d)",
			total, commentCreatedCount.Load(), commentNotFoundCount.Load())
	}
	if got := commentCreatedCount.Load(); got < 16 {
		t.Fatalf("F3 storm expected concurrent commentCreated201 >= 16 out of 64 rounds, got %d (commentNotFound404=%d)", got, commentNotFoundCount.Load())
	}
	if deadlocksDelta != 0 {
		t.Fatalf("F3 storm pg_stat_database.deadlocks delta=%d (before=%d after=%d), want 0", deadlocksDelta, deadlocksBefore, deadlocksAfter)
	}
}

// TestSecurity3713F6EnterpriseNullActorIDRevokesComputeAgentsAndHocuspocus
// verifies that when enterprise_memberships.actor_id IS NULL, BOTH
// UpdateMembershipTx(suspended) and OffboardMemberTx resolve the member's
// human actor(s) via account_id, bump local_computers.credential_generation,
// revoke agent_access_credentials, agent_run_tokens, and agent_registrations,
// bump document_permission_counts, and enqueue document.runtime_disconnect.
func TestSecurity3713F6EnterpriseNullActorIDRevokesComputeAgentsAndHocuspocus(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	orgID, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "f6-"+suffix)

	// Clear enterprise_memberships.actor_id to NULL for Bob.
	if _, err := env.pool.Exec(ctx, `UPDATE enterprise_memberships SET actor_id = NULL WHERE id = $1`, bobMemID); err != nil {
		t.Fatalf("clear Bob membership actor_id: %v", err)
	}

	roomID := createPrivateRoom(t, env, alice, "F6 Room "+suffix, "f6-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "f6-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create room doc: %d %s", st, raw)
	}
	var doc roomDocumentResponse
	decode(t, raw, &doc)
	if code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+doc.ID+"/collaboration-credentials", nil, ""); code != http.StatusOK && code != http.StatusCreated {
		t.Fatalf("pre-revoke Bob collab cred: %d %s", code, body)
	}

	seedBobComputeAndAgent := func(phase string) (compID, agentActorID, credID, runTokenJTI string) {
		t.Helper()
		compID = "comp_f6_" + phase + "_" + suffix
		agentActorID = "actor_f6_" + phase + "_" + suffix
		mgmtID := "mgmt-" + agentActorID
		credID = "cred_f6_" + phase + "_" + suffix
		runTokenJTI = "jti_f6_" + phase + "_" + suffix
		credHash := sha256.Sum256([]byte(credID))

		if _, err := env.pool.Exec(ctx, `
			INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at)
			VALUES ($1, 'Bob F6 Mac', 'online', $2, 'actor_acme_bob', now())`,
			compID, acmeTenant); err != nil {
			t.Fatalf("insert local_computer(%s): %v", phase, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO actors(id, tenant_id, kind, display_name, handle)
			VALUES ($1, $2, 'agent', 'Bob F6 Agent', $3)`,
			agentActorID, acmeTenant, "@"+agentActorID); err != nil {
			t.Fatalf("insert agent actor(%s): %v", phase, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, user_artifact_owner_actor_id, visibility_scope, agent_type,
				computer_id, local_runtime_type, workspace_grant_id
			) VALUES ($1, $2, $3, 'active', 'Assist', 'openai/gpt-5.4',
				'actor_acme_bob', 'actor_acme_bob', 'sponsor', 'general',
				$4, 'codex', 'grant_files')`,
			agentActorID, acmeTenant, mgmtID, compID); err != nil {
			t.Fatalf("insert agent registration(%s): %v", phase, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_access_credentials(id, token_hash, tenant_id, agent_actor_id, agent_management_id, label, expires_at)
			VALUES ($1, $2, $3, $4, $5, 'f6-cred', now() + interval '1 hour')`,
			credID, credHash[:], acmeTenant, agentActorID, mgmtID); err != nil {
			t.Fatalf("insert agent_access_credentials(%s): %v", phase, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_run_tokens(jti, tenant_id, agent_actor_id, agent_management_id, run_id, context_kind, context_id, assignment_revision, expires_at)
			VALUES ($1, $2, $3, $4, $5, 'room', $6, 1, now() + interval '15 minutes')`,
			runTokenJTI, acmeTenant, agentActorID, mgmtID, "run_"+phase+"_"+suffix, roomID); err != nil {
			t.Fatalf("insert agent_run_tokens(%s): %v", phase, err)
		}
		return compID, agentActorID, credID, runTokenJTI
	}

	assertAllRevoked := func(phase, compID, agentActorID, credID, runTokenJTI string, genBefore, permBefore int64, bobDiscBefore int) {
		t.Helper()
		var genAfter int64
		if err := env.pool.QueryRow(ctx, `SELECT credential_generation FROM local_computers WHERE computer_id=$1`, compID).Scan(&genAfter); err != nil {
			t.Fatalf("%s: query computer gen: %v", phase, err)
		}
		if genAfter <= genBefore {
			t.Errorf("%s: local_computers.credential_generation did not bump (before=%d after=%d)", phase, genBefore, genAfter)
		}
		var regStatus string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM agent_registrations WHERE actor_id=$1`, agentActorID).Scan(&regStatus); err != nil {
			t.Fatalf("%s: query registration status: %v", phase, err)
		}
		if regStatus != "revoked" {
			t.Errorf("%s: agent_registrations.status=%q want revoked", phase, regStatus)
		}
		var credExpired bool
		if err := env.pool.QueryRow(ctx, `SELECT expires_at <= clock_timestamp() FROM agent_access_credentials WHERE id=$1`, credID).Scan(&credExpired); err != nil {
			t.Fatalf("%s: query agent cred expiry: %v", phase, err)
		}
		if !credExpired {
			t.Errorf("%s: agent_access_credentials %s was not expired", phase, credID)
		}
		var tokenRevoked bool
		if err := env.pool.QueryRow(ctx, `SELECT revoked_at IS NOT NULL FROM agent_run_tokens WHERE jti=$1`, runTokenJTI).Scan(&tokenRevoked); err != nil {
			t.Fatalf("%s: query agent run token: %v", phase, err)
		}
		if !tokenRevoked {
			t.Errorf("%s: agent_run_tokens %s was not revoked", phase, runTokenJTI)
		}
		if got := documentPermissionCount(t, env, doc.ID); got <= permBefore {
			t.Errorf("%s: document_permission_counts did not bump (before=%d after=%d)", phase, permBefore, got)
		}
		if got := documentDisconnects(t, env, doc.ID, "actor_acme_bob"); got <= bobDiscBefore {
			t.Errorf("%s: missing document.runtime_disconnect for Bob (before=%d after=%d)", phase, bobDiscBefore, got)
		}
	}

	entRepo := ent.NewPostgresRepository(env.pool)

	// Phase 1: UpdateMembershipTx(suspended) with actor_id IS NULL.
	comp1, ag1, cred1, jti1 := seedBobComputeAndAgent("susp")
	var gen1Before int64
	_ = env.pool.QueryRow(ctx, `SELECT credential_generation FROM local_computers WHERE computer_id=$1`, comp1).Scan(&gen1Before)
	perm1Before := documentPermissionCount(t, env, doc.ID)
	bobDisc1Before := documentDisconnects(t, env, doc.ID, "actor_acme_bob")

	if _, err := entRepo.UpdateMembershipTx(ctx, ent.UpdateMembershipTxParams{
		OrgID:        orgID,
		TenantID:     acmeTenant,
		MemberID:     bobMemID,
		Role:         ent.RoleMember,
		Status:       ent.MemberStatusSuspended,
		SeatOccupied: false,
	}); err != nil {
		t.Fatalf("UpdateMembershipTx(suspended, null actor_id): %v", err)
	}
	assertAllRevoked("suspended_null_actor", comp1, ag1, cred1, jti1, gen1Before, perm1Before, bobDisc1Before)

	// Re-activate Bob (still keeping actor_id = NULL) before testing OffboardMemberTx.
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

	// Phase 2: OffboardMemberTx with actor_id IS NULL.
	comp2, ag2, cred2, jti2 := seedBobComputeAndAgent("offb")
	var gen2Before int64
	_ = env.pool.QueryRow(ctx, `SELECT credential_generation FROM local_computers WHERE computer_id=$1`, comp2).Scan(&gen2Before)
	perm2Before := documentPermissionCount(t, env, doc.ID)
	bobDisc2Before := documentDisconnects(t, env, doc.ID, "actor_acme_bob")

	res, err := entRepo.OffboardMemberTx(ctx, ent.OffboardMemberTxParams{
		OrgID:          orgID,
		TenantID:       acmeTenant,
		MemberID:       bobMemID,
		ActorAccountID: "account_alice",
		Reason:         "f6_null_actor_offboard",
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
	})
	if err != nil {
		t.Fatalf("OffboardMemberTx(null actor_id): %v", err)
	}
	if res.InvalidatedComputersCount < 1 {
		t.Errorf("OffboardResult.InvalidatedComputersCount=%d want >=1", res.InvalidatedComputersCount)
	}
	assertAllRevoked("offboarded_null_actor", comp2, ag2, cred2, jti2, gen2Before, perm2Before, bobDisc2Before)
}

// TestSecurity3713F7CrossOwnerHostedAgentAndDeleteAgentDirectCollaboratorDisconnect
// verifies both F7 Hocuspocus revocation paths:
//  1. Alice's Agent hosted on Bob's local_computer accessing Alice's personal
//     Document loses write access, increments permission_count, and receives
//     document.runtime_disconnect when Bob is suspended or offboarded.
//  2. Deleting an Agent via DELETE /v0/tenants/:t/agents/:id revokes its
//     document_direct_collaborators and depth-2 nested thread Document access,
//     incrementing document_permission_counts and enqueuing runtime disconnects.
func TestSecurity3713F7CrossOwnerHostedAgentAndDeleteAgentDirectCollaboratorDisconnect(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	t.Run("cross_owner_hosted_agent_personal_doc", func(t *testing.T) {
		orgID, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "f7a-"+suffix)
		bobCompID := "comp_f7a_" + suffix
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at)
			VALUES ($1, 'Bob Host Mac', 'online', $2, 'actor_acme_bob', now())`,
			bobCompID, acmeTenant); err != nil {
			t.Fatalf("insert Bob computer: %v", err)
		}

		// Create Alice's personal native document (NOT shared with Bob).
		st, _, raw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/documents", map[string]any{}, "f7a-personal-doc-"+suffix)
		if st != http.StatusCreated {
			t.Fatalf("create Alice personal doc: %d %s", st, raw)
		}
		var alicePersonalDoc roomDocumentResponse
		decode(t, raw, &alicePersonalDoc)

		// Create Alice's Agent hosted on Bob's local_computer.
		aliceHostedAgentID := "actor_f7a_ag_" + suffix
		mgmtID := "mgmt-" + aliceHostedAgentID
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO actors(id, tenant_id, kind, display_name, handle)
			VALUES ($1, $2, 'agent', 'Alice Hosted Agent', $3)`,
			aliceHostedAgentID, acmeTenant, "@"+aliceHostedAgentID); err != nil {
			t.Fatalf("insert Alice hosted agent actor: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, user_artifact_owner_actor_id, visibility_scope, agent_type,
				computer_id, local_runtime_type, workspace_grant_id
			) VALUES ($1, $2, $3, 'active', 'Assist Alice', 'openai/gpt-5.4',
				'actor_acme_alice', 'actor_acme_alice', 'sponsor', 'general',
				$4, 'codex', 'grant_files')`,
			aliceHostedAgentID, acmeTenant, mgmtID, bobCompID); err != nil {
			t.Fatalf("insert Alice hosted agent registration: %v", err)
		}

		// Pre-suspend check: Alice's hosted Agent can write Alice's personal doc.
		permBefore := documentPermissionCount(t, env, alicePersonalDoc.ID)
		agentDiscBefore := documentDisconnects(t, env, alicePersonalDoc.ID, aliceHostedAgentID)
		aliceDiscBefore := documentDisconnects(t, env, alicePersonalDoc.ID, "actor_acme_alice")

		entRepo := ent.NewPostgresRepository(env.pool)
		if _, err := entRepo.UpdateMembershipTx(ctx, ent.UpdateMembershipTxParams{
			OrgID:        orgID,
			TenantID:     acmeTenant,
			MemberID:     bobMemID,
			Role:         ent.RoleMember,
			Status:       ent.MemberStatusSuspended,
			SeatOccupied: false,
		}); err != nil {
			t.Fatalf("suspend Bob: %v", err)
		}

		if got := documentPermissionCount(t, env, alicePersonalDoc.ID); got <= permBefore {
			t.Errorf("Alice personal doc permission_count did not bump after Bob suspended: before=%d after=%d", permBefore, got)
		}
		if got := documentDisconnects(t, env, alicePersonalDoc.ID, aliceHostedAgentID); got <= agentDiscBefore {
			t.Errorf("missing document.runtime_disconnect for Alice hosted agent after Bob suspended: before=%d after=%d", agentDiscBefore, got)
		}
		if got := documentDisconnects(t, env, alicePersonalDoc.ID, "actor_acme_alice"); got != aliceDiscBefore {
			t.Errorf("unexpected document.runtime_disconnect for active owner Alice: before=%d after=%d", aliceDiscBefore, got)
		}

		// Verify Alice still mints collaboration credentials cleanly.
		if code, _, body := env.request(alice, http.MethodPost, "/v0/documents/"+alicePersonalDoc.ID+"/collaboration-credentials", nil, ""); code != http.StatusOK && code != http.StatusCreated {
			t.Errorf("active Alice collab cred failed: %d %s", code, body)
		}
		// Verify agent registration is revoked so can_write is false.
		var regStatus string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM agent_registrations WHERE actor_id=$1`, aliceHostedAgentID).Scan(&regStatus); err != nil {
			t.Fatalf("query hosted agent registration status: %v", err)
		}
		if regStatus != "revoked" {
			t.Errorf("hosted agent status=%q want revoked", regStatus)
		}
	})

	t.Run("delete_agent_revokes_direct_collaborator_and_depth2_thread_docs", func(t *testing.T) {
		agActorID, _ := seedSec3558Agent(t, env, "actor_acme_alice", "sponsor", "f7b-"+suffix)

		// 1. Standalone personal doc shared ONLY via document_direct_collaborators.
		st, _, raw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/documents", map[string]any{}, "f7b-direct-doc-"+suffix)
		if st != http.StatusCreated {
			t.Fatalf("create direct collab doc: %d %s", st, raw)
		}
		var directDoc roomDocumentResponse
		decode(t, raw, &directDoc)

		if _, err := env.pool.Exec(ctx, `
			INSERT INTO document_direct_collaborators(
				id, tenant_id, document_id, target_actor_id, role, status, grantor_actor_id, version
			) VALUES ($1, $2, $3, $4, 'editor', 'active', 'actor_acme_alice', 1)`,
			"dcollab_f7b_"+suffix, acmeTenant, directDoc.ID, agActorID); err != nil {
			t.Fatalf("insert document_direct_collaborators: %v", err)
		}

		// 2. Depth-2 nested thread doc (rootRoom -> th1 -> th2).
		rootRoomID := createPrivateRoom(t, env, alice, "F7B Depth2 Root "+suffix, "f7b-root-"+suffix)
		if code, body := putRoomMember(t, env, alice, rootRoomID, agActorID, "member"); code != http.StatusOK {
			t.Fatalf("add agent to rootRoom: %d %s", code, body)
		}
		env.createMessage(alice, rootRoomID, "F7B thread1 root "+suffix, "f7b-th1-msg-"+suffix)
		var msg1ID string
		if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, rootRoomID).Scan(&msg1ID); err != nil {
			t.Fatalf("lookup root msg: %v", err)
		}
		th1ID := "rm_f7b_th1_" + suffix
		createThreadRoomFixture(t, env.pool, rootRoomID, th1ID, msg1ID)

		env.createMessage(alice, th1ID, "F7B thread2 root "+suffix, "f7b-th2-msg-"+suffix)
		var msg2ID string
		if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, th1ID).Scan(&msg2ID); err != nil {
			t.Fatalf("lookup th1 msg: %v", err)
		}
		th2ID := "rm_f7b_th2_" + suffix
		createThreadRoomFixture(t, env.pool, th1ID, th2ID, msg2ID)

		st, _, raw2 := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/documents", map[string]any{}, "f7b-depth2-doc-"+suffix)
		if st != http.StatusCreated {
			t.Fatalf("create depth2 doc: %d %s", st, raw2)
		}
		var depth2Doc roomDocumentResponse
		decode(t, raw2, &depth2Doc)
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO document_context_bindings(
				id, tenant_id, document_id, binding_kind, room_id, status, role
			) VALUES ($1, $2, $3, 'room', $4, 'active', 'editor')`,
			"bind_f7b_th2_"+suffix, acmeTenant, depth2Doc.ID, th2ID); err != nil {
			t.Fatalf("bind doc to depth2 thread: %v", err)
		}

		directPermBefore := documentPermissionCount(t, env, directDoc.ID)
		directDiscBefore := documentDisconnects(t, env, directDoc.ID, agActorID)
		depth2PermBefore := documentPermissionCount(t, env, depth2Doc.ID)
		depth2DiscBefore := documentDisconnects(t, env, depth2Doc.ID, agActorID)

		delCode, _, delBody := env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/agents/"+agActorID, nil, "")
		if delCode != http.StatusNoContent {
			t.Fatalf("DELETE /v0/tenants/%s/agents/%s status=%d body=%s", acmeTenant, agActorID, delCode, delBody)
		}

		if got := documentPermissionCount(t, env, directDoc.ID); got <= directPermBefore {
			t.Errorf("direct collaborator doc permission_count did not bump: before=%d after=%d", directPermBefore, got)
		}
		if got := documentDisconnects(t, env, directDoc.ID, agActorID); got <= directDiscBefore {
			t.Errorf("direct collaborator doc missing runtime_disconnect for deleted agent: before=%d after=%d", directDiscBefore, got)
		}
		if got := documentPermissionCount(t, env, depth2Doc.ID); got <= depth2PermBefore {
			t.Errorf("depth2 thread doc permission_count did not bump: before=%d after=%d", depth2PermBefore, got)
		}
		if got := documentDisconnects(t, env, depth2Doc.ID, agActorID); got <= depth2DiscBefore {
			t.Errorf("depth2 thread doc missing runtime_disconnect for deleted agent: before=%d after=%d", depth2DiscBefore, got)
		}
	})
}

// TestSecurity3713F11Depth2NestedThreadRevocationAndAdmission verifies that
// leaving, rejoining, or being removed from rootRoom invalidates Document
// access and enqueues document.runtime_disconnect for Documents bound to a
// depth-2 nested Thread (rootRoom -> th1 -> th2).
func TestSecurity3713F11Depth2NestedThreadRevocationAndAdmission(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	rootRoomID := createPrivateRoom(t, env, alice, "F11 Root "+suffix, "f11-root-"+suffix)
	if code, body := putRoomMember(t, env, alice, rootRoomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}

	// Build depth-2 thread chain: rootRoom -> th1 -> th2.
	env.createMessage(alice, rootRoomID, "F11 root msg "+suffix, "f11-msg1-"+suffix)
	var msg1ID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, rootRoomID).Scan(&msg1ID); err != nil {
		t.Fatalf("lookup root msg: %v", err)
	}
	th1ID := "rm_f11_th1_" + suffix
	createThreadRoomFixture(t, env.pool, rootRoomID, th1ID, msg1ID)

	env.createMessage(alice, th1ID, "F11 th1 msg "+suffix, "f11-msg2-"+suffix)
	var msg2ID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, th1ID).Scan(&msg2ID); err != nil {
		t.Fatalf("lookup th1 msg: %v", err)
	}
	th2ID := "rm_f11_th2_" + suffix
	createThreadRoomFixture(t, env.pool, th1ID, th2ID, msg2ID)

	st, _, raw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/documents", map[string]any{}, "f11-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create depth2 doc: %d %s", st, raw)
	}
	var depth2Doc roomDocumentResponse
	decode(t, raw, &depth2Doc)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_context_bindings(
			id, tenant_id, document_id, binding_kind, room_id, status, role
		) VALUES ($1, $2, $3, 'room', $4, 'active', 'editor')`,
		"bind_f11_th2_"+suffix, acmeTenant, depth2Doc.ID, th2ID); err != nil {
		t.Fatalf("bind doc to th2: %v", err)
	}

	// 1. Bob leaves rootRoom -> permission_count bumps & runtime_disconnect enqueued.
	permBeforeLeave := documentPermissionCount(t, env, depth2Doc.ID)
	bobDiscBeforeLeave := documentDisconnects(t, env, depth2Doc.ID, "actor_acme_bob")
	code, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+rootRoomID+"/participation", map[string]any{
		"status": "left",
	}, "")
	if code != http.StatusOK {
		t.Fatalf("Bob leave rootRoom: %d %s", code, body)
	}
	if got := documentPermissionCount(t, env, depth2Doc.ID); got <= permBeforeLeave {
		t.Errorf("leave rootRoom did not bump depth2 doc permission_count: before=%d after=%d", permBeforeLeave, got)
	}
	if got := documentDisconnects(t, env, depth2Doc.ID, "actor_acme_bob"); got <= bobDiscBeforeLeave {
		t.Errorf("leave rootRoom did not enqueue runtime_disconnect on depth2 doc for Bob: before=%d after=%d", bobDiscBeforeLeave, got)
	}

	// 2. Bob rejoins rootRoom -> admission recompute bumps permission_count on depth2 doc.
	permBeforeRejoin := documentPermissionCount(t, env, depth2Doc.ID)
	code, _, body = env.request(bob, http.MethodPut, "/v0/rooms/"+rootRoomID+"/participation", map[string]any{
		"status": "joined",
	}, "")
	if code != http.StatusOK {
		t.Fatalf("Bob rejoin rootRoom: %d %s", code, body)
	}
	if got := documentPermissionCount(t, env, depth2Doc.ID); got <= permBeforeRejoin {
		t.Errorf("rejoin rootRoom did not bump depth2 doc permission_count: before=%d after=%d", permBeforeRejoin, got)
	}

	// 3. Alice removes Bob from rootRoom -> permission_count bumps & runtime_disconnect enqueued.
	permBeforeRemove := documentPermissionCount(t, env, depth2Doc.ID)
	bobDiscBeforeRemove := documentDisconnects(t, env, depth2Doc.ID, "actor_acme_bob")
	code, _, body = env.request(alice, http.MethodDelete, "/v0/rooms/"+rootRoomID+"/members/actor_acme_bob", nil, "")
	if code != http.StatusNoContent {
		t.Fatalf("remove Bob from rootRoom: %d %s", code, body)
	}
	if got := documentPermissionCount(t, env, depth2Doc.ID); got <= permBeforeRemove {
		t.Errorf("DeleteRoomMember did not bump depth2 doc permission_count: before=%d after=%d", permBeforeRemove, got)
	}
	if got := documentDisconnects(t, env, depth2Doc.ID, "actor_acme_bob"); got <= bobDiscBeforeRemove {
		t.Errorf("DeleteRoomMember did not enqueue runtime_disconnect on depth2 doc for Bob: before=%d after=%d", bobDiscBeforeRemove, got)
	}
}

// TestSecurity3713SliceAExplainThreePlanModesZeroTempSpills verifies that all
// added and modified SQL queries in Slice A execute with zero temporary disk
// spills (Temp Read Blocks == 0 AND Temp Written Blocks == 0) across
// force_custom_plan, force_generic_plan, and warmed auto (x7).
func TestSecurity3713SliceAExplainThreePlanModesZeroTempSpills(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	rootRoomID := createPrivateRoom(t, env, alice, "EXPLAIN Root "+suffix, "ex-root-"+suffix)
	if code, body := putRoomMember(t, env, alice, rootRoomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	env.createMessage(alice, rootRoomID, "EXPLAIN root msg "+suffix, "ex-msg1-"+suffix)
	var msg1ID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, rootRoomID).Scan(&msg1ID); err != nil {
		t.Fatalf("lookup root msg: %v", err)
	}
	th1ID := "rm_ex3713_th1_" + suffix
	createThreadRoomFixture(t, env.pool, rootRoomID, th1ID, msg1ID)
	env.createMessage(alice, th1ID, "EXPLAIN th1 msg "+suffix, "ex-msg2-"+suffix)
	var msg2ID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, th1ID).Scan(&msg2ID); err != nil {
		t.Fatalf("lookup th1 msg: %v", err)
	}
	th2ID := "rm_ex3713_th2_" + suffix
	createThreadRoomFixture(t, env.pool, th1ID, th2ID, msg2ID)

	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+rootRoomID+"/documents", map[string]any{}, "ex-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create room doc: %d %s", st, raw)
	}
	var doc roomDocumentResponse
	decode(t, raw, &doc)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_context_bindings(
			id, tenant_id, document_id, binding_kind, room_id, status, role
		) VALUES ($1, $2, $3, 'room', $4, 'active', 'editor')`,
		"bind_ex3713_th2_"+suffix, acmeTenant, doc.ID, th2ID); err != nil {
		t.Fatalf("bind doc to th2: %v", err)
	}

	agActorID, _ := seedSec3558Agent(t, env, "actor_acme_alice", "sponsor", "ex3713-"+suffix)

	type explainCase struct {
		name string
		sql  string
		args string
	}
	cases := []explainCase{
		{
			name: "LockRoomScopeBoundDocuments",
			sql: `WITH RECURSIVE descendant_rooms AS (
				SELECT r.id, r.tenant_id, 0 AS depth, ARRAY[r.id] AS visited
				FROM rooms r
				WHERE r.tenant_id = $1 AND r.id = ANY($2::text[])
				UNION ALL
				SELECT child.id, child.tenant_id, dr.depth + 1, dr.visited || child.id
				FROM descendant_rooms dr
				JOIN rooms child ON child.parent_room_id = dr.id AND child.tenant_id = dr.tenant_id
				WHERE dr.depth < 16 AND NOT (child.id = ANY(dr.visited))
			)
			SELECT document.id
			FROM documents document
			WHERE document.tenant_id = $1
			  AND document.id IN (
			      SELECT binding.document_id
			      FROM descendant_rooms room
			      JOIN document_context_bindings binding
			        ON binding.room_id = room.id
			       AND binding.tenant_id = room.tenant_id
			       AND binding.binding_kind = 'room'
			  )
			ORDER BY document.id
			FOR KEY SHARE OF document`,
			args: fmt.Sprintf("'%s',ARRAY['%s']::text[]", acmeTenant, rootRoomID),
		},
		{
			name: "RecomputeRoomMemberRevocationAccess",
			sql: `WITH RECURSIVE descendant_rooms AS (
				SELECT r.id, r.tenant_id, 0 AS depth, ARRAY[r.id] AS visited
				FROM rooms r
				WHERE r.tenant_id = $1 AND r.id = $2
				UNION ALL
				SELECT child.id, child.tenant_id, dr.depth + 1, dr.visited || child.id
				FROM descendant_rooms dr
				JOIN rooms child ON child.parent_room_id = dr.id AND child.tenant_id = dr.tenant_id
				WHERE dr.depth < 16 AND NOT (child.id = ANY(dr.visited))
			)
			SELECT document.id
			FROM documents document
			WHERE document.tenant_id = $1
			  AND document.status = 'active'
			  AND EXISTS (
			      SELECT 1
			      FROM descendant_rooms room
			      JOIN document_context_bindings binding
			        ON binding.room_id = room.id
			       AND binding.tenant_id = room.tenant_id
			      WHERE binding.tenant_id = $1
			        AND binding.document_id = document.id
			        AND binding.binding_kind = 'room'
			        AND binding.status = 'active'
			  )
			ORDER BY document.id
			FOR KEY SHARE OF document`,
			args: fmt.Sprintf("'%s','%s'", acmeTenant, rootRoomID),
		},
		{
			name: "RecomputeRoomMemberAdmissionAccess",
			sql: `WITH RECURSIVE descendant_rooms AS (
				SELECT r.id, r.tenant_id, 0 AS depth, ARRAY[r.id] AS visited
				FROM rooms r
				WHERE r.tenant_id = $1 AND r.id = $2
				  AND r.parent_room_id IS NULL
				  AND r.deleted_at IS NULL
				  AND r.deletion_started_at IS NULL
				UNION ALL
				SELECT child.id, child.tenant_id, dr.depth + 1, dr.visited || child.id
				FROM descendant_rooms dr
				JOIN rooms child
				  ON child.parent_room_id = dr.id
				 AND child.tenant_id = dr.tenant_id
				 AND child.deleted_at IS NULL
				 AND child.deletion_started_at IS NULL
				WHERE dr.depth < 16 AND NOT (child.id = ANY(dr.visited))
			)
			SELECT document.id
			FROM documents document
			WHERE document.tenant_id = $1
			  AND document.status = 'active'
			  AND EXISTS (
			      SELECT 1
			      FROM descendant_rooms room
			      JOIN document_context_bindings binding
			        ON binding.room_id = room.id
			       AND binding.tenant_id = room.tenant_id
			      WHERE binding.tenant_id = $1
			        AND binding.document_id = document.id
			        AND binding.binding_kind = 'room'
			        AND binding.status = 'active'
			  )
			ORDER BY document.id
			FOR KEY SHARE OF document`,
			args: fmt.Sprintf("'%s','%s'", acmeTenant, rootRoomID),
		},
		{
			name: "listAccessibleDocumentActorPairsTx_cross_owner_and_agent_deletion",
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
				SELECT d.id AS document_id, ta.actor_id
				FROM target_actors ta
				JOIN documents d ON d.owner_actor_id = ta.actor_id AND d.tenant_id = $1 AND d.status = 'active'
				UNION
				SELECT d.id AS document_id, ag.actor_id
				FROM target_actors owner_ta
				JOIN documents d ON d.owner_actor_id = owner_ta.actor_id AND d.tenant_id = $1 AND d.status = 'active'
				JOIN target_actors ag ON ag.actor_id <> owner_ta.actor_id
				UNION
				SELECT d.id AS document_id, ta.actor_id
				FROM target_actors ta
				JOIN agent_registrations ag ON ag.actor_id = ta.actor_id AND ag.tenant_id = $1
				JOIN documents d
				  ON d.tenant_id = $1 AND d.status = 'active'
				 AND d.owner_actor_id IN (ag.created_by_actor_id, ag.user_artifact_owner_actor_id, ag.represented_human_actor_id)
				UNION
				SELECT d.id AS document_id, ta.actor_id
				FROM target_actors ta
				JOIN agent_registrations ag ON ag.actor_id = ta.actor_id AND ag.tenant_id = $1
				JOIN agent_registrations sibling_reg
				  ON sibling_reg.tenant_id = $1
				 AND COALESCE(sibling_reg.user_artifact_owner_actor_id, sibling_reg.represented_human_actor_id, sibling_reg.created_by_actor_id)
				   = COALESCE(ag.user_artifact_owner_actor_id, ag.represented_human_actor_id, ag.created_by_actor_id)
				JOIN documents d
				  ON d.tenant_id = $1 AND d.status = 'active' AND d.owner_actor_kind = 'agent' AND d.owner_actor_id = sibling_reg.actor_id
				UNION
				SELECT c.document_id, c.target_actor_id AS actor_id
				FROM target_actors ta
				JOIN document_direct_collaborators c ON c.target_actor_id = ta.actor_id AND c.tenant_id = $1 AND c.status = 'active'
				JOIN documents d ON d.id = c.document_id AND d.tenant_id = $1 AND d.status = 'active'
				UNION
				SELECT b.document_id, mr.actor_id
				FROM member_rooms mr
				JOIN document_context_bindings b ON b.room_id = mr.id AND b.tenant_id = $1 AND b.binding_kind = 'room' AND b.status = 'active'
				JOIN documents d ON d.id = b.document_id AND d.tenant_id = $1 AND d.status = 'active'
			)
			SELECT document_id, actor_id
			FROM accessible_pairs
			ORDER BY document_id ASC, actor_id ASC`,
			args: fmt.Sprintf("'%s',ARRAY['actor_acme_bob','%s']::text[]", acmeTenant, agActorID),
		},
		{
			name: "listRoomScopeBoundDocumentIDsTx",
			sql: `WITH RECURSIVE descendant_rooms AS (
				SELECT r.id, r.tenant_id, 0 AS depth, ARRAY[r.id] AS visited
				FROM rooms r
				WHERE r.tenant_id = $1 AND r.id = ANY($2::text[])
				UNION ALL
				SELECT child.id, child.tenant_id, dr.depth + 1, dr.visited || child.id
				FROM descendant_rooms dr
				JOIN rooms child ON child.parent_room_id = dr.id AND child.tenant_id = dr.tenant_id
				WHERE dr.depth < 16 AND NOT (child.id = ANY(dr.visited))
			)
			SELECT DISTINCT binding.document_id
			FROM descendant_rooms room
			JOIN document_context_bindings binding
			  ON binding.room_id = room.id
			 AND binding.tenant_id = room.tenant_id
			 AND binding.binding_kind = 'room'
			ORDER BY binding.document_id ASC`,
			args: fmt.Sprintf("'%s',ARRAY['%s']::text[]", acmeTenant, rootRoomID),
		},
		{
			name: "resolveEnterpriseTargetHumanActorIDsTx",
			sql: `SELECT id
			FROM actors
			WHERE tenant_id = $1 AND account_id = $2 AND kind = 'human'
			ORDER BY id ASC`,
			args: fmt.Sprintf("'%s','account_bob'", acmeTenant),
		},
		{
			name: "activeAgentHostPredicate_access_check",
			sql: `SELECT a.id
			FROM actors a
			LEFT JOIN agent_registrations ag ON ag.actor_id = a.id AND ag.tenant_id = a.tenant_id
			WHERE a.id = $2 AND a.tenant_id = $1
			  AND (ag.actor_id IS NULL OR ag.status = 'active')
			  AND (
			      ag.computer_id IS NULL
			      OR NOT EXISTS (
			          SELECT 1
			          FROM local_computers lc
			          JOIN actors comp_owner ON comp_owner.id = lc.owner_actor_id AND comp_owner.tenant_id = lc.owner_tenant_id
			          JOIN enterprise_memberships em
			            ON em.tenant_id = lc.owner_tenant_id
			           AND em.status <> 'active'
			           AND (em.actor_id = comp_owner.id OR (comp_owner.account_id IS NOT NULL AND em.account_id = comp_owner.account_id))
			          WHERE lc.computer_id = ag.computer_id
			            AND lc.owner_tenant_id = a.tenant_id
			      )
			  )`,
			args: fmt.Sprintf("'%s','%s'", acmeTenant, agActorID),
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
			stmt := fmt.Sprintf("s3713_ex_%d_%d", i, j)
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
