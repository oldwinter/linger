package mobilepush

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakePushStore struct {
	mu       sync.Mutex
	message  store.GetMobilePushMessageRow
	targets  []store.ListPushTargetsForRoomRow
	cleared  []string
	clearErr func(phoneID string) error
}

func (f *fakePushStore) GetMobilePushMessage(context.Context, string) (store.GetMobilePushMessageRow, error) {
	return f.message, nil
}

func (f *fakePushStore) GetMobilePushFailedRun(context.Context, string) (store.GetMobilePushFailedRunRow, error) {
	return store.GetMobilePushFailedRunRow{}, nil
}

func (f *fakePushStore) ListPushTargetsForRoom(context.Context, store.ListPushTargetsForRoomParams) ([]store.ListPushTargetsForRoomRow, error) {
	return f.targets, nil
}

func (f *fakePushStore) ClearPairedPhonePushGrant(_ context.Context, arg store.ClearPairedPhonePushGrantParams) error {
	f.mu.Lock()
	fn := f.clearErr
	f.mu.Unlock()
	if fn != nil {
		if err := fn(arg.ID); err != nil {
			return err
		}
	}
	f.mu.Lock()
	f.cleared = append(f.cleared, arg.ID)
	f.mu.Unlock()
	return nil
}

func (f *fakePushStore) GetBrowserTakeoverAlertRoom(context.Context, string) (store.GetBrowserTakeoverAlertRoomRow, error) {
	return store.GetBrowserTakeoverAlertRoomRow{}, nil
}

func (f *fakePushStore) ListBrowserTakeoverRuns(context.Context, store.ListBrowserTakeoverRunsParams) ([]store.ListBrowserTakeoverRunsRow, error) {
	return nil, nil
}

