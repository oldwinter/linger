package integration_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSideChatArchiveIfIdle(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	seedRegisteredAgentComputers(t, env.pool)
	bob := seedPeerHuman(t, env)
	parent := createPrivateRoom(t, env, alice, "Conditional archive", "conditional-archive")
	for _, actorID := range []string{"actor_acme_bob", "actor_acme_official"} {
		if status, body := putRoomMember(t, env, alice, parent, actorID, "member"); status != http.StatusOK {
			t.Fatalf("add member: %d %s", status, body)
		}
	}
	path := "/v0/rooms/" + parent + "/side-chats"
	status, _, body := env.request(alice, http.MethodPost, path, map[string]any{"title": "Review later"}, "")
	if status != http.StatusCreated {
		t.Fatalf("create child: %d %s", status, body)
	}
	var child httpapi.SideChatSummary
	decode(t, body, &child)
	path += "/" + child.Id
	patch := func(input map[string]any, want int) {
		t.Helper()
		status, _, body := env.request(alice, http.MethodPatch, path, input, "")
		if status != want {
			t.Fatalf("update %v: %d %s", input, status, body)
		}
	}
	guard := map[string]any{"archive_if_idle": true}
	restore := map[string]any{"archived": false}
	patch(map[string]any{"archive_if_idle": true, "archived": true}, http.StatusBadRequest)
	patch(map[string]any{"archive_if_idle": false}, http.StatusBadRequest)
	seedRunningLocalRun(t, env, acmeOfficialAgentManagementID, child.Id, "conditional-run")
	if _, err := env.pool.Exec(t.Context(), "UPDATE agent_local_runs SET status_room_id=$1 WHERE run_id='conditional-run'", child.Id); err != nil {
		t.Fatal(err)
	}
	patch(guard, http.StatusConflict)
	for _, status := range []string{"failed", "canceled"} {
		if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs
			SET status=$1, terminal=jsonb_build_object('type', $1::text), finished_at=clock_timestamp()
			WHERE run_id='conditional-run'`, status); err != nil {
			t.Fatal(err)
		}
		if status == "failed" {
			patch(guard, http.StatusConflict)
		}
	}
	patch(guard, http.StatusOK)
	patch(guard, http.StatusConflict)
	patch(restore, http.StatusOK)

	// Bob starts publishing after Alice's last read. Queue the archive behind
	// that writer, so the archive must check for new work after taking the lock.
	ctx := t.Context()
	fence, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer fence.Rollback(ctx)
	if _, err := fence.Exec(ctx, "SELECT id FROM rooms WHERE id=$1 FOR NO KEY UPDATE", child.Id); err != nil {
		t.Fatal(err)
	}
	sent, archived := make(chan asyncHTTPResult, 1), make(chan asyncHTTPResult, 1)
	if err := startAsyncJSONRequest(sent, "message", bob, http.MethodPost, env.server.URL+"/v0/rooms/"+child.Id+"/messages", "before-archive", map[string]any{
		"raw_message": "new work", "segments": []map[string]any{{"type": "text", "content": "new work"}},
	}); err != nil {
		t.Fatal(err)
	}
	waitForTrackingLock(t, env, fence)
	if err := startAsyncJSONRequest(archived, "archive", alice, http.MethodPatch, env.server.URL+path, "", guard); err != nil {
		t.Fatal(err)
	}
	if err := fence.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if res := receiveWithin(t, sent, 30*time.Second); res.err != nil || res.status != http.StatusCreated {
		t.Fatalf("publish: %v %d %s", res.err, res.status, res.body)
	}
	if res := receiveWithin(t, archived, 30*time.Second); res.err != nil || res.status != http.StatusConflict || !strings.Contains(string(res.body), "SIDE_CHAT_NOT_IDLE") {
		t.Fatalf("conditional archive: %v %d %s", res.err, res.status, res.body)
	}
	if countRows(t, env, "SELECT count(*) FROM rooms WHERE id=$1 AND archived_at IS NULL", child.Id) != 1 {
		t.Fatal("child was archived despite unread work")
	}
	patch(guard, http.StatusConflict)
	patch(map[string]any{"archived": true}, http.StatusOK)
	patch(restore, http.StatusOK)
}
