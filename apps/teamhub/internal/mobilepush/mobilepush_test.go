package mobilepush

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakePushStore struct {
	mu      sync.Mutex
	message store.GetMobilePushMessageRow
	targets []store.ListPushTargetsForRoomRow
	cleared []string
}

func (f *fakePushStore) GetMobilePushMessage(context.Context, string) (store.GetMobilePushMessageRow, error) {
	return f.message, nil
}

func (f *fakePushStore) ListPushTargetsForRoom(context.Context, store.ListPushTargetsForRoomParams) ([]store.ListPushTargetsForRoomRow, error) {
	return f.targets, nil
}

func (f *fakePushStore) ClearPairedPhonePushGrant(_ context.Context, arg store.ClearPairedPhonePushGrantParams) error {
	f.mu.Lock()
	f.cleared = append(f.cleared, arg.ID)
	f.mu.Unlock()
	return nil
}

func TestClassify(t *testing.T) {
	const human = "actor_human"
	reply := store.GetMobilePushMessageRow{
		RoomSeq: 10, MessageKind: "conversation", FromAgent: true,
		FromDirectAgent: true, DirectHumanActorID: human,
	}
	phone := store.ListPushTargetsForRoomRow{HumanActorID: human, PushReplies: true, PushDecisions: true, ReadThroughRoomSeq: 9}
	with := func(change func(*store.GetMobilePushMessageRow)) store.GetMobilePushMessageRow {
		facts := reply
		change(&facts)
		return facts
	}
	cases := []struct {
		name   string
		facts  store.GetMobilePushMessageRow
		target store.ListPushTargetsForRoomRow
		want   string
	}{
		{"a direct Agent's reply", reply, phone, KindMessage},
		{"already read", reply, store.ListPushTargetsForRoomRow{HumanActorID: human, PushReplies: true, ReadThroughRoomSeq: 10}, ""},
		{"replies turned off", reply, store.ListPushTargetsForRoomRow{HumanActorID: human, PushDecisions: true}, ""},
		{"another Human's direct chat", with(func(f *store.GetMobilePushMessageRow) { f.DirectHumanActorID = "actor_other" }), phone, ""},
		{"a group message that mentions the Human", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.MentionedActorIds = false, "", []string{human}
		}), phone, KindMessage},
		{"a group message that does not", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID = false, ""
		}), phone, ""},
		{"the Human's own message", with(func(f *store.GetMobilePushMessageRow) { f.FromAgent = false }), phone, ""},
		{"a runtime message", with(func(f *store.GetMobilePushMessageRow) { f.MessageKind = "agent_runtime" }), phone, ""},
		{"a decision", with(func(f *store.GetMobilePushMessageRow) { f.DeciderActorIds = []string{human} }), phone, KindDecision},
		{"a decision, read or not", with(func(f *store.GetMobilePushMessageRow) { f.DeciderActorIds = []string{human} }), store.ListPushTargetsForRoomRow{HumanActorID: human, PushDecisions: true, ReadThroughRoomSeq: 99}, KindDecision},
		{"decisions turned off", with(func(f *store.GetMobilePushMessageRow) { f.DeciderActorIds = []string{human} }), store.ListPushTargetsForRoomRow{HumanActorID: human, PushReplies: true}, ""},
		{"another Human's decision", with(func(f *store.GetMobilePushMessageRow) { f.DeciderActorIds = []string{"actor_other"} }), phone, ""},
	}
	for _, c := range cases {
		if got := Classify(c.facts, c.target); got != c.want {
			t.Errorf("%s: Classify = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestWorkerDispatchesDecisionAndBlockedTerminalNotifications(t *testing.T) {
	var mu sync.Mutex
	var received []sendRequest
	nextStatus := http.StatusAccepted

	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/push/send" {
			http.NotFound(w, r)
			return
		}
		var req sendRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		mu.Lock()
		received = append(received, req)
		status := nextStatus
		mu.Unlock()
		w.WriteHeader(status)
	}))
	defer pushSrv.Close()

	hostID := "0123456789abcdef0123456789abcdef"
	st := &fakePushStore{
		message: store.GetMobilePushMessageRow{
			EventID:         "evt_decision_1",
			TenantID:        "tenant_1",
			RoomID:          "room_1",
			DeciderActorIds: []string{"actor_human"},
		},
		targets: []store.ListPushTargetsForRoomRow{
			{
				ID:             "phone_1",
				AccountID:      "acct_1",
				HumanActorID:   "actor_human",
				PushGrant:      "grant_active_1",
				PushServiceUrl: pushSrv.URL,
				PushReplies:    true,
				PushDecisions:  true,
				PushWhenActive: false,
			},
			{
				ID:             "phone_muted",
				AccountID:      "acct_1",
				HumanActorID:   "actor_human",
				PushGrant:      "grant_muted",
				PushServiceUrl: pushSrv.URL,
				PushReplies:    true,
				PushDecisions:  false,
			},
		},
	}

	present := false
	w := NewWorkerWithStore(st, hostID, pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), func(string, string) bool {
		return present
	})

	// 1. Decision card dispatches immediately to phone_1 only.
	if err := w.Work(context.Background(), &river.Job[Args]{Args: Args{EventID: "evt_decision_1", TenantID: "tenant_1"}}); err != nil {
		t.Fatalf("Work decision: %v", err)
	}
	if len(received) != 1 || received[0].Kind != KindDecision || received[0].Handle.EventID != "evt_decision_1" {
		t.Fatalf("unexpected decision push requests: %+v", received)
	}

	// 2. Blocked herdr-core terminal without a room dispatches KindTerminalBlocked with sanitized handles.
	tw := &TerminalBlockedWorker{parent: w}
	if err := tw.Work(context.Background(), &river.Job[TerminalBlockedArgs]{
		Args: TerminalBlockedArgs{
			TenantID:   "tenant_1",
			TerminalID: "comp_1:main/pane.0",
			Turn:       "blocked",
		},
	}); err != nil {
		t.Fatalf("TerminalBlockedWorker.Work: %v", err)
	}
	if len(received) != 2 {
		t.Fatalf("expected 2 requests, got %d", len(received))
	}
	gotTerm := received[1]
	if gotTerm.Kind != KindTerminalBlocked || gotTerm.Handle.RoomID != "needs_you" || gotTerm.Handle.EventID != "comp_1_main_pane_0" {
		t.Fatalf("unexpected terminal push request: %+v", gotTerm)
	}

	// 3. Presence suppresses push for a room when PushWhenActive is false.
	present = true
	if err := w.NotifyBlockedTerminal(context.Background(), BlockedTerminalEvent{
		TenantID:   "tenant_1",
		RoomID:     "room_1",
		TerminalID: "term_2",
		Turn:       "blocked",
	}); err != nil {
		t.Fatalf("NotifyBlockedTerminal while present: %v", err)
	}
	if len(received) != 2 {
		t.Fatalf("expected push suppressed while user is present in room, got %d requests", len(received))
	}

	// 4. Gone (410) clears the phone's push grant cleanly.
	present = false
	mu.Lock()
	nextStatus = http.StatusGone
	mu.Unlock()
	if err := w.NotifyBlockedTerminal(context.Background(), BlockedTerminalEvent{
		TenantID:   "tenant_1",
		TerminalID: "term_3",
		Turn:       "blocked",
	}); err != nil {
		t.Fatalf("NotifyBlockedTerminal 410: %v", err)
	}
	if len(st.cleared) != 1 || st.cleared[0] != "phone_1" {
		t.Fatalf("expected phone_1 grant cleared on 410, got %v", st.cleared)
	}
}

func TestBlockedTerminalFallsBackToDecisionOnLegacyPushService(t *testing.T) {
	var kinds []string
	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req sendRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		kinds = append(kinds, req.Kind)
		if req.Kind == KindTerminalBlocked {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer pushSrv.Close()

	st := &fakePushStore{
		targets: []store.ListPushTargetsForRoomRow{{
			ID:             "phone_1",
			AccountID:      "acct_1",
			HumanActorID:   "actor_human",
			PushGrant:      "grant_1",
			PushServiceUrl: pushSrv.URL,
			PushDecisions:  true,
		}},
	}
	w := NewWorkerWithStore(st, "0123456789abcdef0123456789abcdef", pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	if err := w.NotifyBlockedTerminal(context.Background(), BlockedTerminalEvent{
		TenantID:   "tenant_1",
		TerminalID: "term_legacy",
		Turn:       "blocked",
	}); err != nil {
		t.Fatalf("NotifyBlockedTerminal fallback: %v", err)
	}
	if len(kinds) != 2 || kinds[0] != KindTerminalBlocked || kinds[1] != KindDecision {
		t.Fatalf("expected fallback [%s, %s], got %v", KindTerminalBlocked, KindDecision, kinds)
	}
}
