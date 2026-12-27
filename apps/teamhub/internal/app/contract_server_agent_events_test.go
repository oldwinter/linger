package app

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubAgentEventStreamReader struct {
	mu                 sync.Mutex
	authorized         map[string]bool // key: tenantID|actorID|roomID
	watermarks         map[string]int64
	roomEvents         map[string][]collaboration.AgentStreamRoomEvent
	decisionOwnerScope map[string]collaboration.AgentRoomEventScope // key: eventID
	lastScope          collaboration.AgentRoomEventScope
}

func newStubAgentEventStreamReader() *stubAgentEventStreamReader {
	return &stubAgentEventStreamReader{
		authorized:         make(map[string]bool),
		watermarks:         make(map[string]int64),
		roomEvents:         make(map[string][]collaboration.AgentStreamRoomEvent),
		decisionOwnerScope: make(map[string]collaboration.AgentRoomEventScope),
	}
}

func (s *stubAgentEventStreamReader) allow(tenantID, actorID, roomID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.authorized[tenantID+"|"+actorID+"|"+roomID] = true
}

func (s *stubAgentEventStreamReader) appendEvent(ev collaboration.AgentStreamRoomEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.roomEvents[ev.RoomID] = append(s.roomEvents[ev.RoomID], ev)
	if ev.RoomSeq > s.watermarks[ev.RoomID] {
		s.watermarks[ev.RoomID] = ev.RoomSeq
	}
}

func (s *stubAgentEventStreamReader) appendScopedDecisionEvent(
	ev collaboration.AgentStreamRoomEvent,
	owner collaboration.AgentRoomEventScope,
) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.decisionOwnerScope[ev.EventID] = owner
	s.roomEvents[ev.RoomID] = append(s.roomEvents[ev.RoomID], ev)
	if ev.RoomSeq > s.watermarks[ev.RoomID] {
		s.watermarks[ev.RoomID] = ev.RoomSeq
	}
}

func (s *stubAgentEventStreamReader) IsAgentAuthorizedEventRoom(_ context.Context, tenantID, agentActorID, roomID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.authorized[tenantID+"|"+agentActorID+"|"+roomID], nil
}

func (s *stubAgentEventStreamReader) AgentRoomEventWatermark(_ context.Context, tenantID, agentActorID, roomID string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.authorized[tenantID+"|"+agentActorID+"|"+roomID] {
		return 0, nil
	}
	return s.watermarks[roomID], nil
}

func (s *stubAgentEventStreamReader) ReadAgentRoomEventsThrough(
	_ context.Context,
	scope collaboration.AgentRoomEventScope,
	roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]collaboration.AgentStreamRoomEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastScope = scope
	if !s.authorized[scope.TenantID+"|"+scope.AgentActorID+"|"+roomID] {
		return nil, nil
	}
	var out []collaboration.AgentStreamRoomEvent
	for _, ev := range s.roomEvents[roomID] {
		if ev.TenantID != scope.TenantID || ev.RoomSeq <= afterSeq || ev.RoomSeq > throughSeq {
			continue
		}
		if owner, scoped := s.decisionOwnerScope[ev.EventID]; scoped {
			if owner.TenantID != scope.TenantID ||
				owner.AgentActorID != scope.AgentActorID ||
				owner.SponsorActorID == "" ||
				owner.SponsorActorID != scope.SponsorActorID ||
				owner.AlterEgoTaskID != scope.AlterEgoTaskID {
				ev.DecisionID = ""
				ev.DecisionKind = ""
				ev.DecisionStatus = ""
				ev.DecisionAction = ""
				ev.DecisionSummary = ""
				ev.DecisionOutcomeCode = ""
				ev.DecisionExpiresAt = nil
			}
		}
		out = append(out, ev)
		if int32(len(out)) >= limit {
			break
		}
	}
	return out, nil
}

func readNDJSONItems(t *testing.T, resp *http.Response) []agentEventStreamItem {
	t.Helper()
	var items []agentEventStreamItem
	scanner := bufio.NewScanner(resp.Body)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var item agentEventStreamItem
		if err := json.Unmarshal([]byte(line), &item); err != nil {
			t.Fatalf("malformed NDJSON line %q: %v", line, err)
		}
		items = append(items, item)
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scanner error: %v", err)
	}
	return items
}

func nonHeartbeatItems(items []agentEventStreamItem) []agentEventStreamItem {
	out := make([]agentEventStreamItem, 0, len(items))
	for _, item := range items {
		if item.Type == agentEventTypeHeartbeat && item.Seq == 0 {
			continue
		}
		out = append(out, item)
	}
	return out
}

func mustMarshalJSON(t *testing.T, value any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("json.Marshal failed: %v", err)
	}
	return raw
}

