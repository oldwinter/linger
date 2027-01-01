package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubRoomMembership struct {
	epochID string
	floors  map[string]int64 // roomID -> committed room_seq snapshot at join time
}

type stubAgentEventStreamReader struct {
	mu                 sync.Mutex
	memberships        map[string]stubRoomMembership // key: tenantID|actorID|roomID
	nextEpoch          int64
	parentRooms        map[string]string
	watermarks         map[string]int64
	roomEvents         map[string][]collaboration.AgentStreamRoomEvent
	decisionOwnerScope map[string]collaboration.AgentRoomEventScope // key: eventID
	lastScope          collaboration.AgentRoomEventScope
	readCalls          int64
	baselineCalls      int64
	batchWMCalls       int64
	onRead             func(roomID string, afterSeq, throughSeq int64, callNum int64) error
	onReadDone         func(roomID string, afterSeq, throughSeq int64, callNum int64)
	onBaselines        func(roomIDs []string, callNum int64) error
	onBatchWatermarks  func(callNum int64)
}

func newStubAgentEventStreamReader() *stubAgentEventStreamReader {
	return &stubAgentEventStreamReader{
		memberships:        make(map[string]stubRoomMembership),
		parentRooms:        make(map[string]string),
		watermarks:         make(map[string]int64),
		roomEvents:         make(map[string][]collaboration.AgentStreamRoomEvent),
		decisionOwnerScope: make(map[string]collaboration.AgentRoomEventScope),
	}
}

func (s *stubAgentEventStreamReader) allow(tenantID, actorID, roomID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextEpoch++
	floors := map[string]int64{
		roomID: s.watermarks[roomID],
	}
	for childID, parentID := range s.parentRooms {
		if parentID == roomID {
			floors[childID] = s.watermarks[childID]
		}
	}
	s.memberships[tenantID+"|"+actorID+"|"+roomID] = stubRoomMembership{
		epochID: fmt.Sprintf("epoch_%d", s.nextEpoch),
		floors:  floors,
	}
}

func (s *stubAgentEventStreamReader) revoke(tenantID, actorID, roomID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.memberships, tenantID+"|"+actorID+"|"+roomID)
}

func (s *stubAgentEventStreamReader) setParent(roomID, parentRoomID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.parentRooms[roomID] = parentRoomID
}

func (s *stubAgentEventStreamReader) totalReadCalls() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.readCalls
}

func (s *stubAgentEventStreamReader) totalBatchWMCalls() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.batchWMCalls
}

func (s *stubAgentEventStreamReader) resolveMembershipLocked(tenantID, actorID, roomID string) (stubRoomMembership, bool, bool) {
	if parentID := s.parentRooms[roomID]; parentID != "" {
		m, ok := s.memberships[tenantID+"|"+actorID+"|"+parentID]
		return m, ok, false
	}
	m, ok := s.memberships[tenantID+"|"+actorID+"|"+roomID]
	return m, ok, true
}

func (s *stubAgentEventStreamReader) membershipFloorLocked(_ string, _ string, roomID string, m stubRoomMembership, _ bool) int64 {
	return m.floors[roomID]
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
	_, ok, _ := s.resolveMembershipLocked(tenantID, agentActorID, roomID)
	return ok, nil
}

func (s *stubAgentEventStreamReader) AgentRoomEventBaselines(_ context.Context, tenantID, agentActorID string, roomIDs []string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	s.mu.Lock()
	s.baselineCalls++
	callNum := s.baselineCalls
	hook := s.onBaselines
	s.mu.Unlock()
	if hook != nil {
		if err := hook(append([]string(nil), roomIDs...), callNum); err != nil {
			return nil, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]collaboration.AgentRoomEventBaseline, len(roomIDs))
	for _, roomID := range roomIDs {
		m, ok, isDirect := s.resolveMembershipLocked(tenantID, agentActorID, roomID)
		if !ok {
			continue
		}
		out[roomID] = collaboration.AgentRoomEventBaseline{
			Watermark:          s.watermarks[roomID],
			MembershipFloorSeq: s.membershipFloorLocked(tenantID, agentActorID, roomID, m, isDirect),
			MembershipEpochID:  m.epochID,
		}
	}
	return out, nil
}

func (s *stubAgentEventStreamReader) AgentAuthorizedRoomEventWatermarks(_ context.Context, tenantID, agentActorID string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	s.mu.Lock()
	s.batchWMCalls++
	callNum := s.batchWMCalls
	hook := s.onBatchWatermarks
	prefix := tenantID + "|" + agentActorID + "|"
	out := make(map[string]collaboration.AgentRoomEventBaseline)
	for key, m := range s.memberships {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		roomID := strings.TrimPrefix(key, prefix)
		out[roomID] = collaboration.AgentRoomEventBaseline{
			Watermark:          s.watermarks[roomID],
			MembershipFloorSeq: s.membershipFloorLocked(tenantID, agentActorID, roomID, m, true),
			MembershipEpochID:  m.epochID,
		}
	}
	for childID, parentID := range s.parentRooms {
		m, ok := s.memberships[prefix+parentID]
		if !ok {
			continue
		}
		out[childID] = collaboration.AgentRoomEventBaseline{
			Watermark:          s.watermarks[childID],
			MembershipFloorSeq: s.membershipFloorLocked(tenantID, agentActorID, childID, m, false),
			MembershipEpochID:  m.epochID,
		}
	}
	s.mu.Unlock()
	if hook != nil {
		hook(callNum)
	}
	return out, nil
}

func (s *stubAgentEventStreamReader) ReadAgentRoomEventsThrough(
	_ context.Context,
	scope collaboration.AgentRoomEventScope,
	roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]collaboration.AgentStreamRoomEvent, error) {
	s.mu.Lock()
	s.readCalls++
	callNum := s.readCalls
	hook := s.onRead
	doneHook := s.onReadDone
	s.mu.Unlock()
	if doneHook != nil {
		defer doneHook(roomID, afterSeq, throughSeq, callNum)
	}
	if hook != nil {
		if err := hook(roomID, afterSeq, throughSeq, callNum); err != nil {
			return nil, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastScope = scope
	m, ok, isDirect := s.resolveMembershipLocked(scope.TenantID, scope.AgentActorID, roomID)
	if !ok {
		return nil, nil
	}
	floor := s.membershipFloorLocked(scope.TenantID, scope.AgentActorID, roomID, m, isDirect)
	var out []collaboration.AgentStreamRoomEvent
	for _, ev := range s.roomEvents[roomID] {
		if ev.TenantID != scope.TenantID || ev.RoomSeq <= afterSeq || ev.RoomSeq > throughSeq || ev.RoomSeq <= floor {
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
	}
	slices.SortFunc(out, func(a, b collaboration.AgentStreamRoomEvent) int {
		if a.RoomSeq < b.RoomSeq {
			return -1
		}
		if a.RoomSeq > b.RoomSeq {
			return 1
		}
		return 0
	})
	if int32(len(out)) > limit {
		out = out[:limit]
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

type slowBatchAgentEventStreamReader struct {
	delay               time.Duration
	ignoreCtx           bool
	watermarkDelay      time.Duration
	totalEvents         int64
	onInitialBaseline   func()
	initialBaselineOnce sync.Once
	readCalls           atomic.Int64
	watermarkCalls      atomic.Int64
	sawDeadline         atomic.Bool
	sawDeadlineExpired  atomic.Bool
}

func (s *slowBatchAgentEventStreamReader) IsAgentAuthorizedEventRoom(ctx context.Context, _, _, roomID string) (bool, error) {
	if _, ok := ctx.Deadline(); ok {
		s.sawDeadline.Store(true)
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	return roomID == "room_1", nil
}

func (s *slowBatchAgentEventStreamReader) AgentRoomEventBaselines(ctx context.Context, _, _ string, roomIDs []string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	call := s.watermarkCalls.Add(1)
	if call == 1 && s.onInitialBaseline != nil {
		s.initialBaselineOnce.Do(s.onInitialBaseline)
	}
	if call > 1 && s.watermarkDelay > 0 {
		if _, ok := ctx.Deadline(); ok {
			s.sawDeadline.Store(true)
		}
		timer := time.NewTimer(s.watermarkDelay)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				s.sawDeadlineExpired.Store(true)
			}
			return nil, ctx.Err()
		}
	}
	out := make(map[string]collaboration.AgentRoomEventBaseline, len(roomIDs))
	for _, roomID := range roomIDs {
		if roomID == "room_1" {
			out[roomID] = collaboration.AgentRoomEventBaseline{Watermark: 0}
		}
	}
	return out, nil
}

func (s *slowBatchAgentEventStreamReader) AgentAuthorizedRoomEventWatermarks(ctx context.Context, _, _ string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	return s.AgentRoomEventBaselines(ctx, "", "", []string{"room_1"})
}

func (s *slowBatchAgentEventStreamReader) ReadAgentRoomEventsThrough(
	ctx context.Context,
	scope collaboration.AgentRoomEventScope,
	roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]collaboration.AgentStreamRoomEvent, error) {
	s.readCalls.Add(1)
	if _, ok := ctx.Deadline(); ok {
		s.sawDeadline.Store(true)
	}
	if s.delay > 0 {
		if s.ignoreCtx {
			time.Sleep(s.delay)
		} else {
			timer := time.NewTimer(s.delay)
			defer timer.Stop()
			select {
			case <-timer.C:
			case <-ctx.Done():
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					s.sawDeadlineExpired.Store(true)
				}
				return nil, ctx.Err()
			}
		}
	}
	if throughSeq > s.totalEvents {
		throughSeq = s.totalEvents
	}
	if throughSeq <= afterSeq || limit <= 0 {
		return nil, nil
	}
	count := min(int64(limit), throughSeq-afterSeq)
	now := time.Now().UTC()
	rows := make([]collaboration.AgentStreamRoomEvent, 0, count)
	for i := int64(1); i <= count; i++ {
		seq := afterSeq + i
		// Emit a non-matching event type (agent_run.status_changed) while the
		// stream filters for message.created so writeItem is never invoked
		// during the multi-batch scan.
		rows = append(rows, collaboration.AgentStreamRoomEvent{
			EventID:    fmt.Sprintf("ev_slow_%d", seq),
			TenantID:   scope.TenantID,
			RoomID:     roomID,
			RoomSeq:    seq,
			EventType:  "agent_run.status_changed",
			ActorID:    "actor_agent_1",
			ResourceID: fmt.Sprintf("run_%d", seq),
			Payload:    json.RawMessage(`{"kind":"agent_run.status_changed","status":"active"}`),
			OccurredAt: now,
		})
	}
	return rows, nil
}

func testAgentEventAuthorizer() funcAgentAuthorizer {
	return funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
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
	})
}

func makeMessageRoomEvent(roomID string, seq int64) collaboration.AgentStreamRoomEvent {
	msgID := fmt.Sprintf("msg_%d", seq)
	return collaboration.AgentStreamRoomEvent{
		EventID:    fmt.Sprintf("ev_%d", seq),
		TenantID:   "tenant_1",
		RoomID:     roomID,
		RoomSeq:    seq,
		EventType:  "message.created",
		ActorID:    "actor_human_1",
		ResourceID: msgID,
		Payload:    json.RawMessage(fmt.Sprintf(`{"kind":"message.created","message":{"id":%q,"message_kind":"conversation","raw_message":"message %d"}}`, msgID, seq)),
		OccurredAt: time.Now().UTC(),
	}
}

func readNextNDJSONItem(t *testing.T, scanner *bufio.Scanner, timeout time.Duration) agentEventStreamItem {
	t.Helper()
	type scanResult struct {
		ok   bool
		line string
		err  error
	}
	ch := make(chan scanResult, 1)
	go func() {
		ok := scanner.Scan()
		ch <- scanResult{ok: ok, line: scanner.Text(), err: scanner.Err()}
	}()
	select {
	case res := <-ch:
		if !res.ok {
			t.Fatalf("stream ended before next NDJSON item (err=%v)", res.err)
		}
		var item agentEventStreamItem
		if err := json.Unmarshal([]byte(strings.TrimSpace(res.line)), &item); err != nil {
			t.Fatalf("malformed NDJSON line %q: %v", res.line, err)
		}
		return item
	case <-time.After(timeout):
		t.Fatalf("timed out after %s waiting for next NDJSON item", timeout)
		return agentEventStreamItem{}
	}
}

