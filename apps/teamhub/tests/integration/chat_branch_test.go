package integration_test

import (
	"bytes"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestChatBranchIsolationAndAuthority(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	const agentID = "actor_acme_official"
	direct := requestDirectRoom(alice, env.server.URL, agentID)
	if direct.err != nil || direct.roomID == "" {
		t.Fatalf("open Direct Room: %v status=%d", direct.err, direct.status)
	}
	main := direct.roomID
	parent := "/v0/rooms/" + main + "/side-chats"
	first := createHumanMessage(t, env, alice, main, "Shared plan", "branch-first")
	createHumanMessage(t, env, alice, main, "token=synthetic-value", "branch-private")
	point := seedAgentMessage(t, env, main, agentID, "Choose a route")
	later := createHumanMessage(t, env, alice, main, "Only in the original", "branch-main")
	request := map[string]any{"branch_request_id": "same-click", "title": "Route B", "forked_from_message_id": point}
	var branch httpapi.SideChatSummary
	for range 2 {
		status, _, body := env.request(alice, http.MethodPost, parent, request, "")
		if status != http.StatusCreated {
			t.Fatalf("create branch status=%d body=%s", status, body)
		}
		var result httpapi.SideChatSummary
		decode(t, body, &result)
		if result.Id == "" || branch.Id != "" && branch.Id != result.Id || result.MemoryExcluded == nil || !*result.MemoryExcluded ||
			result.ForkedFromMessageId == nil || *result.ForkedFromMessageId != point || result.Title != "Route B" {
			t.Fatalf("unexpected branch: %+v", result)
		}
		branch = result
	}
	request["title"] = "Different retry"
	if status, _, _ := env.request(alice, http.MethodPost, parent, request, ""); status != http.StatusConflict {
		t.Fatalf("changed retry status=%d", status)
	}
	request["initial_prompt"] = "Do not send"
	if status, _, _ := env.request(alice, http.MethodPost, parent, request, ""); status != http.StatusBadRequest {
		t.Fatalf("branch with prompt status=%d", status)
	}
	if countRows(t, env, "SELECT count(*) FROM messages WHERE room_id=$1", branch.Id) != 0 ||
		countRows(t, env, "SELECT count(*) FROM rooms WHERE side_chat_of_room_id=$1", main) != 1 {
		t.Fatal("branch replayed history or created duplicate rooms")
	}

	url := parent + "/" + branch.Id + "/comparison"
	read := func(client *http.Client, want int) httpapi.ChatBranchComparison {
		t.Helper()
		status, _, body := env.request(client, http.MethodGet, url, nil, "")
		if status != want || bytes.Contains(body, []byte("synthetic-value")) {
			t.Fatalf("unexpected comparison status=%d body=%s", status, body)
		}
		var result httpapi.ChatBranchComparison
		if want == http.StatusOK {
			decode(t, body, &result)
		} else if bytes.Contains(body, []byte("Shared plan")) {
			t.Fatal("unavailable comparison retained content")
		}
		return result
	}
	got := read(alice, http.StatusOK)
	if len(got.Context) != 3 || got.Context[0].Id != first || got.Context[1].Text != "" || got.Context[2].Id != point ||
		len(got.Main) != 1 || got.Main[0].Id != later || len(got.Branch) != 0 {
		t.Fatalf("incorrect split: %+v", got)
	}
	read(seedPeerHuman(t, env), http.StatusNotFound)
	service := agentruntimestate.New(env.pool)
	startRuntimeEpoch(t, service, testRuntimeEpoch)
	turn := createHumanMessage(t, env, alice, branch.Id, "Try another route", "branch-turn")
	var contextKey string
	if err := env.pool.QueryRow(t.Context(), "SELECT context_key FROM agent_execution_contexts WHERE room_id=$1 AND context_kind='meta'", branch.Id).Scan(&contextKey); err != nil {
		t.Fatal(err)
	}
	claimed, err := service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "claim-branch", ContextKey: contextKey, Epoch: testRuntimeEpoch,
	})
	if err != nil || claimed.Run == nil || !claimed.Run.ContinuesContext || claimed.Run.RecentMessages == nil {
		t.Fatalf("branch claim=%+v err=%v", claimed.Run, err)
	}
	recent := claimed.Run.RecentMessages
	if recent.InboxID != "room:"+branch.Id || len(recent.Messages) != 2 || recent.Messages[0].MessageID != first || recent.Messages[1].MessageID != point {
		t.Fatalf("unsafe inherited context: %+v", recent)
	}
	createHumanMessage(t, env, alice, main, "Even later", "branch-main-later")
	got = read(alice, http.StatusOK)
	if len(got.Main) != 2 || len(got.Branch) != 1 || got.Branch[0].Id != turn || len(got.Context) != 3 {
		t.Fatalf("incorrect routes on reopen: %+v", got)
	}
	if _, err := env.pool.Exec(t.Context(), "DELETE FROM messages WHERE id=$1", point); err != nil {
		t.Fatal(err)
	}
	read(alice, http.StatusNotFound)
	if _, err := env.pool.Exec(t.Context(), "UPDATE rooms SET forked_from_message_id=$2 WHERE id=$1", branch.Id, first); err != nil {
		t.Fatal(err)
	}
	read(alice, http.StatusOK)
	if _, err := env.pool.Exec(t.Context(), "UPDATE agent_registrations SET status='archived', archived_at=now(), archived_by_actor_id='actor_acme_alice' WHERE actor_id=$1", agentID); err != nil {
		t.Fatal(err)
	}
	read(alice, http.StatusNotFound)
}