func TestStreamAgentEventsNDJSONMaxEventsFilterAndSanitization(t *testing.T) {
	t.Parallel()

	broker := realtime.NewBroker(32)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_agent_1", "room_1")

	a := &App{
		broker:                 broker,
		agentEventStreamReader: reader,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			if token != "th_agent_events_owner_123456" || action != "events_stream" {
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
			return agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
				PolicyMode: agentcredential.PolicyModeDefault,
			}, nil
		}),
	}
	srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
	defer srv.Close()

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
		srv.URL+"/api/agent/v1/events/stream?room_id=room_1&types=message.created,confirmation.updated&max_events=2&timeout_seconds=10", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/x-ndjson") {
		t.Fatalf("Content-Type=%q, want application/x-ndjson", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control=%q, want no-store", cc)
	}

	now := time.Now().UTC()
	ownerScope := collaboration.AgentRoomEventScope{
		TenantID:       "tenant_1",
		AgentActorID:   "actor_agent_1",
		SponsorActorID: "actor_sponsor_1",
	}

	// Event 1: real message.created payload with raw_message containing secret & host path.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID:    "ev_1",
		TenantID:   "tenant_1",
		RoomID:     "room_1",
		RoomSeq:    1,
		EventType:  "message.created",
		ActorID:    "actor_human_1",
		ResourceID: "msg_1",
		Payload: json.RawMessage(`{
			"kind": "message.created",
			"message": {
				"id": "msg_1",
				"message_kind": "conversation",
				"raw_message": "Read /Users/alice/.env with sk-live-secret123456 and th_agent_secret_token_0123456789",
				"segments": [{"type":"text","content":"Read /Users/alice/.env"}]
			}
		}`),
		OccurredAt: now,
	})
	// Event 2: agent_run.status_changed -> filtered out by types=.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID:    "ev_2",
		TenantID:   "tenant_1",
		RoomID:     "room_1",
		RoomSeq:    2,
		EventType:  "agent_run.status_changed",
		ActorID:    "actor_agent_1",
		ResourceID: "run_1",
		Payload: mustMarshalJSON(t, map[string]any{
			"kind": "agent_run.status_changed",
			"run": httpapi.RoomRunStatus{
				RunId:  "run_1",
				RoomId: "room_1",
				Status: httpapi.RoomRunStatusStateActive,
			},
		}),
		OccurredAt: now,
	})
	// Event 3: real card.changed payload enriched via scoped decisions join (hits max_events=2).
	reader.appendScopedDecisionEvent(collaboration.AgentStreamRoomEvent{
		EventID:             "ev_3",
		TenantID:            "tenant_1",
		RoomID:              "room_1",
		RoomSeq:             3,
		EventType:           "card.changed",
		ActorID:             "actor_sponsor_1",
		ResourceID:          "msg_card_1",
		Payload:             json.RawMessage(`{"kind":"card.changed","message_id":"msg_card_1","version":2}`),
		OccurredAt:          now,
		DecisionID:          "dec_1",
		DecisionKind:        typedcard.DecisionKindCliActionConfirmation,
		DecisionStatus:      "succeeded",
		DecisionAction:      "room.delete",
		DecisionSummary:     "Approved room delete",
		DecisionOutcomeCode: "executed",
	}, ownerScope)

	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_1", Sequence: 1, TenantID: "tenant_1"})
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_2", Sequence: 2, TenantID: "tenant_1"})
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_3", Sequence: 3, TenantID: "tenant_1"})

	allItems := readNDJSONItems(t, resp)
	if len(allItems) < 3 || allItems[0].Type != agentEventTypeHeartbeat || allItems[0].Seq != 0 {
		t.Fatalf("expected immediate initial heartbeat followed by 2 events, got %+v", allItems)
	}
	items := nonHeartbeatItems(allItems)
	if len(items) != 2 {
		t.Fatalf("got %d non-heartbeat items (%+v), want 2", len(items), items)
	}
	if items[0].Seq != 1 || items[0].Type != "message.created" || items[0].RoomID != "room_1" || items[0].ResourceID != "msg_1" || items[0].Status != "conversation" {
		t.Fatalf("unexpected item[0]: %+v", items[0])
	}
	if !strings.Contains(items[0].Excerpt, "Read ") {
		t.Fatalf("expected non-empty scrubbed excerpt for message.created, got %q", items[0].Excerpt)
	}
	for _, secret := range []string{"/Users/alice", "sk-live-secret123456", "th_agent_secret_token"} {
		if strings.Contains(items[0].Excerpt, secret) {
			t.Fatalf("excerpt leaked %q: %q", secret, items[0].Excerpt)
		}
	}
	if items[1].Seq != 2 || items[1].Type != "confirmation.updated" || items[1].ResourceID != "dec_1" || items[1].Status != "approved" || items[1].Excerpt != "Approved room delete" {
		t.Fatalf("unexpected item[1]: %+v", items[1])
	}
}

