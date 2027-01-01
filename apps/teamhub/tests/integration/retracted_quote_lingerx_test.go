package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentmessages"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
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
	if status, _, res := env.request(alice, http.MethodPut, path+"/"+source.ID+"/pin", nil, ""); status != http.StatusNoContent {
		t.Fatalf("pin %d %s", status, res)
	}
	pins := "/v0/rooms/" + room.ID + "/pins"
	if status, _, res := env.request(alice, http.MethodGet, pins, nil, ""); status != http.StatusOK || !bytes.Contains(res, []byte(source.ID)) {
		t.Fatalf("missing pin %d %s", status, res)
	}
	stream := collaboration.New(env.pool, nil, nil, nil, nil, nil)
	events := func() []byte {
		t.Helper()
		rows, err := stream.ReadAgentRoomEventsThrough(ctx, collaboration.AgentRoomEventScope{TenantID: acmeTenant, AgentActorID: "actor_acme_official"}, room.ID, 0, 1000000, 100)
		if err != nil {
			t.Fatal(err)
		}
		b, err := json.Marshal(rows)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	if !bytes.Contains(events(), []byte(phone)) {
		t.Fatal("source absent before withdrawal")
	}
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
	stale := post("quote-stale", typed, "", source.ID)
	check("stale client", stale)
	cleaned := post("quote-stale", typed, "")
	check("cleaned retry after a lost response", cleaned)
	var first, second attachmentMessageResponse
	decode(t, stale, &first)
	decode(t, cleaned, &second)
	if first.ID == "" || first.ID != second.ID {
		t.Fatal("cleaned retry created a duplicate")
	}
	check("agent event replay", events())
	if code, _, res := env.request(alice, http.MethodGet, pins, nil, ""); code != http.StatusOK || bytes.Contains(res, []byte(source.ID)) || bytes.Contains(res, []byte(phone)) {
		t.Fatalf("stale pin %d %s", code, res)
	}
	if countRows(t, env, "SELECT count(*) FROM message_pins WHERE message_id=$1", source.ID) != 0 {
		t.Fatal("withdrawn pin retained")
	}
	if countRows(t, env, "SELECT count(*) FROM document_context_bindings WHERE document_id=$1 AND room_id=$2 AND status='suspended'", source.Attachments[0].DocumentID, room.ID) != 1 {
		t.Fatal("withdrawn-only Room document binding was not suspended")
	}
	if countRows(t, env, "SELECT count(*) FROM documents WHERE id=$1 AND status='active'", source.Attachments[0].DocumentID) != 1 {
		t.Fatal("owner Document was unexpectedly removed")
	}
	if countRows(t, env, "SELECT count(*) FROM room_events WHERE room_id=$1 AND resource_id=$2 AND event_type='document.created' AND payload->>'kind'='message.hidden'", room.ID, source.Attachments[0].DocumentID) != 1 {
		t.Fatal("upload event not hidden")
	}
	for _, key := range []string{"quote-source", "quote-stale", "quote-reply"} {
		if code, _, res := env.request(alice, http.MethodPost, path, humanTextMessage("different body"), key); code != http.StatusConflict || !bytes.Contains(res, []byte("IDEMPOTENCY_KEY_REUSED")) {
			t.Fatalf("conflict %s %d %s", key, code, res)
		}
	}
	other := createPrivateRoom(t, env, alice, "Other Room", "quote-other")
	otherID := createHumanMessage(t, env, alice, other, "other", "quote-other-source")
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages(id,room_id,tenant_id,author_actor_id,body,segments,message_kind,notice)
 VALUES ('notice-quote',$1,$2,'actor_acme_alice','notice','[{"type":"text","content":"notice"}]','room_notice','{"type":"agent_created"}')`, room.ID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"message_missing", otherID, "notice-quote"} {
		body := humanTextMessage(typed)
		body["context_message_ids"] = []string{source.ID, invalid}
		if code, _, res := env.request(alice, http.MethodPost, path, body, "invalid-"+invalid); code != http.StatusBadRequest || !bytes.Contains(res, []byte("INVALID_MESSAGE_CONTEXT")) {
			t.Fatalf("invalid context %s %d %s", invalid, code, res)
		}
	}
	swapped := humanTextMessage(typed)
	swapped["context_message_ids"] = []string{reply.ID}
	if code, _, _ := env.request(alice, http.MethodPost, path, swapped, "quote-stale"); code != http.StatusConflict {
		t.Fatalf("substituted visible quote status %d", code)
	}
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
	if _, err := messagecreation.Persist(ctx, store.New(tx), messagecreation.Draft{
		TenantID: "another-tenant", RoomID: room.ID, Author: store.Actor{TenantID: "another-tenant", ID: author.ID, Kind: author.Kind}, ContextMessageIDs: []string{source.ID},
		Content: messagecreation.Content{RawMessage: typed, Segments: []messagecreation.Segment{{Type: "text", Content: typed}}},
	}); !errors.Is(err, messagecreation.ErrInvalidContext) {
		t.Fatalf("cross-tenant source: %v", err)
	}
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

func TestRetractedQuoteGroupLingerX(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	const actorA = "actor_acme_official"
	const actorB = "actor_quote_peer"
	const epoch = "quote-group"
	const phone = "555-0199-E19"
	const filename = "retracted-invoice-e19.pdf"
	const typed = "Please follow up on Tuesday"
	seedPeerAgent(t, env, actorB)
	runtime := agentruntimestate.New(env.pool)
	startRuntimeEpoch(t, runtime, epoch)
	for _, scenario := range []string{"partial", "full", "batch", "cancel", "promote"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			room := createPrivateRoom(t, env, alice, "Quote group "+scenario, "group-"+scenario)
			path := "/v0/rooms/" + room + "/messages"
			ensure := func(actor, management string) string {
				t.Helper()
				if code, res := putRoomMember(t, env, alice, room, actor, "member"); code != http.StatusOK {
					t.Fatalf("join %s %d %s", actor, code, res)
				}
				result, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
					Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: management, RoomID: room}, TargetResidency: "active",
				})
				if err != nil {
					t.Fatal(err)
				}
				return result.Context.ContextKey
			}
			a, b := ensure(actorA, acmeOfficialAgentManagementID), ensure(actorB, "management-"+actorB)
			post := func(key, body, quote string, actors ...string) string {
				t.Helper()
				var segments []map[string]string
				var raw string
				for _, actor := range actors {
					label := "@official"
					if actor == actorB {
						label = "@actor-quote-peer"
					}
					raw += label + " "
					segments = append(segments, map[string]string{"type": "reference", "content": label, "target": actor, "target_type": "agent"}, map[string]string{"type": "text", "content": " "})
				}
				segments = append(segments, map[string]string{"type": "text", "content": body})
				input := map[string]any{"raw_message": raw + body, "segments": segments}
				if quote != "" {
					input["context_message_ids"] = []string{quote}
				}
				if body == phone {
					upload := uploadMessageAttachment(t, alice, env.server.URL, room, "upload-"+scenario, filename, []byte("synthetic"))
					input["attachment_upload_ids"] = []string{upload.ID}
				}
				status, _, res := env.request(alice, http.MethodPost, path, input, key+"-"+scenario)
				if status != http.StatusCreated {
					t.Fatalf("%s %d %s", key, status, res)
				}
				var result attachmentMessageResponse
				decode(t, res, &result)
				return result.ID
			}
			claim := func(key, id string) {
				t.Helper()
				queued := queuedRuntimeInbox(t, env.pool, key, id)
				claimed, err := runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{ContextKey: key, Epoch: epoch, ClaimID: "claim-" + scenario})
				if err != nil || claimed.Run == nil || claimed.Run.RunID != queued.RunID {
					t.Fatalf("claim %s: %+v %v", id, claimed, err)
				}
			}
			revision := func(key string) int64 {
				t.Helper()
				row, err := store.New(env.pool).GetAgentExecutionContext(ctx, key)
				if err != nil {
					t.Fatal(err)
				}
				return row.StateRevision
			}
			recipients := []string{actorA}
			if scenario == "full" || scenario == "partial" {
				recipients = append(recipients, actorB)
			}
			if scenario == "promote" {
				claim(b, post("start", "Start work", "", actorB))
			}
			source := post("source", phone, "", recipients...)
			if scenario == "partial" {
				claim(a, source)
			}
			reply := post("reply", typed, source, actorB)
			target := queuedRuntimeInbox(t, env.pool, b, reply)
			if target.RunID == "" {
				t.Fatal("missing queued reply")
			}
			before := revision(b)
			cancel := func() (agentruntimestate.QueuedMessageCancelResult, error) {
				return runtime.CancelQueuedRoomMessage(ctx, acmeTenant, room, source)
			}
			switch scenario {
			case "partial", "full":
				outcome, err := cancel()
				if err != nil {
					t.Fatal(err)
				}
				partial := scenario == "partial"
				if partial && (outcome.Status != "already_claimed" || outcome.CanceledCount != 1) || !partial && (outcome.Status != "canceled" || outcome.CanceledCount != 2) {
					t.Fatalf("cancel %+v", outcome)
				}
				status, _, timeline := env.request(alice, http.MethodGet, path, nil, "")
				if status != http.StatusOK {
					t.Fatalf("timeline %d", status)
				}
				_, events := humanRoomEventsAfter(t, env, alice, room, 0)
				page, err := agentmessages.New(env.pool).Read(ctx, agentmessages.Reader{TenantID: acmeTenant, ActorID: actorA}, agentmessages.ReadInput{InboxID: "room:" + room})
				if err != nil {
					t.Fatal(err)
				}
				history, err := json.Marshal(page)
				if err != nil {
					t.Fatal(err)
				}
				for name, data := range map[string][]byte{"human": timeline, "events": events, "agent": history} {
					for _, token := range []string{source, phone, filename} {
						if bytes.Contains(data, []byte(token)) != partial {
							t.Fatalf("%s unexpected visibility of %s: %s", name, token, data)
						}
					}
					if !bytes.Contains(data, []byte(typed)) {
						t.Fatalf("%s lost sender text", name)
					}
				}
				if (countRows(t, env, "SELECT count(*) FROM messages WHERE id=$1 AND $2=ANY(context_message_ids)", reply, source) == 1) != partial {
					t.Fatal("reply context visibility")
				}
				if (countRows(t, env, "SELECT count(*) FROM room_events WHERE room_id=$1 AND event_type='document.created' AND payload->>'kind'='document.created'", room) == 1) != partial {
					t.Fatal("document event visibility")
				}
			case "batch":
				sibling := post("sibling", "A visible sibling", "")
				payload := map[string]any{"acceptedNotification": map[string]any{"messages": []any{
					map[string]any{"id": sibling, "body": "untouched"},
					map[string]any{"id": reply, "body": typed, "contextMessageIds": []string{sibling, source}},
					map[string]any{"id": "last", "body": "<&>", "contextMessageIds": []string{source, sibling}},
				}}}
				if _, err := env.pool.Exec(ctx, "UPDATE agent_runtime_inputs SET source_message_id=$1,payload=$2 WHERE context_key=$3 AND input_id=$4", sibling, payload, b, target.InputID); err != nil {
					t.Fatal(err)
				}
				if result, err := cancel(); err != nil || result.CanceledCount != 1 {
					t.Fatalf("batch cancel %+v %v", result, err)
				}
				var raw, digest []byte
				if err := env.pool.QueryRow(ctx, "SELECT payload,payload_hash FROM agent_runtime_inputs WHERE context_key=$1 AND input_id=$2", b, target.InputID).Scan(&raw, &digest); err != nil {
					t.Fatal(err)
				}
				want := map[string]any{"acceptedNotification": map[string]any{"messages": []any{
					map[string]any{"id": sibling, "body": "untouched"},
					map[string]any{"id": reply, "body": typed, "contextMessageIds": []string{sibling}},
					map[string]any{"id": "last", "body": "<&>", "contextMessageIds": []string{sibling}},
				}}}
				canonical, err := json.Marshal(want)
				if err != nil {
					t.Fatal(err)
				}
				var got any
				if err := json.Unmarshal(raw, &got); err != nil {
					t.Fatal(err)
				}
				encoded, err := json.Marshal(got)
				hash := sha256.Sum256(canonical)
				if err != nil || !bytes.Equal(encoded, canonical) || !bytes.Equal(hash[:], digest) || revision(b) <= before {
					t.Fatalf("batched payload, canonical digest or revision mismatch %s %x", raw, digest)
				}
			case "cancel", "promote":
				// Force overlap while the source transaction waits for the Room.
				// The reply must be blocked on the pre-locked Context before either
				// command is allowed to touch the reply or its input.
				monitor := connectLockOrderMonitor(t, env)
				gate, pid := roomMemberLockOrderScriptedTx(t, env)
				if err := store.New(gate).LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{TenantID: acmeTenant, RoomIds: []string{room}}); err != nil {
					t.Fatal(err)
				}
				first := startLockOrderOperation(cancel)
				firstPID := waitForLockOrderWaiter(t, monitor, pid, 0, 0, false)
				second := startLockOrderOperation(func() (int, error) {
					if scenario == "promote" {
						result, err := runtime.PromoteQueuedRoomMessageToSteer(ctx, acmeTenant, room, "actor_acme_alice", reply)
						return result.SteeredCount, err
					}
					result, err := runtime.CancelQueuedRoomMessage(ctx, acmeTenant, room, reply)
					return result.CanceledCount, err
				})
				secondPID := waitForLockOrderWaiter(t, monitor, pid, firstPID, 0, false)
				var waitsForSource bool
				if err := monitor.QueryRow(ctx, "SELECT $1::int = ANY(pg_blocking_pids(pid)) FROM pg_stat_activity WHERE datname=current_database() AND pid=$2", firstPID, secondPID).Scan(&waitsForSource); err != nil {
					t.Fatal(err)
				}
				if err := gate.Commit(ctx); err != nil {
					t.Fatal(err)
				}
				awaitLockOrderOperationsWithoutCycle(t, monitor, lockOrderDone(first), lockOrderDone(second))
				x, y := receiveLockOrderResult(t, first, "withdraw source"), receiveLockOrderResult(t, second, "change reply")
				if !waitsForSource || x.err != nil || y.err != nil || x.value.CanceledCount != 1 || y.value != 1 {
					t.Fatalf("blocked=%t source=%+v %v reply=%d %v", waitsForSource, x.value, x.err, y.value, y.err)
				}
				if after := revision(b); after < before+2 {
					t.Fatalf("B needs revisions for both changes: %d -> %d", before, after)
				}
				if countRows(t, env, "SELECT count(*) FROM agent_runtime_inputs WHERE input_id=$1 AND context_key=$2 AND NOT (payload#>'{acceptedNotification,messages,0,contextMessageIds}' ? $3)", target.InputID, b, source) != 1 {
					t.Fatal("stale reference on concurrent reply")
				}
			}
		})
	}
}
