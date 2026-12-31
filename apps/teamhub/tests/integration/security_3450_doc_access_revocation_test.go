package integration_test

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func seedSec3450EnterpriseOrg(t *testing.T, env *testEnv, suffix string) (orgID, aliceMemID, bobMemID string) {
	t.Helper()
	ctx := t.Context()
	orgID = "org_3450_" + suffix
	aliceMemID = "em_3450_alice_" + suffix
	bobMemID = "em_3450_bob_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, $3, 'Sec3450 Org', 'active')`,
		orgID, acmeTenant, "sec3450-"+suffix); err != nil {
		t.Fatalf("seed enterprise org: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES
		  ($1, $2, $3, 'account_alice', 'actor_acme_alice', 'owner', 'active', true),
		  ($4, $2, $3, 'account_bob', 'actor_acme_bob', 'member', 'active', true)`,
		aliceMemID, orgID, acmeTenant, bobMemID); err != nil {
		t.Fatalf("seed enterprise memberships: %v", err)
	}
	return orgID, aliceMemID, bobMemID
}

func setSec3450EnterpriseStatus(t *testing.T, env *testEnv, memID, status string, clearActorID bool) {
	t.Helper()
	ctx := t.Context()
	if clearActorID {
		if _, err := env.pool.Exec(ctx, `UPDATE enterprise_memberships SET status=$1, actor_id=NULL WHERE id=$2`, status, memID); err != nil {
			t.Fatalf("update enterprise status(%s, actor_id=NULL): %v", status, err)
		}
		return
	}
	if _, err := env.pool.Exec(ctx, `UPDATE enterprise_memberships SET status=$1, actor_id='actor_acme_bob' WHERE id=$2`, status, memID); err != nil {
		t.Fatalf("update enterprise status(%s): %v", status, err)
	}
}

func setSec3450RoomParticipation(t *testing.T, env *testEnv, client *http.Client, roomID, status string) {
	t.Helper()
	code, _, body := env.request(client, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{
		"status": status,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("PUT /v0/rooms/%s/participation(%s) status=%d body=%s", roomID, status, code, body)
	}
}

func seedSec3450AnotherMe(t *testing.T, env *testEnv, suffix string) (actorID, mgmtID, token string) {
	t.Helper()
	ctx := t.Context()
	actorID = "actor_bob_am_3450_" + suffix
	mgmtID = "mgmt-" + actorID
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe 3450', $3)`,
		actorID, acmeTenant, "@"+actorID); err != nil {
		t.Fatalf("insert anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, user_artifact_owner_actor_id, visibility_scope, agent_type,
			represented_human_actor_id, computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Delegate safely', 'openai/gpt-5.4',
			'actor_acme_bob', 'actor_acme_bob', 'sponsor', 'anotherme',
			'actor_acme_bob', 'computer_fixture', 'codex', 'grant_files')`,
		actorID, acmeTenant, mgmtID); err != nil {
		t.Fatalf("insert anotherme registration: %v", err)
	}
	issued, err := agentcredential.New(env.pool).IssueManaged(ctx, mgmtID, "sec3450-anotherme")
	if err != nil {
		t.Fatalf("issue anotherme credential: %v", err)
	}
	return actorID, mgmtID, issued.AccessToken
}

func doSec3450AgentHTTP(t *testing.T, env *testEnv, method, path, token, contentType string, body []byte) (int, []byte) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, env.server.URL+path, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new agent request %s %s: %v", method, path, err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := env.server.Client().Do(req)
	if err != nil {
		t.Fatalf("do agent request %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read agent response %s %s: %v", method, path, err)
	}
	return resp.StatusCode, raw
}

func assertStatusBlocked(t *testing.T, label string, status int, body []byte) {
	t.Helper()
	if status != http.StatusNotFound && status != http.StatusForbidden && status != http.StatusUnauthorized {
		t.Errorf("%s expected 401/403/404, got status=%d body=%s", label, status, body)
	}
}

func assertHumanBlocked(t *testing.T, label string, status int, body []byte) {
	t.Helper()
	if status != http.StatusNotFound && status != http.StatusForbidden {
		t.Errorf("%s expected 403/404, got status=%d body=%s", label, status, body)
	}
}

// TestSecurity3450P1ADepartedMemberAnotherMeAgentDocRevocationHTTP verifies
// that once a Human leaves a Room (or is enterprise-suspended), their active
// AnotherMe Agent cannot list, download, replace body, or trash pre-departure
// or post-departure Room and Thread Documents, even if the Agent retains an
// active room_members row without a matching left_at marker.
func TestSecurity3450P1ADepartedMemberAnotherMeAgentDocRevocationHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	_, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "p1a-"+suffix)
	bobAnotherMeID, _, bobAgentToken := seedSec3450AnotherMe(t, env, "p1a-"+suffix)

	roomID := createPrivateRoom(t, env, alice, "P1A Room "+suffix, "p1a-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, bobAnotherMeID, "member"); code != http.StatusOK {
		t.Fatalf("add Bob AnotherMe: %d %s", code, body)
	}

	// Create a child Thread under roomID.
	env.createMessage(alice, roomID, "P1A root thread message "+suffix, "p1a-root-msg-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3450_p1a_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	uploadRoomFile := func(targetRoom, key, name, content string) string {
		t.Helper()
		st, _, raw := requestUnifiedDocumentMultipart(
			t, env, alice, "/v0/rooms/"+targetRoom+"/documents/uploads", key,
			map[string]string{"filename": name, "representation_format": "plain_text", "media_type": "text/plain"},
			name, []byte(content),
		)
		if st != http.StatusCreated {
			t.Fatalf("upload %s to %s: %d %s", name, targetRoom, st, raw)
		}
		var doc struct {
			ID string `json:"id"`
		}
		decode(t, raw, &doc)
		return doc.ID
	}

	createRoomNative := func(key string) string {
		t.Helper()
		st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, key)
		if st != http.StatusCreated {
			t.Fatalf("create native doc %s: %d %s", key, st, raw)
		}
		var doc struct {
			ID string `json:"id"`
		}
		decode(t, raw, &doc)
		return doc.ID
	}

	preFileDoc := uploadRoomFile(roomID, "p1a-pre-file-"+suffix, "pre-file.txt", "PRE_FILE_CONTENT_"+suffix)
	threadFileDoc := uploadRoomFile(threadID, "p1a-th-file-"+suffix, "thread-file.txt", "THREAD_FILE_CONTENT_"+suffix)
	preNativeDoc := createRoomNative("p1a-pre-native-" + suffix)

	// Elevate room bindings to manager so trash/move authorization depends strictly
	// on live membership/participation and not on role being viewer/editor.
	if _, err := env.pool.Exec(ctx, `UPDATE document_context_bindings SET role='manager', access_epoch=access_epoch+1 WHERE document_id = ANY($1::text[]) AND binding_kind='room'`,
		[]string{preFileDoc, threadFileDoc, preNativeDoc}); err != nil {
		t.Fatalf("promote bindings to manager: %v", err)
	}

	// Pre-departure benign control: Bob's active AnotherMe can list, download, dry-run trash, and replace body.
	st, listRaw := doSec3450AgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", bobAgentToken, "", nil)
	if st != http.StatusOK || !strings.Contains(string(listRaw), preFileDoc) || !strings.Contains(string(listRaw), threadFileDoc) {
		t.Fatalf("pre-departure GET /api/agent/v1/files status=%d body=%s", st, listRaw)
	}
	st, contentRaw := doSec3450AgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files/"+preFileDoc+"/content", bobAgentToken, "", nil)
	if st != http.StatusOK || !strings.Contains(string(contentRaw), "PRE_FILE_CONTENT_"+suffix) {
		t.Fatalf("pre-departure GET /files/:id/content status=%d body=%s", st, contentRaw)
	}
	st, thContentRaw := doSec3450AgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files/"+threadFileDoc+"/content", bobAgentToken, "", nil)
	if st != http.StatusOK || !strings.Contains(string(thContentRaw), "THREAD_FILE_CONTENT_"+suffix) {
		t.Fatalf("pre-departure thread GET /files/:id/content status=%d body=%s", st, thContentRaw)
	}
	trashDryPayload, _ := json.Marshal(map[string]any{
		"document_ids": []string{preFileDoc},
		"dry_run":      true,
		"operation_id": "p1a-pre-dry-" + suffix,
	})
	st, trashRaw := doSec3450AgentHTTP(t, env, http.MethodPost, "/api/agent/v1/library/trash/move", bobAgentToken, "application/json", trashDryPayload)
	if st != http.StatusOK {
		t.Fatalf("pre-departure dry_run trash/move status=%d body=%s", st, trashRaw)
	}

	// Bob leaves the Room.
	setSec3450RoomParticipation(t, env, bob, roomID, "left")

	// Alice publishes post-departure Room file and native doc (manager binding).
	postFileDoc := uploadRoomFile(roomID, "p1a-post-file-"+suffix, "post-secret.txt", "POST_DEPARTURE_SECRET_"+suffix)
	postNativeDoc := createRoomNative("p1a-post-native-" + suffix)
	if _, err := env.pool.Exec(ctx, `UPDATE document_context_bindings SET role='manager', access_epoch=access_epoch+1 WHERE document_id = ANY($1::text[]) AND binding_kind='room'`,
		[]string{postFileDoc, postNativeDoc}); err != nil {
		t.Fatalf("promote post-departure bindings: %v", err)
	}

	var preNativeRev, postNativeRev string
	if err := env.pool.QueryRow(ctx, `SELECT COALESCE(current_document_revision_id($1), 'rev_initial')`, preNativeDoc).Scan(&preNativeRev); err != nil {
		t.Fatalf("preNativeRev: %v", err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT COALESCE(current_document_revision_id($1), 'rev_initial')`, postNativeDoc).Scan(&postNativeRev); err != nil {
		t.Fatalf("postNativeRev: %v", err)
	}

	assertAnotherMeBlocked := func(phase string) {
		t.Helper()
		code, raw := doSec3450AgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", bobAgentToken, "", nil)
		if code == http.StatusOK {
			for _, forbidden := range []string{preFileDoc, threadFileDoc, preNativeDoc, postFileDoc, postNativeDoc} {
				if strings.Contains(string(raw), forbidden) {
					t.Errorf("%s GET /api/agent/v1/files leaked doc %s: %s", phase, forbidden, raw)
				}
			}
		} else {
			assertStatusBlocked(t, phase+" GET /api/agent/v1/files", code, raw)
		}

		for _, docID := range []string{preFileDoc, threadFileDoc, postFileDoc} {
			code, raw = doSec3450AgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files/"+docID+"/content", bobAgentToken, "", nil)
			assertStatusBlocked(t, phase+" GET /files/"+docID+"/content", code, raw)
		}

		for idx, dryRun := range []bool{true, false} {
			for _, docID := range []string{preFileDoc, postFileDoc} {
				payload, _ := json.Marshal(map[string]any{
					"document_ids": []string{docID},
					"dry_run":      dryRun,
					"operation_id": fmt.Sprintf("p1a-deny-%s-%d-%s", phase, idx, docID),
				})
				code, raw = doSec3450AgentHTTP(t, env, http.MethodPost, "/api/agent/v1/library/trash/move", bobAgentToken, "application/json", payload)
				assertStatusBlocked(t, fmt.Sprintf("%s POST /library/trash/move(dry=%v,doc=%s)", phase, dryRun, docID), code, raw)
				var status string
				if err := env.pool.QueryRow(ctx, `SELECT status FROM documents WHERE id=$1`, docID).Scan(&status); err != nil || status != "active" {
					t.Errorf("%s doc %s status=%q err=%v want active", phase, docID, status, err)
				}
			}
		}

		for _, pair := range [][2]string{{preNativeDoc, preNativeRev}, {postNativeDoc, postNativeRev}} {
			replacePath := fmt.Sprintf("/api/agent/v1/files/%s/body?base_revision_id=%s&operation_id=%s&format=html",
				url.PathEscape(pair[0]), url.QueryEscape(pair[1]), url.QueryEscape("p1a-body-"+phase+"-"+pair[0]))
			code, raw = doSec3450AgentHTTP(t, env, http.MethodPost, replacePath, bobAgentToken, "text/plain", []byte("<p>unauthorized overwrite</p>"))
			assertStatusBlocked(t, phase+" POST /files/"+pair[0]+"/body", code, raw)
		}
	}

	assertAnotherMeBlocked("departed_normal")

	// Adversarial stale-row check: clear AnotherMe's own room_member_states row while
	// owning human Bob remains left. Access MUST stay blocked through owner check.
	if _, err := env.pool.Exec(ctx, `DELETE FROM room_member_states WHERE room_id=$1 AND actor_id=$2`, roomID, bobAnotherMeID); err != nil {
		t.Fatalf("clear anotherme left state: %v", err)
	}
	assertAnotherMeBlocked("departed_stale_anotherme_row")

	// Benign post-rejoin control: Bob rejoins -> AnotherMe regains read access.
	setSec3450RoomParticipation(t, env, bob, roomID, "joined")
	st, contentRaw = doSec3450AgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files/"+postFileDoc+"/content", bobAgentToken, "", nil)
	if st != http.StatusOK || !strings.Contains(string(contentRaw), "POST_DEPARTURE_SECRET_"+suffix) {
		t.Fatalf("post-rejoin GET /files/:id/content status=%d body=%s", st, contentRaw)
	}

	// Enterprise suspended owner check (both actor_id populated and actor_id IS NULL).
	for _, tc := range []struct {
		name         string
		clearActorID bool
	}{
		{"suspended_with_actor_id", false},
		{"suspended_null_actor_id", true},
	} {
		setSec3450EnterpriseStatus(t, env, bobMemID, "suspended", tc.clearActorID)
		assertAnotherMeBlocked(tc.name)
	}
}