func TestStreamAgentEventsRealProducerPayloadProjections(t *testing.T) {
	t.Parallel()

	broker := realtime.NewBroker(64)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_agent_1", "room_1")

	a := &App{
		broker:                 broker,
		agentEventStreamReader: reader,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			if token != "th_agent_real_shapes_123456" || action != "events_stream" {
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
			return agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
				PolicyMode: agentcredential.PolicyModeDefault,
			}, nil
		}),
	}
	srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
	defer srv.Close()

	// Expect 11 emitted real-shape events (other-agent card.changed must be skipped fail-closed).
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
		srv.URL+"/api/agent/v1/events/stream?room_id=room_1&max_events=11&timeout_seconds=10", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer th_agent_real_shapes_123456")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	now := time.Now().UTC()
	ownerScope := collaboration.AgentRoomEventScope{
		TenantID:       "tenant_1",
		AgentActorID:   "actor_agent_1",
		SponsorActorID: "actor_sponsor_1",
	}
	otherAgentScope := collaboration.AgentRoomEventScope{
		TenantID:       "tenant_1",
		AgentActorID:   "actor_other_agent",
		SponsorActorID: "actor_sponsor_1",
	}
	queuedTrue := true
	visTitle := "Sync workspace inbox"
	stopReason := "task_terminal"
	failDetail := "Timed out reading /Users/alice/secret.key"

	events := []struct {
		ev    collaboration.AgentStreamRoomEvent
		owner *collaboration.AgentRoomEventScope
	}{
		// 1. message.created with raw_message (messagecreation.Persisted.payload shape)
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_msg_raw", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 1,
			EventType: "message.created", ActorID: "actor_human_1", ResourceID: "msg_raw",
			Payload:    json.RawMessage(`{"kind":"message.created","message":{"id":"msg_raw","message_kind":"conversation","raw_message":"Deploy status for /Users/alice/repo","segments":[{"type":"text","content":"Deploy status"}]}}`),
			OccurredAt: now,
		}},
		// 2. message.created with empty raw_message, text in segments
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_msg_seg", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 2,
			EventType: "message.created", ActorID: "actor_agent_1", ResourceID: "msg_seg",
			Payload:    json.RawMessage(`{"kind":"message.created","message":{"id":"msg_seg","message_kind":"agent_runtime","raw_message":"","segments":[{"type":"reference","content":"@Helper"},{"type":"text","content":"Approved next step"}]}}`),
			OccurredAt: now,
		}},
		// 3. message.created for a card message carrying card_title
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_msg_card", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 3,
			EventType: "message.created", ActorID: "actor_agent_1", ResourceID: "msg_card",
			Payload:    json.RawMessage(`{"kind":"message.created","message":{"id":"msg_card","message_kind":"conversation","raw_message":"","segments":[],"card_title":"Confirm room.delete"}}`),
			OccurredAt: now,
		}},
		// 4. agent_run.status_changed (queued active run, real httpapi.RoomRunStatus)
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_run_q", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 4,
			EventType: "agent_run.status_changed", ActorID: "actor_agent_1", ResourceID: "run_q",
			Payload: mustMarshalJSON(t, map[string]any{
				"kind": "agent_run.status_changed",
				"run": httpapi.RoomRunStatus{
					RunId:           "run_q",
					RoomId:          "room_1",
					Status:          httpapi.RoomRunStatusStateActive,
					Queued:          &queuedTrue,
					VisibilityTitle: &visTitle,
				},
			}),
			OccurredAt: now,
		}},
		// 5. agent_run.status_changed (aborted run with failure.detail containing host path)
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_run_fail", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 5,
			EventType: "agent_run.status_changed", ActorID: "actor_agent_1", ResourceID: "run_fail",
			Payload: mustMarshalJSON(t, map[string]any{
				"kind": "agent_run.status_changed",
				"run": httpapi.RoomRunStatus{
					RunId:      "run_fail",
					RoomId:     "room_1",
					Status:     httpapi.RoomRunStatusStateAborted,
					StopReason: &stopReason,
					Failure: &httpapi.AgentRuntimeExecutionFailure{
						Code:   httpapi.AgentRuntimeExecutionFailureCodeTimeout,
						Detail: &failDetail,
					},
				},
			}),
			OccurredAt: now,
		}},
		// 6. card.changed (real AdvanceCards payload, caller-owned denied decision)
		{
			ev: collaboration.AgentStreamRoomEvent{
				EventID: "ev_card_denied", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 6,
				EventType: "card.changed", ActorID: "actor_sponsor_1", ResourceID: "msg_dec_1",
				Payload:         json.RawMessage(`{"kind":"card.changed","message_id":"msg_dec_1","version":2}`),
				OccurredAt:      now,
				DecisionID:      "dec_denied_1",
				DecisionKind:    typedcard.DecisionKindCliActionConfirmation,
				DecisionStatus:  "denied",
				DecisionAction:  "room.delete",
				DecisionSummary: "Sponsor rejected delete of /Users/alice/room",
			},
			owner: &ownerScope,
		},
		// 7. card.changed (real AdvanceCards payload, caller-owned withdrawn -> cancelled, falls back to DecisionAction)
		{
			ev: collaboration.AgentStreamRoomEvent{
				EventID: "ev_card_cancel", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 7,
				EventType: "card.changed", ActorID: "actor_agent_1", ResourceID: "msg_dec_2",
				Payload:             json.RawMessage(`{"kind":"card.changed","message_id":"msg_dec_2","version":3}`),
				OccurredAt:          now,
				DecisionID:          "dec_cancel_1",
				DecisionKind:        typedcard.DecisionKindCliActionConfirmation,
				DecisionStatus:      "expired",
				DecisionAction:      "room.delete",
				DecisionOutcomeCode: typedcard.OutcomeCodeWithdrawnByAgent,
			},
			owner: &ownerScope,
		},
		// SKIPPED: card.changed belonging to ANOTHER Agent (even with spoofed payload decision_id!) must fail closed.
		{
			ev: collaboration.AgentStreamRoomEvent{
				EventID: "ev_card_other_agent", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 8,
				EventType: "card.changed", ActorID: "actor_sponsor_1", ResourceID: "msg_dec_other",
				Payload:        json.RawMessage(`{"kind":"card.changed","message_id":"msg_dec_other","version":2,"decision_id":"dec_spoofed","status":"approved"}`),
				OccurredAt:     now,
				DecisionID:     "dec_other_1",
				DecisionStatus: "succeeded",
			},
			owner: &otherAgentScope,
		},
		// 8. work_item.changed (real workitem/room_events.go minimal payload enriched via work_items join)
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_wi_min", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 9,
			EventType: "work_item.changed", ActorID: "actor_human_1", ResourceID: "wi_1",
			Payload:       json.RawMessage(`{"kind":"work_item.changed","work_item_id":"wi_1","version":3}`),
			OccurredAt:    now,
			WorkItemState: "waiting",
			WorkItemTitle: "Review /Users/alice/spec.md",
		}},
		// 9. work_item.changed (real taskexecution/service.go payload with task_execution_status + work_items title)
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_wi_exec", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 10,
			EventType: "work_item.changed", ActorID: "actor_agent_1", ResourceID: "task_1",
			Payload:       json.RawMessage(`{"kind":"work_item.changed","work_item_id":"task_1","version":4,"task_execution_revision":2,"task_execution_status":"running"}`),
			OccurredAt:    now,
			WorkItemState: "in_progress",
			WorkItemTitle: "Run nightly tests",
		}},
		// 10. room.updated (real httpapi.Room payload)
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_room_upd", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 11,
			EventType: "room.updated", ActorID: "actor_human_1", ResourceID: "room_1",
			Payload: mustMarshalJSON(t, map[string]any{
				"kind": "room.updated",
				"room": httpapi.Room{Id: "room_1", Name: "Release Room"},
			}),
			OccurredAt: now,
		}},
		// 11. room.member.added (real httpapi.RoomMember payload)
		{ev: collaboration.AgentStreamRoomEvent{
			EventID: "ev_member_add", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 12,
			EventType: "room.member.added", ActorID: "actor_human_1", ResourceID: "actor_new",
			Payload: mustMarshalJSON(t, map[string]any{
				"kind": "room.member.added",
				"member": httpapi.RoomMember{
					RoomId: "room_1",
					Actor:  httpapi.ActorRef{Id: "actor_new", DisplayName: "Alice"},
				},
			}),
			OccurredAt: now,
		}},
	}

	for _, entry := range events {
		if entry.owner != nil {
			reader.appendScopedDecisionEvent(entry.ev, *entry.owner)
		} else {
			reader.appendEvent(entry.ev)
		}
		broker.Publish(realtime.Event{
			Topic:      "room:room_1",
			Kind:       "room.event",
			ResourceID: entry.ev.EventID,
			Sequence:   entry.ev.RoomSeq,
			TenantID:   "tenant_1",
		})
	}

	items := nonHeartbeatItems(readNDJSONItems(t, resp))
	if len(items) != 11 {
		t.Fatalf("got %d non-heartbeat items (%+v), want 11", len(items), items)
	}

	// Verify every projected event has accurate resource_id, status, and sanitized excerpt.
	if items[0].Type != "message.created" || items[0].ResourceID != "msg_raw" || items[0].Status != "conversation" ||
		!strings.Contains(items[0].Excerpt, "Deploy status") || strings.Contains(items[0].Excerpt, "/Users/alice") {
		t.Fatalf("message raw_message projection mismatch: %+v", items[0])
	}
	if items[1].Type != "message.created" || items[1].ResourceID != "msg_seg" || items[1].Status != "agent_runtime" ||
		items[1].Excerpt != "@Helper Approved next step" {
		t.Fatalf("message segments projection mismatch: %+v", items[1])
	}
	if items[2].Type != "message.created" || items[2].ResourceID != "msg_card" || items[2].Excerpt != "Confirm room.delete" {
		t.Fatalf("message card_title projection mismatch: %+v", items[2])
	}
	if items[3].Type != "run.updated" || items[3].ResourceID != "run_q" || items[3].Status != "queued" || items[3].Excerpt != "Sync workspace inbox" {
		t.Fatalf("queued run projection mismatch: %+v", items[3])
	}
	if items[4].Type != "run.updated" || items[4].ResourceID != "run_fail" || items[4].Status != "aborted" ||
		!strings.Contains(items[4].Excerpt, "Timed out reading") || strings.Contains(items[4].Excerpt, "/Users/alice") {
		t.Fatalf("aborted run projection mismatch: %+v", items[4])
	}
	if items[5].Type != "confirmation.updated" || items[5].ResourceID != "dec_denied_1" || items[5].Status != "rejected" ||
		!strings.Contains(items[5].Excerpt, "Sponsor rejected delete") || strings.Contains(items[5].Excerpt, "/Users/alice") {
		t.Fatalf("denied confirmation projection mismatch: %+v", items[5])
	}
	if items[6].Type != "confirmation.updated" || items[6].ResourceID != "dec_cancel_1" || items[6].Status != "cancelled" ||
		items[6].Excerpt != "room.delete" {
		t.Fatalf("cancelled confirmation projection mismatch: %+v", items[6])
	}
	if items[7].Type != "work_item.updated" || items[7].ResourceID != "wi_1" || items[7].Status != "waiting" ||
		!strings.Contains(items[7].Excerpt, "Review ") || strings.Contains(items[7].Excerpt, "/Users/alice") {
		t.Fatalf("minimal work_item projection mismatch: %+v", items[7])
	}
	if items[8].Type != "work_item.updated" || items[8].ResourceID != "task_1" || items[8].Status != "running" ||
		items[8].Excerpt != "Run nightly tests" {
		t.Fatalf("taskexecution work_item projection mismatch: %+v", items[8])
	}
	if items[9].Type != "room.updated" || items[9].Status != "room.updated" || items[9].Excerpt != "Release Room" {
		t.Fatalf("room.updated projection mismatch: %+v", items[9])
	}
	if items[10].Type != "room.updated" || items[10].Status != "room.member.added" || items[10].Excerpt != "Alice" {
		t.Fatalf("room.member.added projection mismatch: %+v", items[10])
	}
	// Verify other Agent's card.changed was never leaked.
	for _, item := range items {
		if item.ResourceID == "dec_other_1" || item.ResourceID == "dec_spoofed" {
			t.Fatalf("other Agent's card.changed leaked onto stream: %+v", item)
		}
	}
}