func TestClassify(t *testing.T) {
	const human = "actor_human"
	reply := store.GetMobilePushMessageRow{
		RoomSeq: 10, MessageKind: "conversation", FromAgent: true,
		FromDirectAgent: true, DirectHumanActorID: human,
	}
	phone := store.ListPushTargetsForRoomRow{
		HumanActorID: human, PushReplies: true, PushDecisions: true,
		PushGroupMode: "mentions", ReadThroughRoomSeq: 9,
	}
	with := func(change func(*store.GetMobilePushMessageRow)) store.GetMobilePushMessageRow {
		facts := reply
		change(&facts)
		return facts
	}
	withPhone := func(change func(*store.ListPushTargetsForRoomRow)) store.ListPushTargetsForRoomRow {
		target := phone
		change(&target)
		return target
	}
	groupBase := func() store.GetMobilePushMessageRow {
		return with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID = false, ""
		})
	}
	cases := []struct {
		name   string
		facts  store.GetMobilePushMessageRow
		target store.ListPushTargetsForRoomRow
		want   string
	}{
		{"a direct Agent's reply", reply, phone, KindMessage},
		{"direct chat ignores group none mode", reply, withPhone(func(p *store.ListPushTargetsForRoomRow) { p.PushGroupMode = "none" }), KindMessage},
		{"direct chat ignores room mute", reply, withPhone(func(p *store.ListPushTargetsForRoomRow) { p.RoomPushMode = "mute" }), KindMessage},
		{"already read", reply, withPhone(func(p *store.ListPushTargetsForRoomRow) { p.ReadThroughRoomSeq = 10 }), ""},
		{"replies turned off", reply, store.ListPushTargetsForRoomRow{HumanActorID: human, PushDecisions: true}, ""},
		{"another Human's direct chat", with(func(f *store.GetMobilePushMessageRow) { f.DirectHumanActorID = "actor_other" }), phone, ""},
		{"continuing direct message skipped", with(func(f *store.GetMobilePushMessageRow) { f.Continues = true }), phone, ""},
		{"continuing group mention skipped", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.MentionedActorIds, f.Continues = false, "", []string{human}, true
		}), phone, ""},
		{"a group message that mentions the Human", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.MentionedActorIds = false, "", []string{human}
		}), phone, KindMessage},
		{"a group message replying to the Human", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.RepliedActorIds = false, "", []string{human}
		}), phone, KindMessage},
		{"a group message that does not mention or reply under mentions mode", groupBase(), phone, ""},
		{"empty global mode defaults to mentions", groupBase(), withPhone(func(p *store.ListPushTargetsForRoomRow) { p.PushGroupMode = "" }), ""},
		{"group message alerts under global all mode", groupBase(), withPhone(func(p *store.ListPushTargetsForRoomRow) { p.PushGroupMode = "all" }), KindMessage},
		{"group mention muted under global none mode", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.MentionedActorIds = false, "", []string{human}
		}), withPhone(func(p *store.ListPushTargetsForRoomRow) { p.PushGroupMode = "none" }), ""},
		{"per-room all overrides global mentions", groupBase(), withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "mentions"
			p.RoomPushMode = "all"
		}), KindMessage},
		{"per-room all overrides global none", groupBase(), withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "none"
			p.RoomPushMode = "all"
		}), KindMessage},
		{"per-room mentions overrides global none for reply", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.RepliedActorIds = false, "", []string{human}
		}), withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "none"
			p.RoomPushMode = "mentions"
		}), KindMessage},
		{"per-room mute overrides global all even on mention", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.MentionedActorIds = false, "", []string{human}
		}), withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "all"
			p.RoomPushMode = "mute"
		}), ""},
		{"the Human's own message", with(func(f *store.GetMobilePushMessageRow) { f.FromAgent = false }), phone, ""},
		{"a runtime message", with(func(f *store.GetMobilePushMessageRow) { f.MessageKind = "agent_runtime" }), phone, ""},
		{"a decision", with(func(f *store.GetMobilePushMessageRow) { f.HasDecision, f.DeciderActorIds = true, []string{human} }), phone, KindDecision},
		{"a filtered or settled decision card never falls through to reply push", with(func(f *store.GetMobilePushMessageRow) {
			f.HasDecision, f.DeciderActorIds = true, nil
		}), phone, ""},
		{"a blocking search_key decision alerts", with(func(f *store.GetMobilePushMessageRow) {
			f.HasDecision, f.DeciderActorIds = true, []string{human}
		}), phone, KindDecision},
		{"a meeting notes message whose summary already settled ready is suppressed", with(func(f *store.GetMobilePushMessageRow) {
			f.MeetingSummaryReady = true
		}), phone, ""},
		{"a decision bypasses per-room mute and global none", with(func(f *store.GetMobilePushMessageRow) {
			f.FromDirectAgent, f.DirectHumanActorID, f.DeciderActorIds = false, "", []string{human}
		}), withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "none"
			p.RoomPushMode = "mute"
		}), KindDecision},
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