func TestStreamAgentEventsDeadlineStopsSlowMultiBatchSync(t *testing.T) {
	t.Parallel()

	t.Run("context-aware slow store aborts promptly at stream deadline", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := &slowBatchAgentEventStreamReader{
			delay:       300 * time.Millisecond,
			totalEvents: 3000, // 30 batches of 100 (~9s unguarded)
			onInitialBaseline: func() {
				// Queue the 30-batch wake immediately after Subscribe succeeds so
				// the stream enters ReadAgentRoomEventsThrough without spending
				// the 200ms deadline budget on a client heartbeat round-trip.
				broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_slow_3000", Sequence: 3000, TenantID: "tenant_1"})
			},
		}
		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 200 * time.Millisecond,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&types=message.created&timeout_seconds=1&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		startedAt := time.Now()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status=%d, want 200", resp.StatusCode)
		}

		scanner := bufio.NewScanner(resp.Body)
		first := readNextNDJSONItem(t, scanner, 2*time.Second)
		if first.Type != agentEventTypeHeartbeat || first.Seq != 0 {
			t.Fatalf("expected initial heartbeat, got %+v", first)
		}

		for scanner.Scan() {
			// Drain to clean EOF.
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("expected clean NDJSON EOF on deadline expiry, got err=%v", err)
		}
		elapsed := time.Since(startedAt)
		calls := reader.readCalls.Load()
		if calls < 1 || calls > 2 {
			t.Fatalf("ReadAgentRoomEventsThrough called %d times, want 1..2 (must not loop all 30 batches)", calls)
		}
		if !reader.sawDeadline.Load() {
			t.Fatalf("reader context had no stream deadline")
		}
		if !reader.sawDeadlineExpired.Load() {
			t.Fatalf("reader context did not observe context.DeadlineExceeded at stream deadline")
		}
		if elapsed > time.Second {
			t.Fatalf("stream overran 200ms deadline: elapsed=%s calls=%d", elapsed, calls)
		}
	})

	t.Run("context-ignoring slow store stops after first batch past deadline", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := &slowBatchAgentEventStreamReader{
			delay:       300 * time.Millisecond,
			ignoreCtx:   true,
			totalEvents: 3000, // 30 batches of 100 (~9s unguarded)
			onInitialBaseline: func() {
				broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_slow_3000", Sequence: 3000, TenantID: "tenant_1"})
			},
		}
		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 200 * time.Millisecond,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&types=message.created&timeout_seconds=1&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		startedAt := time.Now()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status=%d, want 200", resp.StatusCode)
		}

		scanner := bufio.NewScanner(resp.Body)
		first := readNextNDJSONItem(t, scanner, 2*time.Second)
		if first.Type != agentEventTypeHeartbeat || first.Seq != 0 {
			t.Fatalf("expected initial heartbeat, got %+v", first)
		}

		for scanner.Scan() {
		}
		// Even after the context-ignoring store overruns the 200ms stream
		// deadline, Close() preserves clean EOF or bounded abort.
		if err := scanner.Err(); err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("unexpected scanner error after overrun store: %v", err)
		}
		elapsed := time.Since(startedAt)
		calls := reader.readCalls.Load()
		if calls != 1 {
			t.Fatalf("ReadAgentRoomEventsThrough called %d times, want 1", calls)
		}
		if elapsed > time.Second {
			t.Fatalf("stream overran deadline across batches: elapsed=%s calls=%d", elapsed, calls)
		}
	})

	t.Run("reconcile watermark read honors stream deadline", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := &slowBatchAgentEventStreamReader{
			watermarkDelay: 400 * time.Millisecond,
			totalEvents:    100,
			onInitialBaseline: func() {
				broker.PublishAll()
			},
		}
		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 200 * time.Millisecond,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		startedAt := time.Now()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status=%d, want 200", resp.StatusCode)
		}

		scanner := bufio.NewScanner(resp.Body)
		first := readNextNDJSONItem(t, scanner, 2*time.Second)
		if first.Type != agentEventTypeHeartbeat || first.Seq != 0 {
			t.Fatalf("expected initial heartbeat, got %+v", first)
		}

		for scanner.Scan() {
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("expected clean NDJSON EOF after reconcile deadline, got err=%v", err)
		}
		if !reader.sawDeadlineExpired.Load() {
			t.Fatalf("reconcile AgentRoomEventWatermark did not observe streamCtx deadline")
		}
		if elapsed := time.Since(startedAt); elapsed > time.Second {
			t.Fatalf("reconcile overran 200ms stream deadline: elapsed=%s", elapsed)
		}
	})
}

func TestStreamAgentEventsUnscopedOutOfOrderWakeupsNoDropNoReplay(t *testing.T) {
	t.Parallel()

	broker := realtime.NewBroker(32)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_agent_1", "room_1")
	for seq := int64(1); seq <= 10; seq++ {
		reader.appendEvent(makeMessageRoomEvent("room_1", seq))
	}

	a := &App{
		broker:                          broker,
		agentEventStreamReader:          reader,
		agentEventStreamTimeoutOverride: 2 * time.Second,
		agentAuth:                       testAgentEventAuthorizer(),
	}
	srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
	defer srv.Close()

	// Unscoped stream (no room_id); max_events=3 expects seq=11, seq=12, then
	// live seq=13 AFTER late wake 11, duplicate wake 12, and stale room_pin(10)
	// are processed on the still-open stream.
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
		srv.URL+"/api/agent/v1/events/stream?max_events=3&timeout_seconds=5&heartbeat_seconds=30", nil)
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

	scanner := bufio.NewScanner(resp.Body)
	initHB := readNextNDJSONItem(t, scanner, 2*time.Second)
	if initHB.Type != agentEventTypeHeartbeat || initHB.Seq != 0 {
		t.Fatalf("expected initial heartbeat, got %+v", initHB)
	}

	// Both seq=11 and seq=12 commit in DB, but wake 12 arrives first.
	// Give seq=11 an occurred_at BEFORE stream open (simulating a transaction
	// whose Postgres transaction_timestamp() predated stream open) to prove
	// delivery relies on DB sequence watermarks, never wall-clock heuristics.
	reader.appendEvent(makeMessageRoomEventAt("room_1", 11, time.Now().UTC().Add(-10*time.Minute)))
	reader.appendEvent(makeMessageRoomEvent("room_1", 12))
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})

	first := readNextNDJSONItem(t, scanner, 2*time.Second)
	second := readNextNDJSONItem(t, scanner, 2*time.Second)
	if first.ResourceID != "msg_11" || first.Seq != 1 || second.ResourceID != "msg_12" || second.Seq != 2 {
		t.Fatalf("got [%+v, %+v], want msg_11 seq=1 then msg_12 seq=2 (no replay of <=10)", first, second)
	}

	// While the stream is STILL open (emitted=2 < max_events=3), send late wake
	// 11, duplicate wake 12, and stale room_pin invalidate.room(10), followed by
	// live seq=13; the third emitted item must be msg_13 (zero duplicates).
	reader.appendEvent(makeMessageRoomEvent("room_1", 13))
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})
	broker.Publish(realtime.Event{Topic: realtime.TenantTopic("tenant_1"), Kind: realtime.InvalidationKindPrefix + realtime.InvalidateRoom, ResourceID: "room_1", Sequence: 10})
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_13", Sequence: 13, TenantID: "tenant_1"})

	third := readNextNDJSONItem(t, scanner, 2*time.Second)
	if third.ResourceID != "msg_13" || third.Seq != 3 {
		t.Fatalf("third=%+v, want msg_13 seq=3 (late/duplicate/stale wakes must emit zero duplicates)", third)
	}

	// max_events=3 must close the stream cleanly with no extra lines.
	if scanner.Scan() {
		t.Fatalf("unexpected extra NDJSON line after max_events=3: %q", scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scanner error: %v", err)
	}
}