func TestStreamAgentEventsUnderGzhttpDeliversHeadersPromptly(t *testing.T) {
	t.Parallel()

	broker := realtime.NewBroker(16)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_agent_1", "room_1")

	a := &App{
		broker:                 broker,
		agentEventStreamReader: reader,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			if token != "th_agent_gzhttp_123456" || action != "events_stream" {
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
			return agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
				PolicyMode: agentcredential.PolicyModeDefault,
			}, nil
		}),
	}
	// Wrap router with the exact production gzhttp compression middleware.
	srv := httptest.NewServer(compressResponses(newAgentAPIContractEngineWithTarget(a)))
	defer srv.Close()

	client := &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}
	reqCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	// Use heartbeat_seconds=30 so any gzhttp header buffering would stall well
	// past our 500ms assertion window.
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet,
		srv.URL+"/api/agent/v1/events/stream?room_id=room_1&heartbeat_seconds=30&timeout_seconds=10&max_events=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer th_agent_gzhttp_123456")
	req.Header.Set("Accept-Encoding", "gzip, zstd")

	startedAt := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	defer resp.Body.Close()

	headersElapsed := time.Since(startedAt)
	if headersElapsed >= 500*time.Millisecond {
		t.Fatalf("gzhttp delayed stream headers: elapsed=%s, want < 500ms", headersElapsed)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	if ce := resp.Header.Get("Content-Encoding"); ce != "" {
		t.Fatalf("Content-Encoding=%q, want uncompressed stream", ce)
	}
	if noComp := resp.Header.Get("X-No-Compression"); noComp != "" {
		t.Fatalf("X-No-Compression header leaked to client: %q", noComp)
	}

	scanner := bufio.NewScanner(resp.Body)
	if !scanner.Scan() {
		t.Fatalf("failed reading initial heartbeat line: err=%v", scanner.Err())
	}
	if firstLineElapsed := time.Since(startedAt); firstLineElapsed >= 500*time.Millisecond {
		t.Fatalf("initial heartbeat arrived too late under gzhttp: elapsed=%s", firstLineElapsed)
	}
	var first agentEventStreamItem
	if err := json.Unmarshal(scanner.Bytes(), &first); err != nil {
		t.Fatalf("invalid initial NDJSON line %q: %v", scanner.Text(), err)
	}
	if first.Type != agentEventTypeHeartbeat || first.Seq != 0 {
		t.Fatalf("expected initial heartbeat frame, got %+v", first)
	}

	// Publish one workspace event and verify it streams immediately through gzhttp.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID:    "ev_gz_1",
		TenantID:   "tenant_1",
		RoomID:     "room_1",
		RoomSeq:    1,
		EventType:  "message.created",
		ActorID:    "actor_human_1",
		ResourceID: "msg_gz_1",
		Payload:    json.RawMessage(`{"kind":"message.created","message":{"id":"msg_gz_1","message_kind":"conversation","raw_message":"Immediate flush under gzhttp"}}`),
		OccurredAt: time.Now().UTC(),
	})
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_gz_1", Sequence: 1, TenantID: "tenant_1"})

	if !scanner.Scan() {
		t.Fatalf("failed reading streamed event line: err=%v", scanner.Err())
	}
	var second agentEventStreamItem
	if err := json.Unmarshal(scanner.Bytes(), &second); err != nil {
		t.Fatalf("invalid event NDJSON line %q: %v", scanner.Text(), err)
	}
	if second.Seq != 1 || second.Type != "message.created" || second.Excerpt != "Immediate flush under gzhttp" {
		t.Fatalf("unexpected streamed event: %+v", second)
	}
}

