package corebridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
)

func TestCoreBridgeRetractedQuoteDemoAndEvents(t *testing.T) {
	t.Parallel()
	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "ios", DemoMode: true})
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()

	quoteText := "> Deal Modeler:\n> Pricing rollout sheet is reconciled."
	setDraftReq, _ := json.Marshal(ActionRequest{
		Type: "rooms.setDraft",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":     "room_acme",
			"text":        quoteText + "\n\nKeep my review comment",
			"reply_to_id": "msg_acme_1",
			"inline_quotes": []map[string]string{{
				"message_id": "msg_acme_1",
				"text":       quoteText,
			}},
		}),
	})
	raw, err := rt.Dispatch(setDraftReq)
	if err != nil {
		t.Fatalf("rooms.setDraft failed: %v (%s)", err, raw)
	}

	retractReq, _ := json.Marshal(ActionRequest{
		Type: "rooms.retractMessage",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":    "room_acme",
			"message_id": "msg_acme_1",
		}),
	})
	raw, err = rt.Dispatch(retractReq)
	if err != nil {
		t.Fatalf("rooms.retractMessage failed: %v (%s)", err, raw)
	}
	var retractResp struct {
		OK   bool                     `json:"ok"`
		Data RetractedMessageEventDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &retractResp); err != nil || !retractResp.OK {
		t.Fatalf("unexpected retract response: %s (%v)", raw, err)
	}
	if !retractResp.Data.DraftCleared || !retractResp.Data.DraftReplyCleared || retractResp.Data.DraftText != "Keep my review comment" || retractResp.Data.TimelineRemovedCount != 1 {
		t.Fatalf("unexpected retract DTO: %+v", retractResp.Data)
	}

	// RoomDetailScopeDTO must reflect cleaned draft, empty reply_to_id, scrubbed timeline, and tombstone ID.
	snapReq, _ := json.Marshal(SnapshotRequest{Scopes: []string{"room:room_acme"}})
	snapRaw, err := rt.Snapshot(snapReq)
	if err != nil {
		t.Fatal(err)
	}
	var snapResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Room RoomDetailScopeDTO `json:"room:room_acme"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snapRaw, &snapResp); err != nil || !snapResp.OK {
		t.Fatalf("snapshot parse failed: %s (%v)", snapRaw, err)
	}
	if snapResp.Data.Room.Draft != "Keep my review comment" || snapResp.Data.Room.DraftReplyToID != "" {
		t.Fatalf("unexpected room detail draft: %+v", snapResp.Data.Room)
	}
	if len(snapResp.Data.Room.RetractedMessageIDs) != 1 || snapResp.Data.Room.RetractedMessageIDs[0] != "msg_acme_1" {
		t.Fatalf("expected retracted_message_ids=[msg_acme_1], got %v", snapResp.Data.Room.RetractedMessageIDs)
	}
	for _, m := range snapResp.Data.Room.Messages {
		if m.ID == "msg_acme_1" {
			t.Fatalf("retracted message still present in room detail snapshot")
		}
	}

	// Verify EventEnvelope("message.retracted") was emitted to HostBridge.
	host.mu.Lock()
	foundRetractedEvent := false
	for _, env := range host.events {
		if env.Type == "message.retracted" {
			foundRetractedEvent = true
			break
		}
	}
	host.mu.Unlock()
	if !foundRetractedEvent {
		t.Fatal("expected message.retracted event envelope to be emitted")
	}
}

func TestCoreBridgeRetractedPinsAndPureQuoteSendRejection(t *testing.T) {
	t.Parallel()
	host := newFakeHostBridge()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			<-r.Context().Done()
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			_, _ = w.Write([]byte(`{"account":{"id":"acct_1","email":"a@example.com"},"actors":[{"id":"act_1","tenant_id":"ten_1","kind":"human","display_name":"Alex"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
			_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Team"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms":
			_, _ = w.Write([]byte(`{"items":[{"id":"room_1","tenant_id":"ten_1","kind":"group","name":"Alpha"}],"page":{"has_more":false}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_1/pins":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{"message": api.Message{ID: "msg_keep", RoomID: "room_1", RawMessage: "Pinned keep"}},
					{"message": api.Message{ID: "msg_gone", RoomID: "room_1", RawMessage: "Pinned gone"}},
				},
			})
		default:
			_, _ = w.Write([]byte(`{"items":[],"page":{"has_more":false}}`))
		}
	}))
	defer srv.Close()

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, "tok_1", "", true); err != nil {
		t.Fatal(err)
	}

	// Retract msg_gone via CoreBridge.
	retractReq, _ := json.Marshal(ActionRequest{
		Type: "rooms.retractMessage",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":    "room_1",
			"message_id": "msg_gone",
		}),
	})
	if raw, err := rt.Dispatch(retractReq); err != nil {
		t.Fatalf("rooms.retractMessage failed: %v (%s)", err, raw)
	}

	// rooms.listPins must filter out tombstoned msg_gone even if server still returned it transiently.
	pinsReq, _ := json.Marshal(ActionRequest{
		Type:    "rooms.listPins",
		Payload: mustMarshalJSON(t, map[string]any{"room_id": "room_1"}),
	})
	pinsRaw, err := rt.Dispatch(pinsReq)
	if err != nil {
		t.Fatalf("rooms.listPins failed: %v (%s)", err, pinsRaw)
	}
	if strings.Contains(string(pinsRaw), "msg_gone") || !strings.Contains(string(pinsRaw), "msg_keep") {
		t.Fatalf("expected msg_gone scrubbed from rooms.listPins, got %s", pinsRaw)
	}

	// rooms.sendMessage with pure-quote referencing retracted msg_gone must fail with QUOTED_MESSAGE_WITHDRAWN.
	sendReq, _ := json.Marshal(ActionRequest{
		Type: "rooms.sendMessage",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":     "room_1",
			"text":        "> Pinned gone",
			"reply_to_id": "msg_gone",
			"inline_quotes": []map[string]string{{
				"message_id": "msg_gone",
				"text":       "> Pinned gone",
			}},
		}),
	})
	sendRaw, sendErr := rt.Dispatch(sendReq)
	if sendErr == nil {
		t.Fatalf("expected pure-quote send to fail, got %s", sendRaw)
	}
	var resp ActionResponse
	if err := json.Unmarshal(sendRaw, &resp); err != nil || resp.Code != "QUOTED_MESSAGE_WITHDRAWN" {
		t.Fatalf("expected QUOTED_MESSAGE_WITHDRAWN, got %s (%v)", sendRaw, err)
	}
}

type reentryRetractHostBridge struct {
	*fakeHostBridge
	mu           sync.Mutex
	onEventExtra func(ev EventEnvelope)
}

func (h *reentryRetractHostBridge) OnEvent(eventJSON []byte) {
	h.fakeHostBridge.OnEvent(eventJSON)
	var ev EventEnvelope
	if json.Unmarshal(eventJSON, &ev) != nil {
		return
	}
	h.mu.Lock()
	fn := h.onEventExtra
	h.mu.Unlock()
	if fn != nil {
		fn(ev)
	}
}

func TestCoreBridgeRetractMessageSynchronousReentryFromOnEventNoDeadlock(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			<-r.Context().Done()
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			_, _ = w.Write([]byte(`{"account":{"id":"acct_1","email":"a@example.com"},"actors":[{"id":"act_1","tenant_id":"ten_1","kind":"human","display_name":"Alex"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
			_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Team"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms":
			_, _ = w.Write([]byte(`{"items":[{"id":"room_1","tenant_id":"ten_1","kind":"group","name":"Alpha"}],"page":{"has_more":false}}`))
		default:
			_, _ = w.Write([]byte(`{"items":[],"page":{"has_more":false}}`))
		}
	}))
	defer srv.Close()

	host := &reentryRetractHostBridge{fakeHostBridge: newFakeHostBridge()}
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	stopped := false
	defer func() {
		if !stopped {
			_ = rt.Stop()
		}
	}()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, "tok_1", "", true); err != nil {
		t.Fatal(err)
	}

	var (
		reenterOnce sync.Once
		orderMu     sync.Mutex
		retracted   [][]string
		innerErr    error
		innerRaw    []byte
	)
	host.mu.Lock()
	host.onEventExtra = func(ev EventEnvelope) {
		if ev.Type != "message.retracted" {
			return
		}
		rawData, _ := json.Marshal(ev.Data)
		var dto RetractedMessageEventDTO
		if json.Unmarshal(rawData, &dto) != nil {
			return
		}
		orderMu.Lock()
		retracted = append(retracted, append([]string(nil), dto.MessageIDs...))
		orderMu.Unlock()
		for _, id := range dto.MessageIDs {
			if id == "msg_a" {
				reenterOnce.Do(func() {
					reqB, _ := json.Marshal(ActionRequest{
						Type: "rooms.retractMessage",
						Payload: mustMarshalJSON(t, map[string]any{
							"room_id":    "room_1",
							"message_id": "msg_b",
						}),
					})
					innerRaw, innerErr = rt.Dispatch(reqB)
				})
			}
		}
	}
	host.mu.Unlock()

	reqA, _ := json.Marshal(ActionRequest{
		Type: "rooms.retractMessage",
		Payload: mustMarshalJSON(t, map[string]any{
			"room_id":    "room_1",
			"message_id": "msg_a",
		}),
	})
	type dispatchResult struct {
		raw []byte
		err error
	}
	done := make(chan dispatchResult, 1)
	go func() {
		raw, dErr := rt.Dispatch(reqA)
		done <- dispatchResult{raw: raw, err: dErr}
	}()

	select {
	case res := <-done:
		if res.err != nil {
			t.Fatalf("outer rooms.retractMessage(msg_a) failed: %v (%s)", res.err, res.raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock: outer rooms.retractMessage(msg_a) hung across synchronous HostBridge.OnEvent reentry")
	}
	if innerErr != nil {
		t.Fatalf("inner synchronous rooms.retractMessage(msg_b) failed: %v (%s)", innerErr, innerRaw)
	}

	orderMu.Lock()
	gotOrder := append([][]string(nil), retracted...)
	orderMu.Unlock()
	if len(gotOrder) != 2 || len(gotOrder[0]) != 1 || gotOrder[0][0] != "msg_a" || len(gotOrder[1]) != 1 || gotOrder[1][0] != "msg_b" {
		t.Fatalf("expected FIFO message.retracted events [[msg_a] [msg_b]], got %+v", gotOrder)
	}

	stopDone := make(chan error, 1)
	go func() {
		stopDone <- rt.Stop()
	}()
	select {
	case stopErr := <-stopDone:
		stopped = true
		if stopErr != nil {
			t.Fatalf("Runtime.Stop failed: %v", stopErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock: Runtime.Stop hung after synchronous OnEvent retraction reentry")
	}
}

func mustMarshalJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

type reentryHostPrefsBridge struct {
	*fakeHostBridge
	hookMu        sync.Mutex
	onPrefsDelete func(key string)
	onPrefsSet    func(key string)
}

func (b *reentryHostPrefsBridge) CallHost(reqJSON []byte) ([]byte, error) {
	var req HostCallRequest
	if err := json.Unmarshal(reqJSON, &req); err != nil {
		return nil, err
	}
	switch req.Op {
	case "prefs.get":
		key, _ := req.Args["key"].(string)
		b.fakeHostBridge.mu.Lock()
		b.fakeHostBridge.ops = append(b.fakeHostBridge.ops, req.Op)
		val, found := b.fakeHostBridge.prefs[key]
		b.fakeHostBridge.mu.Unlock()
		payload := map[string]any{"found": found}
		if found {
			payload["value"] = json.RawMessage(val)
		}
		raw, _ := json.Marshal(payload)
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true, Data: raw})
	case "prefs.set":
		key, _ := req.Args["key"].(string)
		valRaw, _ := json.Marshal(req.Args["value"])
		b.hookMu.Lock()
		fn := b.onPrefsSet
		b.hookMu.Unlock()
		if fn != nil {
			fn(key)
		}
		b.fakeHostBridge.mu.Lock()
		b.fakeHostBridge.ops = append(b.fakeHostBridge.ops, req.Op)
		b.fakeHostBridge.prefs[key] = valRaw
		b.fakeHostBridge.mu.Unlock()
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true})
	case "prefs.delete":
		key, _ := req.Args["key"].(string)
		b.hookMu.Lock()
		fn := b.onPrefsDelete
		b.hookMu.Unlock()
		if fn != nil {
			fn(key)
		}
		b.fakeHostBridge.mu.Lock()
		b.fakeHostBridge.ops = append(b.fakeHostBridge.ops, req.Op)
		delete(b.fakeHostBridge.prefs, key)
		b.fakeHostBridge.mu.Unlock()
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true})
	default:
		return b.fakeHostBridge.CallHost(reqJSON)
	}
}

