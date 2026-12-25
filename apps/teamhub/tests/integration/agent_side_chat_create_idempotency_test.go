package integration_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestAgentSideChatCreateOperationIDLostResponseConflictConcurrencyAndBranchReplay(t *testing.T) {
	allowParallelIntegrationTest(t)
	const signingSecret = "side-chat-idem-integration-signing-key-32b!"

	env, alice, _, metaRoomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
	}))
	ctx := t.Context()
	signingKey := []byte(signingSecret)

	// Promote Alice's official agent to AnotherMe representing Alice.
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations
		SET agent_type='anotherme', represented_human_actor_id='actor_acme_alice'
		WHERE actor_id='actor_acme_official' AND tenant_id=$1
	`, acmeTenant); err != nil {
		t.Fatalf("promote official agent to anotherme: %v", err)
	}

	var officialRev int64
	if err := env.pool.QueryRow(ctx, `
		SELECT assignment_revision
		FROM agent_registrations
		WHERE actor_id='actor_acme_official' AND tenant_id=$1
	`, acmeTenant).Scan(&officialRev); err != nil {
		t.Fatalf("read official assignment revision: %v", err)
	}

	// Create a Group Room where Alice and her official agent are members, plus a peer room for Bob.
	groupRoomID := createPrivateRoom(t, env, alice, "SideChat Idem Group", "alice-side-chat-idem-group")
	status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+groupRoomID+"/members/actor_acme_official", map[string]any{"role": "member"}, "add-official-to-group")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("add official agent to group room status=%d body=%s", status, body)
	}
	bob := seedPeerHuman(t, env)
	bobRoomID := createPrivateRoom(t, env, bob, "Bob Isolated Room", "bob-side-chat-isolated-room")

	// The Run Token defaults to the private Group Room created by newAgentCLIIdentity.
	now := time.Now().UTC()
	expiresAt := now.Add(10 * time.Minute)
	claims := agentcredential.RunTokenClaims{
		JTI:                "run_token_sc_idem_anotherme",
		TenantID:           acmeTenant,
		AgentID:            acmeOfficialAgentManagementID,
		AgentActorID:       "actor_acme_official",
		RunID:              "run_sc_idem_anotherme",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          metaRoomID,
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: officialRev,
		IAT:                now.Unix(),
		EXP:                expiresAt.Unix(),
	}
	anotherMeToken, err := agentcredential.SignRunToken(signingKey, claims)
	if err != nil {
		t.Fatalf("SignRunToken: %v", err)
	}
	var ctxKey string
	if err := env.pool.QueryRow(ctx, `
		SELECT context_key FROM agent_execution_contexts
		WHERE tenant_id=$1 AND agent_actor_id=$2 AND room_id=$3 AND context_kind='meta'
		LIMIT 1
	`, claims.TenantID, claims.AgentActorID, claims.ContextID).Scan(&ctxKey); err != nil {
		t.Fatalf("lookup meta context_key: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_local_runs(run_id, context_key, status)
		VALUES($1, $2, 'queued')
	`, claims.RunID, ctxKey); err != nil {
		t.Fatalf("insert agent_local_runs: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_run_tokens(
			jti, tenant_id, agent_actor_id, agent_management_id, run_id,
			context_kind, context_id, participant_task_id, policy_mode,
			assignment_revision, issued_at, expires_at
		) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
	`,
		claims.JTI, claims.TenantID, claims.AgentActorID, claims.AgentID, claims.RunID,
		claims.ContextKind, claims.ContextID, "", claims.PolicyMode,
		claims.AssignmentRevision, now, expiresAt,
	); err != nil {
		t.Fatalf("insert agent_run_tokens: %v", err)
	}

	callCreate := func(opID string, payload map[string]any) (int, []byte) {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+"/api/agent/v1/side-chats/create", bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+anotherMeToken)
		req.Header.Set("Content-Type", "application/json")
		if opID != "" {
			req.Header.Set("X-TeamHub-Operation-Id", opID)
		}
		resp, err := env.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out bytes.Buffer
		_, _ = out.ReadFrom(resp.Body)
		return resp.StatusCode, out.Bytes()
	}

	// 1. Drop every response byte after TeamHub commits a plain operation_id create
	// with an initial_prompt, then retry with the same operation_id.
	lostPayload := map[string]any{
		"title":          "Lost response check",
		"initial_prompt": "Inspect deployment readiness without duplicating this prompt.",
		"operation_id":   "op_side_chat_lost_1",
	}
	encodedLost, err := json.Marshal(lostPayload)
	if err != nil {
		t.Fatal(err)
	}
	var forwarded atomic.Int32
	committedStatus := make(chan int, 1)
	dropProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, incoming *http.Request) {
		forwarded.Add(1)
		upstreamReq, reqErr := http.NewRequestWithContext(incoming.Context(), http.MethodPost, env.server.URL+"/api/agent/v1/side-chats/create", incoming.Body)
		if reqErr != nil {
			committedStatus <- 0
			return
		}
		upstreamReq.Header = incoming.Header.Clone()
		upstreamResp, doErr := http.DefaultClient.Do(upstreamReq)
		if doErr != nil {
			committedStatus <- 0
			return
		}
		_, _ = io.Copy(io.Discard, upstreamResp.Body)
		_ = upstreamResp.Body.Close()
		committedStatus <- upstreamResp.StatusCode
		if conn, _, hijackErr := w.(http.Hijacker).Hijack(); hijackErr == nil {
			_ = conn.Close()
		}
	}))
	registerIntegrationServerCleanup(t, dropProxy)

	lostReq, err := http.NewRequestWithContext(ctx, http.MethodPost, dropProxy.URL, bytes.NewReader(encodedLost))
	if err != nil {
		t.Fatal(err)
	}
	lostReq.Header.Set("Authorization", "Bearer "+anotherMeToken)
	lostReq.Header.Set("Content-Type", "application/json")
	lostReq.Header.Set("X-TeamHub-Operation-Id", "op_side_chat_lost_1")
	lostResp, lostErr := (&http.Client{Timeout: 5 * time.Second}).Do(lostReq)
	if lostResp != nil {
		_ = lostResp.Body.Close()
	}
	if lostErr == nil || <-committedStatus != http.StatusCreated || forwarded.Load() != 1 {
		t.Fatalf("expected committed create with dropped response: err=%v calls=%d", lostErr, forwarded.Load())
	}

	retryStatus, retryBody := callCreate("op_side_chat_lost_1", lostPayload)
	if retryStatus != http.StatusCreated {
		t.Fatalf("lost-response retry status=%d body=%s", retryStatus, retryBody)
	}
	var replayed teamhubagentapi.AgentSideChatSummary
	decode(t, retryBody, &replayed)
	if replayed.Id == "" || replayed.Title != "Lost response check" || replayed.SideChatOfRoomId != metaRoomID {
		t.Fatalf("unexpected replayed side chat summary: %+v", replayed)
	}
	rooms := countRows(t, env, `SELECT count(*) FROM rooms WHERE side_chat_of_room_id=$1 AND name='Lost response check'`, metaRoomID)
	if rooms != 1 {
		t.Fatalf("expected exactly 1 Side Chat room after lost-response retry, got %d", rooms)
	}
	prompts := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, replayed.Id)
	if prompts != 1 {
		t.Fatalf("expected exactly 1 initial prompt message after lost-response retry, got %d", prompts)
	}
	replays := countRows(t, env, `SELECT count(*) FROM command_replays WHERE operation='createSideChat' AND key='op_side_chat_lost_1' AND resource_id=$1`, replayed.Id)
	if replays != 1 {
		t.Fatalf("expected durable createSideChat replay record, got %d", replays)
	}
	t.Logf("Lost response retry: HTTP %d, rooms=%d, prompts=%d, command_replays=%d", retryStatus, rooms, prompts, replays)

	// 2. Reusing the same operation_id with changed payload or different room fails with 409 idempotency_conflict.
	conflictStatus, conflictBody := callCreate("op_side_chat_lost_1", map[string]any{
		"title":        "Changed title",
		"operation_id": "op_side_chat_lost_1",
	})
	if conflictStatus != http.StatusConflict || !bytes.Contains(conflictBody, []byte("idempotency_conflict")) {
		t.Fatalf("changed title conflict status=%d body=%s", conflictStatus, conflictBody)
	}
	otherRoomConflictStatus, otherRoomConflictBody := callCreate("op_side_chat_lost_1", map[string]any{
		"room_id":        groupRoomID,
		"title":          "Lost response check",
		"initial_prompt": "Inspect deployment readiness without duplicating this prompt.",
		"operation_id":   "op_side_chat_lost_1",
	})
	if otherRoomConflictStatus != http.StatusConflict || !bytes.Contains(otherRoomConflictBody, []byte("idempotency_conflict")) {
		t.Fatalf("different room conflict status=%d body=%s", otherRoomConflictStatus, otherRoomConflictBody)
	}

	// 3. An unauthorized Room must fail before an existing key can reveal a conflict.
	unauthStatus, unauthBody := callCreate("op_side_chat_lost_1", map[string]any{
		"room_id":      bobRoomID,
		"title":        "Lost response check",
		"operation_id": "op_side_chat_lost_1",
	})
	if unauthStatus != http.StatusNotFound {
		t.Fatalf("unauthorized room status=%d want 404 body=%s", unauthStatus, unauthBody)
	}
	assertRejectedWithoutReplay := func(opID string, payload map[string]any, wantStatus int, wantCode teamhubagentapi.AgentApiErrorCode) {
		t.Helper()
		status, body := callCreate(opID, payload)
		var response teamhubagentapi.AgentApiErrorEnvelope
		decode(t, body, &response)
		if status != wantStatus || response.Error.Code != wantCode {
			t.Fatalf("%s status=%d body=%s, want %d/%s", opID, status, body, wantStatus, wantCode)
		}
		rows := countRows(t, env, `SELECT count(*) FROM command_replays WHERE key=$1`, opID)
		if rows != 0 {
			t.Fatalf("rejected operation %s left %d replay rows", opID, rows)
		}
		t.Logf("%s: HTTP %d %s, command_replays=%d", opID, status, response.Error.Code, rows)
	}
	assertRejectedWithoutReplay("op_unauthorized", map[string]any{
		"room_id": bobRoomID, "title": "Unauthorized",
	}, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound)

	// 4. A distinct operation_id with the same payload creates a second Side Chat.
	secondStatus, secondBody := callCreate("op_side_chat_distinct_2", map[string]any{
		"title":        "Lost response check",
		"operation_id": "op_side_chat_distinct_2",
	})
	if secondStatus != http.StatusCreated {
		t.Fatalf("second distinct create status=%d body=%s", secondStatus, secondBody)
	}
	var secondCreated teamhubagentapi.AgentSideChatSummary
	decode(t, secondBody, &secondCreated)
	if secondCreated.Id == "" || secondCreated.Id == replayed.Id {
		t.Fatalf("distinct operation_id reused earlier side chat: first=%q second=%q", replayed.Id, secondCreated.Id)
	}

	// 5. Concurrent retries with the same operation_id for a /btw Side Cabin serialize cleanly.
	const concurrentAttempts = 4
	var wg sync.WaitGroup
	ids := make([]string, concurrentAttempts)
	statuses := make([]int, concurrentAttempts)
	bodies := make([][]byte, concurrentAttempts)
	for i := range concurrentAttempts {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			st, raw := callCreate("op_btw_concurrent_1", map[string]any{
				"room_id":      groupRoomID,
				"kind":         "btw",
				"title":        "Concurrent cabin",
				"operation_id": "op_btw_concurrent_1",
			})
			statuses[idx] = st
			bodies[idx] = raw
			if st == http.StatusCreated {
				var item teamhubagentapi.AgentSideChatSummary
				if json.Unmarshal(raw, &item) == nil {
					ids[idx] = item.Id
				}
			}
		}(i)
	}
	wg.Wait()
	for i := range concurrentAttempts {
		if statuses[i] != http.StatusCreated || ids[i] == "" || ids[i] != ids[0] {
			t.Fatalf("concurrent attempt %d status=%d id=%q want %q body=%s", i, statuses[i], ids[i], ids[0], bodies[i])
		}
	}
	cabins := countRows(t, env, `SELECT count(*) FROM rooms WHERE side_chat_of_room_id=$1 AND name='Concurrent cabin'`, groupRoomID)
	if cabins != 1 {
		t.Fatalf("expected 1 concurrent /btw cabin, got %d", cabins)
	}
	t.Logf("Concurrent /btw retries: HTTP %v, rooms=%d", statuses, cabins)

	// 6. Named branches require a Direct Room and a fork point from that same Room.
	direct := requestDirectRoom(alice, env.server.URL, "actor_acme_official")
	if direct.err != nil || direct.roomID == "" {
		t.Fatalf("open Direct Room: %v status=%d", direct.err, direct.status)
	}
	directRoomID := direct.roomID
	rootMsg := createHumanMessage(t, env, alice, directRoomID, "Compare migration strategies for side chat replay.", "side-chat-idem-root-msg")
	branchPayload := func(operationID, title string) map[string]any {
		return map[string]any{
			"room_id":                directRoomID,
			"title":                  title,
			"forked_from_message_id": rootMsg,
			"branch_request_id":      "br_idem_1",
			"operation_id":           operationID,
		}
	}
	b1Status, b1Body := callCreate("op_branch_1", branchPayload("op_branch_1", "Branch replay title"))
	if b1Status != http.StatusCreated {
		t.Fatalf("branch create status=%d body=%s", b1Status, b1Body)
	}
	var branch1 teamhubagentapi.AgentSideChatSummary
	decode(t, b1Body, &branch1)
	if branch1.Id == "" || branch1.SideChatOfRoomId != directRoomID || branch1.ForkedFromMessageId == nil || *branch1.ForkedFromMessageId != rootMsg {
		t.Fatalf("unexpected branch origin: %+v", branch1)
	}

	// Same branch_request_id under a fresh operation_id replays the existing branch and binds the new operation_id.
	b2Status, b2Body := callCreate("op_branch_2", branchPayload("op_branch_2", "Branch replay title"))
	if b2Status != http.StatusCreated {
		t.Fatalf("branch replay with new operation_id status=%d body=%s", b2Status, b2Body)
	}
	var branch2 teamhubagentapi.AgentSideChatSummary
	decode(t, b2Body, &branch2)
	if branch2.Id != branch1.Id {
		t.Fatalf("branch replay created duplicate: first=%q second=%q", branch1.Id, branch2.Id)
	}
	for _, key := range []struct{ operation, token string }{
		{"createChatBranch", "br_idem_1"},
		{"createSideChat", "op_branch_1"},
		{"createSideChat", "op_branch_2"},
	} {
		if got := countRows(t, env, `SELECT count(*) FROM command_replays WHERE operation=$1 AND key=$2 AND resource_id=$3`, key.operation, key.token, branch1.Id); got != 1 {
			t.Fatalf("expected one replay binding %s to the original branch, got %d", key.token, got)
		}
	}

	// Omit the branch key to prove the new operation binding rejects changed input on its own.
	bConflictStatus, bConflictBody := callCreate("op_branch_2", map[string]any{
		"room_id": directRoomID, "title": "Unrelated branch", "operation_id": "op_branch_2",
	})
	if bConflictStatus != http.StatusConflict || !bytes.Contains(bConflictBody, []byte("idempotency_conflict")) {
		t.Fatalf("reused branch-bound operation_id status=%d body=%s", bConflictStatus, bConflictBody)
	}
	assertRejectedWithoutReplay("op_branch_3", branchPayload("op_branch_3", "Changed branch title"),
		http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict)
	branches := countRows(t, env, `SELECT count(*) FROM rooms WHERE side_chat_of_room_id=$1`, directRoomID)
	if branches != 1 {
		t.Fatalf("expected 1 branch side chat, got %d", branches)
	}
	t.Logf("Direct Room branch: HTTP %d/%d, branches=%d, both operation IDs bound, changed operation payload HTTP %d", b1Status, b2Status, branches, bConflictStatus)

	// 7. Reject a fresh key after the parent Group Room is archived.
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+groupRoomID+"/archive", map[string]any{"archived": true}, "")
	if status != http.StatusOK {
		t.Fatalf("archive parent room status=%d body=%s", status, body)
	}
	assertRejectedWithoutReplay("op_archived", map[string]any{
		"room_id": groupRoomID, "title": "Archived parent",
	}, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict)
}