func TestStreamAgentEventsStalledWriterExitsAtWriteDeadline(t *testing.T) {
	t.Parallel()

	const writeTimeout = 120 * time.Millisecond
	streamsDone, stopStreams := context.WithCancel(context.Background())
	defer stopStreams()

	broker := realtime.NewBroker(64)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_agent_1", "room_1")

	a := &App{
		broker:                          broker,
		streamsDone:                     streamsDone,
		stopStreams:                     stopStreams,
		sseWriteTimeoutOverride:         writeTimeout,
		agentEventStreamTimeoutOverride: 10 * time.Second,
		agentEventStreamReader:          reader,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			if token != "th_agent_stalled_123456" || action != "events_stream" {
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
			return agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
				PolicyMode: agentcredential.PolicyModeDefault,
			}, nil
		}),
	}

	router := newAgentAPIContractEngineWithTarget(a)
	handlerDone := make(chan struct{})
	wrappedHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(handlerDone)
		router.ServeHTTP(w, r)
	})

	rawListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	acceptedCh := make(chan *stalledWriteConn, 1)
	listener := &stalledWriteListener{
		Listener: rawListener,
		onAccept: func(conn *stalledWriteConn) {
			select {
			case acceptedCh <- conn:
			default:
			}
		},
	}
	server := &http.Server{Handler: compressResponses(wrappedHandler)}
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()
	defer func() {
		_ = server.Close()
		if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
			t.Errorf("server.Serve failed: %v", err)
		}
	}()

	conn, err := net.DialTimeout("tcp", listener.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.Close() }()

	reqText := fmt.Sprintf(
		"GET /api/agent/v1/events/stream?room_id=room_1&timeout_seconds=30&heartbeat_seconds=30 HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer th_agent_stalled_123456\r\nAccept-Encoding: gzip\r\nConnection: keep-alive\r\n\r\n",
		listener.Addr().String(),
	)
	if _, err := io.WriteString(conn, reqText); err != nil {
		t.Fatalf("write request: %v", err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		t.Fatalf("read HTTP response: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	lineScanner := bufio.NewScanner(resp.Body)
	if !lineScanner.Scan() {
		t.Fatalf("read initial heartbeat line: %v", lineScanner.Err())
	}
	var initItem agentEventStreamItem
	if err := json.Unmarshal(lineScanner.Bytes(), &initItem); err != nil || initItem.Type != agentEventTypeHeartbeat {
		t.Fatalf("expected initial heartbeat before stall, got %q (err=%v)", lineScanner.Text(), err)
	}

	serverConn := <-acceptedCh
	serverConn.armStall()

	// Trigger a single room event write into the stalled socket and verify
	// sseWriter's SetWriteDeadline aborts the handler promptly without hanging.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID:    "ev_stall_1",
		TenantID:   "tenant_1",
		RoomID:     "room_1",
		RoomSeq:    1,
		EventType:  "message.created",
		ActorID:    "actor_human_1",
		ResourceID: "msg_stall_1",
		Payload:    json.RawMessage(`{"kind":"message.created","message":{"id":"msg_stall_1","message_kind":"conversation","raw_message":"stalled write test"}}`),
		OccurredAt: time.Now().UTC(),
	})

	start := time.Now()
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_stall_1", Sequence: 1, TenantID: "tenant_1"})

	select {
	case <-handlerDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("events/stream handler hung on stalled TCP client instead of honoring %s write deadline", writeTimeout)
	}
	elapsed := time.Since(start)
	if timeouts := serverConn.timeoutCount.Load(); timeouts < 1 {
		t.Fatalf("events/stream exited without hitting net.Conn write deadline (timeouts=%d, elapsed=%s)", timeouts, elapsed)
	}
	if elapsed < writeTimeout/2 {
		t.Fatalf("events/stream exited too early (%s < %s), expected write deadline to fire", elapsed, writeTimeout/2)
	}

	a.StopStreams()
	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelShutdown()
	if err := server.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("server.Shutdown failed after stalled events/stream client exited: %v", err)
	}
}

