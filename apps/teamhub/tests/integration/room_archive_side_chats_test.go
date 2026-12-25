package integration_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestArchiveGroupRoomWithChildren(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	bob := seedPeerHuman(t, env)
	parent := createPrivateRoom(t, env, alice, "Archive with children", "archive-children")
	for _, id := range []string{"actor_acme_bob", "actor_acme_official"} {
		if status, body := putRoomMember(t, env, alice, parent, id, "member"); status != http.StatusOK {
			t.Fatalf("member %s: %d %s", id, status, body)
		}
	}
	path := "/v0/rooms/" + parent
	newSideChat := func(input map[string]any) string {
		t.Helper()
		status, _, body := env.request(bob, http.MethodPost, path+"/side-chats", input, "")
		if status != http.StatusCreated {
			t.Fatalf("create child: %d %s", status, body)
		}
		var child httpapi.SideChatSummary
		decode(t, body, &child)
		return child.Id
	}
	child := newSideChat(map[string]any{"title": "Keep me"})
	quick := newSideChat(map[string]any{"title": "Hidden quick question", "ephemeral": true})
	closed := newSideChat(map[string]any{"title": "Already archived"})
	cabin := newSideChat(map[string]any{"kind": "btw", "target_agent_actor_id": "actor_acme_official"})
	if status, _, body := env.request(bob, http.MethodPatch, path+"/side-chats/"+closed, map[string]any{"archived": true}, ""); status != http.StatusOK {
		t.Fatalf("archive side chat: %d %s", status, body)
	}
	root := createArchiveTestMessage(t, env, alice, parent, "Thread root", "archive-thread-root")
	status, _, body := env.request(alice, http.MethodPost, path+"/messages/"+root+"/thread", nil, "")
	if status != http.StatusCreated {
		t.Fatalf("create thread: %d %s", status, body)
	}
	var thread struct {
		Room httpapi.Room `json:"room"`
	}
	decode(t, body, &thread)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(want int, query string, args ...any) {
		t.Helper()
		if got := countRows(t, env, query, args...); got != want {
			t.Fatalf("%s: got %d, want %d", query, got, want)
		}
	}
	archive := func(client *http.Client, archived, keep bool, want int) {
		t.Helper()
		status, _, body := env.request(client, http.MethodPut, path+"/archive", map[string]any{"archived": archived, "keep_child_side_chats": keep}, "")
		if status != want {
			t.Fatalf("archive=%t keep=%t: %d %s", archived, keep, status, body)
		}
	}
	attached := "SELECT count(*) FROM rooms WHERE id=$1 AND side_chat_of_room_id=$2"
	for _, invalid := range []any{nil, "true", 0} {
		status, _, body := env.request(alice, http.MethodPut, path+"/archive", map[string]any{"archived": true, "keep_child_side_chats": invalid}, "")
		if status != http.StatusBadRequest || !strings.Contains(string(body), "keep_child_side_chats must be a boolean") {
			t.Fatalf("invalid child option: %d %s", status, body)
		}
	}
	archive(bob, true, true, http.StatusForbidden)
	archive(alice, true, false, http.StatusOK)
	archive(alice, true, true, http.StatusOK) // A replay cannot detach an inherited archive.
	expect(1, attached, child, parent)
	archive(alice, false, true, http.StatusOK)
	expect(1, attached, child, parent)
	// The creator is Bob. Alice must become an owner without inheriting any
	// missing parent members or replacing existing membership epochs.
	exec("DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_official'", child)
	exec("UPDATE room_members SET role='member' WHERE room_id=$1 AND actor_id='actor_acme_alice'", child)
	exec("UPDATE rooms SET forked_from_message_id=$2, reasoning_effort_override='high', auto_title=true WHERE id=$1", child, root)
	var epochs string
	const snapshot = "SELECT string_agg(membership_epoch_id,',' ORDER BY actor_id) FROM room_members WHERE room_id=$1"
	if err := env.pool.QueryRow(t.Context(), snapshot, child).Scan(&epochs); err != nil {
		t.Fatal(err)
	}
	for _, roomID := range []string{parent, child, cabin} {
		exec(`INSERT INTO proactive_pending_wakes(id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source)
            VALUES ('wake_' || $1,$2,$1,'actor_acme_bob','actor_acme_official','Keep my wake','plan')`, roomID, acmeTenant)
	}
	before := countRows(t, env, "SELECT count(*) FROM room_events WHERE room_id=$1 AND event_type='room.updated'", child)
	archive(alice, true, true, http.StatusOK)
	expect(1, `SELECT count(*) FROM rooms WHERE id=$1 AND side_chat_of_room_id IS NULL AND parent_room_id IS NULL
        AND archived_at IS NULL AND forked_from_message_id IS NULL AND reasoning_effort_override IS NULL
        AND owner_human_actor_id IS NULL AND NOT quick_ask_ephemeral AND NOT auto_title`, child)
	expect(1, "SELECT count(*) FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice' AND role='owner'", child)
	expect(1, "SELECT count(*) WHERE ("+snapshot+")=$2", child, epochs)
	expect(before+1, "SELECT count(*) FROM room_events WHERE room_id=$1 AND event_type='room.updated'", child)
	expect(1, attached, closed, parent)
	expect(1, attached+" AND quick_ask_ephemeral", quick, parent)
	expect(1, attached+" AND side_chat_kind='btw' AND memory_excluded AND mute_notifications AND owner_human_actor_id='actor_acme_bob'", cabin, parent)
	expect(1, "SELECT count(*) FROM rooms WHERE id=$1 AND parent_room_id=$2 AND side_chat_of_room_id IS NULL", thread.Room.Id, parent)
	expect(0, "SELECT count(*) FROM room_members WHERE room_id=$1", thread.Room.Id)
	expect(1, "SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1", child)
	expect(0, "SELECT count(*) FROM proactive_pending_wakes WHERE room_id IN ($1,$2)", parent, cabin)
	for _, id := range []string{thread.Room.Id, cabin, quick} {
		expect(1, `SELECT count(*) FROM rooms r JOIN rooms p ON p.id=coalesce(r.parent_room_id,r.side_chat_of_room_id)
            WHERE r.id=$1 AND p.archived_at IS NOT NULL`, id)
	}
	if status, _, _ := env.request(alice, http.MethodGet, "/v0/rooms/"+cabin, nil, ""); status != http.StatusNotFound {
		t.Fatalf("private cabin: %d", status)
	}
	archive(alice, false, false, http.StatusOK)
	expect(0, attached, child, parent)
	// A missing child membership must abort the whole transaction.
	missing := newSideChat(map[string]any{"title": "Different audience"})
	exec("DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice'", missing)
	status, _, body = env.request(alice, http.MethodPut, path+"/archive", map[string]any{"archived": true, "keep_child_side_chats": true}, "")
	if status != http.StatusConflict || !strings.Contains(string(body), "SIDE_CHAT_MEMBERSHIP_REQUIRED") {
		t.Fatalf("missing child membership: %d %s", status, body)
	}
	expect(1, attached, missing, parent)
	expect(1, "SELECT count(*) FROM rooms WHERE id=$1 AND archived_at IS NULL", parent)
	expect(0, "SELECT count(*) FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice'", missing)
}

