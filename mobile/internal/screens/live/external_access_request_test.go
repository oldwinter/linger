package live_test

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

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveApprovalsExternalAccessRequestGrantDeclineAndErrorNotify(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	var mu sync.Mutex
	var failNextSubmit bool
	var submitted []struct {
		id  string
		req api.DecisionRequest
	}
	now := time.Now().UTC()

	extViewGrant, _ := json.Marshal(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Alice to ask Scout from Slack?",
		AgentActorID:        "act_agent_1",
		AgentDisplayName:    "Scout",
		Provider:            "slack",
		WorkspaceID:         "T012345",
		WorkspaceName:       "Acme Eng",
		ExternalUserID:      "U_ALICE",
		ExternalDisplayName: "Alice",
		ChannelID:           "C_ENG",
		ThreadID:            "1750000000.000100",
		MessagePreview:      "@scout please triage the staging outage",
	})
	extViewDecline, _ := json.Marshal(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Bob to ask Builder from GitHub?",
		AgentActorID:        "act_agent_2",
		AgentDisplayName:    "Builder",
		Provider:            "github",
		WorkspaceID:         "acme/core",
		ExternalUserID:      "bob-ext",
		ExternalDisplayName: "Bob",
		ChannelID:           "acme/core",
		ThreadID:            "#88",
		MessagePreview:      "@builder run production deploy",
	})

	cardGrant := api.DecisionRequestedMessageCard{
		CardType:              "decision_requested",
		DecisionID:            "dec_ext_grant_1",
		Kind:                  "external_access_request",
		Status:                "pending",
		Title:                 "Allow Alice to ask Scout from Slack?",
		Version:               1,
		Requester:             api.MessageCardActorRef{ID: "act_agent_1", Kind: "agent", DisplayName: "Scout"},
		DecisionOwner:         api.MessageCardActorRef{ID: "act_human_1", Kind: "human", DisplayName: "Alex"},
		ExternalAccessRequest: extViewGrant,
	}
	cardDecline := api.DecisionRequestedMessageCard{
		CardType:              "decision_requested",
		DecisionID:            "dec_ext_decline_1",
		Kind:                  "external_access_request",
		Status:                "pending",
		Title:                 "Allow Bob to ask Builder from GitHub?",
		Version:               1,
		Requester:             api.MessageCardActorRef{ID: "act_agent_2", Kind: "agent", DisplayName: "Builder"},
		DecisionOwner:         api.MessageCardActorRef{ID: "act_human_1", Kind: "human", DisplayName: "Alex"},
		ExternalAccessRequest: extViewDecline,
	}

	rawGrant, _ := json.Marshal(cardGrant)
	rawDecline, _ := json.Marshal(cardDecline)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{
				Account: api.Account{ID: "acc_1", Email: "alex@linger.dev", DisplayName: "Alex"},
				Actors:  []api.Actor{{ID: "act_human_1", TenantID: "ten_1", Kind: "human", DisplayName: "Alex"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
			_ = json.NewEncoder(w).Encode(api.TenantList{
				Items: []api.Tenant{{ID: "ten_1", Name: "Workspace"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/inbox/needs-you":
			_ = json.NewEncoder(w).Encode(api.NeedsYouInboxResponse{
				GeneratedAt: now,
				Counts:      api.NeedsYouInboxCounts{NeedsYou: 2},
				Decisions: []api.NeedsYouInboxDecisionItem{
					{
						DecisionID: cardGrant.DecisionID,
						MessageID:  "msg_ext_1",
						RoomID:     "room_sponsor_dm",
						RoomName:   "Scout DM",
						RoomKind:   "direct",
						CreatedAt:  now,
						Card:       rawGrant,
					},
					{
						DecisionID: cardDecline.DecisionID,
						MessageID:  "msg_ext_2",
						RoomID:     "room_sponsor_dm",
						RoomName:   "Scout DM",
						RoomKind:   "direct",
						CreatedAt:  now.Add(-time.Minute),
						Card:       rawDecline,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms":
			// Intentionally return empty rooms to confirm Needs You inbox hydrates
			// external_access_request cards even when their room was not scanned.
			_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: []api.RoomListItem{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/events":
			// Keep the SSE stream healthy so background reconnect errors never overwrite
			// TransientError or trigger spurious notifications while testing 403 handling.
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(": ok\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v0/decisions/"):
			decID := strings.TrimPrefix(r.URL.Path, "/v0/decisions/")
			var req api.DecisionRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			fail := failNextSubmit
			failNextSubmit = false
			submitted = append(submitted, struct {
				id  string
				req api.DecisionRequest
			}{id: decID, req: req})
			mu.Unlock()
			if fail {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]string{
						"code":    "FORBIDDEN",
						"message": "Only the Agent's Sponsor may decide this request",
					},
				})
				return
			}
			card := cardGrant
			msgID := "msg_ext_1"
			if decID == cardDecline.DecisionID {
				card = cardDecline
				msgID = "msg_ext_2"
			}
			if req.Decision == "approve" {
				card.Status = "succeeded"
			} else {
				card.Status = "denied"
			}
			card.Version++
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:       msgID,
				TenantID: "ten_1",
				RoomID:   "room_sponsor_dm",
				Card:     &card,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"not found"}}`))
		}
	}))
	// Register srv.Close before store.Disconnect so LIFO cleanup disconnects the
	// SSE stream before httptest.Server waits for open connections to drain.
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	var notifyCount atomic.Int32
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnNotify: func() {
			notifyCount.Add(1)
		},
	})
	t.Cleanup(store.Disconnect)

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, "tok_test", "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	snap := store.Snapshot()
	if len(snap.PendingDecisions) != 2 {
		t.Fatalf("expected 2 Needs You external_access_request decisions, got %d", len(snap.PendingDecisions))
	}

	ctl := live.NewController(store, live.NavigationHooks{})
	t.Cleanup(ctl.Close)
	ctl.SelectSegment(live.SegmentApprovals)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if !tt.HasText("Slack") || !tt.HasText("Acme Eng") || !tt.HasText("Requester: Alice (U_ALICE)") ||
		!tt.HasText("Target Agent: Scout") || !tt.HasText("@scout please triage the staging outage") {
		t.Fatalf("expected Slack external_access_request card details in Approvals inbox, texts=%v", tt.Texts())
	}

	// 1. Simulate a 403 error on first Grant access tap -> error must NEVER be swallowed and Notify() must fire.
	mu.Lock()
	failNextSubmit = true
	mu.Unlock()
	beforeNotify := notifyCount.Load()
	if err := tt.Click("Grant access"); err != nil {
		t.Fatalf("click Grant access (error path): %v", err)
	}
	tt.Frame()
	if !tt.HasText("Confirm Approval") {
		t.Fatalf("expected 2-step Confirm Approval after 1st Grant access tap, texts=%v", tt.Texts())
	}
	if err := tt.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval (error path): %v", err)
	}

	submittedCount := func() int {
		mu.Lock()
		defer mu.Unlock()
		return len(submitted)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		errTxt := store.Snapshot().TransientError
		if submittedCount() >= 1 &&
			strings.Contains(errTxt, "Only the Agent's Sponsor may decide this request") &&
			notifyCount.Load() > beforeNotify+1 &&
			!tt.HasText(i18n.T("decision.granting_access")) &&
			tt.HasText("Grant access") &&
			tt.HasText(errTxt) {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !strings.Contains(store.Snapshot().TransientError, "Only the Agent's Sponsor may decide this request") {
		t.Fatalf("expected 403 TransientError to be populated when decision submit fails, got %q", store.Snapshot().TransientError)
	}
	if tt.HasText(i18n.T("decision.granting_access")) || !tt.HasText("Grant access") {
		t.Fatalf("expected Grant access button to re-enable after submit error, texts=%v", tt.Texts())
	}
	if !tt.HasText(store.Snapshot().TransientError) {
		t.Fatalf("expected inline card error %q to render after submit failure, texts=%v", store.Snapshot().TransientError, tt.Texts())
	}

	// 2. Retry Grant access (2-step high-risk confirmation) -> succeeds and removes first card from PendingDecisions.
	if err := tt.Click("Grant access"); err != nil {
		t.Fatalf("click Grant access (success path): %v", err)
	}
	tt.Frame()
	if err := tt.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval (success path): %v", err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if len(store.Snapshot().PendingDecisions) == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if len(store.Snapshot().PendingDecisions) != 1 {
		t.Fatalf("expected 1 pending decision left after Grant access, got %d", len(store.Snapshot().PendingDecisions))
	}

	// 3. Tap Decline on remaining GitHub external_access_request -> succeeds and clears inbox.
	tt.Frame()
	if err := tt.Click("Decline"); err != nil {
		t.Fatalf("click Decline: %v", err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if len(store.Snapshot().PendingDecisions) == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	tt.Frame()
	if len(store.Snapshot().PendingDecisions) != 0 {
		t.Fatalf("expected 0 pending decisions after Decline, got %d", len(store.Snapshot().PendingDecisions))
	}

	mu.Lock()
	gotSubmitted := append([]struct {
		id  string
		req api.DecisionRequest
	}(nil), submitted...)
	mu.Unlock()
	if len(gotSubmitted) != 3 {
		t.Fatalf("expected 3 decision submit calls (1 failed + 1 grant + 1 decline), got %d", len(gotSubmitted))
	}
	if gotSubmitted[1].id != cardGrant.DecisionID || gotSubmitted[1].req.Decision != "approve" {
		t.Fatalf("unexpected grant request: %+v", gotSubmitted[1])
	}
	if gotSubmitted[2].id != cardDecline.DecisionID || gotSubmitted[2].req.Decision != "deny" {
		t.Fatalf("unexpected decline request: %+v", gotSubmitted[2])
	}
}