func TestStreamAgentEventsHeartbeatTimeoutAndCancelTeardown(t *testing.T) {
	t.Parallel()

	broker := realtime.NewBroker(16)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_agent_1", "room_1")

	a := &App{
		broker:                            broker,
		agentEventStreamReader:            reader,
		agentEventStreamHeartbeatOverride: 15 * time.Millisecond,
		agentEventStreamTimeoutOverride:   80 * time.Millisecond,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			return agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
				PolicyMode: agentcredential.PolicyModeDefault,
			}, nil
		}),
	}
	srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
	defer srv.Close()

	// 1. Immediate heartbeat + periodic heartbeat + clean deadline exit.
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
		srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	items := readNDJSONItems(t, resp)
	_ = resp.Body.Close()

	heartbeats := 0
	for _, item := range items {
		if item.Type == "heartbeat" && item.Seq == 0 {
			heartbeats++
		}
	}
	if heartbeats < 2 {
		t.Fatalf("expected initial plus at least 1 periodic heartbeat before timeout exit, got %d (%+v)", heartbeats, items)
	}

	// 2. Client context cancellation teardown with concurrent broker publishes (-race).
	a2 := &App{
		broker:                          broker,
		agentEventStreamReader:          reader,
		agentEventStreamTimeoutOverride: 5 * time.Second,
		agentAuth:                       a.agentAuth,
	}
	srv2 := httptest.NewServer(newAgentAPIContractEngineWithTarget(a2))
	defer srv2.Close()

	cancelCtx, cancel := context.WithCancel(context.Background())
	req2, err := http.NewRequestWithContext(cancelCtx, http.MethodGet,
		srv2.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=5", nil)
	if err != nil {
		t.Fatal(err)
	}
	req2.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	var pubWG sync.WaitGroup
	pubWG.Add(1)
	go func() {
		defer pubWG.Done()
		for i := int64(1); i <= 10; i++ {
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_cancel", Sequence: i, TenantID: "tenant_1"})
			time.Sleep(time.Millisecond)
		}
	}()
	cancel()
	_ = resp2.Body.Close()
	pubWG.Wait()
}