func TestCoreBridgeHostPrefsDeleteOnQuote401ReentryNoDeadlock(t *testing.T) {
	t.Parallel()

	var armed atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			<-r.Context().Done()
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			_, _ = w.Write([]byte(`{"account":{"id":"acct_1","email":"a@example.com"},"actors":[{"id":"act_1","tenant_id":"ten_1","kind":"human","display_name":"Alex"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
			_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Team"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms":
			_, _ = w.Write([]byte(`{"items":[{"id":"room_1","tenant_id":"ten_1","kind":"group","name":"Alpha"}],"page":{"has_more":false}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_1/messages/msg_q_cb401":
			armed.Store(true)
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token revoked"}}`))
		default:
			_, _ = w.Write([]byte(`{"items":[],"page":{"has_more":false}}`))
		}
	}))
	defer srv.Close()

	host := &reentryHostPrefsBridge{fakeHostBridge: newFakeHostBridge()}
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android", UseHostPrefs: true})
	rt, err := Start(cfg, host)
	if err != nil {
		t.Fatal(err)
	}
	stopped := false
	defer func() {
		if !stopped {
			_ = rt.Stop()
		}
	}()

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if err := rt.store.ConfigurePreviewHost(ctx, srv.URL, "tok_1", "", true); err != nil {
		t.Fatal(err)
	}

	// Queue an offline message with an inline quote whose preflight GET will 401.
	rt.store.SetOnline(false)
	q := state.InlineQuote{MessageID: "msg_q_cb401", Text: "> Alice:\n> Q_CB401", SourceText: "> Alice:\n> Q_CB401"}
	if _, err := rt.store.SendMessageWithOptions(ctx, "room_1", q.Text+"\n\nkeep cb401", nil, nil, state.SendMessageOptions{
		InlineQuotes: []state.InlineQuote{q},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}

	var (
		deleteSeen   atomic.Bool
		setHostsSeen atomic.Bool
		reenterOnce  sync.Once
		reenterDone  atomic.Bool
		reenterErr   error
		snapErr      error
		reenterCh    = make(chan struct{})
	)
	reenter := func() {
		_ = rt.store.ReplaySession(ctx)
		snapReq, _ := json.Marshal(SnapshotRequest{Scopes: []string{"app"}})
		if _, err := rt.Snapshot(snapReq); err != nil && snapErr == nil {
			snapErr = err
		}
		reenterOnce.Do(func() {
			_, reenterErr = rt.store.DrainMessageOutbox(ctx)
			reenterDone.Store(true)
			close(reenterCh)
		})
	}
	host.hookMu.Lock()
	host.onPrefsDelete = func(key string) {
		if armed.Load() && strings.HasPrefix(key, "linger.workspace.v1.") {
			deleteSeen.Store(true)
			reenter()
		}
	}
	host.onPrefsSet = func(key string) {
		if armed.Load() && key == "linger.hosts.v1" {
			setHostsSeen.Store(true)
			reenter()
		}
	}
	host.hookMu.Unlock()

	rt.store.SetOnline(true)

	select {
	case <-reenterCh:
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock: CoreBridge UseHostPrefs prefs.delete/prefs.set hung on synchronous reentry during quote 401")
	}

	// Wait briefly for both prefs.delete and prefs.set to finish on the auto-drain goroutine.
	deadline := time.Now().Add(5 * time.Second)
	for !(deleteSeen.Load() && setHostsSeen.Load() && rt.store.Snapshot().Phase == state.PhaseExpired) {
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	if !deleteSeen.Load() || !setHostsSeen.Load() {
		t.Fatalf("expected both prefs.delete and prefs.set via HostBridge, got delete=%v set=%v", deleteSeen.Load(), setHostsSeen.Load())
	}
	if !reenterDone.Load() || reenterErr != nil || snapErr != nil {
		t.Fatalf("expected clean synchronous reentry, got done=%v reenterErr=%v snapErr=%v", reenterDone.Load(), reenterErr, snapErr)
	}
	if rt.store.Snapshot().Phase != state.PhaseExpired {
		t.Fatalf("expected PhaseExpired, got %v", rt.store.Snapshot().Phase)
	}

	stopDone := make(chan error, 1)
	go func() {
		stopDone <- rt.Stop()
	}()
	select {
	case stopErr := <-stopDone:
		stopped = true
		if stopErr != nil {
			t.Fatalf("Runtime.Stop failed: %v", stopErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock: Runtime.Stop hung after UseHostPrefs quote 401 reentry")
	}
}