func TestStreamAgentEventsDelayedCommitMVCCGapBothUnscopedAndScoped(t *testing.T) {
	t.Parallel()

	for _, scoped := range []bool{false, true} {
		name := "unscoped"
		if scoped {
			name = "scoped"
		}
		t.Run(name+"_single_gap_12_then_11", func(t *testing.T) {
			t.Parallel()

			broker := realtime.NewBroker(32)
			reader := newStubAgentEventStreamReader()
			reader.allow("tenant_1", "actor_agent_1", "room_1")
			for seq := int64(1); seq <= 10; seq++ {
				reader.appendEvent(makeMessageRoomEvent("room_1", seq))
			}

			a := &App{
				broker:                          broker,
				agentEventStreamReader:          reader,
				agentEventStreamTimeoutOverride: 2 * time.Second,
				agentAuth:                       testAgentEventAuthorizer(),
			}
			srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
			defer srv.Close()

			streamURL := srv.URL + "/api/agent/v1/events/stream?max_events=2&timeout_seconds=5&heartbeat_seconds=30"
			if scoped {
				streamURL += "&room_id=room_1"
			}
			req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, streamURL, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()

			scanner := bufio.NewScanner(resp.Body)
			initHB := readNextNDJSONItem(t, scanner, 2*time.Second)
			if initHB.Type != agentEventTypeHeartbeat {
				t.Fatalf("expected initial heartbeat, got %+v", initHB)
			}

			// Tx1 (seq=11) is still uncommitted; Tx2 (seq=12) commits and wakes.
			reader.appendEvent(makeMessageRoomEvent("room_1", 12))
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})

			first := readNextNDJSONItem(t, scanner, 2*time.Second)
			if first.ResourceID != "msg_12" || first.Seq != 1 {
				t.Fatalf("first delivered item=%+v, want msg_12 seq=1", first)
			}

			// Duplicate wake 12 must be a no-op before seq=11 commits.
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})

			// Tx1 (seq=11) now commits and wakes.
			reader.appendEvent(makeMessageRoomEvent("room_1", 11))
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})

			second := readNextNDJSONItem(t, scanner, 2*time.Second)
			if second.ResourceID != "msg_11" || second.Seq != 2 {
				t.Fatalf("second delivered item=%+v, want msg_11 seq=2", second)
			}

			if scanner.Scan() {
				t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
			}
			if err := scanner.Err(); err != nil {
				t.Fatalf("scanner error: %v", err)
			}
		})

		t.Run(name+"_multiple_concurrent_gaps_13_11_12", func(t *testing.T) {
			t.Parallel()

			broker := realtime.NewBroker(32)
			reader := newStubAgentEventStreamReader()
			reader.allow("tenant_1", "actor_agent_1", "room_1")
			for seq := int64(1); seq <= 10; seq++ {
				reader.appendEvent(makeMessageRoomEvent("room_1", seq))
			}

			a := &App{
				broker:                          broker,
				agentEventStreamReader:          reader,
				agentEventStreamTimeoutOverride: 2 * time.Second,
				agentAuth:                       testAgentEventAuthorizer(),
			}
			srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
			defer srv.Close()

			streamURL := srv.URL + "/api/agent/v1/events/stream?max_events=3&timeout_seconds=5&heartbeat_seconds=30"
			if scoped {
				streamURL += "&room_id=room_1"
			}
			req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, streamURL, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()

			scanner := bufio.NewScanner(resp.Body)
			_ = readNextNDJSONItem(t, scanner, 2*time.Second) // initial heartbeat

			// 13 commits first while 11 and 12 are uncommitted.
			reader.appendEvent(makeMessageRoomEvent("room_1", 13))
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_13", Sequence: 13, TenantID: "tenant_1"})
			ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
			if ev1.ResourceID != "msg_13" || ev1.Seq != 1 {
				t.Fatalf("ev1=%+v, want msg_13 seq=1", ev1)
			}

			// 11 commits next while 12 is still uncommitted.
			reader.appendEvent(makeMessageRoomEvent("room_1", 11))
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})
			ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
			if ev2.ResourceID != "msg_11" || ev2.Seq != 2 {
				t.Fatalf("ev2=%+v, want msg_11 seq=2", ev2)
			}

			// Duplicate wakes for 13 and 11 must not re-emit anything.
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_13", Sequence: 13, TenantID: "tenant_1"})
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})

			// 12 commits last.
			reader.appendEvent(makeMessageRoomEvent("room_1", 12))
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})
			ev3 := readNextNDJSONItem(t, scanner, 2*time.Second)
			if ev3.ResourceID != "msg_12" || ev3.Seq != 3 {
				t.Fatalf("ev3=%+v, want msg_12 seq=3", ev3)
			}

			if scanner.Scan() {
				t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
			}
			if err := scanner.Err(); err != nil {
				t.Fatalf("scanner error: %v", err)
			}
		})
	}

	t.Run("scoped reconcile recovers committed MVCC gap without duplicates", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		for seq := int64(1); seq <= 10; seq++ {
			reader.appendEvent(makeMessageRoomEvent("room_1", seq))
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 2 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&max_events=2&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// 12 commits before 11, leaving an open gap at 11.
		reader.appendEvent(makeMessageRoomEvent("room_1", 12))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})
		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.ResourceID != "msg_12" || ev1.Seq != 1 {
			t.Fatalf("ev1=%+v, want msg_12 seq=1", ev1)
		}

		// 11 commits silently and only a ReconcileKind arrives (dropped wake).
		reader.appendEvent(makeMessageRoomEvent("room_1", 11))
		broker.PublishAll()

		ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev2.ResourceID != "msg_11" || ev2.Seq != 2 {
			t.Fatalf("ev2=%+v, want msg_11 seq=2", ev2)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("rolled-back permanent gaps do not loop or stall subsequent events", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(256)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		for seq := int64(1); seq <= 10; seq++ {
			reader.appendEvent(makeMessageRoomEvent("room_1", seq))
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		// 80 committed events interleaved with 80 permanently missing (rolled-back)
		// odd sequences (> agentEventStreamMaxTrackedIntervals = 64).
		const committedCount = 80
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			fmt.Sprintf("%s/api/agent/v1/events/stream?room_id=room_1&max_events=%d&timeout_seconds=5&heartbeat_seconds=30", srv.URL, committedCount), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// Also send a wake for a non-existent rolled-back seq (11) to prove it
		// returns cleanly without spinning.
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_missing_11", Sequence: 11, TenantID: "tenant_1"})

		for i := int64(1); i <= committedCount; i++ {
			seq := 10 + i*2 // 12, 14, 16, ... (every odd seq permanently missing)
			reader.appendEvent(makeMessageRoomEvent("room_1", seq))
			broker.Publish(realtime.Event{
				Topic:      "room:room_1",
				Kind:       "room.event",
				ResourceID: fmt.Sprintf("ev_%d", seq),
				Sequence:   seq,
				TenantID:   "tenant_1",
			})
		}

		seen := make(map[string]int, committedCount)
		for i := 0; i < committedCount; i++ {
			item := readNextNDJSONItem(t, scanner, 2*time.Second)
			if item.Type == agentEventTypeHeartbeat {
				i--
				continue
			}
			seen[item.ResourceID]++
		}
		if len(seen) != committedCount {
			t.Fatalf("got %d unique items, want %d", len(seen), committedCount)
		}
		for resID, count := range seen {
			if count != 1 {
				t.Fatalf("resource %s emitted %d times, want 1", resID, count)
			}
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra line after max_events: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})
}

func TestAgentRoomCursorBoundedMemoryGapExpiryAndOverflow(t *testing.T) {
	t.Parallel()

	t0 := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	t.Run("in-order deliveries allocate zero deliveredAbove entries", func(t *testing.T) {
		t.Parallel()
		st := newAgentRoomCursor(10, "")
		for seq := int64(11); seq <= 500; seq++ {
			if st.hasDelivered(seq) {
				t.Fatalf("seq %d unexpectedly marked delivered", seq)
			}
			st.markDelivered(seq, t0)
		}
		if st.contiguous != 500 || st.highestSeen != 500 || len(st.deliveredAbove) != 0 {
			t.Fatalf("unexpected in-order cursor state: %+v", st)
		}
		if !st.hasDelivered(10) || !st.hasDelivered(500) || st.hasDelivered(501) {
			t.Fatalf("unexpected hasDelivered results for state %+v", st)
		}
	})

	t.Run("out-of-order 14 then 12 keeps 11 open and 100 rolled-back odd gaps never collapse in-window seq", func(t *testing.T) {
		t.Parallel()
		st := newAgentRoomCursor(10, "")
		st.markDelivered(14, t0)
		st.markDelivered(12, t0)
		if st.hasDelivered(11) || st.hasDelivered(13) {
			t.Fatalf("in-window gaps 11/13 prematurely retired: %+v", st)
		}
		// Add 100 more even events (100 odd gaps within the 2048 span).
		for i := int64(1); i <= 100; i++ {
			st.markDelivered(14+i*2, t0)
		}
		// seq 11 is still within maxGapSpan (214 - 10 = 204 <= 2048) and must NOT be dropped.
		if st.hasDelivered(11) {
			t.Fatalf("seq 11 prematurely retired despite being within maxGapSpan: %+v", st)
		}
		st.markDelivered(11, t0)
		if st.contiguous != 12 {
			t.Fatalf("contiguous=%d, want 12 after filling 11", st.contiguous)
		}
		st.markDelivered(13, t0)
		if st.contiguous != 14 {
			t.Fatalf("contiguous=%d, want 14 after filling 13", st.contiguous)
		}
	})

	t.Run("deliveredAbove size is strictly bounded by maxGapSpan", func(t *testing.T) {
		t.Parallel()
		st := newAgentRoomCursor(0, "")
		for i := int64(1); i <= 5000; i++ {
			seq := i * 2 // every odd sequence rolled back
			st.markDelivered(seq, t0)
			if len(st.deliveredAbove) > agentEventStreamMaxGapSpan {
				t.Fatalf("deliveredAbove size %d exceeded cap %d at seq=%d",
					len(st.deliveredAbove), agentEventStreamMaxGapSpan, seq)
			}
		}
	})

	t.Run("stale gap retires after maxGapSpan", func(t *testing.T) {
		t.Parallel()
		st := newAgentRoomCursor(10, "")
		endSeq := int64(10 + agentEventStreamMaxGapSpan + 2)
		for seq := int64(12); seq <= endSeq; seq++ {
			st.markDelivered(seq, t0)
		}
		if st.contiguous != endSeq || len(st.deliveredAbove) != 0 {
			t.Fatalf("expected stale gap to retire after maxGapSpan, got contiguous=%d deliveredAbove=%+v",
				st.contiguous, st.deliveredAbove)
		}
	})

	t.Run("per-gap TTL expires old all-missing gap without expiring fresh newer gap", func(t *testing.T) {
		t.Parallel()

		// Gap 11 observed at t0 (delivered 12), gap 13 observed at t0+20s (delivered 14).
		st := newAgentRoomCursor(10, "")
		st.markDelivered(12, t0)
		st.markDelivered(14, t0.Add(20*time.Second))
		st.compact(t0.Add(agentEventStreamGapTTL - time.Second))
		if st.hasDelivered(11) {
			t.Fatalf("gap 11 retired before TTL: %+v", st)
		}
		st.compact(t0.Add(agentEventStreamGapTTL + time.Second))
		if st.contiguous != 12 || st.hasDelivered(13) || !st.hasDelivered(14) {
			t.Fatalf("expected gap 11 retired and fresh gap 13 preserved, got %+v", st)
		}
		st.compact(t0.Add(20*time.Second + agentEventStreamGapTTL + time.Second))
		if st.contiguous != 14 || len(st.deliveredAbove) != 0 || len(st.gapWindows) != 0 {
			t.Fatalf("gap 13 did not retire after its TTL: %+v", st)
		}

		// Old all-missing gap [11..12] at t0 + fresh gap [13] at t0+28s (with 14 delivered):
		// At t0+30s, ONLY [11..12] may expire; fresh gap 13 (2s old) MUST remain open!
		stMixed := newAgentRoomCursor(10, "")
		stMixed.recordTargetSeen(12, t0)
		stMixed.markDelivered(14, t0.Add(28*time.Second))
		stMixed.compact(t0.Add(agentEventStreamGapTTL))
		if stMixed.contiguous != 12 || stMixed.hasDelivered(13) || !stMixed.hasDelivered(14) {
			t.Fatalf("old all-missing gap [11..12] must not prematurely expire fresh gap 13: %+v", stMixed)
		}
		stMixed.markDelivered(13, t0.Add(31*time.Second))
		if stMixed.contiguous != 14 || len(stMixed.deliveredAbove) != 0 || len(stMixed.gapWindows) != 0 {
			t.Fatalf("filling preserved gap 13 should drain contiguous to 14: %+v", stMixed)
		}

		// All-missing rolled-back range (11 and 12 never existed).
		stEmpty := newAgentRoomCursor(10, "")
		stEmpty.recordTargetSeen(12, t0)
		if stEmpty.contiguous != 10 || stEmpty.highestSeen != 12 {
			t.Fatalf("unexpected empty gap state: %+v", stEmpty)
		}
		stEmpty.compact(t0.Add(agentEventStreamGapTTL + time.Second))
		if stEmpty.contiguous != 12 || stEmpty.highestSeen != 12 || len(stEmpty.gapWindows) != 0 {
			t.Fatalf("all-missing gap did not retire after TTL: %+v", stEmpty)
		}
	})

	t.Run("revoked roomStates cap bounds memory strictly in O(1) with pending retry index", func(t *testing.T) {
		t.Parallel()
		tracker := newAgentRoomStateTracker()
		for i := 0; i < agentEventStreamMaxRevokedRooms+50; i++ {
			id := fmt.Sprintf("room_rev_%04d", i)
			tracker.seedInitial(id, collaboration.AgentRoomEventBaseline{Watermark: int64(i + 1), MembershipEpochID: "epoch_1"})
			tracker.setPendingTarget(id, tracker.rooms[id], int64(i+5))
			tracker.markRevoked(id, t0.Add(time.Duration(i)*time.Second))
		}
		if len(tracker.rooms) > agentEventStreamMaxRevokedRooms {
			t.Fatalf("revoked roomStates grew to %d, want <= %d", len(tracker.rooms), agentEventStreamMaxRevokedRooms)
		}
		if tracker.revokedCount != agentEventStreamMaxRevokedRooms || tracker.revokedOrder.Len() != agentEventStreamMaxRevokedRooms {
			t.Fatalf("revoked tracking mismatch: count=%d listLen=%d", tracker.revokedCount, tracker.revokedOrder.Len())
		}
		if tracker.hasPendingRetries() {
			t.Fatalf("revoked rooms must be cleared from pendingRetries")
		}
		if _, exists := tracker.rooms["room_rev_0000"]; exists {
			t.Fatalf("oldest revoked entry room_rev_0000 was not evicted")
		}
		lastID := fmt.Sprintf("room_rev_%04d", agentEventStreamMaxRevokedRooms+49)
		if _, exists := tracker.rooms[lastID]; !exists {
			t.Fatalf("newest revoked entry %s should be retained", lastID)
		}
		// Re-authorizing a revoked room detaches it from revokedOrder cleanly.
		tracker.applyBaseline(lastID, collaboration.AgentRoomEventBaseline{Watermark: 999, MembershipEpochID: "epoch_2"}, t0.Add(time.Hour))
		if tracker.revokedCount != agentEventStreamMaxRevokedRooms-1 || tracker.revokedOrder.Len() != agentEventStreamMaxRevokedRooms-1 {
			t.Fatalf("re-authorizing revoked room did not update revokedCount/list: count=%d listLen=%d",
				tracker.revokedCount, tracker.revokedOrder.Len())
		}
	})

	t.Run("compactRoom clears pendingRetries when TTL expires gap past pendingTarget", func(t *testing.T) {
		t.Parallel()
		tracker := newAgentRoomStateTracker()
		tracker.seedInitial("room_ttl", collaboration.AgentRoomEventBaseline{Watermark: 10, MembershipEpochID: "epoch_1"})
		st := tracker.rooms["room_ttl"]
		tracker.markDelivered("room_ttl", st, 12, t0)
		tracker.setPendingTarget("room_ttl", st, 12)
		if !tracker.hasPendingRetries() || st.pendingTarget != 12 {
			t.Fatalf("expected room_ttl in pendingRetries with pendingTarget=12, got pending=%v target=%d",
				tracker.hasPendingRetries(), st.pendingTarget)
		}
		// Before TTL expiry, compactRoom keeps pendingRetries intact.
		tracker.compactRoom("room_ttl", st, t0.Add(agentEventStreamGapTTL-time.Second))
		if !tracker.hasPendingRetries() || st.pendingTarget != 12 {
			t.Fatalf("pendingRetries cleared prematurely before TTL expiry: pending=%v target=%d",
				tracker.hasPendingRetries(), st.pendingTarget)
		}
		// Once TTL expires gap [11, 11], contiguous drains through 12 and
		// compactRoom must immediately clear pendingTarget and pendingRetries.
		tracker.compactRoom("room_ttl", st, t0.Add(agentEventStreamGapTTL))
		if st.contiguous != 12 || st.pendingTarget != 0 || tracker.hasPendingRetries() {
			t.Fatalf("compactRoom did not synchronize pendingRetries after TTL expiry: contiguous=%d pendingTarget=%d hasPending=%v",
				st.contiguous, st.pendingTarget, tracker.hasPendingRetries())
		}
	})

	t.Run("math.MaxInt64 cursor boundary does not overflow", func(t *testing.T) {
		t.Parallel()
		st := newAgentRoomCursor(math.MaxInt64-2, "")
		st.markDelivered(math.MaxInt64, t0)
		if st.contiguous != math.MaxInt64-2 || !st.hasDelivered(math.MaxInt64) || st.hasDelivered(math.MaxInt64-1) {
			t.Fatalf("unexpected MaxInt64 gap state: %+v", st)
		}
		ranges := coalescePendingBackfillRanges(st, []int64{math.MaxInt64 - 1, math.MaxInt64})
		if len(ranges) != 1 || ranges[0].lo != math.MaxInt64-1 || ranges[0].hi != math.MaxInt64-1 {
			t.Fatalf("unexpected backfill ranges at MaxInt64: %+v", ranges)
		}
		st.markDelivered(math.MaxInt64-1, t0)
		if st.contiguous != math.MaxInt64 || len(st.deliveredAbove) != 0 || len(st.gapWindows) != 0 {
			t.Fatalf("expected contiguous=MaxInt64 with empty deliveredAbove, got %+v", st)
		}
		// Further calls at MaxInt64 must be no-ops without wrapping negative.
		st.markDelivered(math.MaxInt64, t0)
		st.recordTargetSeen(math.MaxInt64, t0)
		st.compact(t0.Add(time.Minute))
		if st.contiguous != math.MaxInt64 {
			t.Fatalf("contiguous wrapped or moved from MaxInt64: %d", st.contiguous)
		}
	})
}

type slowInitialAgentEventStreamReader struct {
	authDelay                   time.Duration
	authIgnoreCtx               bool
	watermarkDelay              time.Duration
	watermarkIgnoreCtx          bool
	authCalls                   atomic.Int64
	watermarkCalls              atomic.Int64
	sawAuthDeadline             atomic.Bool
	sawAuthDeadlineExpired      atomic.Bool
	sawWatermarkDeadline        atomic.Bool
	sawWatermarkDeadlineExpired atomic.Bool
}

func (s *slowInitialAgentEventStreamReader) IsAgentAuthorizedEventRoom(ctx context.Context, _, _, roomID string) (bool, error) {
	s.authCalls.Add(1)
	if _, ok := ctx.Deadline(); ok {
		s.sawAuthDeadline.Store(true)
	}
	if s.authDelay > 0 {
		if s.authIgnoreCtx {
			time.Sleep(s.authDelay)
		} else {
			timer := time.NewTimer(s.authDelay)
			defer timer.Stop()
			select {
			case <-timer.C:
			case <-ctx.Done():
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					s.sawAuthDeadlineExpired.Store(true)
				}
				return false, ctx.Err()
			}
		}
	}
	return roomID == "room_1", nil
}

func (s *slowInitialAgentEventStreamReader) AgentRoomEventBaselines(ctx context.Context, _, _ string, roomIDs []string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	s.watermarkCalls.Add(1)
	if _, ok := ctx.Deadline(); ok {
		s.sawWatermarkDeadline.Store(true)
	}
	delay := s.watermarkDelay
	ignoreCtx := s.watermarkIgnoreCtx
	if delay == 0 && s.authDelay > 0 {
		delay = s.authDelay
		ignoreCtx = s.authIgnoreCtx
	}
	if delay > 0 {
		if ignoreCtx {
			time.Sleep(delay)
		} else {
			timer := time.NewTimer(delay)
			defer timer.Stop()
			select {
			case <-timer.C:
			case <-ctx.Done():
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					s.sawWatermarkDeadlineExpired.Store(true)
				}
				return nil, ctx.Err()
			}
		}
	}
	out := make(map[string]collaboration.AgentRoomEventBaseline, len(roomIDs))
	for _, roomID := range roomIDs {
		if roomID == "room_1" {
			out[roomID] = collaboration.AgentRoomEventBaseline{Watermark: 0}
		}
	}
	return out, nil
}

func (s *slowInitialAgentEventStreamReader) AgentAuthorizedRoomEventWatermarks(ctx context.Context, _, _ string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	return s.AgentRoomEventBaselines(ctx, "", "", []string{"room_1"})
}

func (s *slowInitialAgentEventStreamReader) ReadAgentRoomEventsThrough(
	_ context.Context,
	_ collaboration.AgentRoomEventScope,
	_ string,
	_, _ int64,
	_ int32,
) ([]collaboration.AgentStreamRoomEvent, error) {
	return nil, nil
}