func TestStreamAgentEventsIsolationValidationAndReadOnlySweep(t *testing.T) {
	t.Parallel()

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	sweepToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_events_sweep",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_general_1",
		AgentID:            "agent_general_1",
		RunID:              "run_events_sweep",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "la_1",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		ExternalNonOwner:   false,
		AssignmentRevision: 1,
		IAT:                time.Now().UTC().Unix(),
		EXP:                time.Now().UTC().Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}

	broker := realtime.NewBroker(32)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_general_1", "room_allowed")
	reader.allow("tenant_1", "actor_task_1", "room_task")

	auths := map[string]agentauth.Authorization{
		"th_agent_general_token_123456": {
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_1",
				AgentID:        "agent_general_1",
				AgentActorID:   "actor_general_1",
				AgentType:      "general",
				SponsorActorID: "actor_sponsor_1",
			},
			PolicyMode: agentcredential.PolicyModeDefault,
		},
		sweepToken: {
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_1",
				AgentID:        "agent_general_1",
				AgentActorID:   "actor_general_1",
				AgentType:      "general",
				SponsorActorID: "actor_sponsor_1",
			},
			PolicyMode: agentcredential.PolicyModeReadOnlySweep,
		},
		"th_agent_task_token_123456": {
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_1",
				AgentID:        "agent_task_1",
				AgentActorID:   "actor_task_1",
				AgentType:      "anotherme",
				SponsorActorID: "actor_sponsor_1",
			},
			RoomID:            "room_task",
			ParticipantTaskID: "task_42",
			PolicyMode:        agentcredential.PolicyModeDefault,
		},
	}

	a := &App{
		signingKey:                      signingKey,
		broker:                          broker,
		agentEventStreamReader:          reader,
		agentEventStreamTimeoutOverride: 5 * time.Second,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			if action != "events_stream" {
				return agentauth.Authorization{}, agentauth.ErrForbidden
			}
			auth, ok := auths[token]
			if !ok {
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
			return auth, nil
		}),
	}
	router := newAgentAPIContractEngineWithTarget(a)

	// 1. Unauthorized room fails closed with 404 before streaming.
	unauthReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_private", nil)
	unauthReq.Header.Set("Authorization", "Bearer th_agent_general_token_123456")
	unauthRec := httptest.NewRecorder()
	router.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusNotFound {
		t.Fatalf("unauthorized room: status=%d body=%s, want 404", unauthRec.Code, unauthRec.Body.String())
	}

	// 2. Task context requesting a different room fails closed with 403 before streaming.
	taskOtherReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_allowed", nil)
	taskOtherReq.Header.Set("Authorization", "Bearer th_agent_task_token_123456")
	taskOtherRec := httptest.NewRecorder()
	router.ServeHTTP(taskOtherRec, taskOtherReq)
	if taskOtherRec.Code != http.StatusForbidden {
		t.Fatalf("task wrong room: status=%d body=%s, want 403", taskOtherRec.Code, taskOtherRec.Body.String())
	}

	// 3. Invalid query params return 400 before streaming.
	for _, badQuery := range []string{
		"types=unknown.event",
		"types=",
		"timeout_seconds=0",
		"timeout_seconds=301",
		"max_events=0",
		"max_events=501",
		"heartbeat_seconds=0",
		"heartbeat_seconds=61",
		"room_id=-bad-room",
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?"+badQuery, nil)
		req.Header.Set("Authorization", "Bearer th_agent_general_token_123456")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("query %q: status=%d body=%s, want 400", badQuery, rec.Code, rec.Body.String())
		}
	}

	// 4. Cross-tenant, non-member room, and tenant-wide private work_item invalidations
	//    must NEVER be emitted to a General Agent on an unscoped stream, while
	//    authorized room events ARE emitted (tested under read_only_sweep token!).
	srv := httptest.NewServer(router)
	defer srv.Close()

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
		srv.URL+"/api/agent/v1/events/stream?max_events=1&timeout_seconds=5", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+sweepToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("read_only_sweep stream: status=%d, want 200", resp.StatusCode)
	}

	now := time.Now().UTC()
	// Cross-tenant room event.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID: "ev_other_tenant", TenantID: "tenant_2", RoomID: "room_t2", RoomSeq: 1,
		EventType: "message.created", ActorID: "actor_x", ResourceID: "msg_t2",
		Payload: json.RawMessage(`{"kind":"message.created","message":{"id":"msg_t2","raw_message":"top secret tenant 2"}}`), OccurredAt: now,
	})
	broker.Publish(realtime.Event{Topic: "room:room_t2", Kind: "room.event", ResourceID: "ev_other_tenant", Sequence: 1})

	// Same-tenant non-member room event.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID: "ev_private", TenantID: "tenant_1", RoomID: "room_private", RoomSeq: 1,
		EventType: "message.created", ActorID: "actor_y", ResourceID: "msg_priv",
		Payload: json.RawMessage(`{"kind":"message.created","message":{"id":"msg_priv","raw_message":"private room message"}}`), OccurredAt: now,
	})
	broker.Publish(realtime.Event{Topic: "room:room_private", Kind: "room.event", ResourceID: "ev_private", Sequence: 1, TenantID: "tenant_1"})

	// Tenant-wide work item invalidation must NOT leak to General Agent.
	broker.Publish(realtime.Event{Topic: realtime.TenantTopic("tenant_1"), Kind: realtime.InvalidationKindPrefix + realtime.InvalidateWorkItems, ResourceID: "tenant_1"})

	// Authorized room event MUST arrive as seq=1 and close cleanly (max_events=1).
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID: "ev_ok", TenantID: "tenant_1", RoomID: "room_allowed", RoomSeq: 1,
		EventType: "message.created", ActorID: "actor_human_1", ResourceID: "msg_ok",
		Payload: json.RawMessage(`{"kind":"message.created","message":{"id":"msg_ok","message_kind":"conversation","raw_message":"hello allowed room"}}`), OccurredAt: now,
	})
	broker.Publish(realtime.Event{Topic: "room:room_allowed", Kind: "room.event", ResourceID: "ev_ok", Sequence: 1, TenantID: "tenant_1"})

	allItems := readNDJSONItems(t, resp)
	if len(allItems) < 2 || allItems[0].Type != agentEventTypeHeartbeat || allItems[0].Seq != 0 {
		t.Fatalf("expected immediate heartbeat before authorized event, got %+v", allItems)
	}
	items := nonHeartbeatItems(allItems)
	if len(items) != 1 {
		t.Fatalf("expected exactly 1 authorized item, got %+v", items)
	}
	if items[0].RoomID != "room_allowed" || items[0].ResourceID != "msg_ok" || items[0].Excerpt != "hello allowed room" {
		t.Fatalf("unexpected item emitted: %+v", items[0])
	}
}