// TestSecurity3450P1BDocumentCommentEndpointsRevocationHTTP verifies that
// departed Room members AND suspended enterprise members are blocked across
// all public Document comment endpoints (list, get, create, reply, update,
// delete, reactions, resolve/reopen, Reanchor, and AttachSelectionAnchor) on
// both Room-bound and Thread-bound Documents.
func TestSecurity3450P1BDocumentCommentEndpointsRevocationHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	_, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "p1b-"+suffix)
	roomID := createPrivateRoom(t, env, alice, "P1B Comment Room "+suffix, "p1b-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}

	// Create root-room native doc and thread-bound native doc.
	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "p1b-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create doc: %d %s", st, raw)
	}
	var rootDoc roomDocumentResponse
	decode(t, raw, &rootDoc)

	env.createMessage(alice, roomID, "P1B thread anchor "+suffix, "p1b-th-msg-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3450_p1b_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	st, _, thDocRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+threadID+"/documents", map[string]any{}, "p1b-th-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create thread doc: %d %s", st, thDocRaw)
	}
	var threadDoc roomDocumentResponse
	decode(t, thDocRaw, &threadDoc)

	// Alice creates a pending selection comment thread on rootDoc (reanchorable & attachable)
	// and an attached thread (replyable, reactable, resolvable).
	createThread := func(client *http.Client, docID, key, quote string) roomDocumentCommentThreadResponse {
		t.Helper()
		code, _, body := env.request(client, http.MethodPost, "/v0/documents/"+docID+"/comment-threads", map[string]any{
			"anchor": map[string]any{
				"quoted_text": quote, "block_id": "blk_" + key,
				"context_before": "before", "context_after": "after",
			},
			"initial_comment": map[string]any{
				"segments": []map[string]any{{"type": "text", "content": "comment " + quote}},
			},
		}, key)
		if code != http.StatusCreated {
			t.Fatalf("create comment thread %s: %d %s", key, code, body)
		}
		var out roomDocumentCommentThreadResponse
		decode(t, body, &out)
		return out
	}

	pendingThread := createThread(alice, rootDoc.ID, "p1b-pending-"+suffix, "pending quote")
	activeThread := createThread(alice, rootDoc.ID, "p1b-active-"+suffix, "active quote")
	threadDocThread := createThread(alice, threadDoc.ID, "p1b-thdoc-"+suffix, "thread doc quote")

	// Mark activeThread attached via collaboration ref so reactions/resolve/reopen apply cleanly.
	cred := openRoomDocumentSessionForCommentRefs(t, env, alice, rootDoc.ID, "p1b_rt_"+suffix)
	appendCommentThreadRefs(t, env, rootDoc.ID, cred.claims(t).ActorID, "p1b_attach_"+suffix, 0, []string{activeThread.ID})

	// Pre-departure benign control: Bob reads, replies, updates own comment, reacts, and reanchors pendingThread.
	if code, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+rootDoc.ID+"/comment-threads", nil, ""); code != http.StatusOK {
		t.Fatalf("pre-departure Bob list threads: %d %s", code, body)
	}
	if code, _, body := env.request(bob, http.MethodGet, "/v0/document-comment-threads/"+pendingThread.ID, nil, ""); code != http.StatusOK {
		t.Fatalf("pre-departure Bob get thread: %d %s", code, body)
	}
	st, _, replyRaw := env.request(bob, http.MethodPost, "/v0/document-comment-threads/"+activeThread.ID+"/comments", map[string]any{
		"segments": []map[string]any{{"type": "text", "content": "bob active reply"}},
	}, "p1b-bob-reply-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("pre-departure Bob reply: %d %s", st, replyRaw)
	}
	var bobReply struct {
		ID string `json:"id"`
	}
	decode(t, replyRaw, &bobReply)
	if code, _, body := env.request(bob, http.MethodPut, "/v0/document-comments/"+bobReply.ID+"/reactions/ack", nil, ""); code != http.StatusOK && code != http.StatusNoContent {
		t.Fatalf("pre-departure Bob put reaction: %d %s", code, body)
	}
	if code, _, body := env.request(bob, http.MethodPost, "/v0/document-comment-threads/"+pendingThread.ID+"/anchors", map[string]any{
		"quoted_text": "bob reanchored while active", "block_id": "blk_active_reanchor",
		"context_before": "b", "context_after": "a",
	}, "p1b-bob-pre-reanchor-"+suffix); code != http.StatusOK {
		t.Fatalf("pre-departure Bob reanchor: %d %s", code, body)
	}

	var headSeq int64
	var headFingerprint string
	if err := env.pool.QueryRow(ctx, `SELECT seq, encode(sha256(state), 'hex')
		FROM document_bodies
		WHERE document_id = $1`, rootDoc.ID).Scan(&headSeq, &headFingerprint); err != nil {
		t.Fatalf("read body head: %v", err)
	}

	assertAllCommentEndpointsBlocked := func(phase string) {
		t.Helper()
		// 1. GET list threads (rootDoc + threadDoc)
		for _, docID := range []string{rootDoc.ID, threadDoc.ID} {
			code, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+docID+"/comment-threads", nil, "")
			assertHumanBlocked(t, phase+" GET /documents/"+docID+"/comment-threads", code, body)
		}
		// 2. POST create thread
		code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+rootDoc.ID+"/comment-threads", map[string]any{
			"anchor":          map[string]any{"quoted_text": "blocked", "block_id": "blk_no", "context_before": "", "context_after": ""},
			"initial_comment": map[string]any{"segments": []map[string]any{{"type": "text", "content": "blocked"}}},
		}, "p1b-create-"+phase+"-"+suffix)
		assertHumanBlocked(t, phase+" POST /documents/:id/comment-threads", code, body)

		// 3. GET single thread (rootDoc + threadDoc)
		for _, thID := range []string{pendingThread.ID, activeThread.ID, threadDocThread.ID} {
			code, _, body = env.request(bob, http.MethodGet, "/v0/document-comment-threads/"+thID, nil, "")
			assertHumanBlocked(t, phase+" GET /document-comment-threads/"+thID, code, body)
		}

		// 4. POST reply
		code, _, body = env.request(bob, http.MethodPost, "/v0/document-comment-threads/"+activeThread.ID+"/comments", map[string]any{
			"segments": []map[string]any{{"type": "text", "content": "blocked reply"}},
		}, "p1b-reply-"+phase+"-"+suffix)
		assertHumanBlocked(t, phase+" POST /document-comment-threads/:id/comments", code, body)

		// 5. PATCH update own comment & DELETE own comment
		code, _, body = env.request(bob, http.MethodPatch, "/v0/document-comments/"+bobReply.ID, map[string]any{
			"expected_version": 1,
			"segments":         []map[string]any{{"type": "text", "content": "blocked edit"}},
		}, "")
		assertHumanBlocked(t, phase+" PATCH /document-comments/:id", code, body)
		code, _, body = env.request(bob, http.MethodDelete, "/v0/document-comments/"+bobReply.ID, map[string]any{
			"expected_version": 1,
		}, "")
		assertHumanBlocked(t, phase+" DELETE /document-comments/:id", code, body)

		// 6. PUT & DELETE reaction
		code, _, body = env.request(bob, http.MethodPut, "/v0/document-comments/"+activeThread.Comments[0].ID+"/reactions/ack", nil, "")
		assertHumanBlocked(t, phase+" PUT /document-comments/:id/reactions/ack", code, body)
		code, _, body = env.request(bob, http.MethodDelete, "/v0/document-comments/"+bobReply.ID+"/reactions/ack", nil, "")
		assertHumanBlocked(t, phase+" DELETE /document-comments/:id/reactions/ack", code, body)

		// 7. PATCH resolve/reopen thread
		code, _, body = env.request(bob, http.MethodPatch, "/v0/document-comment-threads/"+activeThread.ID, map[string]any{
			"resolved": true,
		}, "")
		assertHumanBlocked(t, phase+" PATCH /document-comment-threads/:id (resolve)", code, body)

		// 8. POST Reanchor
		code, _, body = env.request(bob, http.MethodPost, "/v0/document-comment-threads/"+pendingThread.ID+"/anchors", map[string]any{
			"quoted_text": "blocked reanchor", "block_id": "blk_blocked",
			"context_before": "b", "context_after": "a",
		}, "p1b-reanchor-"+phase+"-"+suffix)
		assertHumanBlocked(t, phase+" POST /document-comment-threads/:id/anchors (Reanchor)", code, body)

		// 9. POST AttachSelectionAnchor
		code, _, body = env.request(bob, http.MethodPost, "/v0/document-comment-threads/"+pendingThread.ID+"/anchor-attachments", map[string]any{
			"expected_persisted_seq": headSeq, "expected_full_state_fingerprint": headFingerprint,
		}, "p1b-attach-"+phase+"-"+suffix)
		assertHumanBlocked(t, phase+" POST /document-comment-threads/:id/anchor-attachments", code, body)
	}

	// Phase 1: Departed Room member.
	setSec3450RoomParticipation(t, env, bob, roomID, "left")
	assertAllCommentEndpointsBlocked("departed")

	// Phase 2: Rejoined Room member, then enterprise-suspended (both actor_id populated and NULL).
	setSec3450RoomParticipation(t, env, bob, roomID, "joined")
	for _, tc := range []struct {
		name         string
		clearActorID bool
	}{
		{"suspended_actor_id", false},
		{"suspended_null_actor_id", true},
	} {
		setSec3450EnterpriseStatus(t, env, bobMemID, "suspended", tc.clearActorID)
		assertAllCommentEndpointsBlocked(tc.name)
	}

	// Benign active control: Alice retains full comment & reanchor access.
	if code, _, body := env.request(alice, http.MethodPost, "/v0/document-comment-threads/"+pendingThread.ID+"/anchors", map[string]any{
		"quoted_text": "alice still active", "block_id": "blk_alice_ok",
		"context_before": "b", "context_after": "a",
	}, "p1b-alice-ok-"+suffix); code != http.StatusOK {
		t.Fatalf("active Alice reanchor failed: %d %s", code, body)
	}
}