func TestStreamAgentEventsInitialStoreCallsHonorStreamDeadline(t *testing.T) {
	t.Parallel()

	t.Run("slow entry credential authorization aborts at stream deadline fail-closed", func(t *testing.T) {
		t.Parallel()

		reader := &slowInitialAgentEventStreamReader{}
		var sawCredDeadline atomic.Bool
		var sawCredExpired atomic.Bool
		a := &App{
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 50 * time.Millisecond,
			agentAuth: funcAgentAuthorizer(func(ctx context.Context, token, action string) (agentauth.Authorization, error) {
				if _, ok := ctx.Deadline(); ok {
					sawCredDeadline.Store(true)
				}
				timer := time.NewTimer(250 * time.Millisecond)
				defer timer.Stop()
				select {
				case <-timer.C:
					return testAgentEventAuthorizer().Authorize(ctx, token, action)
				case <-ctx.Done():
					if errors.Is(ctx.Err(), context.DeadlineExceeded) {
						sawCredExpired.Store(true)
					}
					return agentauth.Authorization{}, ctx.Err()
				}
			}),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		startedAt := time.Now()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		elapsed := time.Since(startedAt)

		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503", resp.StatusCode)
		}
		if !sawCredDeadline.Load() || !sawCredExpired.Load() {
			t.Fatalf("entry credential auth did not observe streamCtx deadline (sawDeadline=%v sawExpired=%v)",
				sawCredDeadline.Load(), sawCredExpired.Load())
		}
		if reader.authCalls.Load() != 0 || reader.watermarkCalls.Load() != 0 {
			t.Fatalf("expected 0 room store calls after credential auth timeout, got auth=%d wm=%d",
				reader.authCalls.Load(), reader.watermarkCalls.Load())
		}
		if elapsed > 200*time.Millisecond {
			t.Fatalf("entry credential auth overran 50ms stream deadline: elapsed=%s", elapsed)
		}
	})

	t.Run("slow initial scoped baseline aborts at stream deadline fail-closed", func(t *testing.T) {
		t.Parallel()

		reader := &slowInitialAgentEventStreamReader{
			watermarkDelay: 250 * time.Millisecond,
		}
		a := &App{
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 50 * time.Millisecond,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		startedAt := time.Now()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		elapsed := time.Since(startedAt)

		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503", resp.StatusCode)
		}
		if !reader.sawWatermarkDeadline.Load() || !reader.sawWatermarkDeadlineExpired.Load() {
			t.Fatalf("initial scoped baseline did not observe streamCtx deadline (sawDeadline=%v sawExpired=%v)",
				reader.sawWatermarkDeadline.Load(), reader.sawWatermarkDeadlineExpired.Load())
		}
		if reader.watermarkCalls.Load() != 1 {
			t.Fatalf("scoped open must use 1 single baseline query, got %d", reader.watermarkCalls.Load())
		}
		if elapsed > 200*time.Millisecond {
			t.Fatalf("initial scoped baseline overran 50ms stream deadline: elapsed=%s", elapsed)
		}
	})

	t.Run("watermark finishing inside pre-header cutoff returns 503 never empty 200", func(t *testing.T) {
		t.Parallel()

		// timeout=50ms => writeCutoff=10ms, streamWorkDeadline=40ms. Watermark
		// finishes at 45ms without error; handler MUST return 503, never empty 200.
		reader := &slowInitialAgentEventStreamReader{
			watermarkDelay:     45 * time.Millisecond,
			watermarkIgnoreCtx: true,
		}
		a := &App{
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 50 * time.Millisecond,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?timeout_seconds=1&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()

		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%q, want 503 (never empty HTTP 200)", resp.StatusCode, string(body))
		}
	})

	t.Run("prepareWriteUntil rejection before headers returns 503 never empty 200", func(t *testing.T) {
		t.Parallel()

		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		a := &App{
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 2 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		rw := newPropSSEResponseWriter()
		rw.deadlineErr = errors.New("socket deadline failed before headers")
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
		c.Request.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
		roomID := "room_1"
		timeoutSec := 1
		hbSec := 30
		c.Set(contractParamsKey, teamhubagentapi.StreamAgentEventsParams{
			RoomId:           &roomID,
			TimeoutSeconds:   &timeoutSec,
			HeartbeatSeconds: &hbSec,
		})

		a.streamAgentEvents(c)
		if rw.status != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503 when prepareWriteUntil rejects before headers", rw.status)
		}
		if gotCT := rw.header.Get("Content-Type"); strings.Contains(gotCT, "application/x-ndjson") {
			t.Fatalf("NDJSON streaming header must not be staged when returning 503: Content-Type=%q", gotCT)
		}
	})

	t.Run("StopStreams during SetWriteDeadline before headers returns 503 never 200", func(t *testing.T) {
		t.Parallel()

		streamsDone, stopStreams := context.WithCancel(context.Background())
		defer stopStreams()

		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		a := &App{
			streamsDone:                     streamsDone,
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 2 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		var stopOnce sync.Once
		rw := &hookedDeadlineResponseWriter{
			propSSEResponseWriter: newPropSSEResponseWriter(),
			onSetWriteDeadline: func(time.Time) error {
				stopOnce.Do(stopStreams)
				return nil
			},
		}
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
		c.Request.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
		roomID := "room_1"
		timeoutSec := 1
		hbSec := 30
		c.Set(contractParamsKey, teamhubagentapi.StreamAgentEventsParams{
			RoomId:           &roomID,
			TimeoutSeconds:   &timeoutSec,
			HeartbeatSeconds: &hbSec,
		})

		a.streamAgentEvents(c)
		if rw.status != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503 when StopStreams fires during SetWriteDeadline", rw.status)
		}
		if gotCT := rw.header.Get("Content-Type"); strings.Contains(gotCT, "application/x-ndjson") {
			t.Fatalf("NDJSON header must not be staged on 503: Content-Type=%q", gotCT)
		}
		if !strings.Contains(rw.buf.String(), string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)) {
			t.Fatalf("expected dependency_unavailable 503 body, got %q", rw.buf.String())
		}
	})

	t.Run("streamWorkDeadline expiry during SetWriteDeadline returns 503 never 200", func(t *testing.T) {
		t.Parallel()

		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		a := &App{
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 50 * time.Millisecond,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		var once sync.Once
		rw := &hookedDeadlineResponseWriter{
			propSSEResponseWriter: newPropSSEResponseWriter(),
			onSetWriteDeadline: func(deadline time.Time) error {
				once.Do(func() {
					// Wait past streamWorkDeadline (streamDeadline - 10ms) while
					// still before streamDeadline so prepareWriteUntil returns true
					// and the post-prepareWriteUntil re-check must catch streamCtx expiry.
					if rem := time.Until(deadline.Add(-5 * time.Millisecond)); rem > 0 {
						time.Sleep(rem)
					}
				})
				return nil
			},
		}
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
		c.Request.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
		roomID := "room_1"
		timeoutSec := 1
		hbSec := 30
		c.Set(contractParamsKey, teamhubagentapi.StreamAgentEventsParams{
			RoomId:           &roomID,
			TimeoutSeconds:   &timeoutSec,
			HeartbeatSeconds: &hbSec,
		})

		a.streamAgentEvents(c)
		if rw.status != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503 when streamWorkDeadline expires during SetWriteDeadline", rw.status)
		}
		if gotCT := rw.header.Get("Content-Type"); strings.Contains(gotCT, "application/x-ndjson") {
			t.Fatalf("NDJSON header must not be staged on 503: Content-Type=%q", gotCT)
		}
	})

	t.Run("streamWorkDeadline exact wall-clock boundary during SetWriteDeadline returns 503 never 200", func(t *testing.T) {
		t.Parallel()

		// Spin right up to streamWorkDeadline (streamDeadline - 10ms) and return
		// immediately without yielding for context.WithDeadline's async timer
		// goroutine; the synchronous clock guard must still return HTTP 503.
		for attempt := range 10 {
			reader := newStubAgentEventStreamReader()
			reader.allow("tenant_1", "actor_agent_1", "room_1")
			a := &App{
				broker:                          realtime.NewBroker(16),
				agentEventStreamReader:          reader,
				agentEventStreamTimeoutOverride: 25 * time.Millisecond,
				agentAuth:                       testAgentEventAuthorizer(),
			}
			var once sync.Once
			rw := &hookedDeadlineResponseWriter{
				propSSEResponseWriter: newPropSSEResponseWriter(),
				onSetWriteDeadline: func(deadline time.Time) error {
					once.Do(func() {
						workDeadline := deadline.Add(-min(agentEventStreamWriteCutoff, 25*time.Millisecond/5))
						if rem := time.Until(workDeadline) - 500*time.Microsecond; rem > 0 {
							time.Sleep(rem)
						}
						for time.Now().Before(workDeadline) {
						}
					})
					return nil
				},
			}
			c, _ := gin.CreateTestContext(rw)
			c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
			c.Request.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
			roomID := "room_1"
			timeoutSec := 1
			hbSec := 30
			c.Set(contractParamsKey, teamhubagentapi.StreamAgentEventsParams{
				RoomId:           &roomID,
				TimeoutSeconds:   &timeoutSec,
				HeartbeatSeconds: &hbSec,
			})

			a.streamAgentEvents(c)
			if rw.status != http.StatusServiceUnavailable {
				t.Fatalf("attempt %d: status=%d, want 503 when wall clock reaches streamWorkDeadline during SetWriteDeadline", attempt, rw.status)
			}
			if gotCT := rw.header.Get("Content-Type"); strings.Contains(gotCT, "application/x-ndjson") {
				t.Fatalf("attempt %d: NDJSON header must not be staged on 503: Content-Type=%q", attempt, gotCT)
			}
		}
	})

	t.Run("streamWorkDeadline exact wall-clock boundary during header prep returns 503 never 200", func(t *testing.T) {
		t.Parallel()

		const timeout = 250 * time.Millisecond
		writeCutoff := min(agentEventStreamWriteCutoff, timeout/5)
		for attempt := range 5 {
			reader := newStubAgentEventStreamReader()
			reader.allow("tenant_1", "actor_agent_1", "room_1")
			a := &App{
				broker:                          realtime.NewBroker(16),
				agentEventStreamReader:          reader,
				agentEventStreamTimeoutOverride: timeout,
				agentAuth:                       testAgentEventAuthorizer(),
			}
			var (
				deadlineMu   sync.Mutex
				workDeadline time.Time
				headerCalls  int
				once         sync.Once
				hookFired    atomic.Bool
			)
			rw := &hookedDeadlineResponseWriter{
				propSSEResponseWriter: newPropSSEResponseWriter(),
				onSetWriteDeadline: func(deadline time.Time) error {
					deadlineMu.Lock()
					if workDeadline.IsZero() {
						workDeadline = deadline.Add(-writeCutoff)
					}
					deadlineMu.Unlock()
					return nil
				},
				onHeader: func() {
					deadlineMu.Lock()
					wd := workDeadline
					if !wd.IsZero() {
						headerCalls++
					}
					call := headerCalls
					deadlineMu.Unlock()
					// Trigger during header preparation after prepareWriteUntil
					// succeeded (specifically after sendAsStored and Content-Type
					// are already staged) so we prove headers are restored too.
					if call == 5 {
						once.Do(func() {
							hookFired.Store(true)
							spinUntilDeadline(wd)
						})
					}
				},
			}
			c, _ := gin.CreateTestContext(rw)
			c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
			c.Request.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
			roomID := "room_1"
			timeoutSec := 1
			hbSec := 30
			c.Set(contractParamsKey, teamhubagentapi.StreamAgentEventsParams{
				RoomId:           &roomID,
				TimeoutSeconds:   &timeoutSec,
				HeartbeatSeconds: &hbSec,
			})

			a.streamAgentEvents(c)
			if !hookFired.Load() {
				t.Fatalf("attempt %d: header-prep deadline hook did not fire", attempt)
			}
			if rw.status != http.StatusServiceUnavailable {
				t.Fatalf("attempt %d: status=%d, want 503 when wall clock crosses streamWorkDeadline during header prep", attempt, rw.status)
			}
			if gotCT := rw.header.Get("Content-Type"); strings.Contains(gotCT, "application/x-ndjson") {
				t.Fatalf("attempt %d: NDJSON header leaked on 503 after header prep abort: Content-Type=%q", attempt, gotCT)
			}
			if gotBuf := rw.header.Get("X-Accel-Buffering"); gotBuf != "" {
				t.Fatalf("attempt %d: X-Accel-Buffering leaked on 503: %q", attempt, gotBuf)
			}
			if !strings.Contains(rw.buf.String(), string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)) {
				t.Fatalf("attempt %d: expected dependency_unavailable 503 body, got %q", attempt, rw.buf.String())
			}
		}
	})

	t.Run("real loopback HTTP: wall-clock crossing streamWorkDeadline or streamDeadline during header prep returns 503 never 200", func(t *testing.T) {
		t.Parallel()

		// Generous pre-hook budget (300ms -> 290ms workDeadline) ensures 4-vCPU
		// CI scheduler jitter never expires before reaching the header-prep hook,
		// while spinUntilDeadline crosses the exact target boundary deterministically.
		const timeout = 300 * time.Millisecond
		writeCutoff := min(agentEventStreamWriteCutoff, timeout/5)

		for _, tc := range []struct {
			name     string
			overshot time.Duration
		}{
			{name: "exact streamWorkDeadline", overshot: 0},
			{name: "past hard streamDeadline", overshot: writeCutoff + 5*time.Millisecond},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()

				reader := newStubAgentEventStreamReader()
				reader.allow("tenant_1", "actor_agent_1", "room_1")
				a := &App{
					broker:                          realtime.NewBroker(16),
					agentEventStreamReader:          reader,
					agentEventStreamTimeoutOverride: timeout,
					agentAuth:                       testAgentEventAuthorizer(),
				}
				engine := newAgentAPIContractEngineWithTarget(a)
				var hookTriggered atomic.Int64
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					var (
						mu           sync.Mutex
						workDeadline time.Time
						headerCalls  int
						once         sync.Once
					)
					wrapped := &hookedLoopbackResponseWriter{
						ResponseWriter: w,
						onSetWriteDeadline: func(deadline time.Time) error {
							mu.Lock()
							if workDeadline.IsZero() {
								workDeadline = deadline.Add(-writeCutoff)
							}
							mu.Unlock()
							return nil
						},
						onHeader: func() {
							mu.Lock()
							wd := workDeadline
							if !wd.IsZero() {
								headerCalls++
							}
							call := headerCalls
							mu.Unlock()
							if call == 5 {
								once.Do(func() {
									hookTriggered.Add(1)
									spinUntilDeadline(wd.Add(tc.overshot))
								})
							}
						},
					}
					engine.ServeHTTP(wrapped, r)
				}))
				defer srv.Close()

				for attempt := range 5 {
					req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
						srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
					if err != nil {
						t.Fatal(err)
					}
					req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("attempt %d: loopback HTTP error: %v", attempt, err)
					}
					body, readErr := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if readErr != nil {
						t.Fatalf("attempt %d: read body error: %v", attempt, readErr)
					}
					if resp.StatusCode != http.StatusServiceUnavailable {
						t.Fatalf("attempt %d: status=%d body=%q, want 503 (never 200 NDJSON past streamWorkDeadline)", attempt, resp.StatusCode, string(body))
					}
					if gotCT := resp.Header.Get("Content-Type"); strings.Contains(gotCT, "application/x-ndjson") {
						t.Fatalf("attempt %d: NDJSON Content-Type leaked on 503: %q", attempt, gotCT)
					}
					if gotBuf := resp.Header.Get("X-Accel-Buffering"); gotBuf != "" {
						t.Fatalf("attempt %d: X-Accel-Buffering leaked on 503: %q", attempt, gotBuf)
					}
					if !strings.Contains(string(body), string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)) {
						t.Fatalf("attempt %d: expected dependency_unavailable JSON body, got %q", attempt, string(body))
					}
				}
				if got := hookTriggered.Load(); got != 5 {
					t.Fatalf("expected header-prep deadline hook to trigger 5 times, got %d", got)
				}
			})
		}
	})

	t.Run("real loopback HTTP: subsequent event frame crossing streamWorkDeadline during SetWriteDeadline stops without emitting frame", func(t *testing.T) {
		t.Parallel()

		const timeout = 300 * time.Millisecond
		writeCutoff := min(agentEventStreamWriteCutoff, timeout/5)

		for attempt := range 5 {
			broker := realtime.NewBroker(16)
			reader := newStubAgentEventStreamReader()
			reader.allow("tenant_1", "actor_agent_1", "room_1")
			a := &App{
				broker:                          broker,
				agentEventStreamReader:          reader,
				agentEventStreamTimeoutOverride: timeout,
				agentAuth:                       testAgentEventAuthorizer(),
			}
			engine := newAgentAPIContractEngineWithTarget(a)
			var secondFrameHooked atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var (
					mu            sync.Mutex
					deadlineCalls int
				)
				wrapped := &hookedLoopbackResponseWriter{
					ResponseWriter: w,
					onSetWriteDeadline: func(deadline time.Time) error {
						mu.Lock()
						deadlineCalls++
						call := deadlineCalls
						mu.Unlock()
						// Call 1 prepares the initial heartbeat. Call 2 prepares
						// the subsequent room event frame inside writeItem; spin
						// right up to streamWorkDeadline (still before hard
						// streamDeadline) so writeItem must stop before writing.
						if call == 2 {
							secondFrameHooked.Store(true)
							spinUntilDeadline(deadline.Add(-writeCutoff))
						}
						return nil
					},
				}
				engine.ServeHTTP(wrapped, r)
			}))
			defer srv.Close()

			req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
				srv.URL+"/api/agent/v1/events/stream?room_id=room_1&types=message.created&timeout_seconds=1&heartbeat_seconds=30", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("attempt %d: do: %v", attempt, err)
			}
			if resp.StatusCode != http.StatusOK {
				body, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				t.Fatalf("attempt %d: status=%d body=%q, want 200", attempt, resp.StatusCode, string(body))
			}

			scanner := bufio.NewScanner(resp.Body)
			first := readNextNDJSONItem(t, scanner, 2*time.Second)
			if first.Type != agentEventTypeHeartbeat || first.Seq != 0 {
				_ = resp.Body.Close()
				t.Fatalf("attempt %d: expected initial heartbeat, got %+v", attempt, first)
			}

			reader.appendEvent(makeMessageRoomEvent("room_1", 1))
			broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_1", Sequence: 1, TenantID: "tenant_1"})

			var extraLines []string
			for scanner.Scan() {
				extraLines = append(extraLines, scanner.Text())
			}
			scanErr := scanner.Err()
			_ = resp.Body.Close()

			if scanErr != nil {
				t.Fatalf("attempt %d: expected clean EOF after declining expired 2nd frame, got err=%v", attempt, scanErr)
			}
			if !secondFrameHooked.Load() {
				t.Fatalf("attempt %d: 2nd-frame SetWriteDeadline hook did not fire", attempt)
			}
			if len(extraLines) != 0 {
				t.Fatalf("attempt %d: subsequent frame emitted past streamWorkDeadline: %v", attempt, extraLines)
			}
		}
	})

	t.Run("real loopback HTTP: periodic heartbeat crossing streamWorkDeadline during SetWriteDeadline stops without emitting second heartbeat", func(t *testing.T) {
		t.Parallel()

		const timeout = 300 * time.Millisecond
		writeCutoff := min(agentEventStreamWriteCutoff, timeout/5)

		for attempt := range 5 {
			broker := realtime.NewBroker(16)
			reader := newStubAgentEventStreamReader()
			reader.allow("tenant_1", "actor_agent_1", "room_1")
			a := &App{
				broker:                            broker,
				agentEventStreamReader:            reader,
				agentEventStreamHeartbeatOverride: 20 * time.Millisecond,
				agentEventStreamTimeoutOverride:   timeout,
				agentAuth:                         testAgentEventAuthorizer(),
			}
			engine := newAgentAPIContractEngineWithTarget(a)
			var secondHeartbeatHooked atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var (
					mu            sync.Mutex
					deadlineCalls int
				)
				wrapped := &hookedLoopbackResponseWriter{
					ResponseWriter: w,
					onSetWriteDeadline: func(deadline time.Time) error {
						mu.Lock()
						deadlineCalls++
						call := deadlineCalls
						mu.Unlock()
						if call == 2 {
							secondHeartbeatHooked.Store(true)
							spinUntilDeadline(deadline.Add(-writeCutoff))
						}
						return nil
					},
				}
				engine.ServeHTTP(wrapped, r)
			}))
			defer srv.Close()

			req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
				srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=1", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("attempt %d: do: %v", attempt, err)
			}
			items := readNDJSONItems(t, resp)
			_ = resp.Body.Close()

			if !secondHeartbeatHooked.Load() {
				t.Fatalf("attempt %d: 2nd-heartbeat SetWriteDeadline hook did not fire", attempt)
			}
			if len(items) != 1 || items[0].Type != agentEventTypeHeartbeat {
				t.Fatalf("attempt %d: expected only initial heartbeat when 2nd heartbeat crosses streamWorkDeadline, got %+v", attempt, items)
			}
		}
	})

	t.Run("agentEventStreamWorkExpired honors wall clock even when context Err is nil", func(t *testing.T) {
		t.Parallel()

		deadline := time.Now().Add(50 * time.Millisecond)
		liveCtx := context.Background()
		if agentEventStreamWorkExpired(liveCtx, deadline, deadline.Add(-time.Nanosecond)) {
			t.Fatal("expected work deadline not expired 1ns before deadline with live context")
		}
		if !agentEventStreamWorkExpired(liveCtx, deadline, deadline) {
			t.Fatal("expected work deadline expired at exact deadline even while context.Err() is nil")
		}
		if !agentEventStreamWorkExpired(liveCtx, deadline, deadline.Add(time.Millisecond)) {
			t.Fatal("expected work deadline expired after deadline even while context.Err() is nil")
		}

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if !agentEventStreamWorkExpired(canceledCtx, deadline, deadline.Add(-time.Second)) {
			t.Fatal("expected canceled context to report expired before deadline")
		}
	})

	t.Run("client cancel during entry auth exits silently without 503 or auth_error log", func(t *testing.T) {
		t.Parallel()

		var logs bytes.Buffer
		entered := make(chan struct{}, 1)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		a := &App{
			logger:                          slog.New(slog.NewJSONHandler(&logs, nil)),
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 5 * time.Second,
			agentAuth: funcAgentAuthorizer(func(ctx context.Context, _, _ string) (agentauth.Authorization, error) {
				select {
				case entered <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return agentauth.Authorization{}, ctx.Err()
			}),
		}

		reqCtx, cancelReq := context.WithCancel(context.Background())
		defer cancelReq()

		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=5&heartbeat_seconds=30", nil).WithContext(reqCtx)
		c.Request.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
		roomID := "room_1"
		timeoutSec := 5
		hbSec := 30
		c.Set(contractParamsKey, teamhubagentapi.StreamAgentEventsParams{
			RoomId:           &roomID,
			TimeoutSeconds:   &timeoutSec,
			HeartbeatSeconds: &hbSec,
		})

		done := make(chan struct{})
		go func() {
			defer close(done)
			a.streamAgentEvents(c)
		}()

		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for entry auth")
		}
		cancelReq()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("streamAgentEvents did not return after client cancel during auth")
		}

		if c.Writer.Written() || rec.Body.Len() != 0 {
			t.Fatalf("expected silent exit on client cancel during auth, got written=%v status=%d body=%q",
				c.Writer.Written(), rec.Code, rec.Body.String())
		}
		if strings.Contains(logs.String(), "cli_facade.auth_error") {
			t.Fatalf("expected no cli_facade.auth_error log on client cancel, got %s", logs.String())
		}
	})

	t.Run("StopStreams during entry auth with connected client still returns 503", func(t *testing.T) {
		t.Parallel()

		streamsDone, stopStreams := context.WithCancel(context.Background())
		defer stopStreams()

		entered := make(chan struct{}, 1)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		a := &App{
			streamsDone:                     streamsDone,
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 5 * time.Second,
			agentAuth: funcAgentAuthorizer(func(ctx context.Context, _, _ string) (agentauth.Authorization, error) {
				select {
				case entered <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return agentauth.Authorization{}, ctx.Err()
			}),
		}

		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=5&heartbeat_seconds=30", nil)
		c.Request.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
		roomID := "room_1"
		timeoutSec := 5
		hbSec := 30
		c.Set(contractParamsKey, teamhubagentapi.StreamAgentEventsParams{
			RoomId:           &roomID,
			TimeoutSeconds:   &timeoutSec,
			HeartbeatSeconds: &hbSec,
		})

		done := make(chan struct{})
		go func() {
			defer close(done)
			a.streamAgentEvents(c)
		}()

		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for entry auth")
		}
		stopStreams()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("streamAgentEvents did not return after StopStreams during auth")
		}

		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%q, want 503 when StopStreams cancels entry auth with live client", rec.Code, rec.Body.String())
		}
	})

	t.Run("context-ignoring slow entry auth skips room baselines once deadline expired", func(t *testing.T) {
		t.Parallel()

		reader := &slowInitialAgentEventStreamReader{
			watermarkDelay: 250 * time.Millisecond,
		}
		a := &App{
			broker:                          realtime.NewBroker(16),
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 50 * time.Millisecond,
			agentAuth: funcAgentAuthorizer(func(ctx context.Context, token, action string) (agentauth.Authorization, error) {
				time.Sleep(60 * time.Millisecond)
				return testAgentEventAuthorizer().Authorize(ctx, token, action)
			}),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		startedAt := time.Now()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		elapsed := time.Since(startedAt)

		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503", resp.StatusCode)
		}
		if reader.watermarkCalls.Load() != 0 {
			t.Fatalf("baseline called %d times after expired auth deadline, want 0", reader.watermarkCalls.Load())
		}
		if elapsed > 200*time.Millisecond {
			t.Fatalf("handler did not stop before slow watermark: elapsed=%s", elapsed)
		}
	})

	t.Run("StopStreams during initial baseline query returns 503 never empty 200", func(t *testing.T) {
		t.Parallel()

		for _, scoped := range []bool{false, true} {
			name := "unscoped"
			if scoped {
				name = "scoped"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()

				streamsDone, stopStreams := context.WithCancel(context.Background())
				defer stopStreams()

				entered := make(chan struct{}, 1)
				reader := newStubAgentEventStreamReader()
				reader.allow("tenant_1", "actor_agent_1", "room_1")
				blockingReader := &shutdownBlockingAgentEventStreamReader{
					inner:   reader,
					entered: entered,
				}
				a := &App{
					streamsDone:                     streamsDone,
					broker:                          realtime.NewBroker(16),
					agentEventStreamReader:          blockingReader,
					agentEventStreamTimeoutOverride: 5 * time.Second,
					agentAuth:                       testAgentEventAuthorizer(),
				}
				srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
				defer srv.Close()

				streamURL := srv.URL + "/api/agent/v1/events/stream?timeout_seconds=5&heartbeat_seconds=30"
				if scoped {
					streamURL += "&room_id=room_1"
				}
				req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, streamURL, nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

				type respRes struct {
					resp *http.Response
					err  error
				}
				respCh := make(chan respRes, 1)
				go func() {
					resp, doErr := http.DefaultClient.Do(req)
					respCh <- respRes{resp: resp, err: doErr}
				}()

				select {
				case <-entered:
				case <-time.After(2 * time.Second):
					t.Fatal("timed out waiting for initial baseline query to start")
				}
				stopStreams()

				res := <-respCh
				if res.err != nil {
					t.Fatalf("HTTP request error: %v", res.err)
				}
				body, _ := io.ReadAll(res.resp.Body)
				_ = res.resp.Body.Close()
				if res.resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("StopStreams during initial baseline returned status=%d body=%q, want 503 (never empty 200)",
						res.resp.StatusCode, string(body))
				}
			})
		}
	})
}

