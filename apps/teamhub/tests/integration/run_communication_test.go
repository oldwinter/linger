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

func TestSignedRunCommunicationSameInboxSteer(t *testing.T) {
	allowParallelIntegrationTest(t)
	for _, scenario := range []string{"room", "thread", "decision"} {
		t.Run(scenario, func(t *testing.T) {
			key := strings.Repeat("s", 32)
			configure := withConfig(func(c *config.Config) {
				c.SigningKey = key
			})
			env, _, _, room := newAgentCLIIdentity(t, configure)
			ctx := t.Context()
			run := "run_test_native_steer_" + scenario
			const actor = "actor_acme_official"
			contextKey := `["meta","` + acmeOfficialAgentManagementID + `","room","` + room + `"]`
			target, inbox := room, "room:"+room
			if scenario == "thread" {
				if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id,tenant_id,room_id,author_actor_id,body,segments)
	VALUES ('msg_steer_root',$1,$2,$3,'Root','[{"type":"text","content":"Root"}]')`, acmeTenant, room, actor); err != nil {
					t.Fatal(err)
				}
				target = "room_native_steer_thread"
				inbox = "thread:" + target
				createThreadRoomFixture(t, env.pool, room, target, "msg_steer_root")
			}
			insertActiveExecutionContextAndRun(t, env, contextKey, "meta", actor, acmeOfficialAgentManagementID, room, "", run)
			if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET attempt_count=1, visibility_kind='foreground', status_room_id=$2 WHERE run_id=$1`, run, target); err != nil {
				t.Fatal(err)
			}
			insertInput := func(msgID, inputID, relation string, ordinal int, selection string) {
				t.Helper()
				if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id,tenant_id,room_id,author_actor_id,body,segments)
	VALUES ($1,$2,$3,'actor_acme_alice','Message','[{"type":"text","content":"Message"}]')`, msgID, acmeTenant, target); err != nil {
					t.Fatal(err)
				}
				var steerOutcome *string
				if relation == "steer" {
					steerOutcome = strPtr("applied")
				}
				if _, err := env.pool.Exec(ctx, `INSERT INTO agent_runtime_inputs (context_key,input_id,payload,payload_hash,source_kind,source_inbox_id,source_message_id,status,local_run_id,selection_result,steer_outcome)
	VALUES ($1,$2,'{}',sha256(convert_to('{}','UTF8')),'inbox',$3,$4,'handled',$5,$6::jsonb,$7)`,
					contextKey, inputID, inbox, msgID, run, selection, steerOutcome); err != nil {
					t.Fatal(err)
				}
				if _, err := env.pool.Exec(ctx, `INSERT INTO agent_local_run_inputs (run_id,context_key,input_id,relation,ordinal)
	VALUES ($1,$2,$3,$4,$5)`, run, contextKey, inputID, relation, ordinal); err != nil {
					t.Fatal(err)
				}
			}
			insertInput("msg_steer_initial", "input_initial", "initial", 0, `{"selected":"trusted_inbox_notification","effective":"enqueue"}`)

			var placement agentcredential.ExpectedPlacement
			if err := env.pool.QueryRow(ctx, `SELECT computer_id,workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
				t.Fatal(err)
			}
			svc := agentcredential.NewWithSigningKey(env.pool, []byte(key))
			managed, _, err := svc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Native steer test", placement, nil)
			if err != nil {
				t.Fatal(err)
			}
			body, err := json.Marshal(map[string]string{"run_id": run, "context_kind": "room", "context_id": room, "policy_mode": "default"})
			if err != nil {
				t.Fatal(err)
			}
			exReq, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+"/internal/v1/agent-run-tokens/exchange", bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			exReq.Header.Set("Authorization", "Bearer "+managed.AccessToken)
			exReq.Header.Set("Content-Type", "application/json")
			exReq.Header.Set("X-TeamHub-Run-Communication", "v1")
			exRes, err := env.server.Client().Do(exReq)
			if err != nil {
				t.Fatal(err)
			}
			defer exRes.Body.Close()
			var issued runTokenExchangeResponse
			grant := exRes.Header.Get("X-TeamHub-Run-Grant")
			if exRes.StatusCode != http.StatusCreated || grant == "" || json.NewDecoder(exRes.Body).Decode(&issued) != nil {
				t.Fatalf("exchange failed: status %d", exRes.StatusCode)
			}

			expect := func(payload string, want int, wantState string) {
				t.Helper()
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+"/api/agent/v1/run-communication", strings.NewReader(payload))
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
				req.Header.Set("X-TeamHub-Run-Grant", grant)
				req.Header.Set("Content-Type", "application/json")
				res, err := env.server.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer res.Body.Close()
				var result struct {
					State string `json:"state"`
				}
				if res.StatusCode == http.StatusOK && json.NewDecoder(res.Body).Decode(&result) != nil {
					t.Fatal("failed to decode 200 response")
				}
				if res.StatusCode != want || result.State != wantState {
					t.Fatalf("payload=%s got status %d state %q, want %d %q", payload, res.StatusCode, result.State, want, wantState)
				}
			}

			// Send progress before any steer arrives.
			expect(`{"action":"progress","text":"Working"}`, http.StatusOK, "confirmed")

			// Attach two mid-run same-inbox steers.
			insertInput("msg_steer_1", "input_steer_1", "steer", 0, `{"selected":"steer","effective":"applied"}`)
			insertInput("msg_steer_2", "input_steer_2", "steer", 1, `{"selected":"steer","effective":"applied"}`)

			// Receipt created before steer remains confirmed via anchored initial SourceID.
			expect(`{"action":"status","receipt":"progress"}`, http.StatusOK, "confirmed")

			if scenario == "decision" {
				expect(`{"action":"decision","text":"Choose after steer","options":["A","B"]}`, http.StatusOK, "confirmed")
				expect(`{"action":"status","receipt":"decision"}`, http.StatusOK, "confirmed")
			}

			const replyPayload = `{"action":"reply","text":"Public answer after steer"}`
			expect(replyPayload, http.StatusOK, "confirmed")

			// A third same-inbox steer arriving concurrently with a reply retry must keep
			// the idempotency slot stable (replay confirmed, different text conflicts).
			insertInput("msg_steer_3", "input_steer_3", "steer", 2, `{"selected":"steer","effective":"applied"}`)
			expect(replyPayload, http.StatusOK, "confirmed")
			expect(`{"action":"status","receipt":"reply"}`, http.StatusOK, "confirmed")
			expect(`{"action":"reply","text":"Different answer"}`, http.StatusConflict, "")

			var replyTo string
			var replyCount int
			if err := env.pool.QueryRow(ctx, `SELECT count(*), COALESCE(min(reply_to_message_id), '')
	FROM messages WHERE local_run_id=$1 AND room_id=$2 AND author_actor_id=$3 AND message_kind='conversation' AND NOT continues`,
				run, target, actor).Scan(&replyCount, &replyTo); err != nil {
				t.Fatal(err)
			}
			if replyCount != 1 || replyTo != "msg_steer_initial" {
				t.Fatalf("replyCount=%d replyTo=%q, want 1 and msg_steer_initial", replyCount, replyTo)
			}
		})
	}
}