// TestSecurity3450P1CPublicationGroupsAndArchiveRevocationHTTP verifies that
// departed Room members AND suspended enterprise members cannot enumerate
// publication group items or download ZIP archives (indexed or legacy fallback,
// with or without room_id).
func TestSecurity3450P1CPublicationGroupsAndArchiveRevocationHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	_, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "p1c-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}

	principal, err := agentcredential.Authenticate(ctx, env.pool, issued.AccessToken)
	if err != nil {
		t.Fatalf("authenticate agent credential: %v", err)
	}
	storeLocal, err := artifactstore.NewLocalStore(env.artifactRoot, 64<<20)
	if err != nil {
		t.Fatalf("open local artifact store: %v", err)
	}
	docSvc := document.New(env.pool)

	publishTree := func(opID, folder, bodyText string) string {
		t.Helper()
		payload := []byte(bodyText)
		obj, putErr := storeLocal.Put(ctx, bytes.NewReader(payload))
		if putErr != nil {
			t.Fatalf("put object: %v", putErr)
		}
		sum := sha256.Sum256(payload)
		sha := hex.EncodeToString(sum[:])

		tx, txErr := env.pool.Begin(ctx)
		if txErr != nil {
			t.Fatalf("begin tx: %v", txErr)
		}
		published, pubErr := docSvc.CreateMessageTreeTx(ctx, tx, document.AgentTreePublicationInput{
			Principal:     &principal,
			TenantID:      principal.TenantID,
			AgentID:       principal.AgentID,
			ContextKind:   "room",
			ContextID:     roomID,
			OperationID:   opID,
			DirectoryPath: roomID + "/" + folder,
			Entries: []document.AgentTreeManifestEntry{
				{Kind: "file", RelativePath: "report.md", MediaType: "text/markdown", SizeBytes: int64(len(payload)), SHA256: sha},
			},
		}, []document.AgentTreeStableFile{
			{
				RelativePath: "report.md",
				MediaType:    "text/markdown",
				SizeBytes:    int64(len(payload)),
				SHA256:       sha,
				ObjectKey:    obj.Key,
				Excerpt:      document.ExtractTextExcerpt("text/markdown", "report.md", payload),
			},
		})
		if pubErr != nil {
			_ = tx.Rollback(ctx)
			t.Fatalf("CreateMessageTreeTx(%s): %v", opID, pubErr)
		}
		if commitErr := tx.Commit(ctx); commitErr != nil {
			t.Fatalf("commit tx: %v", commitErr)
		}
		return published.PublicationGroupID
	}

	preGroupID := publishTree("message-tree:p1c-pre-"+suffix, "pre-folder", "PRE_PUB_SECRET_"+suffix)
	legacyGroupID := publishTree("message-tree:p1c-legacy-"+suffix, "legacy-folder", "LEGACY_PUB_SECRET_"+suffix)
	if _, err := env.pool.Exec(ctx, `DELETE FROM document_publication_groups WHERE id=$1`, legacyGroupID); err != nil {
		t.Fatalf("delete legacy group index row: %v", err)
	}

	// Create a child Thread under roomID.
	env.createMessage(alice, roomID, "P1C thread root "+suffix, "p1c-th-root-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3450_p1c_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	// Pre-departure benign control: active Bob reads items and downloads valid ZIPs.
	for _, gID := range []string{preGroupID, legacyGroupID} {
		if code, _, raw := env.request(bob, http.MethodGet, "/v0/document-publication-groups/"+gID+"/items?room_id="+url.QueryEscape(threadID), nil, ""); code != http.StatusOK {
			t.Fatalf("pre-departure Bob GET items(%s): %d %s", gID, code, raw)
		}
		code, _, zipBytes := env.request(bob, http.MethodGet, "/v0/document-publication-groups/"+gID+"/archive.zip", nil, "")
		if code != http.StatusOK {
			t.Fatalf("pre-departure Bob GET archive(%s): %d", gID, code)
		}
		if _, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes))); err != nil {
			t.Fatalf("pre-departure Bob invalid ZIP(%s): %v", gID, err)
		}
	}

	// Bob departs, then Alice publishes a post-departure publication group.
	setSec3450RoomParticipation(t, env, bob, roomID, "left")
	postGroupID := publishTree("message-tree:p1c-post-"+suffix, "post-folder", "POST_PUB_SECRET_"+suffix)

	assertPubGroupsBlocked := func(phase string) {
		t.Helper()
		for _, gID := range []string{preGroupID, postGroupID, legacyGroupID} {
			for _, qRoom := range []string{"", roomID, threadID} {
				q := ""
				if qRoom != "" {
					q = "?room_id=" + url.QueryEscape(qRoom)
				}
				code, _, raw := env.request(bob, http.MethodGet, "/v0/document-publication-groups/"+gID+"/items"+q, nil, "")
				assertHumanBlocked(t, fmt.Sprintf("%s GET /items(group=%s,room=%q)", phase, gID, qRoom), code, raw)

				code, _, raw = env.request(bob, http.MethodGet, "/v0/document-publication-groups/"+gID+"/archive.zip"+q, nil, "")
				assertHumanBlocked(t, fmt.Sprintf("%s GET /archive.zip(group=%s,room=%q)", phase, gID, qRoom), code, raw)
			}
		}
	}

	assertPubGroupsBlocked("departed")

	// Rejoin -> benign restore -> suspend enterprise membership (with & without actor_id).
	setSec3450RoomParticipation(t, env, bob, roomID, "joined")
	if code, _, raw := env.request(bob, http.MethodGet, "/v0/document-publication-groups/"+postGroupID+"/items", nil, ""); code != http.StatusOK {
		t.Fatalf("post-rejoin Bob GET postGroup items: %d %s", code, raw)
	}
	for _, tc := range []struct {
		name         string
		clearActorID bool
	}{
		{"suspended_actor_id", false},
		{"suspended_null_actor_id", true},
	} {
		setSec3450EnterpriseStatus(t, env, bobMemID, "suspended", tc.clearActorID)
		assertPubGroupsBlocked(tc.name)
	}

	// Active Alice still succeeds on postGroupID.
	if code, _, raw := env.request(alice, http.MethodGet, "/v0/document-publication-groups/"+postGroupID+"/archive.zip", nil, ""); code != http.StatusOK {
		t.Fatalf("active Alice archive.zip failed: %d %s", code, raw)
	}
}