type hookedDeadlineResponseWriter struct {
	*propSSEResponseWriter
	onSetWriteDeadline func(time.Time) error
	onHeader           func()
}

func (w *hookedDeadlineResponseWriter) Header() http.Header {
	if w.onHeader != nil {
		w.onHeader()
	}
	return w.propSSEResponseWriter.Header()
}

func (w *hookedDeadlineResponseWriter) SetWriteDeadline(deadline time.Time) error {
	if w.onSetWriteDeadline != nil {
		if err := w.onSetWriteDeadline(deadline); err != nil {
			return err
		}
	}
	return w.propSSEResponseWriter.SetWriteDeadline(deadline)
}

type hookedLoopbackResponseWriter struct {
	http.ResponseWriter
	onSetWriteDeadline func(time.Time) error
	onHeader           func()
}

func (w *hookedLoopbackResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *hookedLoopbackResponseWriter) Header() http.Header {
	if w.onHeader != nil {
		w.onHeader()
	}
	return w.ResponseWriter.Header()
}

func (w *hookedLoopbackResponseWriter) Flush() {
	if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

func (w *hookedLoopbackResponseWriter) FlushError() error {
	return flushResponseWriter(w.ResponseWriter)
}

func (w *hookedLoopbackResponseWriter) SetWriteDeadline(deadline time.Time) error {
	if w.onSetWriteDeadline != nil {
		if err := w.onSetWriteDeadline(deadline); err != nil {
			return err
		}
	}
	return http.NewResponseController(w.ResponseWriter).SetWriteDeadline(deadline)
}

func spinUntilDeadline(target time.Time) {
	if rem := time.Until(target) - 500*time.Microsecond; rem > 0 {
		time.Sleep(rem)
	}
	for time.Now().Before(target) {
	}
}

type shutdownBlockingAgentEventStreamReader struct {
	inner   *stubAgentEventStreamReader
	entered chan struct{}
}

func (s *shutdownBlockingAgentEventStreamReader) IsAgentAuthorizedEventRoom(ctx context.Context, tenantID, agentActorID, roomID string) (bool, error) {
	return s.inner.IsAgentAuthorizedEventRoom(ctx, tenantID, agentActorID, roomID)
}

func (s *shutdownBlockingAgentEventStreamReader) AgentRoomEventBaselines(ctx context.Context, _, _ string, _ []string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	select {
	case s.entered <- struct{}{}:
	default:
	}
	<-ctx.Done()
	return nil, ctx.Err()
}

func (s *shutdownBlockingAgentEventStreamReader) AgentAuthorizedRoomEventWatermarks(ctx context.Context, _, _ string) (map[string]collaboration.AgentRoomEventBaseline, error) {
	select {
	case s.entered <- struct{}{}:
	default:
	}
	<-ctx.Done()
	return nil, ctx.Err()
}

func (s *shutdownBlockingAgentEventStreamReader) ReadAgentRoomEventsThrough(ctx context.Context, scope collaboration.AgentRoomEventScope, roomID string, afterSeq, throughSeq int64, limit int32) ([]collaboration.AgentStreamRoomEvent, error) {
	return s.inner.ReadAgentRoomEventsThrough(ctx, scope, roomID, afterSeq, throughSeq, limit)
}

func makeMessageRoomEventAt(roomID string, seq int64, occurredAt time.Time) collaboration.AgentStreamRoomEvent {
	ev := makeMessageRoomEvent(roomID, seq)
	ev.OccurredAt = occurredAt
	return ev
}

func makeMemberAddedRoomEvent(roomID, actorID string, seq int64) collaboration.AgentStreamRoomEvent {
	return collaboration.AgentStreamRoomEvent{
		EventID:    fmt.Sprintf("ev_join_%s_%d", roomID, seq),
		TenantID:   "tenant_1",
		RoomID:     roomID,
		RoomSeq:    seq,
		EventType:  "room.member.added",
		ActorID:    "actor_human_1",
		ResourceID: actorID,
		Payload:    json.RawMessage(fmt.Sprintf(`{"kind":"room.member.added","member":{"room_id":%q,"actor":{"id":%q,"display_name":"Agent"}}}`, roomID, actorID)),
		OccurredAt: time.Now().UTC(),
	}
}

func TestStreamAgentEventsWatermarksReconcilePinAndStreamingInvariants(t *testing.T) {
	t.Parallel()

	t.Run("tx started before stream open committing after open delivers via wake and reconcile without history replay", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		histTime := time.Now().UTC().Add(-10 * time.Minute)
		for seq := int64(1); seq <= 10; seq++ {
			reader.appendEvent(makeMessageRoomEventAt("room_1", seq, histTime))
		}
		readDone := make(chan int64, 8)
		reader.onReadDone = func(_ string, _, _ int64, callNum int64) {
			readDone <- callNum
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?max_events=2&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// seq=12 commits and wakes while seq=11 (started 5 minutes BEFORE open!) is uncommitted.
		reader.appendEvent(makeMessageRoomEvent("room_1", 12))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})
		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.ResourceID != "msg_12" || ev1.Seq != 1 {
			t.Fatalf("ev1=%+v, want msg_12 seq=1", ev1)
		}
		// Drain wake-12 read completion.
		select {
		case <-readDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for wake-12 read completion")
		}

		// Reconcile #1 fires while seq=11 is still uncommitted; wait until its
		// ReadAgentRoomEventsThrough actually completes before appending seq=11.
		broker.PublishAll()
		select {
		case <-readDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for reconcile #1 read completion")
		}

		// seq=11 (with pre-open transaction_timestamp OccurredAt!) commits, wake is lost, Reconcile #2 fires.
		reader.appendEvent(makeMessageRoomEventAt("room_1", 11, time.Now().UTC().Add(-5*time.Minute)))
		broker.PublishAll()

		ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev2.ResourceID != "msg_11" || ev2.Seq != 2 {
			t.Fatalf("ev2=%+v, want msg_11 seq=2", ev2)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("room_pin stale invalidate.room(10) mixed with room.event(11) never replays old seq 10", func(t *testing.T) {
		t.Parallel()

		for _, preAuthorized := range []bool{true, false} {
			name := "unseen_room"
			if preAuthorized {
				name = "tracked_room"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()

				broker := realtime.NewBroker(32)
				reader := newStubAgentEventStreamReader()
				for seq := int64(1); seq <= 10; seq++ {
					reader.appendEvent(makeMessageRoomEvent("room_pin", seq))
				}
				if preAuthorized {
					reader.allow("tenant_1", "actor_agent_1", "room_pin")
				}

				a := &App{
					broker:                          broker,
					agentEventStreamReader:          reader,
					agentEventStreamTimeoutOverride: 2 * time.Second,
					agentAuth:                       testAgentEventAuthorizer(),
				}
				srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
				defer srv.Close()

				req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
					srv.URL+"/api/agent/v1/events/stream?max_events=1&timeout_seconds=5&heartbeat_seconds=30", nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()

				scanner := bufio.NewScanner(resp.Body)
				_ = readNextNDJSONItem(t, scanner, 2*time.Second)

				if !preAuthorized {
					reader.allow("tenant_1", "actor_agent_1", "room_pin")
				}
				// room_pin emits invalidate.room with existing RoomSeq=10 alongside new message seq=11.
				reader.appendEvent(makeMessageRoomEvent("room_pin", 11))
				broker.Publish(realtime.Event{Topic: realtime.TenantTopic("tenant_1"), Kind: realtime.InvalidationKindPrefix + realtime.InvalidateRoom, ResourceID: "room_pin", Sequence: 10})
				broker.Publish(realtime.Event{Topic: "room:room_pin", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})

				ev := readNextNDJSONItem(t, scanner, 2*time.Second)
				if ev.ResourceID != "msg_11" || ev.Seq != 1 {
					t.Fatalf("got %+v, want msg_11 seq=1 (stale room_pin seq=10 must not be emitted)", ev)
				}
				if scanner.Scan() {
					t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
				}
				if err := scanner.Err(); err != nil {
					t.Fatalf("scanner error: %v", err)
				}
			})
		}
	})

	t.Run("unscoped reconcile covers unseen authorized rooms, 600 rooms beyond old 512 cap, and newly joined rooms", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(64)
		reader := newStubAgentEventStreamReader()
		// Pre-authorize 600 rooms (exceeding old 512 LRU cap); room_0599 stays unseen until reconcile.
		for i := 0; i < 600; i++ {
			roomID := fmt.Sprintf("room_%04d", i)
			reader.allow("tenant_1", "actor_agent_1", roomID)
			reader.appendEvent(makeMessageRoomEvent(roomID, 10))
		}
		// room_joined already has pre-join history 1..50 while agent is NOT yet a member.
		for seq := int64(1); seq <= 50; seq++ {
			reader.appendEvent(makeMessageRoomEvent("room_joined", seq))
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		// Expect 3 live events recovered purely via PublishAll reconcile:
		// room_0599 msg_11, room_joined join seq=51, room_joined msg_52.
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?max_events=3&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// Commit missed events while wakes are dropped (only PublishAll reconcile arrives).
		reader.appendEvent(makeMessageRoomEvent("room_0599", 11))
		reader.allow("tenant_1", "actor_agent_1", "room_joined")
		reader.appendEvent(makeMemberAddedRoomEvent("room_joined", "actor_agent_1", 51))
		reader.appendEvent(makeMessageRoomEvent("room_joined", 52))
		broker.PublishAll()

		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
		ev3 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.RoomID != "room_0599" || ev1.ResourceID != "msg_11" {
			t.Fatalf("ev1=%+v, want room_0599 msg_11", ev1)
		}
		if ev2.RoomID != "room_joined" || ev2.Type != agentEventTypeRoomUpdated || ev2.Status != "room.member.added" {
			t.Fatalf("ev2=%+v, want room_joined room.member.added", ev2)
		}
		if ev3.RoomID != "room_joined" || ev3.ResourceID != "msg_52" {
			t.Fatalf("ev3=%+v, want room_joined msg_52", ev3)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line (history replay): %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("leave and rejoin room preserves cursor and never duplicates seq 11 or leaks absent events", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		reader.allow("tenant_1", "actor_agent_1", "room_sync")
		for seq := int64(1); seq <= 10; seq++ {
			reader.appendEvent(makeMessageRoomEvent("room_1", seq))
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		// Expect: msg_11 (room_1), barrier (room_sync), join seq=14 (room_1), msg_15 (room_1).
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?max_events=4&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// 1. Deliver seq=11 while authorized.
		reader.appendEvent(makeMessageRoomEvent("room_1", 11))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})
		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.ResourceID != "msg_11" {
			t.Fatalf("ev1=%+v, want msg_11", ev1)
		}

		// 2. Agent leaves room_1; events 12 and 13 happen while absent. Use room_sync as barrier.
		reader.revoke("tenant_1", "actor_agent_1", "room_1")
		reader.appendEvent(makeMessageRoomEvent("room_1", 12))
		reader.appendEvent(makeMessageRoomEvent("room_1", 13))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_13", Sequence: 13, TenantID: "tenant_1"})
		reader.appendEvent(makeMessageRoomEvent("room_sync", 1))
		broker.Publish(realtime.Event{Topic: "room:room_sync", Kind: "room.event", ResourceID: "ev_sync_1", Sequence: 1, TenantID: "tenant_1"})
		ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev2.RoomID != "room_sync" {
			t.Fatalf("ev2=%+v, want room_sync barrier (absent events 12/13 must not leak)", ev2)
		}

		// 3. Agent rejoins room_1 at seq=14, then seq=15 arrives; stale wake 11 must not duplicate.
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		reader.appendEvent(makeMemberAddedRoomEvent("room_1", "actor_agent_1", 14))
		reader.appendEvent(makeMessageRoomEvent("room_1", 15))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_15", Sequence: 15, TenantID: "tenant_1"})

		ev3 := readNextNDJSONItem(t, scanner, 2*time.Second)
		ev4 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev3.RoomID != "room_1" || ev3.Type != agentEventTypeRoomUpdated || ev3.Status != "room.member.added" {
			t.Fatalf("ev3=%+v, want room_1 room.member.added (must not duplicate msg_11 or leak 12/13)", ev3)
		}
		if ev4.RoomID != "room_1" || ev4.ResourceID != "msg_15" {
			t.Fatalf("ev4=%+v, want room_1 msg_15", ev4)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("transient page-2 DB error preserves batch-1 deliveries and recovers automatically without PublishAll", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")

		// Seed 105 events: 100 in batch 1 (99 filtered agent_run + 1 message_created at seq=1),
		// and 5 in batch 2 (ending with message_created at seq=105).
		var failedOnce atomic.Bool
		errHit := make(chan struct{}, 1)
		reader.onRead = func(_ string, afterSeq, _ int64, _ int64) error {
			if afterSeq >= 100 && failedOnce.CompareAndSwap(false, true) {
				errHit <- struct{}{}
				return errors.New("transient pg connection blip")
			}
			return nil
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&types=message.created&max_events=2&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		now := time.Now().UTC()
		reader.appendEvent(makeMessageRoomEvent("room_1", 1))
		for seq := int64(2); seq <= 104; seq++ {
			reader.appendEvent(collaboration.AgentStreamRoomEvent{
				EventID: fmt.Sprintf("ev_run_%d", seq), TenantID: "tenant_1", RoomID: "room_1", RoomSeq: seq,
				EventType: "agent_run.status_changed", ActorID: "actor_agent_1", ResourceID: fmt.Sprintf("run_%d", seq),
				Payload: json.RawMessage(`{"kind":"agent_run.status_changed","status":"active"}`), OccurredAt: now,
			})
		}
		reader.appendEvent(makeMessageRoomEvent("room_1", 105))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_105", Sequence: 105, TenantID: "tenant_1"})

		// Batch 1 emits msg_1 immediately, then batch 2 hits transient error.
		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.ResourceID != "msg_1" || ev1.Seq != 1 {
			t.Fatalf("ev1=%+v, want msg_1 seq=1", ev1)
		}
		select {
		case <-errHit:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for transient batch-2 error")
		}

		// Room stays completely quiet (NO PublishAll, NO extra wakes); internal
		// retry timer recovers batch 2 (msg_105) automatically without duplicating msg_1.
		ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev2.ResourceID != "msg_105" || ev2.Seq != 2 {
			t.Fatalf("ev2=%+v, want msg_105 seq=2 (must auto-recover batch 2 without PublishAll)", ev2)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("max_events=1 stops mid-batch without fetching subsequent batches", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 2 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&max_events=1&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		for seq := int64(1); seq <= 500; seq++ {
			reader.appendEvent(makeMessageRoomEvent("room_1", seq))
		}
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_500", Sequence: 500, TenantID: "tenant_1"})

		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.ResourceID != "msg_1" || ev1.Seq != 1 {
			t.Fatalf("ev1=%+v, want msg_1 seq=1", ev1)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line after max_events=1: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
		if calls := reader.totalReadCalls(); calls != 1 {
			t.Fatalf("ReadAgentRoomEventsThrough called %d times, want 1 (must stream batch-by-batch without buffering)", calls)
		}
	})

	t.Run("multi-batch read emits periodic heartbeat between batches without stalling", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")

		// Seed 105 events where only seq=1 and seq=105 match types=message.created;
		// batch 1 pauses briefly past heartbeatOverride so batch 2 must flush a
		// heartbeat before starting its DB read.
		batch1Entered := make(chan struct{}, 1)
		releaseBatch1 := make(chan struct{})
		reader.onRead = func(_ string, afterSeq, _ int64, _ int64) error {
			if afterSeq == 0 {
				batch1Entered <- struct{}{}
				<-releaseBatch1
			}
			return nil
		}

		a := &App{
			broker:                            broker,
			agentEventStreamReader:            reader,
			agentEventStreamTimeoutOverride:   3 * time.Second,
			agentEventStreamHeartbeatOverride: 25 * time.Millisecond,
			agentAuth:                         testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&types=message.created&max_events=2&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		initHB := readNextNDJSONItem(t, scanner, 2*time.Second)
		if initHB.Type != agentEventTypeHeartbeat || initHB.Seq != 0 {
			t.Fatalf("expected initial heartbeat, got %+v", initHB)
		}

		now := time.Now().UTC()
		reader.appendEvent(makeMessageRoomEvent("room_1", 1))
		for seq := int64(2); seq <= 104; seq++ {
			reader.appendEvent(collaboration.AgentStreamRoomEvent{
				EventID: fmt.Sprintf("ev_run_%d", seq), TenantID: "tenant_1", RoomID: "room_1", RoomSeq: seq,
				EventType: "agent_run.status_changed", ActorID: "actor_agent_1", ResourceID: fmt.Sprintf("run_%d", seq),
				Payload: json.RawMessage(`{"kind":"agent_run.status_changed","status":"active"}`), OccurredAt: now,
			})
		}
		reader.appendEvent(makeMessageRoomEvent("room_1", 105))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_105", Sequence: 105, TenantID: "tenant_1"})

		select {
		case <-batch1Entered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for batch 1 read")
		}
		// Hold batch 1 slightly past the 25ms heartbeat interval, then release.
		time.Sleep(45 * time.Millisecond)
		close(releaseBatch1)

		var sawMsg1, sawInterBatchHB, sawMsg105 bool
		for !sawMsg105 {
			item := readNextNDJSONItem(t, scanner, 2*time.Second)
			switch {
			case item.Type == agentEventTypeMessageCreated && item.ResourceID == "msg_1":
				sawMsg1 = true
			case item.Type == agentEventTypeHeartbeat && item.Seq == 0:
				if sawMsg1 {
					sawInterBatchHB = true
				}
			case item.Type == agentEventTypeMessageCreated && item.ResourceID == "msg_105":
				sawMsg105 = true
			default:
				t.Fatalf("unexpected item: %+v", item)
			}
		}
		if !sawMsg1 || !sawInterBatchHB || !sawMsg105 {
			t.Fatalf("expected msg_1 (%v), inter-batch heartbeat (%v), and msg_105 (%v)", sawMsg1, sawInterBatchHB, sawMsg105)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line after max_events=2: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("post-open child thread under initially authorized parent delivers from seq 1 without losing early events", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_parent")
		reader.appendEvent(makeMessageRoomEvent("room_parent", 10))

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 2 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?max_events=2&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// Create a brand-new child thread under room_parent after stream open;
		// wake seq=2 arrives before seq=1, and both must be delivered once.
		reader.setParent("thread_child_1", "room_parent")
		reader.appendEvent(makeMessageRoomEventAt("thread_child_1", 1, time.Now().UTC()))
		reader.appendEvent(makeMessageRoomEventAt("thread_child_1", 2, time.Now().UTC()))
		broker.Publish(realtime.Event{Topic: "room:thread_child_1", Kind: "room.event", ResourceID: "ev_2", Sequence: 2, TenantID: "tenant_1"})

		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.RoomID != "thread_child_1" || ev1.ResourceID != "msg_1" || ev2.RoomID != "thread_child_1" || ev2.ResourceID != "msg_2" {
			t.Fatalf("got [%+v, %+v], want thread_child_1 msg_1 then msg_2", ev1, ev2)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("missed-absence leave and rejoin never leaks absent message on unscoped or scoped stream via reconcile or wake", func(t *testing.T) {
		t.Parallel()

		for _, tc := range []struct {
			name      string
			scoped    bool
			reconcile bool
		}{
			{name: "unscoped_reconcile", scoped: false, reconcile: true},
			{name: "unscoped_normal_wake", scoped: false, reconcile: false},
			{name: "scoped_reconcile", scoped: true, reconcile: true},
			{name: "scoped_normal_wake", scoped: true, reconcile: false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()

				broker := realtime.NewBroker(32)
				reader := newStubAgentEventStreamReader()
				reader.allow("tenant_1", "actor_agent_1", "room_1")
				for seq := int64(1); seq <= 10; seq++ {
					reader.appendEvent(makeMessageRoomEvent("room_1", seq))
				}

				a := &App{
					broker:                          broker,
					agentEventStreamReader:          reader,
					agentEventStreamTimeoutOverride: 3 * time.Second,
					agentAuth:                       testAgentEventAuthorizer(),
				}
				srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
				defer srv.Close()

				streamURL := srv.URL + "/api/agent/v1/events/stream?max_events=3&timeout_seconds=5&heartbeat_seconds=30"
				if tc.scoped {
					streamURL += "&room_id=room_1"
				}
				req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, streamURL, nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()

				scanner := bufio.NewScanner(resp.Body)
				_ = readNextNDJSONItem(t, scanner, 2*time.Second)

				// 1. Emit seq=11 while authorized.
				reader.appendEvent(makeMessageRoomEvent("room_1", 11))
				broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})
				ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
				if ev1.ResourceID != "msg_11" || ev1.Seq != 1 {
					t.Fatalf("ev1=%+v, want msg_11 seq=1", ev1)
				}

				// 2. Missed absence (NO wake published while absent, so local
				// state never saw revoked=true): leave (12), absent private msg (13),
				// rejoin (14), post-rejoin live msg (15).
				reader.revoke("tenant_1", "actor_agent_1", "room_1")
				reader.appendEvent(collaboration.AgentStreamRoomEvent{
					EventID: "ev_removed_12", TenantID: "tenant_1", RoomID: "room_1", RoomSeq: 12,
					EventType: "room.member.removed", ActorID: "actor_human_1", ResourceID: "actor_agent_1",
					OccurredAt: time.Now().UTC(),
				})
				reader.appendEvent(makeMessageRoomEvent("room_1", 13))
				reader.allow("tenant_1", "actor_agent_1", "room_1")
				reader.appendEvent(makeMemberAddedRoomEvent("room_1", "actor_agent_1", 14))
				reader.appendEvent(makeMessageRoomEvent("room_1", 15))

				if tc.reconcile {
					broker.PublishAll()
				} else {
					broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_15", Sequence: 15, TenantID: "tenant_1"})
				}

				ev2 := readNextNDJSONItem(t, scanner, 2*time.Second)
				ev3 := readNextNDJSONItem(t, scanner, 2*time.Second)
				if ev2.Type != agentEventTypeRoomUpdated || ev2.Status != "room.member.added" || ev2.Seq != 2 {
					t.Fatalf("ev2=%+v, want room.member.added seq=2 (absent msg_13 must NEVER leak)", ev2)
				}
				if ev3.ResourceID != "msg_15" || ev3.Seq != 3 {
					t.Fatalf("ev3=%+v, want msg_15 seq=3", ev3)
				}
				if scanner.Scan() {
					t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
				}
				if err := scanner.Err(); err != nil {
					t.Fatalf("scanner error: %v", err)
				}
				if tc.scoped && reader.totalBatchWMCalls() != 0 {
					t.Fatalf("scoped stream must never call AgentAuthorizedRoomEventWatermarks, got %d", reader.totalBatchWMCalls())
				}
			})
		}
	})

	t.Run("child thread Case A post-open parent join delivers seq 2 on PublishAll reconcile without dropping", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		t0 := time.Now().UTC().Add(-time.Minute)
		// Pre-existing parent room (agent NOT yet a member at stream open) with old history.
		reader.appendEvent(makeMessageRoomEventAt("room_parent_new", 1, t0))

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?types=message.created&max_events=1&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// After stream open: agent joins room_parent_new, then a brand-new
		// child thread is created with seq=1 room.created and seq=2 msg;
		// wake 2 is dropped and only PublishAll reconcile arrives.
		reader.allow("tenant_1", "actor_agent_1", "room_parent_new")
		reader.appendEvent(makeMemberAddedRoomEvent("room_parent_new", "actor_agent_1", 2))
		reader.setParent("thread_after_join", "room_parent_new")
		reader.appendEvent(collaboration.AgentStreamRoomEvent{
			EventID: "ev_tc_1", TenantID: "tenant_1", RoomID: "thread_after_join", RoomSeq: 1,
			EventType: "room.created", ActorID: "actor_human_1", ResourceID: "thread_after_join",
			OccurredAt: time.Now().UTC(),
		})
		// Give msg_2 an occurred_at BEFORE stream open to prove delivery never
		// depends on TX-start timestamps (clock-free lock-serialized floor = 0).
		reader.appendEvent(makeMessageRoomEventAt("thread_after_join", 2, t0))
		broker.PublishAll()

		ev := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev.RoomID != "thread_after_join" || ev.ResourceID != "msg_2" || ev.Seq != 1 {
			t.Fatalf("got %+v, want thread_after_join msg_2 seq=1", ev)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("child thread Case B absent-period thread never leaks private messages after parent rejoin", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		t0 := time.Now().UTC().Add(-time.Minute)
		// Agent IS an initial member of room_parent_rejoin at stream open.
		reader.allow("tenant_1", "actor_agent_1", "room_parent_rejoin")
		reader.appendEvent(makeMessageRoomEventAt("room_parent_rejoin", 1, t0.Add(time.Second)))

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?types=message.created&max_events=1&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// Agent leaves room_parent_rejoin; while absent, thread_absent is created
		// with private absent msg seq=2 (given a FUTURE timestamp to prove the
		// floor is clock-free); agent rejoins (snapshotting floor=2); live msg
		// seq=3 (given a PAST timestamp) is posted after rejoin.
		reader.revoke("tenant_1", "actor_agent_1", "room_parent_rejoin")
		reader.setParent("thread_absent", "room_parent_rejoin")
		reader.appendEvent(collaboration.AgentStreamRoomEvent{
			EventID: "ev_ta_1", TenantID: "tenant_1", RoomID: "thread_absent", RoomSeq: 1,
			EventType: "room.created", ActorID: "actor_human_1", ResourceID: "thread_absent",
			OccurredAt: time.Now().UTC().Add(time.Minute),
		})
		reader.appendEvent(makeMessageRoomEventAt("thread_absent", 2, time.Now().UTC().Add(time.Minute)))

		reader.allow("tenant_1", "actor_agent_1", "room_parent_rejoin")
		reader.appendEvent(makeMemberAddedRoomEvent("room_parent_rejoin", "actor_agent_1", 2))
		reader.appendEvent(makeMessageRoomEventAt("thread_absent", 3, t0))
		broker.PublishAll()

		ev := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev.RoomID != "thread_absent" || ev.ResourceID != "msg_3" || ev.Seq != 1 {
			t.Fatalf("got %+v, want thread_absent msg_3 seq=1 (absent-period msg_2 must NEVER leak)", ev)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("mixed wake batch transient gap-backfill error preserves pendingTarget and recovers both gap and forward seq", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(32)
		reader := newStubAgentEventStreamReader()
		reader.allow("tenant_1", "actor_agent_1", "room_1")
		for seq := int64(1); seq <= 10; seq++ {
			reader.appendEvent(makeMessageRoomEvent("room_1", seq))
		}

		// First publish seq=12 (leaving gap at 11). Then pause on a barrier room
		// so wakes 11 and 13 land in ONE mixed burst; inject a transient DB error
		// on the backfill read of (10, 11] and verify BOTH 11 and 13 auto-recover
		// via the retry timer without losing 11 or duplicating 12.
		reader.allow("tenant_1", "actor_agent_1", "room_barrier")
		barrierEntered := make(chan struct{}, 1)
		releaseBarrier := make(chan struct{})
		var failedGapOnce atomic.Bool
		gapErrHit := make(chan struct{}, 1)
		reader.onRead = func(roomID string, afterSeq, throughSeq int64, _ int64) error {
			if roomID == "room_barrier" {
				barrierEntered <- struct{}{}
				<-releaseBarrier
				return nil
			}
			if roomID == "room_1" && afterSeq == 10 && throughSeq == 11 && failedGapOnce.CompareAndSwap(false, true) {
				gapErrHit <- struct{}{}
				return errors.New("transient gap backfill error")
			}
			return nil
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?max_events=4&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		// Step 1: deliver seq=12 ahead of uncommitted seq=11.
		reader.appendEvent(makeMessageRoomEvent("room_1", 12))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_12", Sequence: 12, TenantID: "tenant_1"})
		ev1 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev1.ResourceID != "msg_12" || ev1.Seq != 1 {
			t.Fatalf("ev1=%+v, want msg_12 seq=1", ev1)
		}

		// Step 2: pause stream inside room_barrier read so wakes 11 and 13
		// drain together in ONE mixed burst.
		reader.appendEvent(makeMessageRoomEvent("room_barrier", 1))
		broker.Publish(realtime.Event{Topic: "room:room_barrier", Kind: "room.event", ResourceID: "ev_b1", Sequence: 1, TenantID: "tenant_1"})
		select {
		case <-barrierEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for room_barrier read")
		}
		reader.appendEvent(makeMessageRoomEvent("room_1", 11))
		reader.appendEvent(makeMessageRoomEvent("room_1", 13))
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_11", Sequence: 11, TenantID: "tenant_1"})
		broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_13", Sequence: 13, TenantID: "tenant_1"})
		close(releaseBarrier)

		evBarrier := readNextNDJSONItem(t, scanner, 2*time.Second)
		if evBarrier.RoomID != "room_barrier" || evBarrier.Seq != 2 {
			t.Fatalf("evBarrier=%+v, want room_barrier seq=2", evBarrier)
		}
		select {
		case <-gapErrHit:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for transient gap-backfill error")
		}

		// Quiet room: retry timer MUST recover BOTH msg_11 and msg_13 once (never duplicating msg_12).
		ev3 := readNextNDJSONItem(t, scanner, 2*time.Second)
		ev4 := readNextNDJSONItem(t, scanner, 2*time.Second)
		if ev3.ResourceID != "msg_11" || ev3.Seq != 3 || ev4.ResourceID != "msg_13" || ev4.Seq != 4 {
			t.Fatalf("got [%+v, %+v], want msg_11 seq=3 then msg_13 seq=4", ev3, ev4)
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
	})

	t.Run("burst of K newly joined rooms uses single O(K) baseline call without full-tenant watermark rescan", func(t *testing.T) {
		t.Parallel()

		broker := realtime.NewBroker(64)
		reader := newStubAgentEventStreamReader()
		// Seed 200 existing rooms at stream open.
		for i := 0; i < 200; i++ {
			id := fmt.Sprintf("room_existing_%03d", i)
			reader.allow("tenant_1", "actor_agent_1", id)
			reader.appendEvent(makeMessageRoomEvent(id, 1))
		}

		// Pause on room_existing_000 so all 5 newly joined room wakes are queued
		// and drained in ONE deterministic burst, proving exactly 1 batched
		// AgentRoomEventBaselines call carrying all 5 room IDs.
		barrierEntered := make(chan struct{}, 1)
		releaseBarrier := make(chan struct{})
		reader.onRead = func(roomID string, _, _ int64, _ int64) error {
			if roomID == "room_existing_000" {
				barrierEntered <- struct{}{}
				<-releaseBarrier
			}
			return nil
		}
		var batchedBurstSizes []int
		var batchMu sync.Mutex
		reader.onBaselines = func(roomIDs []string, _ int64) error {
			batchMu.Lock()
			batchedBurstSizes = append(batchedBurstSizes, len(roomIDs))
			batchMu.Unlock()
			return nil
		}

		a := &App{
			broker:                          broker,
			agentEventStreamReader:          reader,
			agentEventStreamTimeoutOverride: 3 * time.Second,
			agentAuth:                       testAgentEventAuthorizer(),
		}
		srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
		defer srv.Close()

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?types=message.created&max_events=6&timeout_seconds=5&heartbeat_seconds=30", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		scanner := bufio.NewScanner(resp.Body)
		_ = readNextNDJSONItem(t, scanner, 2*time.Second)

		if got := reader.totalBatchWMCalls(); got != 1 {
			t.Fatalf("expected 1 initial AgentAuthorizedRoomEventWatermarks call, got %d", got)
		}

		// Trigger barrier pause on room_existing_000.
		reader.appendEvent(makeMessageRoomEvent("room_existing_000", 2))
		broker.Publish(realtime.Event{Topic: "room:room_existing_000", Kind: "room.event", ResourceID: "ev_b2", Sequence: 2, TenantID: "tenant_1"})
		select {
		case <-barrierEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for barrier pause")
		}

		// Enqueue all 5 newly joined room wakes while paused so they drain as one burst.
		for i := 0; i < 5; i++ {
			id := fmt.Sprintf("room_burst_%d", i)
			reader.allow("tenant_1", "actor_agent_1", id)
			reader.appendEvent(makeMemberAddedRoomEvent(id, "actor_agent_1", 1))
			reader.appendEvent(makeMessageRoomEvent(id, 2))
		}
		for i := 0; i < 5; i++ {
			id := fmt.Sprintf("room_burst_%d", i)
			broker.Publish(realtime.Event{Topic: "room:" + id, Kind: "room.event", ResourceID: "ev_2", Sequence: 2, TenantID: "tenant_1"})
		}
		close(releaseBarrier)

		evBarrier := readNextNDJSONItem(t, scanner, 2*time.Second)
		if evBarrier.RoomID != "room_existing_000" {
			t.Fatalf("expected room_existing_000 first, got %+v", evBarrier)
		}
		for i := 0; i < 5; i++ {
			ev := readNextNDJSONItem(t, scanner, 2*time.Second)
			if ev.Type != agentEventTypeMessageCreated || ev.ResourceID != "msg_2" {
				t.Fatalf("ev[%d]=%+v, want message.created msg_2", i, ev)
			}
		}
		if scanner.Scan() {
			t.Fatalf("unexpected extra NDJSON line: %q", scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("scanner error: %v", err)
		}
		if got := reader.totalBatchWMCalls(); got != 1 {
			t.Fatalf("burst of K new rooms must NOT rescan all tenant rooms: batchWMCalls=%d, want 1", got)
		}
		// Exactly 2 baseline calls total: 1 for room_existing_000 (size 1) and
		// EXACTLY 1 batched call for all 5 room_burst_0..4 rooms (size 5).
		batchMu.Lock()
		sizes := append([]int(nil), batchedBurstSizes...)
		batchMu.Unlock()
		if len(sizes) != 2 || sizes[0] != 1 || sizes[1] != 5 {
			t.Fatalf("expected exact baseline batch sizes [1, 5], got %v", sizes)
		}
	})
}

type blockingSSEResponseWriter struct {
	mu           sync.Mutex
	header       http.Header
	status       int
	deadlines    []time.Time
	writeErr     error
	writeEntered chan struct{}
	releaseWrite chan struct{}
	writeOnce    sync.Once
}

func newBlockingSSEResponseWriter() *blockingSSEResponseWriter {
	return &blockingSSEResponseWriter{
		header:       make(http.Header),
		writeEntered: make(chan struct{}),
		releaseWrite: make(chan struct{}),
	}
}

func (w *blockingSSEResponseWriter) Header() http.Header        { return w.header }
func (w *blockingSSEResponseWriter) WriteHeader(statusCode int) { w.status = statusCode }
func (w *blockingSSEResponseWriter) Flush()                     {}
func (w *blockingSSEResponseWriter) FlushError() error          { return nil }
func (w *blockingSSEResponseWriter) SetWriteDeadline(d time.Time) error {
	w.mu.Lock()
	w.deadlines = append(w.deadlines, d)
	w.mu.Unlock()
	return nil
}

func (w *blockingSSEResponseWriter) Write(p []byte) (int, error) {
	w.writeOnce.Do(func() { close(w.writeEntered) })
	<-w.releaseWrite
	if w.writeErr != nil {
		return 0, w.writeErr
	}
	return len(p), nil
}

func TestSSEWriterWriteLineUntilNeverExtendsHardDeadline(t *testing.T) {
	t.Parallel()

	t.Run("imminent hard deadline is never padded past caller deadline", func(t *testing.T) {
		t.Parallel()

		rw := newPropSSEResponseWriter()
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream", nil)

		a := &App{sseWriteTimeoutOverride: 10 * time.Second}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter failed")
		}
		defer w.Close()

		hardDeadline := time.Now().Add(5 * time.Millisecond)
		if !w.writeLineUntil([]byte(`{"seq":0,"type":"heartbeat"}`+"\n"), hardDeadline) {
			t.Fatal("writeLineUntil unexpectedly failed before hard deadline")
		}
		rw.mu.Lock()
		if len(rw.deadlines) == 0 {
			rw.mu.Unlock()
			t.Fatal("SetWriteDeadline was never called")
		}
		gotDeadline := rw.deadlines[len(rw.deadlines)-1]
		rw.mu.Unlock()

		if gotDeadline.After(hardDeadline) {
			t.Fatalf("SetWriteDeadline extended past caller hardDeadline: got=%s hardDeadline=%s delta=%s",
				gotDeadline.Format(time.RFC3339Nano), hardDeadline.Format(time.RFC3339Nano), gotDeadline.Sub(hardDeadline))
		}
	})

	t.Run("StopStreams during in-flight write never extends imminent hard deadline", func(t *testing.T) {
		t.Parallel()

		streamsDone, stopStreams := context.WithCancel(context.Background())
		defer stopStreams()

		rw := newBlockingSSEResponseWriter()
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream", nil)

		a := &App{
			streamsDone:             streamsDone,
			sseWriteTimeoutOverride: 10 * time.Second,
		}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter failed")
		}

		hardDeadline := time.Now().Add(50 * time.Millisecond)
		writeDone := make(chan bool, 1)
		go func() {
			writeDone <- w.writeLineUntil([]byte(`{"seq":1}`+"\n"), hardDeadline)
		}()

		select {
		case <-rw.writeEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for in-flight Write")
		}

		// Trigger StopStreams while the 50ms hardDeadline write is in flight.
		stopStreams()
		select {
		case <-w.watchDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for StopStreams watcher")
		}

		rw.mu.Lock()
		deadlines := append([]time.Time(nil), rw.deadlines...)
		rw.mu.Unlock()
		if len(deadlines) == 0 {
			t.Fatal("expected at least one SetWriteDeadline call")
		}
		for i, d := range deadlines {
			if d.After(hardDeadline) {
				t.Fatalf("StopStreams extended deadline[%d] past 50ms hardDeadline: got=%s hardDeadline=%s delta=%s",
					i, d.Format(time.RFC3339Nano), hardDeadline.Format(time.RFC3339Nano), d.Sub(hardDeadline))
			}
		}

		close(rw.releaseWrite)
		<-writeDone
		w.Close()
	})

	t.Run("expired hard deadline fails closed without writing and Close never extends past hardDeadline", func(t *testing.T) {
		t.Parallel()

		rw := newPropSSEResponseWriter()
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream", nil)

		a := &App{sseWriteTimeoutOverride: 10 * time.Second}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter failed")
		}

		expiredHardDeadline := time.Now().Add(-time.Millisecond)
		if w.writeLineUntil([]byte(`{"seq":1}`+"\n"), expiredHardDeadline) {
			t.Fatal("writeLineUntil succeeded past expired hard deadline")
		}
		rw.mu.Lock()
		writes := rw.writeCalls
		rw.mu.Unlock()
		if writes != 0 {
			t.Fatalf("expected 0 writes past expired deadline, got %d", writes)
		}
		if w.isFailed() {
			t.Fatal("declining a write past hardDeadline must not latch w.failed")
		}

		w.Close()
		rw.mu.Lock()
		if len(rw.deadlines) == 0 {
			rw.mu.Unlock()
			t.Fatal("Close did not call SetWriteDeadline")
		}
		closeDeadline := rw.deadlines[len(rw.deadlines)-1]
		rw.mu.Unlock()
		if closeDeadline.After(expiredHardDeadline) {
			t.Fatalf("Close extended past expired hardDeadline: closeDeadline=%s hardDeadline=%s delta=%s",
				closeDeadline.Format(time.RFC3339Nano), expiredHardDeadline.Format(time.RFC3339Nano), closeDeadline.Sub(expiredHardDeadline))
		}
	})

	t.Run("hard deadline expiring during SetWriteDeadline stops writeLineUntil with zero writes", func(t *testing.T) {
		t.Parallel()

		var (
			once      sync.Once
			hookFired atomic.Bool
		)
		rw := &hookedDeadlineResponseWriter{
			propSSEResponseWriter: newPropSSEResponseWriter(),
			onSetWriteDeadline: func(deadline time.Time) error {
				once.Do(func() {
					hookFired.Store(true)
					spinUntilDeadline(deadline)
				})
				return nil
			},
		}
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream", nil)

		a := &App{sseWriteTimeoutOverride: 10 * time.Second}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter failed")
		}

		hardDeadline := time.Now().Add(100 * time.Millisecond)
		if w.writeLineUntil([]byte(`{"seq":1}`+"\n"), hardDeadline) {
			t.Fatal("writeLineUntil succeeded after hardDeadline expired during SetWriteDeadline")
		}
		if !hookFired.Load() {
			t.Fatal("expected SetWriteDeadline hook to fire")
		}
		rw.mu.Lock()
		writes := rw.writeCalls
		rw.mu.Unlock()
		if writes != 0 {
			t.Fatalf("expected 0 writes when hardDeadline expires during SetWriteDeadline, got %d", writes)
		}
		if w.isFailed() {
			t.Fatal("declining a write after hardDeadline expiry during SetWriteDeadline must not latch w.failed")
		}
		w.Close()
	})

	t.Run("human SSE writeBytesBuffered concurrent with StopStreams is race-free", func(t *testing.T) {
		t.Parallel()

		streamsDone, stopStreams := context.WithCancel(context.Background())
		defer stopStreams()

		rw := newBlockingSSEResponseWriter()
		rw.writeErr = errors.New("broken pipe")
		c, _ := gin.CreateTestContext(rw)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/events", nil)

		a := &App{
			streamsDone:             streamsDone,
			sseWriteTimeoutOverride: 5 * time.Second,
		}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter failed")
		}
		defer w.Close()

		stream := &humanEventStream{sse: w}
		writeRes := make(chan bool, 1)
		go func() {
			writeRes <- stream.writeBytes([]byte("event: room.event\ndata: {}\n\n"))
		}()

		// Strictly synchronize StopStreams while Write is in flight.
		select {
		case <-rw.writeEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for human SSE Write to enter")
		}
		stopStreams()
		select {
		case <-w.watchDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for StopStreams watcher")
		}
		close(rw.releaseWrite)

		if <-writeRes {
			t.Fatal("expected writeBytes to fail on writeErr")
		}
		if !w.isFailed() {
			t.Fatal("expected failed latch to be set after writeErr")
		}
	})
}