// Pause archive at its parent fence. A child-first UPDATE would hold the
// sequence row here and prevent concurrent recap from locking both Rooms.
func TestRoomArchiveKeepSideChatsConcurrentRecap(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	bob := seedPeerHuman(t, env)
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	type result struct {
		status int
		body   string
		err    error
	}
	start := func(client *http.Client, method, path, body string) <-chan result {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, env.server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		ch := make(chan result, 1)
		go func() {
			res, err := client.Do(req)
			if err != nil {
				ch <- result{err: err}
				return
			}
			defer res.Body.Close()
			data, err := io.ReadAll(res.Body)
			ch <- result{res.StatusCode, string(data), err}
		}()
		return ch
	}
	for round := range 4 {
		parent := createPrivateRoom(t, env, alice, fmt.Sprintf("Concurrent archive %d", round), fmt.Sprintf("recap-race-%d", round))
		path := "/v0/rooms/" + parent
		if status, body := putRoomMember(t, env, alice, parent, "actor_acme_bob", "member"); status != http.StatusOK {
			t.Fatalf("add recap author: %d %s", status, body)
		}
		var children []string
		for i := range 3 {
			status, _, body := env.request(alice, http.MethodPost, path+"/side-chats", map[string]any{"title": fmt.Sprintf("Draft %d %d", round, i)}, "")
			if status != http.StatusCreated {
				t.Fatalf("create child: %d %s", status, body)
			}
			var child httpapi.SideChatSummary
			decode(t, body, &child)
			children = append(children, child.Id)
		}
		fence, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = fence.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "room-mutation|"+parent); err != nil {
			_ = fence.Rollback(ctx)
			t.Fatal(err)
		}
		archived := start(alice, http.MethodPut, path+"/archive", `{"archived":true,"keep_child_side_chats":true}`)
		func() {
			defer fence.Rollback(ctx)
			waitForTrackingLock(t, env, fence)
			if _, err := env.pool.Exec(ctx, "SELECT id FROM rooms WHERE id=ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE NOWAIT", children); err != nil {
				t.Fatalf("child locked before the mutation fences: %v", err)
			}
			var recaps []<-chan result
			for _, id := range children {
				recaps = append(recaps, start(bob, http.MethodPost, path+"/side-chats/"+id+"/recap", `{"summary":"Ready to discuss"}`))
			}
			for _, ch := range recaps {
				r := <-ch
				if r.err != nil || r.status != http.StatusCreated {
					t.Fatalf("concurrent recap: %+v", r)
				}
			}
		}()
		r := <-archived
		if r.err != nil || r.status != http.StatusOK {
			t.Fatalf("concurrent archive: %+v", r)
		}
		if got := countRows(t, env, "SELECT count(*) FROM rooms WHERE id=ANY($1::text[]) AND side_chat_of_room_id IS NULL AND archived_at IS NULL", children); got != len(children) {
			t.Fatalf("detached %d children, want %d", got, len(children))
		}
	}
}