func TestSignedRunCommunicationRejectsInvalidSteerAndMultiInitialInputs(t *testing.T) {
	allowParallelIntegrationTest(t)
	key := strings.Repeat("r", 32)
	configure := withConfig(func(c *config.Config) {
		c.SigningKey = key
	})
	env, _, _, room := newAgentCLIIdentity(t, configure)
	ctx := t.Context()
	const run = "run_test_native_steer_reject"
	const actor = "actor_acme_official"
	contextKey := `["meta","` + acmeOfficialAgentManagementID + `","room","` + room + `"]`
	inbox := "room:" + room

	// Create a sibling Thread in the same Room to test cross-inbox steers and
	// cross-room source messages.
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id,tenant_id,room_id,author_actor_id,body,segments)
	VALUES ('msg_reject_root',$1,$2,$3,'Root','[{"type":"text","content":"Root"}]')`, acmeTenant, room, actor); err != nil {
		t.Fatal(err)
	}
	const otherThread = "room_native_reject_thread"
	createThreadRoomFixture(t, env.pool, room, otherThread, "msg_reject_root")
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id,tenant_id,room_id,author_actor_id,body,segments)
	VALUES ('msg_other_thread',$1,$2,'actor_acme_alice','Other','[{"type":"text","content":"Other"}]')`, acmeTenant, otherThread); err != nil {
		t.Fatal(err)
	}

	insertActiveExecutionContextAndRun(t, env, contextKey, "meta", actor, acmeOfficialAgentManagementID, room, "", run)
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET attempt_count=1, visibility_kind='foreground', status_room_id=$2 WHERE run_id=$1`, run, room); err != nil {
		t.Fatal(err)
	}
	for _, msgID := range []string{"msg_reject_initial", "msg_reject_extra_initial", "msg_reject_withdrawn"} {
		if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id,tenant_id,room_id,author_actor_id,body,segments)
	VALUES ($1,$2,$3,'actor_acme_alice','Msg','[{"type":"text","content":"Msg"}]')`, msgID, acmeTenant, room); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO agent_runtime_inputs (context_key,input_id,payload,payload_hash,source_kind,source_inbox_id,source_message_id,status,local_run_id,selection_result)
	VALUES ($1,'input_reject_initial','{}',sha256(convert_to('{}','UTF8')),'inbox',$2,'msg_reject_initial','handled',$3,'{"selected":"trusted_inbox_notification","effective":"enqueue"}')`,
		contextKey, inbox, run); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO agent_local_run_inputs (run_id,context_key,input_id,relation,ordinal)
	VALUES ($1,$2,'input_reject_initial','initial',0)`, run, contextKey); err != nil {
		t.Fatal(err)
	}

	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id,workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatal(err)
	}
	svc := agentcredential.NewWithSigningKey(env.pool, []byte(key))
	managed, _, err := svc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Native reject test", placement, nil)
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(map[string]string{"run_id": run, "context_kind": "room", "context_id": room, "policy_mode": "default"})
	if err != nil {
		t.Fatal(err)
	}
	exReq, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+"/internal/v1/agent-run-tokens/exchange", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	exReq.Header.Set("Authorization", "Bearer "+managed.AccessToken)
	exReq.Header.Set("Content-Type", "application/json")
	exReq.Header.Set("X-TeamHub-Run-Communication", "v1")
	exRes, err := env.server.Client().Do(exReq)
	if err != nil {
		t.Fatal(err)
	}
	defer exRes.Body.Close()
	var issued runTokenExchangeResponse
	grant := exRes.Header.Get("X-TeamHub-Run-Grant")
	if exRes.StatusCode != http.StatusCreated || grant == "" || json.NewDecoder(exRes.Body).Decode(&issued) != nil {
		t.Fatalf("exchange failed: status %d", exRes.StatusCode)
	}

	postReply := func() int {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.server.URL+"/api/agent/v1/run-communication", strings.NewReader(`{"action":"reply","text":"Should be denied"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		req.Header.Set("X-TeamHub-Run-Grant", grant)
		req.Header.Set("Content-Type", "application/json")
		res, err := env.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		return res.StatusCode
	}

	for _, tc := range []struct {
		name            string
		inputID         string
		relation        string
		ordinal         int
		sourceKind      string
		sourceInboxID   string
		sourceMessageID *string
		selection       string
	}{
		{
			name:            "cross-inbox steer targeting thread",
			inputID:         "input_bad_cross_inbox",
			relation:        "steer",
			ordinal:         0,
			sourceKind:      "inbox",
			sourceInboxID:   "thread:" + otherThread,
			sourceMessageID: strPtr("msg_other_thread"),
			selection:       `{"selected":"steer","effective":"applied"}`,
		},
		{
			name:            "multiple initial inputs",
			inputID:         "input_bad_multi_initial",
			relation:        "initial",
			ordinal:         1,
			sourceKind:      "inbox",
			sourceInboxID:   inbox,
			sourceMessageID: strPtr("msg_reject_extra_initial"),
			selection:       `{"selected":"trusted_inbox_notification","effective":"enqueue"}`,
		},
		{
			name:            "steer with null source_message_id",
			inputID:         "input_bad_null_source",
			relation:        "steer",
			ordinal:         0,
			sourceKind:      "inbox",
			sourceInboxID:   inbox,
			sourceMessageID: nil,
			selection:       `{"selected":"steer","effective":"applied"}`,
		},
		{
			name:            "steer with nonexistent source_message_id",
			inputID:         "input_bad_missing_source",
			relation:        "steer",
			ordinal:         0,
			sourceKind:      "inbox",
			sourceInboxID:   inbox,
			sourceMessageID: strPtr("msg_does_not_exist"),
			selection:       `{"selected":"steer","effective":"applied"}`,
		},
		{
			name:            "steer with source_message_id from another room",
			inputID:         "input_bad_cross_room_msg",
			relation:        "steer",
			ordinal:         0,
			sourceKind:      "inbox",
			sourceInboxID:   inbox,
			sourceMessageID: strPtr("msg_other_thread"),
			selection:       `{"selected":"steer","effective":"applied"}`,
		},
		{
			name:            "steer with withdrawn source_message_id",
			inputID:         "input_bad_withdrawn_source",
			relation:        "steer",
			ordinal:         0,
			sourceKind:      "inbox",
			sourceInboxID:   inbox,
			sourceMessageID: strPtr("msg_reject_withdrawn"),
			selection:       `{"selected":"trusted_inbox_notification","effective":"canceled"}`,
		},
		{
			name:            "non-inbox steer",
			inputID:         "input_bad_non_inbox",
			relation:        "steer",
			ordinal:         0,
			sourceKind:      "internal",
			sourceInboxID:   inbox,
			sourceMessageID: strPtr("msg_reject_extra_initial"),
			selection:       `{"selected":"steer","effective":"applied"}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := env.pool.Exec(ctx, `INSERT INTO agent_runtime_inputs (context_key,input_id,payload,payload_hash,source_kind,source_inbox_id,source_message_id,status,local_run_id,selection_result)
	VALUES ($1,$2,'{}',sha256(convert_to('{}','UTF8')),$3,$4,$5,'handled',$6,$7::jsonb)`,
				contextKey, tc.inputID, tc.sourceKind, tc.sourceInboxID, tc.sourceMessageID, run, tc.selection); err != nil {
				t.Fatal(err)
			}
			if _, err := env.pool.Exec(ctx, `INSERT INTO agent_local_run_inputs (run_id,context_key,input_id,relation,ordinal)
	VALUES ($1,$2,$3,$4,$5)`, run, contextKey, tc.inputID, tc.relation, tc.ordinal); err != nil {
				t.Fatal(err)
			}
			defer func() {
				_, _ = env.pool.Exec(ctx, `DELETE FROM agent_local_run_inputs WHERE run_id=$1 AND context_key=$2 AND input_id=$3`, run, contextKey, tc.inputID)
				_, _ = env.pool.Exec(ctx, `DELETE FROM agent_runtime_inputs WHERE context_key=$1 AND input_id=$2`, contextKey, tc.inputID)
			}()
			if status := postReply(); status != http.StatusForbidden {
				t.Fatalf("%s: got status %d, want 403", tc.name, status)
			}
		})
	}
}

func strPtr(s string) *string { return &s }
