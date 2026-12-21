package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSignedRunCommunication(t *testing.T) {
	allowParallelIntegrationTest(t)
	exerciseSignedRun(t, "room")
}

func TestSignedRunCommunicationThread(t *testing.T) {
	allowParallelIntegrationTest(t)
	exerciseSignedRun(t, "thread")
}

func TestSignedRunCommunicationDecision(t *testing.T) {
	allowParallelIntegrationTest(t)
	exerciseSignedRun(t, "decision")
}

func TestSignedRunCommunicationLostResponseAndRestart(t *testing.T) {
	allowParallelIntegrationTest(t)
	exerciseSignedRun(t, "restart")
}

func exerciseSignedRun(t *testing.T, scenario string) {
	t.Helper()
	key := strings.Repeat("k", 32)
	configure := withConfig(func(c *config.Config) {
		c.SigningKey = key
	})
	env, _, ordinary, room := newAgentCLIIdentity(t, configure)
	ctx := t.Context()
	const run = "run_test_native_communication"
	const actor = "actor_acme_official"
	contextKey := `["meta","` + acmeOfficialAgentManagementID + `","room","` + room + `"]`
	target, inbox := room, "room:"+room
	if scenario == "thread" {
		if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id,tenant_id,room_id,author_actor_id,body,segments)
	VALUES ('msg_native_root',$1,$2,$3,'Root','[{"type":"text","content":"Root"}]')`, acmeTenant, room, actor); err != nil {
			t.Fatal(err)
		}
		target = "room_native_thread"
		inbox = "thread:" + target
		createThreadRoomFixture(t, env.pool, room, target, "msg_native_root")
	}
	insertActiveExecutionContextAndRun(t, env, contextKey, "meta", actor, acmeOfficialAgentManagementID, room, "", run)
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET attempt_count=1, visibility_kind='foreground', status_room_id=$2 WHERE run_id=$1`, run, target); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id,tenant_id,room_id,author_actor_id,body,segments)
	VALUES ('msg_native_source',$1,$2,'actor_acme_alice','Source','[{"type":"text","content":"Source"}]')`, acmeTenant, target); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO agent_runtime_inputs (context_key,input_id,payload,payload_hash,source_kind,source_inbox_id,source_message_id,status,local_run_id,selection_result)
	VALUES ($1,'input_native','{}',sha256(convert_to('{}','UTF8')),'inbox',$2,'msg_native_source','handled',$3,'{"selected":"trusted_inbox_notification","effective":"enqueue"}')`, contextKey, inbox, run); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO agent_local_run_inputs (run_id,context_key,input_id,relation,ordinal)
	VALUES ($1,$2,'input_native','initial',1)`, run, contextKey); err != nil {
		t.Fatal(err)
	}

	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id,workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatal(err)
	}
	svc := agentcredential.NewWithSigningKey(env.pool, []byte(key))
	managed, _, err := svc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Native test", placement, nil)
	if err != nil {
		t.Fatal(err)
	}
	exchange := func() (string, string) {
		t.Helper()
		body, err := json.Marshal(map[string]string{"run_id": run, "context_kind": "room", "context_id": room, "policy_mode": "default"})
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+"/internal/v1/agent-run-tokens/exchange", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+managed.AccessToken)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-TeamHub-Run-Communication", "v1")
		res, err := env.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var issued runTokenExchangeResponse
		grant := res.Header.Get("X-TeamHub-Run-Grant")
		if res.StatusCode != http.StatusCreated || res.Header.Get("X-TeamHub-Run-Communication") != "v1" || grant == "" ||
			json.NewDecoder(res.Body).Decode(&issued) != nil || issued.AccessToken == "" {
			t.Fatalf("exchange failed: status %d", res.StatusCode)
		}
		return issued.AccessToken, grant
	}
	token, grant := exchange()
	const endpoint = "/api/agent/v1/run-communication"
	const answer = `{"action":"reply","text":"Public result"}`
	postWithGrants := func(ctx context.Context, credential, payload string, grants ...string) (int, string) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+endpoint, bytes.NewBufferString(payload))
		if err != nil {
			return 0, ""
		}
		req.Header.Set("Authorization", "Bearer "+credential)
		for _, value := range grants {
			if value != "" {
				req.Header.Add("X-TeamHub-Run-Grant", value)
			}
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := env.server.Client().Do(req)
		if err != nil {
			return 0, ""
		}
		defer res.Body.Close()
		var result struct {
			State string `json:"state"`
		}
		if res.StatusCode == http.StatusOK && json.NewDecoder(res.Body).Decode(&result) != nil {
			return 0, ""
		}
		return res.StatusCode, result.State
	}
	post := func(ctx context.Context, credential, payload string) (int, string) {
		if grant == "" {
			return postWithGrants(ctx, credential, payload)
		}
		return postWithGrants(ctx, credential, payload, grant)
	}
	expect := func(payload string, want int, state string) {
		t.Helper()
		if status, got := post(ctx, token, payload); status != want || got != state {
			t.Fatalf("got status %d state %q, want %d %q", status, got, want, state)
		}
	}
	if code, _ := post(ctx, ordinary.AccessToken, answer); code != http.StatusUnauthorized && code != http.StatusForbidden {
		t.Fatalf("legacy credential status %d", code)
	}
	if code, _ := postWithGrants(ctx, "invalid-run-token", answer); code != http.StatusUnauthorized {
		t.Fatalf("missing grant must preserve bearer 401, got %d", code)
	}
	if code, _ := postWithGrants(ctx, "invalid-run-token", answer, grant, grant); code != http.StatusUnauthorized {
		t.Fatalf("duplicate grant must preserve bearer 401, got %d", code)
	}
	if code, _ := postWithGrants(ctx, token, answer, grant, grant); code != http.StatusForbidden {
		t.Fatalf("duplicate valid grant must be forbidden, got %d", code)
	}
	previous := grant
	grant = ""
	expect(answer, 403, "")
	token, grant = exchange()
	current := grant
	grant = previous
	expect(answer, 403, "")
	grant = current
	for _, field := range []string{"inbox_id", "room_id", "agent_id", "run_id", "thread_id", "tenant_id"} {
		expect(`{"action":"reply","text":"Misrouted","`+field+`":"other"}`, 400, "")
	}
	expect(`{"action":"reply","text":"NO_REPLY"}`, 400, "")
	expect(`{"action":"status","receipt":"reply"}`, 200, "unknown")
	expect(`{"action":"progress","text":"Investigating"}`, 200, "confirmed")
	expect(`{"action":"status","receipt":"progress"}`, 200, "confirmed")
	expect(`{"action":"status","receipt":"reply"}`, 200, "unknown")

	assertNotDelivered := func() {
		t.Helper()
		q := store.New(env.pool)
		replied, err := q.GetAgentLocalRunReplyDelivered(ctx, store.GetAgentLocalRunReplyDeliveredParams{ContextKey: contextKey, RunID: run})
		if err != nil || replied {
			t.Fatalf("a progress or decision was counted as a final answer: replied=%v err=%v", replied, err)
		}
		inboxes, err := q.ListAgentLocalRunReplyInboxes(ctx, store.ListAgentLocalRunReplyInboxesParams{ContextKey: contextKey, RunID: run})
		if err != nil || len(inboxes) != 0 {
			t.Fatalf("premature inbox receipts: count=%d err=%v", len(inboxes), err)
		}
	}
	assertNotDelivered()
	if scenario == "decision" {
		const question = `{"action":"decision","text":"Choose","options":["First","Second"]}`
		expect(question, 200, "confirmed")
		token, grant = exchange()
		expect(question, 200, "confirmed")
		expect(`{"action":"status","receipt":"decision"}`, 200, "confirmed")
		expect(`{"action":"status","receipt":"reply"}`, 200, "unknown")
		assertNotDelivered()
		expect(answer, 200, "confirmed")
		expect(`{"action":"status","receipt":"reply"}`, 200, "confirmed")
		var n int
		if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM messages m JOIN decisions d ON d.message_id=m.id WHERE m.local_run_id=$1 AND m.room_id=$2 AND m.author_actor_id=$3 AND m.continues`, run, target, actor).Scan(&n); err != nil || n != 1 {
			t.Fatalf("decisions=%d error=%v", n, err)
		}
		return
	}
	if scenario == "restart" {
		// Lose the first response after the server commits. The new instance
		// has only the database and a newly exchanged credential.
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+endpoint, strings.NewReader(answer))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-TeamHub-Run-Grant", grant)
		req.Header.Set("Content-Type", "application/json")
		res, err := env.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		env.server.Close()
		env, _ = newTaskWorkerEnvWithDatabase(t, env.databaseURL, configure)
		token, grant = exchange()
		digest := sha256.Sum256([]byte(answer))
		expect(`{"action":"status","receipt":"reply","digest":"`+hex.EncodeToString(digest[:])+`"}`, 200, "confirmed")
	} else {
		results := make(chan bool, 2)
		for range 2 {
			go func() {
				status, state := post(ctx, token, answer)
				results <- status == 200 && state == "confirmed"
			}()
		}
		for range 2 {
			if !<-results {
				t.Error("concurrent reply did not resolve to the same receipt")
			}
		}
	}
	token, grant = exchange()
	expect(answer, 200, "confirmed")
	expect(`{"action":"reply","text":"Different"}`, 409, "")
	expect(`{"action":"status","receipt":"reply"}`, 200, "confirmed")
	expect(`{"action":"status","receipt":"reply","digest":"`+strings.Repeat("0", 64)+`"}`, 200, "unknown")
	var replies, progress int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE NOT continues), count(*) FILTER (WHERE continues)
	FROM messages WHERE local_run_id=$1 AND room_id=$2 AND author_actor_id=$3 AND message_kind='conversation'`, run, target, actor).Scan(&replies, &progress); err != nil || replies != 1 || progress != 1 {
		t.Fatalf("replies=%d progress=%d error=%v", replies, progress, err)
	}
	if target != room {
		var n int
		if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE local_run_id=$1 AND room_id<>$2`, run, target).Scan(&n); err != nil || n != 0 {
			t.Fatalf("writes outside Thread=%d error=%v", n, err)
		}
	}
	// The same signed token and durable receipt do not authorize another
	// target if the live Run has changed since the first delivery.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status_room_id=NULL WHERE run_id=$1`, run); err != nil {
		t.Fatal(err)
	}
	expect(answer, 403, "")
	expect(`{"action":"status","receipt":"reply"}`, 403, "")
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status_room_id=$2 WHERE run_id=$1`, run, target); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET cancellation_requested=true WHERE run_id=$1`, run); err != nil {
		t.Fatal(err)
	}
	if code, _ := post(ctx, token, answer); code != http.StatusForbidden && code != http.StatusUnauthorized {
		t.Fatalf("canceled Run status %d", code)
	}
}