func TestWorkerPartialRetryDeduplicationAcrossMultiDeviceAndCascadingFailures(t *testing.T) {
	t.Parallel()

	t.Run("2-phone partial failure skips delivered phone on retry and purges on completion", func(t *testing.T) {
		t.Parallel()

		var mu sync.Mutex
		sendsByGrant := map[string]int{}
		statusByGrant := map[string]int{
			"grant_1": http.StatusAccepted,
			"grant_2": http.StatusInternalServerError,
		}
		pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req sendRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			sendsByGrant[req.Grant]++
			status := statusByGrant[req.Grant]
			mu.Unlock()
			w.WriteHeader(status)
		}))
		defer pushSrv.Close()

		st := &fakePushStore{
			message: store.GetMobilePushMessageRow{
				EventID:         "evt_dec_2phone",
				TenantID:        "tenant_1",
				RoomID:          "room_1",
				DeciderActorIds: []string{"actor_human"},
			},
			targets: []store.ListPushTargetsForRoomRow{
				{ID: "phone_1", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_1", PushServiceUrl: pushSrv.URL, PushDecisions: true},
				{ID: "phone_2", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_2", PushServiceUrl: pushSrv.URL, PushDecisions: true},
			},
		}
		w := NewWorkerWithStore(st, "0123456789abcdef0123456789abcdef", pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
		job := &river.Job[Args]{
			JobRow: &rivertype.JobRow{ID: 101},
			Args:   Args{EventID: "evt_dec_2phone", TenantID: "tenant_1"},
		}

		// Attempt 1: phone_1 succeeds, phone_2 fails transiently -> job errors.
		if err := w.Work(t.Context(), job); err == nil {
			t.Fatal("expected attempt 1 to fail due to phone_2 500")
		}
		if sendsByGrant["grant_1"] != 1 || sendsByGrant["grant_2"] != 1 {
			t.Fatalf("attempt 1 sends = %+v, want {grant_1:1, grant_2:1}", sendsByGrant)
		}

		// Attempt 2: phone_2 recovers -> phone_1 is skipped, phone_2 succeeds, round state purged.
		mu.Lock()
		statusByGrant["grant_2"] = http.StatusAccepted
		mu.Unlock()
		if err := w.Work(t.Context(), job); err != nil {
			t.Fatalf("attempt 2 unexpected error: %v", err)
		}
		if sendsByGrant["grant_1"] != 1 || sendsByGrant["grant_2"] != 2 {
			t.Fatalf("after attempt 2 sends = %+v, want {grant_1:1, grant_2:2}", sendsByGrant)
		}
		w.retryDedupMu.Lock()
		remaining := len(w.retryDelivered)
		w.retryDedupMu.Unlock()
		if remaining != 0 {
			t.Fatalf("retryDelivered should be purged on completion, got %d entries", remaining)
		}
	})

	t.Run("3-phone cascading failures preserve delivered set across 3 attempts", func(t *testing.T) {
		t.Parallel()

		var mu sync.Mutex
		sendsByGrant := map[string]int{}
		statusByGrant := map[string]int{
			"grant_1": http.StatusAccepted,
			"grant_2": http.StatusServiceUnavailable,
			"grant_3": http.StatusServiceUnavailable,
		}
		pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req sendRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			sendsByGrant[req.Grant]++
			status := statusByGrant[req.Grant]
			mu.Unlock()
			w.WriteHeader(status)
		}))
		defer pushSrv.Close()

		st := &fakePushStore{
			message: store.GetMobilePushMessageRow{
				EventID:         "evt_dec_3phone",
				TenantID:        "tenant_1",
				RoomID:          "room_1",
				DeciderActorIds: []string{"actor_human"},
			},
			targets: []store.ListPushTargetsForRoomRow{
				{ID: "phone_1", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_1", PushServiceUrl: pushSrv.URL, PushDecisions: true},
				{ID: "phone_2", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_2", PushServiceUrl: pushSrv.URL, PushDecisions: true},
				{ID: "phone_3", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_3", PushServiceUrl: pushSrv.URL, PushDecisions: true},
			},
		}
		w := NewWorkerWithStore(st, "0123456789abcdef0123456789abcdef", pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
		job := &river.Job[Args]{
			JobRow: &rivertype.JobRow{ID: 202},
			Args:   Args{EventID: "evt_dec_3phone", TenantID: "tenant_1"},
		}

		// Attempt 1: phone_1 succeeds; phone_2 and phone_3 fail.
		if err := w.Work(t.Context(), job); err == nil {
			t.Fatal("expected attempt 1 failure")
		}
		// Attempt 2: phone_2 recovers (429 rate-limited is terminal too); phone_3 still fails.
		mu.Lock()
		statusByGrant["grant_2"] = http.StatusTooManyRequests
		mu.Unlock()
		if err := w.Work(t.Context(), job); err == nil {
			t.Fatal("expected attempt 2 failure")
		}
		// Attempt 3: phone_3 recovers -> both phone_1 and phone_2 skipped.
		mu.Lock()
		statusByGrant["grant_3"] = http.StatusAccepted
		mu.Unlock()
		if err := w.Work(t.Context(), job); err != nil {
			t.Fatalf("attempt 3 unexpected error: %v", err)
		}
		if sendsByGrant["grant_1"] != 1 || sendsByGrant["grant_2"] != 2 || sendsByGrant["grant_3"] != 3 {
			t.Fatalf("cascading sends = %+v, want {grant_1:1, grant_2:2, grant_3:3}", sendsByGrant)
		}
		w.retryDedupMu.Lock()
		remaining := len(w.retryDelivered)
		w.retryDedupMu.Unlock()
		if remaining != 0 {
			t.Fatalf("retryDelivered not purged after cascading completion: %d", remaining)
		}
	})

	t.Run("410 Gone grant-clear DB failure retries that phone until clear succeeds", func(t *testing.T) {
		t.Parallel()

		var mu sync.Mutex
		sendsByGrant := map[string]int{}
		statusByGrant := map[string]int{
			"grant_1": http.StatusAccepted,
			"grant_2": http.StatusGone,
			"grant_3": http.StatusBadGateway,
		}
		pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req sendRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			sendsByGrant[req.Grant]++
			status := statusByGrant[req.Grant]
			mu.Unlock()
			w.WriteHeader(status)
		}))
		defer pushSrv.Close()

		clearAttempts := 0
		st := &fakePushStore{
			message: store.GetMobilePushMessageRow{
				EventID:         "evt_dec_410",
				TenantID:        "tenant_1",
				RoomID:          "room_1",
				DeciderActorIds: []string{"actor_human"},
			},
			targets: []store.ListPushTargetsForRoomRow{
				{ID: "phone_1", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_1", PushServiceUrl: pushSrv.URL, PushDecisions: true},
				{ID: "phone_2", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_2", PushServiceUrl: pushSrv.URL, PushDecisions: true},
				{ID: "phone_3", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_3", PushServiceUrl: pushSrv.URL, PushDecisions: true},
			},
			clearErr: func(phoneID string) error {
				if phoneID == "phone_2" {
					clearAttempts++
					if clearAttempts == 1 {
						return errors.New("db timeout clearing push grant")
					}
				}
				return nil
			},
		}
		w := NewWorkerWithStore(st, "0123456789abcdef0123456789abcdef", pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
		job := &river.Job[Args]{
			JobRow: &rivertype.JobRow{ID: 303},
			Args:   Args{EventID: "evt_dec_410", TenantID: "tenant_1"},
		}

		// Attempt 1: phone_1 delivered, phone_2 got 410 but DB clear failed (must NOT mark done), phone_3 got 502.
		if err := w.Work(t.Context(), job); err == nil {
			t.Fatal("expected attempt 1 failure")
		}
		// Attempt 2: phone_1 skipped; phone_2 retried -> 410 DB clear succeeds (now marked done); phone_3 still 502.
		if err := w.Work(t.Context(), job); err == nil {
			t.Fatal("expected attempt 2 failure (phone_3 still 502)")
		}
		// Attempt 3: phone_1 AND phone_2 skipped; phone_3 recovers -> round completes cleanly.
		mu.Lock()
		statusByGrant["grant_3"] = http.StatusAccepted
		mu.Unlock()
		if err := w.Work(t.Context(), job); err != nil {
			t.Fatalf("attempt 3 unexpected error: %v", err)
		}
		if sendsByGrant["grant_1"] != 1 || sendsByGrant["grant_2"] != 2 || sendsByGrant["grant_3"] != 3 {
			t.Fatalf("410 clear retry sends = %+v, want {grant_1:1, grant_2:2, grant_3:3}", sendsByGrant)
		}
		if len(st.cleared) != 1 || st.cleared[0] != "phone_2" {
			t.Fatalf("cleared grants = %v, want [phone_2]", st.cleared)
		}
	})
}

func TestTerminalBlockedPartialRetryDeduplication(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	sendsByGrant := map[string]int{}
	statusByGrant := map[string]int{
		"grant_1": http.StatusAccepted,
		"grant_2": http.StatusServiceUnavailable,
	}
	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req sendRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		sendsByGrant[req.Grant]++
		status := statusByGrant[req.Grant]
		mu.Unlock()
		w.WriteHeader(status)
	}))
	defer pushSrv.Close()

	st := &fakePushStore{
		targets: []store.ListPushTargetsForRoomRow{
			{ID: "phone_1", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_1", PushServiceUrl: pushSrv.URL, PushDecisions: true},
			{ID: "phone_2", AccountID: "acct_1", HumanActorID: "actor_human", PushGrant: "grant_2", PushServiceUrl: pushSrv.URL, PushDecisions: true},
		},
	}
	w := NewWorkerWithStore(st, "0123456789abcdef0123456789abcdef", pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	tw := &TerminalBlockedWorker{parent: w}

	// 1. TerminalBlockedWorker.Work with River job ID > 0 deduplicates partial retry.
	job := &river.Job[TerminalBlockedArgs]{
		JobRow: &rivertype.JobRow{ID: 404},
		Args: TerminalBlockedArgs{
			TenantID:   "tenant_1",
			TerminalID: "term_job",
			Turn:       "blocked",
		},
	}
	if err := tw.Work(t.Context(), job); err == nil {
		t.Fatal("expected attempt 1 failure for phone_2")
	}
	mu.Lock()
	statusByGrant["grant_2"] = http.StatusAccepted
	mu.Unlock()
	if err := tw.Work(t.Context(), job); err != nil {
		t.Fatalf("attempt 2 unexpected error: %v", err)
	}
	if sendsByGrant["grant_1"] != 1 || sendsByGrant["grant_2"] != 2 {
		t.Fatalf("TerminalBlockedWorker sends = %+v, want {grant_1:1, grant_2:2}", sendsByGrant)
	}

	// 2. Direct NotifyBlockedTerminal (fallback round key) deduplicates partial retry
	//    and purges on success so a later legitimate trigger delivers to all phones again.
	mu.Lock()
	sendsByGrant = map[string]int{}
	statusByGrant["grant_1"] = http.StatusAccepted
	statusByGrant["grant_2"] = http.StatusBadGateway
	mu.Unlock()

	ev := BlockedTerminalEvent{
		TenantID:   "tenant_1",
		TerminalID: "term_direct",
		Turn:       "blocked",
	}
	if err := w.NotifyBlockedTerminal(t.Context(), ev); err == nil {
		t.Fatal("expected NotifyBlockedTerminal attempt 1 failure")
	}
	mu.Lock()
	statusByGrant["grant_2"] = http.StatusAccepted
	mu.Unlock()
	if err := w.NotifyBlockedTerminal(t.Context(), ev); err != nil {
		t.Fatalf("NotifyBlockedTerminal attempt 2 error: %v", err)
	}
	if sendsByGrant["grant_1"] != 1 || sendsByGrant["grant_2"] != 2 {
		t.Fatalf("NotifyBlockedTerminal retry sends = %+v, want {grant_1:1, grant_2:2}", sendsByGrant)
	}

	// Subsequent legitimate trigger after completion must deliver to both phones again.
	if err := w.NotifyBlockedTerminal(t.Context(), ev); err != nil {
		t.Fatalf("NotifyBlockedTerminal repeat trigger error: %v", err)
	}
	if sendsByGrant["grant_1"] != 2 || sendsByGrant["grant_2"] != 3 {
		t.Fatalf("NotifyBlockedTerminal repeat sends = %+v, want {grant_1:2, grant_2:3}", sendsByGrant)
	}
}

func TestRetryDedupCacheBoundsTTLAndConcurrency(t *testing.T) {
	t.Parallel()

	// Zero-value Worker must never panic.
	var zeroWorker Worker
	base := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	if snap := zeroWorker.retryDeliveredSnapshot("missing", base); snap != nil {
		t.Fatalf("expected nil snapshot on zero worker, got %+v", snap)
	}
	zeroWorker.clearRetryDelivered("missing")

	// Hard cap <= maxRetryDedupEntries with oldest-entry eviction.
	for i := range maxRetryDedupEntries + 128 {
		zeroWorker.recordRetryDelivered(
			fmt.Sprintf("msg:job:%d", i),
			map[string]struct{}{"phone_1:decision": {}},
			base.Add(time.Duration(i)*time.Millisecond),
		)
	}
	zeroWorker.retryDedupMu.Lock()
	size := len(zeroWorker.retryDelivered)
	_, oldestStillPresent := zeroWorker.retryDelivered["msg:job:0"]
	_, newestPresent := zeroWorker.retryDelivered[fmt.Sprintf("msg:job:%d", maxRetryDedupEntries+127)]
	zeroWorker.retryDedupMu.Unlock()
	if size > maxRetryDedupEntries {
		t.Fatalf("retryDelivered size = %d exceeded hard cap %d", size, maxRetryDedupEntries)
	}
	if oldestStillPresent {
		t.Fatal("expected oldest entry msg:job:0 to be evicted")
	}
	if !newestPresent {
		t.Fatal("expected newest entry to remain present")
	}

	// TTL expiry (> retryDedupTTL) drops stale entries.
	wTTL := &Worker{}
	wTTL.recordRetryDelivered("msg:job:ttl", map[string]struct{}{"phone_1:message": {}}, base)
	if snap := wTTL.retryDeliveredSnapshot("msg:job:ttl", base.Add(retryDedupTTL)); len(snap) != 1 {
		t.Fatalf("entry at exact TTL should still be present, got %+v", snap)
	}
	if snap := wTTL.retryDeliveredSnapshot("msg:job:ttl", base.Add(retryDedupTTL+time.Second)); snap != nil {
		t.Fatalf("entry past retryDedupTTL should expire, got %+v", snap)
	}

	// Concurrent -race stress test across record, snapshot, and clear.
	wRace := &Worker{}
	var wg sync.WaitGroup
	for g := range 8 {
		wg.Add(1)
		go func(workerIdx int) {
			defer wg.Done()
			for i := range 200 {
				key := fmt.Sprintf("msg:job:%d", (workerIdx*13+i)%32)
				now := base.Add(time.Duration(i) * time.Second)
				wRace.recordRetryDelivered(key, map[string]struct{}{fmt.Sprintf("phone_%d", workerIdx): {}}, now)
				_ = wRace.retryDeliveredSnapshot(key, now.Add(time.Minute))
				if i%7 == 0 {
					wRace.clearRetryDelivered(key)
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestSubsessionNotificationPolicyMatrixAndWorkerDispatch(t *testing.T) {
	t.Parallel()

	const human = "actor_human_sub"
	phone := store.ListPushTargetsForRoomRow{
		ID:                 "phone_sub_1",
		AccountID:          "acc_sub_1",
		HumanActorID:       human,
		PushReplies:        true,
		PushDecisions:      true,
		PushGrant:          "grant_sub_1",
		PushServiceUrl:     "https://push.example.test",
		ReadThroughRoomSeq: 5,
	}

	origins := []string{"agent_spawned", "user_initiated", "unknown", ""}
	settings := []bool{false, true}

	for _, origin := range origins {
		for _, enabled := range settings {
			// Ordinary reply / completion event
			reply := store.GetMobilePushMessageRow{
				RoomSeq:            10,
				FromAgent:          true,
				MessageKind:        "conversation",
				FromDirectAgent:    true,
				DirectHumanActorID: human,
				SubsessionOrigin:   origin,
			}
			wantReply := KindMessage
			if origin == "agent_spawned" && !enabled {
				wantReply = ""
			}
			if got := ClassifyWithPolicy(reply, phone, enabled); got != wantReply {
				t.Fatalf("reply origin=%q enabled=%v: got %q, want %q", origin, enabled, got, wantReply)
			}

			// Approval / Question Card decision event ALWAYS bypasses quiet mode.
			decision := reply
			decision.DeciderActorIds = []string{human}
			if got := ClassifyWithPolicy(decision, phone, enabled); got != KindDecision {
				t.Fatalf("decision origin=%q enabled=%v: got %q, want %q", origin, enabled, got, KindDecision)
			}
		}
	}

	// Verify live Worker dispatch obeys notificationprefs.Service across toggle off -> on.
	prefs := notificationprefs.New(notificationprefs.Config{})
	var deliveredKinds []string
	var mu sync.Mutex
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req sendRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err == nil {
			mu.Lock()
			deliveredKinds = append(deliveredKinds, req.Kind)
			mu.Unlock()
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()

	phone.PushServiceUrl = server.URL
	fakeStore := &fakePushStore{
		message: store.GetMobilePushMessageRow{
			TenantID:           "ten_1",
			RoomID:             "room_sub_1",
			EventID:            "evt_sub_1",
			RoomSeq:            10,
			FromAgent:          true,
			MessageKind:        "conversation",
			FromDirectAgent:    true,
			DirectHumanActorID: human,
			SubsessionOrigin:   "agent_spawned",
		},
		targets: []store.ListPushTargetsForRoomRow{phone},
	}
	worker := NewWorkerWithStore(fakeStore, "host_1", server.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	worker.SetNotificationPreferences(prefs)
	oldTime := time.Now().Add(-2 * time.Minute)
	fakeStore.message.OccurredAt.Time = oldTime
	fakeStore.message.OccurredAt.Valid = true

	// Default OFF: agent_spawned ordinary reply is silenced.
	if err := worker.Work(t.Context(), &river.Job[Args]{Args: Args{EventID: "evt_sub_1", TenantID: "ten_1"}}); err != nil {
		t.Fatalf("worker.Work default off: %v", err)
	}
	if len(deliveredKinds) != 0 {
		t.Fatalf("default off delivered %v, want none", deliveredKinds)
	}

	// Default OFF: approval decision on the SAME agent_spawned sub-session penetrates immediately.
	fakeStore.message.DeciderActorIds = []string{human}
	if err := worker.Work(t.Context(), &river.Job[Args]{Args: Args{EventID: "evt_sub_1", TenantID: "ten_1"}}); err != nil {
		t.Fatalf("worker.Work approval bypass: %v", err)
	}
	if len(deliveredKinds) != 1 || deliveredKinds[0] != KindDecision {
		t.Fatalf("approval bypass delivered %v, want [%q]", deliveredKinds, KindDecision)
	}

	// Opt-in ON: ordinary reply on agent_spawned sub-session now notifies.
	fakeStore.message.DeciderActorIds = nil
	if _, err := prefs.Update("acc_sub_1", notificationprefs.Preferences{SubsessionCompletionNotifications: true}); err != nil {
		t.Fatalf("update prefs true: %v", err)
	}
	if err := worker.Work(t.Context(), &river.Job[Args]{Args: Args{EventID: "evt_sub_1", TenantID: "ten_1"}}); err != nil {
		t.Fatalf("worker.Work opted-in on: %v", err)
	}
	if len(deliveredKinds) != 2 || deliveredKinds[1] != KindMessage {
		t.Fatalf("opted-in delivered %v, want second kind %q", deliveredKinds, KindMessage)
	}

	// Corrupt/unreadable preference storage FAILS OPEN so push alerts are never
	// silently swallowed on a disk/parse fault.
	corruptRoot := t.TempDir()
	corruptPrefs := notificationprefs.New(notificationprefs.Config{
		StorageRoot: corruptRoot,
		Logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if _, err := corruptPrefs.Update("acc_sub_1", notificationprefs.Preferences{SubsessionCompletionNotifications: false}); err != nil {
		t.Fatalf("seed corruptPrefs: %v", err)
	}
	entries, err := os.ReadDir(corruptRoot)
	if err != nil || len(entries) != 1 {
		t.Fatalf("read corruptRoot entries=%v err=%v", entries, err)
	}
	if err := os.WriteFile(filepath.Join(corruptRoot, entries[0].Name()), []byte("{corrupt"), 0o600); err != nil {
		t.Fatalf("corrupt pref file: %v", err)
	}
	worker.SetNotificationPreferences(corruptPrefs)
	if err := worker.Work(t.Context(), &river.Job[Args]{Args: Args{EventID: "evt_sub_1", TenantID: "ten_1"}}); err != nil {
		t.Fatalf("worker.Work corrupt prefs fail-open: %v", err)
	}
	if len(deliveredKinds) != 3 || deliveredKinds[2] != KindMessage {
		t.Fatalf("corrupt prefs failed closed; delivered=%v, want third kind %q", deliveredKinds, KindMessage)
	}

	// Unwired (nil) preference reader also fails open consistently so an
	// opted-in Account never silently loses push notifications.
	worker.SetNotificationPreferences(nil)
	if err := worker.Work(t.Context(), &river.Job[Args]{Args: Args{EventID: "evt_sub_1", TenantID: "ten_1"}}); err != nil {
		t.Fatalf("worker.Work nil prefs fail-open: %v", err)
	}
	if len(deliveredKinds) != 4 || deliveredKinds[3] != KindMessage {
		t.Fatalf("nil prefs failed closed; delivered=%v, want fourth kind %q", deliveredKinds, KindMessage)
	}
}

func TestClassifyFailedRun(t *testing.T) {
	const human = "actor_human"
	direct := store.GetMobilePushFailedRunRow{
		DirectHumanActorID: human,
		FromDirectAgent:    true,
	}
	group := store.GetMobilePushFailedRunRow{
		TriggeredHumanActorIds: []string{human},
	}
	phone := store.ListPushTargetsForRoomRow{
		HumanActorID:  human,
		PushReplies:   true,
		PushDecisions: true,
		PushGroupMode: "mentions",
	}
	withPhone := func(change func(*store.ListPushTargetsForRoomRow)) store.ListPushTargetsForRoomRow {
		p := phone
		change(&p)
		return p
	}
	cases := []struct {
		name   string
		facts  store.GetMobilePushFailedRunRow
		target store.ListPushTargetsForRoomRow
		want   string
	}{
		{"direct failed run alerts direct human", direct, phone, KindMessage},
		{"direct failed run ignores group none and room mute", direct, withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "none"
			p.RoomPushMode = "mute"
		}), KindMessage},
		{"direct failed run respects replies off", direct, withPhone(func(p *store.ListPushTargetsForRoomRow) { p.PushReplies = false }), ""},
		{"direct failed run skips another human", direct, withPhone(func(p *store.ListPushTargetsForRoomRow) { p.HumanActorID = "actor_other" }), ""},
		{"group failed run alerts triggering human under mentions", group, phone, KindMessage},
		{"group failed run skips non-triggering human under mentions", store.GetMobilePushFailedRunRow{TriggeredHumanActorIds: []string{"actor_other"}}, phone, ""},
		{"group failed run alerts non-triggering human under all", store.GetMobilePushFailedRunRow{}, withPhone(func(p *store.ListPushTargetsForRoomRow) { p.PushGroupMode = "all" }), KindMessage},
		{"group failed run skipped under global none", group, withPhone(func(p *store.ListPushTargetsForRoomRow) { p.PushGroupMode = "none" }), ""},
		{"group failed run skipped under per-room mute even when triggered", group, withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "all"
			p.RoomPushMode = "mute"
		}), ""},
		{"group failed run alerts under per-room all overriding global none", store.GetMobilePushFailedRunRow{}, withPhone(func(p *store.ListPushTargetsForRoomRow) {
			p.PushGroupMode = "none"
			p.RoomPushMode = "all"
		}), KindMessage},
	}
	for _, c := range cases {
		if got := ClassifyFailedRun(c.facts, c.target); got != c.want {
			t.Errorf("%s: ClassifyFailedRun = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestClassifyMeetingSummary(t *testing.T) {
	const owner = "actor_human"
	phone := store.ListPushTargetsForRoomRow{HumanActorID: owner, PushReplies: true}
	if got := ClassifyMeetingSummary(owner, phone); got != KindMessage {
		t.Fatalf("owner with replies on = %q, want %q", got, KindMessage)
	}
	if got := ClassifyMeetingSummary(owner, store.ListPushTargetsForRoomRow{HumanActorID: owner, PushReplies: false}); got != "" {
		t.Fatalf("replies off = %q, want empty", got)
	}
	if got := ClassifyMeetingSummary("actor_other", phone); got != "" {
		t.Fatalf("non-owner = %q, want empty", got)
	}
}
