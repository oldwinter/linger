package app

import (
	"bufio"
	"context"
	"encoding/json"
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
)

type stubAgentEventStreamReader struct {
	mu         sync.Mutex
	authorized map[string]bool // key: tenantID|actorID|roomID
	watermarks map[string]int64
	roomEvents map[string][]collaboration.AgentStreamRoomEvent
}

func newStubAgentEventStreamReader() *stubAgentEventStreamReader {
	return &stubAgentEventStreamReader{
		authorized: make(map[string]bool),
		watermarks: make(map[string]int64),
		roomEvents: make(map[string][]collaboration.AgentStreamRoomEvent),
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
	tenantID, agentActorID, roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]collaboration.AgentStreamRoomEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.authorized[tenantID+"|"+agentActorID+"|"+roomID] {
		return nil, nil
	}
	var out []collaboration.AgentStreamRoomEvent
	for _, ev := range s.roomEvents[roomID] {
		if ev.TenantID != tenantID || ev.RoomSeq <= afterSeq || ev.RoomSeq > throughSeq {
			continue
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
	// Event 1: message.created with secret & host path -> must be emitted and scrubbed.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID:    "ev_1",
		TenantID:   "tenant_1",
		RoomID:     "room_1",
		RoomSeq:    1,
		EventType:  "message.created",
		ActorID:    "actor_human_1",
		ResourceID: "msg_1",
		Payload:    json.RawMessage(`{"message":{"body":"Read /Users/alice/.env with sk-live-secret123456 and th_agent_secret_token_0123456789"}}`),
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
		Payload:    json.RawMessage(`{"run":{"run_status":"running"}}`),
		OccurredAt: now,
	})
	// Event 3: card.changed -> emitted as confirmation.updated (hits max_events=2 and closes stream).
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID:    "ev_3",
		TenantID:   "tenant_1",
		RoomID:     "room_1",
		RoomSeq:    3,
		EventType:  "card.changed",
		ActorID:    "actor_sponsor_1",
		ResourceID: "msg_card_1",
		Payload:    json.RawMessage(`{"decision_id":"dec_1","status":"approved","summary":"Approved room delete"}`),
		OccurredAt: now,
	})

	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_1", Sequence: 1, TenantID: "tenant_1"})
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_2", Sequence: 2, TenantID: "tenant_1"})
	broker.Publish(realtime.Event{Topic: "room:room_1", Kind: "room.event", ResourceID: "ev_3", Sequence: 3, TenantID: "tenant_1"})

	items := readNDJSONItems(t, resp)
	if len(items) != 2 {
		t.Fatalf("got %d items (%+v), want 2", len(items), items)
	}
	if items[0].Seq != 1 || items[0].Type != "message.created" || items[0].RoomID != "room_1" || items[0].ResourceID != "msg_1" {
		t.Fatalf("unexpected item[0]: %+v", items[0])
	}
	for _, secret := range []string{"/Users/alice", "sk-live-secret123456", "th_agent_secret_token"} {
		if strings.Contains(items[0].Excerpt, secret) {
			t.Fatalf("excerpt leaked %q: %q", secret, items[0].Excerpt)
		}
	}
	if items[1].Seq != 2 || items[1].Type != "confirmation.updated" || items[1].ResourceID != "dec_1" || items[1].Status != "approved" {
		t.Fatalf("unexpected item[1]: %+v", items[1])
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

	// 1. Heartbeat + clean deadline exit.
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
	if heartbeats == 0 {
		t.Fatalf("expected at least 1 heartbeat before timeout exit, got %+v", items)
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
		Payload: json.RawMessage(`{"body":"top secret tenant 2"}`), OccurredAt: now,
	})
	broker.Publish(realtime.Event{Topic: "room:room_t2", Kind: "room.event", ResourceID: "ev_other_tenant", Sequence: 1})

	// Same-tenant non-member room event.
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID: "ev_private", TenantID: "tenant_1", RoomID: "room_private", RoomSeq: 1,
		EventType: "message.created", ActorID: "actor_y", ResourceID: "msg_priv",
		Payload: json.RawMessage(`{"body":"private room message"}`), OccurredAt: now,
	})
	broker.Publish(realtime.Event{Topic: "room:room_private", Kind: "room.event", ResourceID: "ev_private", Sequence: 1, TenantID: "tenant_1"})

	// Tenant-wide work item invalidation must NOT leak to General Agent.
	broker.Publish(realtime.Event{Topic: realtime.TenantTopic("tenant_1"), Kind: realtime.InvalidationKindPrefix + realtime.InvalidateWorkItems, ResourceID: "tenant_1"})

	// Authorized room event MUST arrive as seq=1 and close cleanly (max_events=1).
	reader.appendEvent(collaboration.AgentStreamRoomEvent{
		EventID: "ev_ok", TenantID: "tenant_1", RoomID: "room_allowed", RoomSeq: 1,
		EventType: "message.created", ActorID: "actor_human_1", ResourceID: "msg_ok",
		Payload: json.RawMessage(`{"body":"hello allowed room"}`), OccurredAt: now,
	})
	broker.Publish(realtime.Event{Topic: "room:room_allowed", Kind: "room.event", ResourceID: "ev_ok", Sequence: 1, TenantID: "tenant_1"})

	items := readNDJSONItems(t, resp)
	if len(items) != 1 {
		t.Fatalf("expected exactly 1 authorized item, got %+v", items)
	}
	if items[0].RoomID != "room_allowed" || items[0].ResourceID != "msg_ok" || items[0].Excerpt != "hello allowed room" {
		t.Fatalf("unexpected item emitted: %+v", items[0])
	}
}
