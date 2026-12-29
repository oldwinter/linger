package integration_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentmessages"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestRetractedQuoteLingerX(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	ctx := t.Context()
	runtime := agentruntimestate.New(env.pool)
	startRuntimeEpoch(t, runtime, "quote-epoch")
	code, _, response := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{"peer_actor_id": "actor_acme_official"}, "quote-direct")
	if code != http.StatusOK && code != http.StatusCreated {
		t.Fatal(code, string(response))
	}
	var room struct {
		ID string `json:"id"`
	}
	decode(t, response, &room)
	_, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: room.ID}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	path := "/v0/rooms/" + room.ID + "/messages"
	const phone = "555-0199-E19"
	const file = "retracted-invoice-e19.pdf"
	const typed = "Please follow up on Tuesday"
	post := func(key, body, upload string, ids ...string) []byte {
		t.Helper()
		payload := map[string]any{"raw_message": body, "segments": []map[string]any{{"type": "text", "content": body}}}
		if len(ids) > 0 {
			payload["context_message_ids"] = ids
		}
		if upload != "" {
			payload["attachment_upload_ids"] = []string{upload}
		}
		status, _, raw := env.request(alice, http.MethodPost, path, payload, key)
		if status != http.StatusCreated {
			t.Fatalf("post %s: %d %s", key, status, raw)
		}
		return raw
	}
	original := uploadMessageAttachment(t, alice, env.server.URL, room.ID, "quote-upload", file, []byte("synthetic"))
	var source, reply attachmentMessageResponse
	decode(t, post("quote-source", phone, original.ID), &source)
	if len(source.Attachments) != 1 {
		t.Fatal("missing source attachment")
	}
	own := uploadMessageAttachment(t, alice, env.server.URL, room.ID, "own-upload", "own.txt", []byte("user file"))
	before := post("quote-reply", typed, own.ID, source.ID)
	if !bytes.Contains(before, []byte(phone)) {
		t.Fatal("visible quote missing")
	}
	decode(t, before, &reply)
	status, _, data := env.request(alice, http.MethodPost, "/v0/rooms/"+room.ID+"/queued-messages/"+source.ID+"/cancel", nil, "")
	if status != http.StatusOK || !bytes.Contains(data, []byte(`"canceled"`)) {
		t.Fatalf("withdraw: %d %s", status, data)
	}
	check := func(name string, raw []byte) {
		t.Helper()
		for _, s := range []string{phone, file, source.ID, source.Attachments[0].ID, source.Attachments[0].DocumentID} {
			if bytes.Count(raw, []byte(s)) != 0 {
				t.Fatalf("%s leaked %s", name, s)
			}
		}
		if !bytes.Contains(raw, []byte(typed)) {
			t.Fatalf("%s lost sender text: %s", name, raw)
		}
	}
	for _, ids := range [][]string{{source.ID}, nil} {
		replay := post("quote-reply", typed, own.ID, ids...)
		check("replay", replay)
		if !bytes.Contains(replay, []byte(reply.ID)) || !bytes.Contains(replay, []byte("own.txt")) {
			t.Fatal("receipt changed")
		}
	}
	check("stale client", post("quote-stale", typed, "", source.ID, "message_missing"))
	if code, _, _ := env.request(alice, http.MethodGet, path+"/"+source.ID, nil, ""); code != http.StatusNotFound {
		t.Fatalf("source status %d", code)
	}
	for _, url := range []string{path, path + "/" + reply.ID} {
		code, _, data = env.request(alice, http.MethodGet, url, nil, "")
		if code != http.StatusOK {
			t.Fatal(code)
		}
		check("human history", data)
	}
	reader := agentmessages.Reader{ActorID: "actor_acme_official", TenantID: acmeTenant}
	history := agentmessages.New(env.pool)
	if _, err := history.Read(ctx, reader, agentmessages.ReadInput{MessageIDs: []string{source.ID}}); !errors.Is(err, agentmessages.ErrNotFound) {
		t.Fatalf("withdrawn message visible: %v", err)
	}
	for _, input := range []agentmessages.ReadInput{{MessageIDs: []string{reply.ID}}, {InboxID: "room:" + room.ID}} {
		page, err := history.Read(ctx, reader, input)
		if err != nil {
			t.Fatal(err)
		}
		body, err := json.Marshal(page)
		if err != nil {
			t.Fatal(err)
		}
		check("agent history", body)
	}
	for _, query := range []string{
		`SELECT payload FROM agent_runtime_inputs WHERE source_kind='inbox' AND source_message_id=$1`,
		`SELECT payload FROM room_events WHERE event_type='message.created' AND resource_id=$1`,
	} {
		var raw []byte
		if err := env.pool.QueryRow(ctx, query, reply.ID).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		check("stored dispatch", raw)
	}
	_, replayed := humanRoomEventsAfter(t, env, alice, room.ID, 0)
	check("event playback", replayed)
	queries := store.New(env.pool)
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: "actor_acme_official", TenantID: acmeTenant})
	if err != nil {
		t.Fatal(err)
	}
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	for _, target := range []string{source.ID, "message_missing", reply.ID} {
		saved, err := messagecreation.Persist(ctx, store.New(tx), messagecreation.Draft{
			TenantID: acmeTenant, RoomID: room.ID, Author: author, ReplyToMessageID: target,
			Content: messagecreation.Content{RawMessage: typed, Segments: []messagecreation.Segment{{Type: "text", Content: typed}}},
		})
		if err != nil {
			t.Fatal(err)
		}
		expected := ""
		if target == reply.ID {
			expected = reply.ID
		}
		if saved.Message.ReplyToMessageID != expected || saved.Message.RawMessage != typed {
			t.Fatalf("reply to %q: %+v", target, saved.Message)
		}
	}
	for _, scope := range [][2]string{{acmeTenant, room.ID}, {"another-tenant", room.ID}, {acmeTenant, "another-room"}} {
		visible, err := queries.VisibleReplyTarget(ctx, store.VisibleReplyTargetParams{TenantID: scope[0], RoomID: scope[1], MessageID: reply.ID})
		if err != nil || visible != (scope[0] == acmeTenant && scope[1] == room.ID) {
			t.Fatalf("scope %+v: %v %v", scope, visible, err)
		}
	}
}