// TestSecurity3450P1DFivePublicDocAndGallerySurfacesRevocationHTTP verifies
// all five public surfaces (Library shared view, Shared Tree, Helper
// Knowledge Sources, OpsCanvas Zones, and Image Gallery) block both departed
// Room members and suspended enterprise members across root-room and
// thread-bound Documents/images, while preserving benign active and post-rejoin
// controls.
func TestSecurity3450P1DFivePublicDocAndGallerySurfacesRevocationHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	_, _, bobMemID := seedSec3450EnterpriseOrg(t, env, "p1d-"+suffix)
	roomID := createPrivateRoom(t, env, alice, "P1D Shared Room "+suffix, "p1d-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}

	env.createMessage(alice, roomID, "P1D thread root "+suffix, "p1d-th-root-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3450_p1d_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	// Seed an active Helper owned by Bob so Bob can attach knowledge sources.
	bobHelperID := "actor_bob_helper_3450_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob Helper 3450', $3)`,
		bobHelperID, acmeTenant, "@"+bobHelperID); err != nil {
		t.Fatalf("seed bob helper actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, user_artifact_owner_actor_id, visibility_scope, agent_type,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Help Bob', 'openai/gpt-5.4',
			'actor_acme_bob', 'actor_acme_bob', 'sponsor', 'general',
			'computer_fixture', 'codex', 'grant_files')`,
		bobHelperID, acmeTenant, "mgmt-"+bobHelperID); err != nil {
		t.Fatalf("seed bob helper reg: %v", err)
	}

	uploadDoc := func(targetRoom, key, name, bodyText string) string {
		t.Helper()
		st, _, raw := requestUnifiedDocumentMultipart(
			t, env, alice, "/v0/rooms/"+targetRoom+"/documents/uploads", key,
			map[string]string{"filename": name, "representation_format": "plain_text", "media_type": "text/plain"},
			name, []byte(bodyText),
		)
		if st != http.StatusCreated {
			t.Fatalf("upload %s to %s: %d %s", name, targetRoom, st, raw)
		}
		var doc struct {
			ID string `json:"id"`
		}
		decode(t, raw, &doc)
		return doc.ID
	}

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 32<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	docSvc := document.NewWithObjectStore(env.pool, objects)
	seedGalleryImage := func(msgID, targetRoom, filename string, createdAt time.Time) document.MessageAttachmentDocument {
		t.Helper()
		payload := encodeGalleryIntegrationPNG(t, 128, 128)
		obj, putErr := objects.Put(ctx, bytes.NewReader(payload))
		if putErr != nil {
			t.Fatalf("put png %s: %v", filename, putErr)
		}
		sha := hex.EncodeToString(obj.SHA256[:])
		tx, txErr := env.pool.Begin(ctx)
		if txErr != nil {
			t.Fatalf("begin tx: %v", txErr)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		att, attErr := docSvc.CreateMessageAttachmentTx(ctx, tx, document.CreateMessageAttachmentInput{
			TenantID: acmeTenant, RoomID: targetRoom, ActorID: "actor_acme_alice",
			UploadID: obj.Key, Filename: filename, RepresentationFormat: "binary",
			MediaType: "image/png", ObjectKey: obj.Key, SizeBytes: obj.Size, SHA256: sha,
		})
		if attErr != nil {
			t.Fatalf("CreateMessageAttachmentTx(%s): %v", filename, attErr)
		}
		segJSON, _ := json.Marshal([]map[string]any{{
			"type": "document", "content": filename, "document_id": att.DocumentID, "presentation": "card",
		}})
		attJSON, _ := json.Marshal([]map[string]any{{
			"id": "att_" + msgID, "document_id": att.DocumentID, "document_version_id": att.DocumentVersionID,
			"filename": filename, "media_type": "image/png", "size_bytes": obj.Size, "sha256": sha,
		}})
		if _, err := tx.Exec(ctx, `INSERT INTO messages(
			id, tenant_id, room_id, author_actor_id, body, created_at, segments, attachments
		) VALUES ($1, $2, $3, 'actor_acme_alice', $4, $5, $6::jsonb, $7::jsonb)`,
			msgID, acmeTenant, targetRoom, filename, createdAt, string(segJSON), string(attJSON)); err != nil {
			t.Fatalf("insert gallery msg %s: %v", msgID, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit gallery msg %s: %v", msgID, err)
		}
		return att
	}

	baseTime := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	rootDocID := uploadDoc(roomID, "p1d-root-doc-"+suffix, "p1d-root.txt", "ROOT_DOC_SECRET_"+suffix)
	threadDocID := uploadDoc(threadID, "p1d-th-doc-"+suffix, "p1d-thread.txt", "THREAD_DOC_SECRET_"+suffix)
	rootImg := seedGalleryImage("msg_p1d_img_root_"+suffix, roomID, "p1d-root.png", baseTime.Add(1*time.Minute))
	threadImg := seedGalleryImage("msg_p1d_img_th_"+suffix, threadID, "p1d-thread.png", baseTime.Add(2*time.Minute))

	// Pre-departure benign control across all 5 public endpoints.
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/library/documents?view=shared", nil, ""); st != http.StatusOK || !strings.Contains(string(raw), rootDocID) || !strings.Contains(string(raw), threadDocID) {
		t.Fatalf("pre-departure shared view=%d body=%s", st, raw)
	}
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/shared-document-tree", nil, ""); st != http.StatusOK || !strings.Contains(string(raw), rootDocID) || !strings.Contains(string(raw), threadDocID) {
		t.Fatalf("pre-departure shared tree=%d body=%s", st, raw)
	}
	if st, _, raw := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+bobHelperID+"/knowledge-sources", map[string]any{
		"source_kind": "document", "document_id": rootDocID,
	}, "p1d-ks-pre-"+suffix); st != http.StatusCreated {
		t.Fatalf("pre-departure knowledge source=%d body=%s", st, raw)
	}
	if st, _, raw := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/ops-canvas/zones", map[string]any{
		"operationId":    "p1d-zone-pre-" + suffix,
		"title":          "Bob Pre Zone",
		"color":          "#3B82F6",
		"sharedWikiRefs": []map[string]any{{"kind": "document", "documentId": rootDocID}},
	}, ""); st != http.StatusCreated {
		t.Fatalf("pre-departure ops-canvas zone=%d body=%s", st, raw)
	}
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/library/gallery", nil, ""); st != http.StatusOK || !strings.Contains(string(raw), rootImg.DocumentVersionID) || !strings.Contains(string(raw), threadImg.DocumentVersionID) {
		t.Fatalf("pre-departure gallery=%d body=%s", st, raw)
	}

	// Bob departs -> Alice uploads post-departure doc and post-departure image.
	setSec3450RoomParticipation(t, env, bob, roomID, "left")
	postDocID := uploadDoc(roomID, "p1d-post-doc-"+suffix, "p1d-post.txt", "POST_DOC_SECRET_"+suffix)
	postImg := seedGalleryImage("msg_p1d_img_post_"+suffix, roomID, "p1d-post.png", baseTime.Add(3*time.Minute))

	assertFiveSurfacesBlocked := func(phase string) {
		t.Helper()
		forbiddenDocs := []string{rootDocID, threadDocID, postDocID}
		forbiddenImgs := []string{rootImg.DocumentVersionID, threadImg.DocumentVersionID, postImg.DocumentVersionID}

		// 1. GET /v0/library/documents?view=shared
		st, _, raw := env.request(bob, http.MethodGet, "/v0/library/documents?view=shared", nil, "")
		if st == http.StatusOK {
			for _, id := range forbiddenDocs {
				if strings.Contains(string(raw), id) {
					t.Errorf("%s /v0/library/documents?view=shared leaked doc %s", phase, id)
				}
			}
		} else {
			assertHumanBlocked(t, phase+" /v0/library/documents?view=shared", st, raw)
		}

		// 2. GET /v0/tenants/:tid/me/shared-document-tree
		st, _, raw = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/shared-document-tree", nil, "")
		if st == http.StatusOK {
			for _, id := range forbiddenDocs {
				if strings.Contains(string(raw), id) {
					t.Errorf("%s shared-document-tree leaked doc %s", phase, id)
				}
			}
		} else {
			assertHumanBlocked(t, phase+" shared-document-tree", st, raw)
		}

		// 3. POST /v0/tenants/:tid/agents/:agent/knowledge-sources
		for _, id := range []string{threadDocID, postDocID} {
			st, _, raw = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+bobHelperID+"/knowledge-sources", map[string]any{
				"source_kind": "document", "document_id": id,
			}, "p1d-ks-"+phase+"-"+id)
			assertHumanBlocked(t, phase+" knowledge-sources("+id+")", st, raw)
		}

		// 4. POST /v0/tenants/:tid/ops-canvas/zones
		for _, id := range []string{threadDocID, postDocID} {
			st, _, raw = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/ops-canvas/zones", map[string]any{
				"operationId":    "p1d-zone-" + phase + "-" + id,
				"title":          "Blocked Zone " + phase,
				"color":          "#3B82F6",
				"sharedWikiRefs": []map[string]any{{"kind": "document", "documentId": id}},
			}, "")
			assertHumanBlocked(t, phase+" ops-canvas/zones("+id+")", st, raw)
		}

		// 5. GET /v0/tenants/:tid/library/gallery
		st, _, raw = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/library/gallery", nil, "")
		if st == http.StatusOK {
			for _, vid := range forbiddenImgs {
				if strings.Contains(string(raw), vid) {
					t.Errorf("%s library/gallery leaked image version %s", phase, vid)
				}
			}
		} else {
			assertHumanBlocked(t, phase+" library/gallery", st, raw)
		}
	}

	assertFiveSurfacesBlocked("departed")

	// Benign post-rejoin control: Bob rejoins -> sees postDocID and postImg on all 5 surfaces.
	setSec3450RoomParticipation(t, env, bob, roomID, "joined")
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/library/documents?view=shared", nil, ""); st != http.StatusOK || !strings.Contains(string(raw), postDocID) {
		t.Fatalf("post-rejoin shared view missing postDocID: %d %s", st, raw)
	}
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/shared-document-tree", nil, ""); st != http.StatusOK || !strings.Contains(string(raw), postDocID) {
		t.Fatalf("post-rejoin shared tree missing postDocID: %d %s", st, raw)
	}
	if st, _, raw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/library/gallery", nil, ""); st != http.StatusOK || !strings.Contains(string(raw), postImg.DocumentVersionID) {
		t.Fatalf("post-rejoin gallery missing postImg: %d %s", st, raw)
	}

	// Enterprise suspended member checks (both actor_id set and actor_id IS NULL).
	for _, tc := range []struct {
		name         string
		clearActorID bool
	}{
		{"suspended_actor_id", false},
		{"suspended_null_actor_id", true},
	} {
		setSec3450EnterpriseStatus(t, env, bobMemID, "suspended", tc.clearActorID)
		assertFiveSurfacesBlocked(tc.name)
	}

	// Benign active control: Alice retains full access on gallery and shared docs.
	if st, _, raw := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/library/gallery", nil, ""); st != http.StatusOK || !strings.Contains(string(raw), postImg.DocumentVersionID) {
		t.Fatalf("active Alice gallery failed: %d %s", st, raw)
	}
}

// TestSecurity3450P1ESetRoomParticipationRevokesCollabAndEnqueuesDisconnectHTTP
// verifies that leaving a Room via PUT /v0/rooms/:roomId/participation
// increments document_permission_counts.permission_count and enqueues
// river_job(kind='document.runtime_disconnect') for both root-Room and
// child-Thread bound Documents (for both the Human and their AnotherMe),
// invalidating existing collaboration credentials, and that rejoining triggers
// admission recompute and restores credential issuance.
func TestSecurity3450P1ESetRoomParticipationRevokesCollabAndEnqueuesDisconnectHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	bobAnotherMeID, _, _ := seedSec3450AnotherMe(t, env, "p1e-"+suffix)
	roomID := createPrivateRoom(t, env, alice, "P1E Collab Room "+suffix, "p1e-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, bobAnotherMeID, "member"); code != http.StatusOK {
		t.Fatalf("add Bob AnotherMe: %d %s", code, body)
	}

	// Create root-room native Document and child-thread native Document.
	st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "p1e-root-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create root native doc: %d %s", st, raw)
	}
	var rootDoc roomDocumentResponse
	decode(t, raw, &rootDoc)

	env.createMessage(alice, roomID, "P1E thread root "+suffix, "p1e-th-root-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatalf("lookup root message: %v", err)
	}
	threadID := "rm_3450_p1e_th_" + suffix
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsgID)

	st, _, thRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+threadID+"/documents", map[string]any{}, "p1e-th-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create thread native doc: %d %s", st, thRaw)
	}
	var threadDoc roomDocumentResponse
	decode(t, thRaw, &threadDoc)

	// Pre-departure: Bob obtains collaboration credentials for both rootDoc and threadDoc.
	for _, docID := range []string{rootDoc.ID, threadDoc.ID} {
		code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+docID+"/collaboration-credentials", nil, "")
		if code != http.StatusOK && code != http.StatusCreated {
			t.Fatalf("pre-departure Bob collab cred(%s): %d %s", docID, code, body)
		}
	}

	rootPermBefore := documentPermissionCount(t, env, rootDoc.ID)
	threadPermBefore := documentPermissionCount(t, env, threadDoc.ID)
	rootDiscBobBefore := documentDisconnects(t, env, rootDoc.ID, "actor_acme_bob")
	threadDiscBobBefore := documentDisconnects(t, env, threadDoc.ID, "actor_acme_bob")
	rootDiscAMBefore := documentDisconnects(t, env, rootDoc.ID, bobAnotherMeID)
	threadDiscAMBefore := documentDisconnects(t, env, threadDoc.ID, bobAnotherMeID)

	// Bob departs via SetRoomParticipation(left).
	setSec3450RoomParticipation(t, env, bob, roomID, "left")

	// Assert permission_count strictly incremented and runtime_disconnect jobs enqueued
	// for BOTH rootDoc and threadDoc, for BOTH Bob and Bob's AnotherMe.
	rootPermAfterLeave := documentPermissionCount(t, env, rootDoc.ID)
	threadPermAfterLeave := documentPermissionCount(t, env, threadDoc.ID)
	if rootPermAfterLeave <= rootPermBefore {
		t.Errorf("rootDoc permission_count did not increment on leave: before=%d after=%d", rootPermBefore, rootPermAfterLeave)
	}
	if threadPermAfterLeave <= threadPermBefore {
		t.Errorf("threadDoc permission_count did not increment on leave: before=%d after=%d", threadPermBefore, threadPermAfterLeave)
	}
	if got := documentDisconnects(t, env, rootDoc.ID, "actor_acme_bob"); got <= rootDiscBobBefore {
		t.Errorf("rootDoc river_job document.runtime_disconnect not enqueued for Bob: before=%d after=%d", rootDiscBobBefore, got)
	}
	if got := documentDisconnects(t, env, threadDoc.ID, "actor_acme_bob"); got <= threadDiscBobBefore {
		t.Errorf("threadDoc river_job document.runtime_disconnect not enqueued for Bob: before=%d after=%d", threadDiscBobBefore, got)
	}
	if got := documentDisconnects(t, env, rootDoc.ID, bobAnotherMeID); got <= rootDiscAMBefore {
		t.Errorf("rootDoc river_job document.runtime_disconnect not enqueued for AnotherMe: before=%d after=%d", rootDiscAMBefore, got)
	}
	if got := documentDisconnects(t, env, threadDoc.ID, bobAnotherMeID); got <= threadDiscAMBefore {
		t.Errorf("threadDoc river_job document.runtime_disconnect not enqueued for AnotherMe: before=%d after=%d", threadDiscAMBefore, got)
	}

	// Departed Bob cannot mint collaboration credentials for either document.
	for _, docID := range []string{rootDoc.ID, threadDoc.ID} {
		code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+docID+"/collaboration-credentials", nil, "")
		assertHumanBlocked(t, "departed Bob collab cred("+docID+")", code, body)
	}

	// Rejoin via SetRoomParticipation(active): admission recompute bumps permission_count
	// and restores collaboration credential minting on both rootDoc and threadDoc.
	setSec3450RoomParticipation(t, env, bob, roomID, "joined")
	if got := documentPermissionCount(t, env, rootDoc.ID); got <= rootPermAfterLeave {
		t.Errorf("rootDoc permission_count did not increment on rejoin: afterLeave=%d afterRejoin=%d", rootPermAfterLeave, got)
	}
	if got := documentPermissionCount(t, env, threadDoc.ID); got <= threadPermAfterLeave {
		t.Errorf("threadDoc permission_count did not increment on rejoin: afterLeave=%d afterRejoin=%d", threadPermAfterLeave, got)
	}
	for _, docID := range []string{rootDoc.ID, threadDoc.ID} {
		code, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+docID+"/collaboration-credentials", nil, "")
		if code != http.StatusOK && code != http.StatusCreated {
			t.Fatalf("post-rejoin Bob collab cred(%s): %d %s", docID, code, body)
		}
	}
}

// TestSecurity3450PG17ExplainZeroTempSpills verifies zero temp disk spills
// (Temp Read Blocks == 0 and Temp Written Blocks == 0) across custom, generic,
// and warm auto plan cache modes for all hardened 01061 functions and updated
// sqlc queries, while confirming all three capture_sessions partial indexes
// remain selected on resolve_human_document_access_v2.
func TestSecurity3450PG17ExplainZeroTempSpills(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	_, _, _ = seedSec3450EnterpriseOrg(t, env, "ex-"+suffix)
	bobAnotherMeID, bobMgmtID, _ := seedSec3450AnotherMe(t, env, "ex-"+suffix)
	roomID := createPrivateRoom(t, env, alice, "EX3450 Room "+suffix, "ex3450-room-"+suffix)
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, bobAnotherMeID, "member"); code != http.StatusOK {
		t.Fatalf("add Bob AnotherMe: %d %s", code, body)
	}

	// Seed a document, publication group, gallery image, comment thread, capture session,
	// and a canceled inbox entry so both fast and withdrawn branches execute cleanly.
	docID := "doc_ex3450_" + suffix
	verID := "ver_ex3450_" + suffix
	groupID := "document_publication_group_ex3450_" + suffix
	capID := "cap_ex3450_" + suffix
	capTranscriptDoc := "doc_ex3450_cap_tr_" + suffix
	capDoc := "doc_ex3450_cap_doc_" + suffix
	capAudioDoc := "doc_ex3450_cap_aud_" + suffix
	msgID := "msg_ex3450_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("seed EXPLAIN fixture (%s): %v", sql, err)
		}
	}
	mustExec(`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES
		  ($1, $2, 'EX3450 Img', 'binary', 'actor_acme_alice', 'human', 'actor_acme_alice', 'human', 'active'),
		  ($3, $2, 'EX3450 Cap Tr', 'markdown', 'actor_acme_alice', 'human', 'actor_acme_alice', 'human', 'active'),
		  ($4, $2, 'EX3450 Cap Doc', 'markdown', 'actor_acme_alice', 'human', 'actor_acme_alice', 'human', 'active'),
		  ($5, $2, 'EX3450 Cap Aud', 'binary', 'actor_acme_alice', 'human', 'actor_acme_alice', 'human', 'active')`,
		docID, acmeTenant, capTranscriptDoc, capDoc, capAudioDoc)
	mustExec(`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, source_invocation_id)
		VALUES ($1, $2, $3, 1, 'shot.png', 'binary', 'image/png', 1024, repeat('a', 64), 'obj_ex3450', 'agent_publication', 'actor_acme_alice', 'message-tree:ex3450')`,
		verID, acmeTenant, docID)
	mustExec(`UPDATE documents SET current_version_id=$1 WHERE id=$2`, verID, docID)
	mustExec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		VALUES
		  ('bnd_ex3450_1_' || $1, $2, $3, 'room', $4, 'editor', 'active'),
		  ('bnd_ex3450_2_' || $1, $2, $5, 'room', $4, 'viewer', 'active')`,
		suffix, acmeTenant, docID, roomID, capTranscriptDoc)
	mustExec(`INSERT INTO document_publication_groups(id, tenant_id, room_id, root_path, created_by_actor_id)
		VALUES ($1, $2, $3, 'ex-root', 'actor_acme_alice')`, groupID, acmeTenant, roomID)
	mustExec(`INSERT INTO document_publication_group_items(publication_group_id, tenant_id, ordinal, relative_path, document_id, document_version_id, excerpt)
		VALUES ($1, $2, 0, 'shot.png', $3, $4, '')`, groupID, acmeTenant, docID, verID)
	mustExec(`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'shot.png',
			jsonb_build_array(jsonb_build_object('type','document','content','shot.png','document_id',$4::text,'presentation','card')),
			jsonb_build_array(jsonb_build_object('id','att_ex','document_id',$4::text,'document_version_id',$5::text,'filename','shot.png','media_type','image/png','size_bytes',1024)))`,
		msgID, acmeTenant, roomID, docID, verID)
	capTranscriptVer := "ver_ex3450_cap_tr_" + suffix
	capDocVer := "ver_ex3450_cap_doc_" + suffix
	capAudioVer := "ver_ex3450_cap_aud_" + suffix
	mustExec(`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
		VALUES
		  ($1, $2, $3, 1, 'tr.md', 'markdown', 'text/markdown', 64, repeat('b', 64), 'obj_ex3450_tr', 'ordinary_upload', 'actor_acme_alice'),
		  ($4, $2, $5, 1, 'cap.md', 'markdown', 'text/markdown', 64, repeat('c', 64), 'obj_ex3450_doc', 'ordinary_upload', 'actor_acme_alice'),
		  ($6, $2, $7, 1, 'aud.ogg', 'binary', 'audio/ogg', 64, repeat('d', 64), 'obj_ex3450_aud', 'ordinary_upload', 'actor_acme_alice')`,
		capTranscriptVer, acmeTenant, capTranscriptDoc, capDocVer, capDoc, capAudioVer, capAudioDoc)
	mustExec(`INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, closed_at, provider_room_name, participant_identity, purpose)
		SELECT 'vs_ex3450_' || g || '_' || $1, $2, $3, 'actor_acme_alice', 'closed', now(), 'lk-ex3450-' || g || '-' || $1, 'p_ex3450_' || g || '_' || $1, 'chat_dictation'
		FROM generate_series(0, 300) g`, suffix, acmeTenant, roomID)
	mustExec(`INSERT INTO capture_sessions(
			id, tenant_id, room_id, voice_session_id, created_by_actor_id, status, requested_transcript_start_offset_ms,
			transcript_document_id, transcript_document_version_id,
			document_id, document_version_id,
			source_audio_document_id, source_audio_document_version_id
		) VALUES ($1, $2, $3, 'vs_ex3450_0_' || $4, 'actor_acme_alice', 'finalized', 0, $5, $6, $7, $8, $9, $10)`,
		capID, acmeTenant, roomID, suffix, capTranscriptDoc, capTranscriptVer, capDoc, capDocVer, capAudioDoc, capAudioVer)
	// Seed many filler capture_sessions rows with non-null linked docs so PostgreSQL
	// selects all three partial indexes instead of a tiny-table Seq Scan.
	mustExec(`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		SELECT 'doc_ex3450_f_' || g || '_' || k || '_' || $1, $2, 'Filler', 'markdown', 'actor_acme_alice', 'human', 'actor_acme_alice', 'human', 'active'
		FROM generate_series(1, 300) g, (VALUES ('t'),('d'),('a')) AS v(k)`, suffix, acmeTenant)
	mustExec(`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
		SELECT 'ver_ex3450_f_' || g || '_' || k || '_' || $1, $2, 'doc_ex3450_f_' || g || '_' || k || '_' || $1, 1, 'f.md', 'markdown', 'text/markdown', 16, repeat('e', 64), 'obj_ex3450_f', 'ordinary_upload', 'actor_acme_alice'
		FROM generate_series(1, 300) g, (VALUES ('t'),('d'),('a')) AS v(k)`, suffix, acmeTenant)
	mustExec(`INSERT INTO capture_sessions(
			id, tenant_id, room_id, voice_session_id, created_by_actor_id, status, requested_transcript_start_offset_ms,
			transcript_document_id, transcript_document_version_id,
			document_id, document_version_id,
			source_audio_document_id, source_audio_document_version_id
		)
		SELECT 'cap_ex3450_fill_' || g || '_' || $1, $2, $3, 'vs_ex3450_' || g || '_' || $1, 'actor_acme_alice', 'finalized', 0,
		       'doc_ex3450_f_' || g || '_t_' || $1, 'ver_ex3450_f_' || g || '_t_' || $1,
		       'doc_ex3450_f_' || g || '_d_' || $1, 'ver_ex3450_f_' || g || '_d_' || $1,
		       'doc_ex3450_f_' || g || '_a_' || $1, 'ver_ex3450_f_' || g || '_a_' || $1
		FROM generate_series(1, 300) g`, suffix, acmeTenant, roomID)
	mustExec(`ANALYZE`)

	getAuthPubGroupSQL := loadSlice2CompiledSQLCConst(t, "document_publication_groups.sql.go", "getAuthorizedDocumentPublicationGroup")
	listIdxPubGroupSQL := loadSlice2CompiledSQLCConst(t, "document_publication_groups.sql.go", "listIndexedDocumentPublicationGroupItems")
	listLegPubRoomSQL := loadSlice2CompiledSQLCConst(t, "document_publication_groups.sql.go", "listLegacyDocumentPublicationGroupItemsByRoom")
	listLegPubAcctSQL := loadSlice2CompiledSQLCConst(t, "document_publication_groups.sql.go", "listLegacyDocumentPublicationGroupItemsByAccount")
	listGallerySQL := loadSlice2CompiledSQLCConst(t, "library_gallery.sql.go", "listLibraryGalleryImages")
	getGalleryStateSQL := loadSlice2CompiledSQLCConst(t, "library_gallery.sql.go", "getLibraryGalleryItemState")
	listCommentRefActorsSQL := loadSlice2CompiledSQLCConst(t, "room_document_comments.sql.go", "listCurrentDocumentCommentRoomReferenceActorsForHuman")

	largeIDs := make([]string, 205)
	largeIDs[0] = docID
	for i := 1; i < len(largeIDs); i++ {
		largeIDs[i] = fmt.Sprintf("doc_ex3450_pad_%03d", i)
	}
	largeArrSQL := "ARRAY['" + strings.Join(largeIDs, "','") + "']::text[]"

	conn, err := env.pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	type explainCase struct {
		name              string
		sql               string
		args              string
		requireIndexNames []string
	}
	cases := []explainCase{
		{
			name: "resolve_human_document_access_v2_capture_indexes",
			sql:  `SELECT * FROM public.resolve_human_document_access_v2($1, $2)`,
			args: fmt.Sprintf("'account_bob','%s'", capTranscriptDoc),
			requireIndexNames: []string{
				"idx_capture_sessions_transcript_document_id",
				"idx_capture_sessions_document_id",
				"idx_capture_sessions_source_audio_document_id",
			},
		},
		{
			name: "resolve_human_documents_access_v2_null",
			sql:  `SELECT * FROM public.resolve_human_documents_access_v2($1)`,
			args: `'account_bob'`,
		},
		{
			name: "resolve_human_documents_access_v2_small",
			sql:  `SELECT * FROM public.resolve_human_documents_access_v2($1, $2::text[])`,
			args: fmt.Sprintf("'account_bob',ARRAY['%s']::text[]", docID),
		},
		{
			name: "resolve_human_documents_access_v2_large",
			sql:  `SELECT * FROM public.resolve_human_documents_access_v2($1, $2::text[])`,
			args: fmt.Sprintf("'account_bob',%s", largeArrSQL),
		},
		{
			name: "resolve_agent_document_access_v2",
			sql:  `SELECT * FROM public.resolve_agent_document_access_v2($1, $2)`,
			args: fmt.Sprintf("'%s','%s'", bobMgmtID, docID),
		},
		{
			name: "GetAuthorizedDocumentPublicationGroup",
			sql:  getAuthPubGroupSQL,
			args: fmt.Sprintf("'%s','%s','account_bob'", roomID, groupID),
		},
		{
			name: "ListIndexedDocumentPublicationGroupItems",
			sql:  listIdxPubGroupSQL,
			args: fmt.Sprintf("'account_bob','%s',50", groupID),
		},
		{
			name: "ListLegacyDocumentPublicationGroupItemsByRoom",
			sql:  listLegPubRoomSQL,
			args: fmt.Sprintf("'%s','account_bob'", roomID),
		},
		{
			name: "ListLegacyDocumentPublicationGroupItemsByAccount",
			sql:  listLegPubAcctSQL,
			args: `'account_bob'`,
		},
		{
			name: "ListLibraryGalleryImages",
			sql:  listGallerySQL,
			args: fmt.Sprintf("true,'account_bob','%s','actor_acme_bob','',false,'all','',false,NULL::timestamptz,'',30", acmeTenant),
		},
		{
			name: "GetLibraryGalleryItemState",
			sql:  getGalleryStateSQL,
			args: fmt.Sprintf("'account_bob','actor_acme_bob','%s','%s'", acmeTenant, verID),
		},
		{
			name: "ListCurrentDocumentCommentRoomReferenceActorsForHuman",
			sql:  listCommentRefActorsSQL,
			args: fmt.Sprintf("'account_bob','%s','%s',ARRAY['actor_acme_alice','actor_acme_bob']::text[]", docID, roomID),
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

	for i, tc := range cases {
		for j, pm := range modes {
			stmt := fmt.Sprintf("s3450_ex_%d_%d", i, j)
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
			if pm.name == "force_custom" && len(tc.requireIndexNames) > 0 {
				planText := string(raw)
				for _, idxName := range tc.requireIndexNames {
					if !strings.Contains(planText, idxName) {
						t.Errorf("%s (%s) missing expected partial index %q in plan:\n%s", tc.name, pm.mode, idxName, planText)
					}
				}
			}
		}
	}
}
